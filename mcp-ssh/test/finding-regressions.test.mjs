import { Buffer } from 'node:buffer'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import childProcess from 'node:child_process'
import crypto from 'node:crypto'
import ssh2 from 'ssh2'
import { syncBuiltinESMExports } from 'node:module'
import { registerFileTools } from '../dist/tools/file.js'
import fs from 'node:fs'
import filePromises from 'node:fs/promises'

import os from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { PassThrough, Readable, Writable } from 'node:stream'
import test from 'node:test'
import { clearTimeout } from 'node:timers'
import { OperationManager } from '../dist/operation-manager.js'
import { PtyManager } from '../dist/pty-manager.js'
import { ForwardManager } from '../dist/forward-manager.js'
import { SessionChangedError, SessionManager, sessionManager } from '../dist/session-manager.js'
import {
    clearRsyncCache,
    convertRsyncPath,
    createEmptyRemoteFile,
    downloadFile,
    getFileInfo,
    prepareWindowsRemotePrivateFile,
    syncFiles,
    uploadFile,
    writeFile,
} from '../dist/file-ops.js'
import { registerExecTools } from '../dist/tools/exec.js'
import { registerOperationTools } from '../dist/tools/operation.js'
import { registerConnectionTools } from '../dist/tools/connection.js'
import { parseProxyJump } from '../dist/ssh-config.js'
// noinspection JSFileReferences,JSUnresolvedReference,NpmUsedModulesInstalled -- public SDK wildcard export
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { Client } from '@modelcontextprotocol/sdk/client'
// noinspection JSFileReferences,JSUnresolvedReference,NpmUsedModulesInstalled -- public SDK wildcard export
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { SftpWriteState } from '../dist/sftp-timeout.js'
import { createOpenSshDirectoryManifest } from '../dist/directory-verification.js'
import { formatFilePermissions } from '../dist/file-mode.js'
import { OpenSshConnection } from '../dist/openssh.js'
// noinspection JSFileReferences -- the protocol fixtures instantiate the pinned SSH2 SFTP class
import sftpProtocol from 'ssh2/lib/protocol/SFTP.js'
// noinspection JSFileReferences -- exercise the installed SSH2 flow-control implementation
import channelProtocol from 'ssh2/lib/Channel.js'

function windowedChannel(window = 4, id = 1) {
    const packets = []
    const channel = new channelProtocol.Channel(
        {
            _protocol: {
                channelData: (_id, data) => packets.push(['data', Buffer.from(data).toString()]),
                channelEOF: () => packets.push(['eof']),
                channelClose: () => packets.push(['close']),
            },
        },
        {
            type: 'session',
            incoming: { id, state: 'open', window: 2 * 1024 * 1024, packetSize: 32768 },
            outgoing: { id, state: 'open', window, packetSize: 32768 },
        }
    )
    const adjustWindow = () => {
        channel.outgoing.window += 32768
        if (channel._waitWindow) {
            channel._waitWindow = false
            if (channel._chunk) {
                channel._write(channel._chunk, null, channel._chunkcb)
            } else if (channel._chunkcb) {
                channel._chunkcb()
            }
        }
    }
    return { channel, packets, adjustWindow }
}

test('SSH-DEP-002 real Channel stops pending stdin on cancellation and timeout', async (t) => {
    for (const stop of ['cancel', 'timeout']) {
        await t.test(stop, async (t) => {
            const manager = new SessionManager(path.join(temporary(t), 'sessions.json'))
            const first = windowedChannel()
            const second = windowedChannel(32768, 2)
            let opens = 0
            manager.sessions.set('fixture', {
                connected: true,
                config: { host: 'example.com', username: 'fixture', port: 22 },
                client: {
                    exec: (_command, _options, callback) =>
                        callback(null, ++opens === 1 ? first.channel : second.channel),
                },
            })
            const controller = new AbortController()
            const input = 'SYNTHETIC INPUT MUST STOP'
            const pending = manager.exec('fixture', 'cat', {
                stdin: input,
                signal: controller.signal,
                timeout: stop === 'timeout' ? 30 : 5000,
            })
            assert.deepEqual(first.packets, [['data', 'SYNT']])
            assert.ok(first.channel._chunk?.length > 0)
            const other = manager.exec('fixture', 'true', { stdin: 'OTHER', timeout: 5000 })
            const rejected = assert.rejects(pending, (error) => {
                if (stop === 'cancel') {
                    assert.equal(error.details.retryable, false)
                    assert.equal(error.details.operationStatus, 'unknown')
                } else {
                    assert.equal(error.details.remoteProcessKnown, false)
                    assert.equal(error.details.failureKind, 'timeout')
                }
                assert.equal(error.message.includes(input), false)
                return true
            })
            if (stop === 'cancel') {
                controller.abort()
            }
            await rejected
            first.adjustWindow()
            await new Promise(setImmediate)
            second.channel.emit('close', 0)
            assert.equal((await other).success, true)
            assert.deepEqual(
                first.packets.filter(([kind]) => kind === 'data'),
                [['data', 'SYNT']]
            )
            assert.equal(first.packets.filter(([kind]) => kind === 'close').length, 1)
            assert.equal(first.channel._chunk, undefined)
            assert.equal(first.channel._chunkcb, undefined)
            assert.equal(first.channel.destroyed, true)
            assert.deepEqual(
                second.packets.filter(([kind]) => kind === 'data'),
                [['data', 'OTHER']]
            )
        })
    }
})

test('SSH-DEP-002 real Channel completes normal stdin after window credit', async (t) => {
    const manager = new SessionManager(path.join(temporary(t), 'sessions.json'))
    const { channel, packets, adjustWindow } = windowedChannel()
    manager.sessions.set('fixture', {
        connected: true,
        config: { host: 'example.com', username: 'fixture', port: 22 },
        client: { exec: (_command, _options, callback) => callback(null, channel) },
    })
    const pending = manager.exec('fixture', 'cat', { stdin: 'SYNTHETIC', timeout: 5000 })
    adjustWindow()
    await new Promise(setImmediate)
    channel.emit('close', 0)
    assert.equal((await pending).success, true)
    assert.equal(
        packets
            .filter(([kind]) => kind === 'data')
            .map(([, text]) => text)
            .join(''),
        'SYNTHETIC'
    )
    assert.equal(packets.filter(([kind]) => kind === 'eof').length, 1)
})

test('SSH-DEP-002 force forward, PTY close and failed operation discard real Channel input', async (t) => {
    for (const consumer of ['forward', 'pty', 'operation']) {
        await t.test(consumer, async () => {
            const { channel, packets, adjustWindow } = windowedChannel()
            if (consumer === 'forward') {
                const manager = new ForwardManager()
                const client = new EventEmitter()
                client.forwardIn = (_host, port, callback) => callback(null, port)
                client.unforwardIn = (_host, _port, callback) => callback(null)
                const deps = { getClient: () => client }
                const { forwardId } = await manager.forwardRemote(deps, 'fixture', 4567, '127.0.0.1', 4568)
                manager.sessions.get(forwardId).connections.add(channel)
                channel.end('SYNTHETIC')
                assert.equal((await manager.close(forwardId, deps, { mode: 'force', timeoutMs: 500 })).success, true)
            } else if (consumer === 'pty') {
                const manager = new PtyManager()
                const id = await manager.start({ execPty: async () => channel }, 'fixture', 'cat')
                manager.write(id, 'SYNTHETIC')
                assert.equal(manager.close(id).success, true)
            } else {
                const manager = new OperationManager({
                    openStream: async (_alias, _command, _marker, _options, adopt) => {
                        adopt(channel)
                        channel.end('SYNTHETIC')
                        throw new Error('synthetic operation setup failure')
                    },
                })
                await assert.rejects(manager.start('fixture', 'cat'), /synthetic operation setup failure/)
            }
            adjustWindow()
            await new Promise(setImmediate)
            assert.deepEqual(
                packets.filter(([kind]) => kind === 'data'),
                [['data', 'SYNT']]
            )
            assert.equal(packets.filter(([kind]) => kind === 'close').length, 1)
            assert.equal(channel._chunk, undefined)
            assert.equal(channel.destroyed, true)
        })
    }
})

test(
    'SSH-DEP-002 loopback public exec stops stdin before late WINDOW_ADJUST and keeps its connection',
    { timeout: 10000 },
    async (t) => {
        const hostKey = crypto
            .generateKeyPairSync('rsa', { modulusLength: 2048 })
            .privateKey.export({ type: 'pkcs1', format: 'pem' })
        for (const stop of ['cancel', 'timeout']) {
            await t.test(stop, async (t) => {
                const manager = new SessionManager(path.join(temporary(t), 'sessions.json'))
                manager.persistSessions = () => {}
                manager.knownHosts = {
                    verify: async () => ({ keyType: 'ssh-rsa', fingerprint: 'synthetic' }),
                    getHostKeyAlgorithms: () => [],
                }
                const firstInput = deferred()
                const peerClosed = deferred()
                let received = ''
                let adjustWindow
                const peers = new Set()
                const server = new ssh2.Server({ hostKeys: [hostKey] }, (peer) => {
                    peers.add(peer)
                    peer.on('error', () => {})
                    peer.on('authentication', (context) =>
                        context.method === 'password' && context.password === 'synthetic'
                            ? context.accept()
                            : context.reject()
                    )
                    peer.on('ready', () => {
                        const protocol = peer._protocol
                        const confirm = protocol.channelOpenConfirm.bind(protocol)
                        const adjust = protocol.channelWindowAdjust.bind(protocol)
                        protocol.channelOpenConfirm = (remote, local, _window, packet) =>
                            confirm(remote, local, 4, packet)
                        protocol.channelWindowAdjust = () => {}
                        peer.on('session', (accept) => {
                            const session = accept()
                            session.on('exec', (acceptCommand, _reject, info) => {
                                const stream = acceptCommand()
                                stream.incoming.window = 4
                                if (info.command === 'cat') {
                                    adjustWindow = () => {
                                        stream.incoming.window += 32768
                                        adjust(stream.outgoing.id, 32768)
                                    }
                                    stream.on('data', (data) => {
                                        received += data.toString()
                                        firstInput.resolve()
                                    })
                                    stream.on('close', () => peerClosed.resolve())
                                } else {
                                    stream.exit(0)
                                    stream.end('unaffected')
                                }
                            })
                        })
                    })
                })
                await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
                t.after(async () => {
                    await manager.disconnectAll()
                    for (const peer of peers) {
                        peer.end()
                    }
                    await new Promise((resolve) => server.close(resolve))
                })
                await manager.connect({
                    host: '127.0.0.1',
                    port: server.address().port,
                    username: 'fixture',
                    password: 'synthetic',
                    agent: 'none',
                    alias: 'fixture',
                })
                patch(t, sessionManager, 'exec', manager.exec.bind(manager))
                const completed = deferred()
                const call = await connectTools(t, (server) => {
                    registerExecTools({
                        registerTool(name, schema, handler) {
                            return server.registerTool(name, schema, async (args, extra) => {
                                const result = await handler(args, extra)
                                if (name === 'ssh_exec' && args.command === 'cat') {
                                    completed.resolve(content(result))
                                }
                                return result
                            })
                        },
                    })
                })
                const controller = new AbortController()
                const request = call(
                    'ssh_exec',
                    {
                        alias: 'fixture',
                        command: 'cat',
                        stdin: 'SYNTHETIC INPUT',
                        timeout: stop === 'timeout' ? 150 : 5000,
                    },
                    { signal: controller.signal }
                )
                const handled = stop === 'cancel' ? assert.rejects(request, /fixture cancellation/) : request
                await firstInput.promise
                assert.equal(received, 'SYNT')
                if (stop === 'cancel') {
                    controller.abort(new Error('fixture cancellation'))
                }
                await handled
                const result = await completed.promise
                assert.equal(result.success, false)
                assert.equal(
                    stop === 'cancel' ? result.details.operationStatus : result.details.remoteProcessKnown,
                    stop === 'cancel' ? 'unknown' : false
                )
                adjustWindow()
                await peerClosed.promise
                const other = await call('ssh_exec', { alias: 'fixture', command: 'true' })
                assert.equal(other.success, true)
                assert.equal(other.stdout, 'unaffected')
                assert.equal(received, 'SYNT')
            })
        }
    }
)

function temporary(t) {
    const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ssh-findings-')))
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
    return directory
}

function deferred() {
    let resolve
    const promise = new Promise((done) => {
        resolve = done
    })
    return { promise, resolve }
}

function handlers(register) {
    const result = new Map()
    register({
        registerTool(name, _schema, callback) {
            result.set(name, callback)
        },
    })
    return result
}

function content(response) {
    return JSON.parse(response.content[0].text)
}

async function connectTools(t, ...registers) {
    const server = new McpServer({ name: 'ssh-feedback-fixture', version: '1.0.0' })
    for (const register of registers) {
        register(server)
    }
    const client = new Client({ name: 'ssh-feedback-client', version: '1.0.0' })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await server.connect(serverTransport)
    await client.connect(clientTransport)
    t.after(async () => {
        await client.close()
        await server.close()
    })
    return async (name, args, options) => {
        const response = await client.callTool({ name, arguments: args }, undefined, options)
        const text = response.content[0].text
        return text.startsWith('{') ? JSON.parse(text) : { error: text }
    }
}

async function cancelFileTool(t, name, args, controller) {
    let complete
    const completed = new Promise((resolve) => {
        complete = resolve
    })
    const call = await connectTools(t, (server) => {
        registerFileTools({
            registerTool(tool, definition, handler) {
                return server.registerTool(tool, definition, async (input, extra) => {
                    const response = await handler(input, extra)
                    if (tool === name) {
                        complete(content(response))
                    }
                    return response
                })
            },
        })
    })
    // The SDK drops the cancelled response on the wire; observe the registered handler's result as well.
    await assert.rejects(call(name, args, { signal: controller.signal, timeout: 5000 }), /fixture cancellation/)
    return completed
}

const patchRestorers = new WeakMap()

function patch(t, object, name, value) {
    let restorers = patchRestorers.get(t)
    if (!restorers) {
        restorers = []
        patchRestorers.set(t, restorers)
        t.after(() => {
            for (const restore of restorers.reverse()) {
                restore()
            }
            patchRestorers.delete(t)
        })
    }
    const original = object[name]
    object[name] = value
    restorers.push(() => {
        if (original === undefined) {
            delete object[name]
        } else {
            object[name] = original
        }
    })
}

function sftpFixture() {
    const readDirectories = new Set()
    return {
        stat(name, callback) {
            fs.stat(name, callback)
        },
        lstat(name, callback) {
            fs.lstat(name, callback)
        },
        realpath(name, callback) {
            fs.realpath(name, callback)
        },
        opendir(name, callback) {
            callback(null, Buffer.from(name))
        },
        close(_handle, callback) {
            callback(null)
        },
        readdir(name, callback) {
            const directory = name.toString()
            if (Buffer.isBuffer(name)) {
                if (readDirectories.has(directory)) {
                    callback(Object.assign(new Error('EOF'), { code: 1 }))
                    return
                }
                readDirectories.add(directory)
            }
            try {
                callback(
                    null,
                    fs.readdirSync(directory).map((filename) => ({
                        filename,
                        attrs: fs.statSync(path.join(directory, filename)),
                    }))
                )
            } catch (error) {
                callback(error)
            }
        },
        mkdir(name, callback) {
            fs.mkdir(name, callback)
        },
        /** @type {(name: import('node:fs').PathLike) => Readable} */
        createReadStream: (name) => fs.createReadStream(name),
        createWriteStream(name, options) {
            return fs.createWriteStream(name, options)
        },
        end() {},
    }
}

function sftpSession(t, sftp, style = 'posix') {
    patch(t, sessionManager, 'getSftp', async () => (typeof sftp === 'function' ? sftp() : sftp))
    patch(t, sessionManager, 'getRemotePlatform', () => 'posix')
    patch(t, sessionManager, 'getRemotePathStyle', () => style)
    patch(t, sessionManager, 'getExternalTransferCapability', () => ({
        rsyncEligible: false,
        decisionReason: 'fixture',
    }))
}

test('MH-SSH-01 public directory verification shares the transfer deadline and keeps progress', async (t) => {
    for (const direction of ['upload', 'download']) {
        for (const stage of ['success', 'hash', 'metadata']) {
            await t.test(`${direction}/${stage}`, async (t) => {
                const root = temporary(t)
                const local = path.join(root, 'local')
                const remote = path.join(root, 'remote')
                fs.mkdirSync(local)
                fs.mkdirSync(remote)
                fs.writeFileSync(path.join(direction === 'upload' ? local : remote, 'data.txt'), 'DATA')
                t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
                const localFile = path.join(local, 'data.txt')
                let uploadFinished = false
                const targetWritten = () => (direction === 'download' ? fs.existsSync(localFile) : uploadFinished)
                let blockedStream
                let releaseMetadata
                let blockedMetadata = false
                let lateMetadataCalls = 0
                const readStream = fs.createReadStream
                const readdir = filePromises.readdir
                const lstat = filePromises.lstat
                sftpSession(t, () => {
                    const sftp = sftpFixture()
                    return {
                        ...sftp,
                        createReadStream(name) {
                            return readStream(name)
                        },
                        createWriteStream(name, options) {
                            const stream = fs.createWriteStream(name, options)
                            stream.once('finish', () => {
                                uploadFinished = true
                            })
                            return stream
                        },
                    }
                })
                t.mock.method(fs, 'createReadStream', (name, options) => {
                    if (stage === 'hash' && String(name) === localFile && targetWritten()) {
                        blockedStream = new Readable({ read() {} })
                        globalThis.queueMicrotask(() => t.mock.timers.tick(251))
                        return blockedStream
                    }
                    return readStream(name, options)
                })
                t.mock.method(
                    filePromises,
                    'readdir',
                    /** @type {typeof filePromises.readdir} */ (
                        (name, options) => {
                            if (stage === 'metadata' && String(name) === local && targetWritten()) {
                                blockedMetadata = true
                                globalThis.queueMicrotask(() => t.mock.timers.tick(251))
                                return new Promise((resolve) => {
                                    releaseMetadata = resolve
                                })
                            }
                            return Reflect.apply(readdir, filePromises, [name, options])
                        }
                    )
                )
                t.mock.method(
                    filePromises,
                    'lstat',
                    (
                        /** @type {import('node:fs').PathLike} */ name,
                        /** @type {import('node:fs').StatOptions | undefined} */ options
                    ) => {
                        if (blockedMetadata) {
                            ++lateMetadataCalls
                        }
                        return lstat(name, options)
                    }
                )
                syncBuiltinESMExports()
                t.after(() => {
                    t.mock.restoreAll()
                    syncBuiltinESMExports()
                })
                if (stage === 'success') {
                    const names = await filePromises.readdir(root, 'buffer')
                    assert.ok(names.every(Buffer.isBuffer))
                    assert.deepEqual(names.map((name) => name.toString('utf8')).sort(), ['local', 'remote'])
                    const entries = await filePromises.readdir(root, { withFileTypes: true, recursive: true })
                    assert.ok(entries.some((entry) => entry.name === 'data.txt' && entry.isFile()))
                    const stats = await filePromises.lstat(
                        path.join(direction === 'upload' ? local : remote, 'data.txt'),
                        { bigint: true }
                    )
                    assert.equal(stats.size, 4n)
                }
                const result = content(
                    await handlers(registerFileTools).get('ssh_sync')({
                        alias: 'fixture',
                        localPath: local,
                        remotePath: remote,
                        direction,
                        recursive: true,
                        operationTimeout: 250,
                        verify: { sha256: true, count: true },
                    })
                )
                assert.equal(result.transferSuccess, true, JSON.stringify(result))
                assert.equal(result.filesTransferred, 1)
                assert.equal(result.bytesTransferred, 4)
                assert.equal(result.phaseStatus.operation, 'completed')
                assert.equal(result.phaseStatus.verification, stage === 'success' ? 'matched' : 'error')
                assert.ok(result.phaseDurations.verification >= (stage === 'success' ? 0 : 250))
                assert.equal(
                    fs.readFileSync(path.join(direction === 'upload' ? remote : local, 'data.txt')).toString('utf8'),
                    'DATA'
                )
                if (stage === 'success') {
                    assert.equal(result.success, true, JSON.stringify(result))
                    assert.equal(result.verificationSuccess, true)
                } else {
                    assert.equal(result.success, false, JSON.stringify(result))
                    assert.equal(result.verificationSuccess, false)
                    assert.equal(result.verification.failureStage, 'verification_timeout')
                    assert.equal(result.verification.status, 'unknown')
                    assert.equal(result.verification.timedOut, true)
                    if (stage === 'hash') {
                        assert.equal(blockedStream.destroyed, true)
                    } else {
                        assert.equal(blockedMetadata, true)
                        releaseMetadata(['data.txt'])
                        await Promise.resolve()
                        await Promise.resolve()
                        assert.equal(lateMetadataCalls, 0)
                    }
                }
            })
        }
    }
})

test('MH-SSH-01 download deletion baselines stop before transfer when their budget expires', async (t) => {
    const root = temporary(t)
    const local = path.join(root, 'local')
    const remote = path.join(root, 'remote')
    fs.mkdirSync(local)
    fs.mkdirSync(remote)
    fs.writeFileSync(path.join(remote, 'data.txt'), 'DATA')
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
    let reads = 0
    let release
    const readdir = filePromises.readdir
    sftpSession(t, () => ({
        ...sftpFixture(),
        createReadStream() {
            ++reads
            throw new Error('transfer started after baseline timeout')
        },
    }))
    t.mock.method(
        filePromises,
        'readdir',
        /** @type {typeof filePromises.readdir} */ (
            (name, options) => {
                if (String(name) === local) {
                    globalThis.queueMicrotask(() => t.mock.timers.tick(251))
                    return new Promise((resolve) => {
                        release = resolve
                    })
                }
                return Reflect.apply(readdir, filePromises, [name, options])
            }
        )
    )
    const names = await filePromises.readdir(root, 'buffer')
    assert.ok(names.every(Buffer.isBuffer))
    assert.deepEqual(names.map((name) => name.toString('utf8')).sort(), ['local', 'remote'])
    const entries = await filePromises.readdir(root, { withFileTypes: true, recursive: true })
    assert.ok(entries.some((entry) => entry.name === 'data.txt' && entry.isFile()))
    const result = content(
        await handlers(registerFileTools).get('ssh_sync')({
            alias: 'fixture',
            localPath: local,
            remotePath: remote,
            direction: 'download',
            recursive: true,
            delete: true,
            operationTimeout: 250,
            verify: { deletions: true },
        })
    )
    assert.equal(result.success, false, JSON.stringify(result))
    assert.equal(result.transferSuccess, false)
    assert.equal(result.verification.failureStage, 'verification_timeout')
    assert.equal(reads, 0)
    assert.deepEqual(fs.readdirSync(local), [])
    release([])
    await Promise.resolve()
})

test('W-07 background deletion baseline distinguishes cancellation, deadline, and failure', async (t) => {
    for (const interruption of ['cancel', 'timeout', 'failure']) {
        await t.test(interruption, { timeout: 5000 }, async (t) => {
            const root = temporary(t)
            const alias = `baseline-${interruption}`
            const source = path.join(root, 'source')
            const target = path.join(root, 'target')
            fs.mkdirSync(source)
            fs.mkdirSync(target)
            fs.writeFileSync(path.join(target, 'unchanged'), 'keep')
            sessionManager.sessions.set(alias, {
                client: { end() {} },
                connected: true,
                config: { host: 'example.invalid', username: 'fixture' },
            })
            t.after(() => sessionManager.sessions.delete(alias))
            if (interruption === 'timeout') {
                t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
            }
            let notifyEntered
            const entered = new Promise((resolve) => {
                notifyEntered = resolve
            })
            let baselineReply
            sftpSession(t, () => ({
                ...sftpFixture(),
                stat(name, callback) {
                    if (name === target) {
                        baselineReply = callback
                        notifyEntered()
                    } else {
                        fs.stat(name, callback)
                    }
                },
                mkdir: () => assert.fail('baseline failure must stop before transfer'),
                createWriteStream: () => assert.fail('baseline failure must stop before transfer'),
            }))
            const call = await connectTools(t, registerFileTools, registerOperationTools)
            const started = await call('ssh_sync', {
                alias,
                direction: 'upload',
                localPath: source,
                remotePath: target,
                delete: true,
                verify: { deletions: true },
                background: true,
                operationTimeout: 1000,
            })
            assert.equal(started.success, true, JSON.stringify(started))
            const args = { operationId: started.operationId }
            const watchdog = new AbortController()
            const stage = await Promise.race([
                entered.then(() => 'baseline'),
                sessionManager.operationWait(args.operationId, 4000, watchdog.signal).then(({ status }) => status),
            ])
            watchdog.abort()
            assert.equal(stage, 'baseline')
            if (interruption === 'cancel') {
                assert.equal((await call('ssh_operation_cancel', args)).cancellationStatus, 'requested')
            } else if (interruption === 'timeout') {
                t.mock.timers.tick(1001)
            } else {
                baselineReply(Object.assign(new Error('fixture baseline access denied'), { code: 3 }))
            }
            const final = await call('ssh_operation_status', { ...args, waitMs: 2000 })
            assert.equal(final.status, interruption === 'cancel' ? 'cancelled' : 'failed')
            const result = JSON.parse((await call('ssh_operation_read', args)).stdout)
            assert.equal(result.transferSuccess, false)
            assert.equal(result.cancelled, interruption === 'cancel' ? true : undefined)
            assert.equal(result.timedOut, interruption === 'timeout' ? true : undefined)
            assert.equal(
                result.verification.failureStage,
                {
                    cancel: 'verification_cancelled',
                    timeout: 'verification_timeout',
                    failure: 'remote_probe',
                }[interruption]
            )
            assert.equal(fs.readFileSync(path.join(target, 'unchanged'), 'utf8'), 'keep')
        })
    }
})

test('SSH-05/12: full operation buffers stop copying and mixed UTF-8 pages make progress', async (t) => {
    const stream = new PassThrough()
    stream.stderr = new PassThrough()
    const manager = new OperationManager({
        async openStream(_alias, _command, marker, _options, adopt) {
            adopt(stream)
            stream.stderr.write(`__MCP_SSH_OPERATION__:${marker}:4321:0\n`)
        },
        async cancelRemote() {
            return { success: true }
        },
    })
    t.after(() => manager.close())
    const { operationId } = await manager.start('fixture', 'output', { maxOutputBytes: 1024 })
    stream.write('abc')
    stream.stderr.write('中')
    const first = manager.read(operationId, { maxBytes: 4 })
    assert.equal(first.stdout, 'abc')
    assert.equal(first.stderr, '')
    assert.equal(first.nextStderrOffset, 0)
    assert.equal(manager.read(operationId, { stdoutOffset: 3, maxBytes: 3 }).stderr, '中')
    stream.write(Buffer.alloc(1024))
    const record = manager.operations.get(operationId)
    const retained = record.stdout
    stream.write(Buffer.alloc(1024))
    assert.equal(record.stdout, retained)
    assert.equal(manager.status(operationId).stdoutTruncated, true)
})

test('SSH-06: completed exec and batch results survive a later disconnect', async (t) => {
    const tools = handlers(registerExecTools)
    let executions = 0
    patch(t, sessionManager, 'getCommandShell', () => {
        throw new Error('disconnected')
    })
    patch(t, sessionManager, 'exec', async () => {
        ++executions
        if (executions > 1) {
            throw new Error('disconnected')
        }
        return { success: true, stdout: 'COMPLETED', stderr: '', exitCode: 0, duration: 1, shell: 'posix' }
    })
    const single = content(await tools.get('ssh_exec')({ alias: 'fixture', command: 'true' }))
    assert.equal(single.stdout, 'COMPLETED')
    executions = 0
    const batch = content(await tools.get('ssh_exec_batch')({ alias: 'fixture', commands: ['true', 'true'] }))
    assert.equal(batch.results[0].stdout, 'COMPLETED')
    assert.equal(batch.executed, 2)
    assert.equal(batch.results[1].success, false)
})

test('SSH-REQUEST-BUDGET: parallel and batch keep statuses under a cumulative output cap', async (t) => {
    const tools = handlers(registerExecTools)
    let executions = 0
    patch(t, sessionManager, 'getCommandShell', () => 'posix')
    patch(t, sessionManager, 'exec', async () => {
        ++executions
        return {
            success: true,
            stdout: '中'.repeat(1024 * 1024),
            stderr: '',
            exitCode: 0,
            duration: 1,
            shell: 'posix',
            stdoutBytes: 3 * 1024 * 1024,
        }
    })
    for (const [tool, args] of [
        ['ssh_exec_parallel', { aliases: Array.from({ length: 12 }, (_, i) => `fixture-${i}`), command: 'true' }],
        ['ssh_exec_batch', { alias: 'fixture', commands: Array(12).fill('true') }],
    ]) {
        const before = executions
        const result = content(await tools.get(tool)(args))
        const bytes = result.results.reduce(
            (sum, entry) => sum + Buffer.byteLength(entry.stdout) + Buffer.byteLength(entry.stderr),
            0
        )
        assert.ok(bytes <= 16 * 1024 * 1024, `${tool}: ${bytes} bytes`)
        assert.equal(result.results.length, 12)
        assert.equal(executions - before, 12)
        assert.ok(result.results.every((entry) => entry.success && entry.exitCode === 0))
        assert.ok(result.outputTruncated)
        assert.ok(result.results.some((entry) => entry.stdoutTruncated))
    }
})

test('SSH-10/11: invalid JSON is safe, ProxyJump none disables hops, explicit hops override config', async (t) => {
    patch(t, process.env, 'SSH_MCP_TEMPLATES', '{"fixture":{"password":S10X}}')
    const connect = handlers(registerConnectionTools).get('ssh_connect')
    const error = content(await connect({ template: 'fixture' }))
    assert.equal(JSON.stringify(error).includes('S10X'), false)
    assert.match(error.error, /JSON/)
    assert.equal(parseProxyJump('none'), null)
    assert.equal(parseProxyJump(' NONE '), null)
})

test('SSH-13/17: screen waits for final xterm parse and output applies backpressure', async (t) => {
    const stream = new PassThrough()
    stream.close = () => stream.emit('close')
    const manager = new PtyManager()
    const id = await manager.start(
        {
            async execPty() {
                return stream
            },
        },
        'fixture',
        'output',
        { bufferSize: 1024 }
    )
    t.after(() => manager.close(id))
    stream.emit('data', Buffer.from('FINAL OUTPUT'))
    stream.emit('close')
    const screen = await manager.read(id)
    assert.equal(screen.active, false)
    assert.match(screen.data, /FINAL OUTPUT/)
    const second = new PassThrough()
    second.close = () => second.emit('close')
    const secondId = await manager.start(
        {
            async execPty() {
                return second
            },
        },
        'fixture',
        'burst',
        { bufferSize: 1024 }
    )
    t.after(() => manager.close(secondId))
    second.emit('data', Buffer.alloc(1024 * 1024, 65))
    assert.equal(second.isPaused(), true)
    await manager.read(secondId)
    assert.equal(second.isPaused(), false)
    assert.equal((await manager.read(secondId, { mode: 'raw' })).rawBufferLimit, 1024)
})

test('SSH-14: close without exit status preserves unknown; exit signals remain remote failures', async (t) => {
    const manager = new SessionManager(path.join(temporary(t), 'sessions.json'))
    const client = new EventEmitter()
    let stream
    client.exec = (_command, _options, callback) => {
        stream = new PassThrough()
        stream.stderr = new PassThrough()
        stream.close = () => {}
        callback(null, stream)
    }
    manager.sessions.set('fixture', {
        client,
        config: { host: 'example.com', port: 22, username: 'fixture' },
        connected: true,
        connectedAt: 1,
        lastUsedAt: 1,
        manualClose: false,
    })
    for (const sudo of [false, true]) {
        const pending = sudo ? manager.execSudo('fixture', 'true', 'synthetic') : manager.exec('fixture', 'true')
        stream.emit('data', Buffer.from('CONFIRMED OUTPUT'))
        stream.emit('close')
        const result = await pending
        assert.equal(result.operationStatus, 'unknown')
        assert.equal(result.failureKind, 'ssh_transport')
        assert.equal(result.exitCode, null)
        assert.equal(result.stdout, 'CONFIRMED OUTPUT')
        assert.equal(result.retryable, false)
    }
    const pending = manager.exec('fixture', 'true')
    stream.emit('close', null, 'TERM')
    const signalled = await pending
    assert.equal(signalled.failureKind, 'remote_command')
    assert.equal(signalled.exitSignal, 'TERM')
    assert.equal(signalled.operationStatus, 'failed')
})

test('S16 exec timeout suggests tracking only a new eligible command and keeps the original result', async (t) => {
    const manager = new SessionManager(path.join(temporary(t), 'sessions.json'))
    const config = { host: 'example.com', port: 22, username: 'fixture' }
    let dispatched = 0
    let closed = 0
    function open(command) {
        ++dispatched
        const stream = new PassThrough({ autoDestroy: false })
        stream.stderr = new PassThrough()
        stream.close = () => {
            ++closed
        }
        process.nextTick(() => {
            stream.emit('data', Buffer.from('output so far'))
            stream.stderr.emit('data', Buffer.from('stderr so far'))
            if (command === 'exit 9') {
                stream.emit('close', 9)
            }
        })
        return stream
    }
    manager.sessions.set('fixture', {
        config,
        connected: true,
        client: { exec: (command, _options, callback) => callback(null, open(command)) },
    })
    manager.sessions.set('openssh-fixture', {
        config,
        connected: true,
        backend: 'openssh',
        transport: { assertCurrent() {}, isAlive: () => true, open },
    })
    patch(t, sessionManager, 'exec', manager.exec.bind(manager))
    const call = await connectTools(t, registerExecTools)
    const args = { alias: 'fixture', command: 'printf synthetic', timeout: 30 }
    for (const [options, suggestTracking] of [
        [{}, true],
        [{ runAs: 'app', loadProfile: true }, true],
        [{ alias: 'openssh-fixture' }, true],
        [{ pty: true }, false],
        [{ stdin: '' }, false],
    ]) {
        const result = await call('ssh_exec', { ...args, ...options })
        assert.equal(result.success, false)
        assert.equal(result.details?.timedOut, true, JSON.stringify(result))
        assert.equal(result.details.failureKind, 'timeout')
        assert.equal(result.details.remoteProcessKnown, false)
        assert.equal(result.details.stdoutHead, 'output so far')
        assert.equal(result.details.stderrHead, 'stderr so far')
        assert.match(result.details.suggestions[0], /确认原命令的远端状态/)
        const tracking = result.details.suggestions.find((suggestion) => suggestion.includes('ssh_operation_start'))
        if (suggestTracking) {
            assert.match(tracking, /尚未启动.*ssh_operation_start/)
        } else {
            assert.equal(tracking, undefined)
        }
        if (options.runAs) {
            assert.equal(result.details.runAs, options.runAs)
            assert.equal(result.details.loadProfile, true)
            assert.ok(result.details.suggestions.some((suggestion) => suggestion.includes('loadProfile=false')))
        }
        assert.equal(result.details.operationId, undefined)
    }
    assert.equal(dispatched, 5)
    assert.equal(closed, 5)
    const result = await call('ssh_exec', { ...args, command: 'exit 9' })
    assert.equal(result.failureKind, 'remote_command')
    assert.equal(result.exitCode, 9)
    assert.equal(result.stdout, 'output so far')
    assert.equal(result.timedOut, undefined)
})

test('S02 read_file timeout reports the stage and closes the owned SFTP channel', async (t) => {
    for (const [scenario, failureStage, options] of [
        ['acquire', 'sftp_acquisition', {}],
        ['stat', 'stat', {}],
        ['read', 'read', {}],
        ['encoding probe', 'read', { offset: 1 }],
        ['line range', 'read', { lineRange: '2-3' }],
    ]) {
        await t.test(scenario, async (t) => {
            const channel = deferred()
            const stats = { size: 8, mode: 0o100600 }
            let statReply
            let ended = 0
            const readOptions = []
            const stream = new PassThrough()
            const sftp = {
                stat(_remotePath, callback) {
                    statReply = callback
                    if (scenario !== 'stat') {
                        callback(null, stats)
                    }
                },
                createReadStream(_remotePath, options) {
                    readOptions.push(options)
                    return stream
                },
                end() {
                    ++ended
                    stream.destroy()
                },
            }
            sftpSession(t, () => (scenario === 'acquire' ? channel.promise : sftp))
            const call = await connectTools(t, registerFileTools)
            const result = await call('ssh_read_file', {
                alias: 'fixture',
                remotePath: '/synthetic',
                timeout: 30,
                ...options,
            })
            if (scenario === 'acquire') {
                assert.equal(statReply, undefined)
                channel.resolve(sftp)
            } else if (scenario === 'stat') {
                assert.equal(typeof statReply, 'function')
                statReply(null, stats)
            }
            await new Promise((resolve) => setImmediate(resolve))
            assert.equal(result.success, false)
            assert.equal(result.failureStage, failureStage)
            assert.equal(result.operationStatus, 'unknown')
            assert.equal(result.retryable, true)
            assert.equal(result.timeout, 30)
            assert.match(result.error, /SFTP operation timed out/)
            assert.ok(ended > 0)
            assert.equal(stream.destroyed, true)
            if (scenario === 'acquire') {
                assert.equal(statReply, undefined)
            }
            assert.deepEqual(
                readOptions,
                scenario === 'read'
                    ? [{ start: 0, end: 7 }]
                    : scenario === 'encoding probe'
                      ? [{ start: 0, end: 1 }]
                      : scenario === 'line range'
                        ? [undefined]
                        : []
            )
        })
    }
})

test('SSH-02: a late SFTP resource cannot OPEN or MKDIR after cancellation', async (t) => {
    const directory = temporary(t)
    const source = path.join(directory, 'source')
    fs.writeFileSync(source, 'source')
    let release
    let opens = 0
    let ended = 0
    const controller = new AbortController()
    patch(
        t,
        sessionManager,
        'getSftp',
        () =>
            new Promise((resolve) => {
                release = resolve
            })
    )
    const pending = uploadFile('fixture', source, '/target', undefined, undefined, undefined, controller.signal)
    controller.abort(new Error('fixture cancelled'))
    release({
        createWriteStream() {
            ++opens
            return new PassThrough()
        },
        end() {
            ++ended
        },
    })
    await assert.rejects(pending, /cancelled/)
    assert.equal(opens, 0)
    assert.equal(ended, 1)
})

test(
    'SSH-03: directory download checks each real destination and permits in-range symlinks',
    { skip: process.platform === 'win32' },
    async (t) => {
        const directory = temporary(t)
        const allowed = path.join(directory, 'allowed')
        const outside = path.join(directory, 'outside')
        const remote = path.join(directory, 'remote')
        fs.mkdirSync(allowed)
        fs.mkdirSync(outside)
        fs.mkdirSync(path.join(remote, 'link', 'empty'), { recursive: true })
        fs.symlinkSync(outside, path.join(allowed, 'link'))
        patch(t, process.env, 'SSH_MCP_FILE_OPS_ALLOW_DIRS', allowed)
        sftpSession(t, sftpFixture())
        const result = await syncFiles('fixture', allowed, remote, 'download')
        assert.equal(result.success, false)
        assert.equal(fs.existsSync(path.join(outside, 'empty')), false)
        fs.unlinkSync(path.join(allowed, 'link'))
        const inside = path.join(allowed, 'inside')
        fs.mkdirSync(inside)
        fs.symlinkSync(inside, path.join(allowed, 'link'))
        const success = await syncFiles('fixture', allowed, remote, 'download')
        assert.equal(success.success, true)
        assert.equal(fs.existsSync(path.join(inside, 'empty')), true)
    }
)

for (const direction of ['upload', 'download']) {
    for (const verify of [undefined, { sha256: false }]) {
        test(`F051: ${direction} skips unrequested hashes with verify=${JSON.stringify(verify)}`, async (t) => {
            const directory = temporary(t)
            const source = path.join(directory, 'source')
            const target = path.join(directory, 'target')
            fs.writeFileSync(source, 'DATA')
            sftpSession(t, sftpFixture())
            patch(t, sessionManager, 'exec', async () => {
                throw new Error('exec is disabled')
            })
            const hashes = []
            const createHash = crypto.createHash
            patch(t, crypto, 'createHash', (algorithm, options) => {
                hashes.push(algorithm)
                return createHash(algorithm, options)
            })
            syncBuiltinESMExports()
            t.after(() => syncBuiltinESMExports())
            const result = content(
                await handlers(registerFileTools).get('ssh_sync')({
                    alias: 'fixture',
                    direction,
                    localPath: direction === 'upload' ? source : target,
                    remotePath: direction === 'upload' ? target : source,
                    verify,
                })
            )
            assert.equal(result.success, true, JSON.stringify(result))
            assert.equal(result.filesTransferred, 1)
            assert.equal(result.bytesTransferred, 4)
            assert.equal(fs.readFileSync(target).toString('utf8'), 'DATA')
            assert.deepEqual(hashes, [])
            assert.equal(result.transportVerification.status, 'completed')
            assert.equal(result.transportVerification.hashAlgorithm, undefined)
            assert.equal(result.transportVerification.local.sha256, undefined)
            assert.equal(result.transportVerification.remote.sha256, undefined)
        })
    }
}

test('SSH-15: completed single-file bytes remain visible when hash verification times out', async (t) => {
    const directory = temporary(t)
    const source = path.join(directory, 'source')
    const target = path.join(directory, 'target')
    fs.writeFileSync(source, 'DATA')
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
    const sftp = sftpFixture()
    let verificationReads = 0
    sftp.createReadStream = () => {
        ++verificationReads
        globalThis.queueMicrotask(() => t.mock.timers.tick(51))
        return new Readable({ read() {} })
    }
    sftpSession(t, sftp)
    const result = await syncFiles('fixture', source, target, 'upload', { operationTimeout: 50 })
    assert.equal(verificationReads, 1)
    assert.equal(fs.readFileSync(target).toString('utf8'), 'DATA')
    assert.equal(result.filesTransferred, 1)
    assert.equal(result.bytesTransferred, 4)
    assert.equal(result.verification.status, 'unknown')
    assert.equal(result.operationStatus, 'completed')
    assert.equal(result.phaseStatus.operation, 'completed')
    assert.equal(result.timedOut, true)
})

test('single-file SFTP times transfer, post-transfer metadata and requested verification separately', async (t) => {
    const root = temporary(t)
    const source = path.join(root, 'source')
    const target = path.join(root, 'target')
    fs.writeFileSync(source, 'DATA')
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
    let transferClosed = false
    let metadataRead = false
    sftpSession(t, () => {
        const sftp = sftpFixture()
        return {
            ...sftp,
            createWriteStream(name, options) {
                const stream = sftp.createWriteStream(name, options)
                stream.once('close', () => {
                    t.mock.timers.tick(17)
                    transferClosed = true
                })
                return stream
            },
            stat(name, callback) {
                if (transferClosed && !metadataRead && path.normalize(name) === target) {
                    metadataRead = true
                    t.mock.timers.tick(23)
                }
                sftp.stat(name, callback)
            },
            createReadStream(name) {
                assert.equal(metadataRead, true)
                t.mock.timers.tick(31)
                return sftp.createReadStream(name)
            },
        }
    })
    const capability = sessionManager.getExternalTransferCapability
    patch(t, sessionManager, 'getExternalTransferCapability', (alias) => {
        t.mock.timers.tick(13)
        return capability(alias)
    })
    const result = content(
        await handlers(registerFileTools).get('ssh_sync')({
            alias: 'fixture',
            localPath: source,
            remotePath: target,
            direction: 'upload',
            verify: { sha256: true },
        })
    )
    assert.equal(result.success, true, JSON.stringify(result))
    assert.equal(result.phaseStatus.operation, 'completed')
    assert.equal(result.phaseStatus.verification, 'matched')
    assert.deepEqual(result.phaseDurations, {
        capabilityPreflight: 13,
        operation: 17,
        postTransferMetadata: 23,
        verification: 31,
        total: 84,
    })
})

test('SSH-02: directory cancellation before a delayed stat cannot issue MKDIR', async (t) => {
    const source = temporary(t)
    let release
    let mkdirs = 0
    const controller = new AbortController()
    const sftp = {
        stat(_name, callback) {
            release = callback
        },
        mkdir(_name, callback) {
            ++mkdirs
            callback(null)
        },
        end() {},
    }
    sftpSession(t, sftp)
    const pending = syncFiles('fixture', source, '/missing', 'upload', { signal: controller.signal })
    for (let i = 0; i < 30 && !release; ++i) {
        await new Promise((resolve) => setImmediate(resolve))
    }
    controller.abort(new Error('fixture cancelled'))
    release(Object.assign(new Error('not found'), { code: 2 }))
    const result = await pending
    assert.equal(result.success, false)
    assert.equal(mkdirs, 0)
})

test('SSH-15: completed download publication is counted before verification', async (t) => {
    const directory = temporary(t)
    const source = path.join(directory, 'source')
    const target = path.join(directory, 'target')
    fs.writeFileSync(source, 'DATA')
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
    const sftp = sftpFixture()
    let reads = 0
    sftp.createReadStream = () => {
        if (++reads === 1) {
            return Readable.from(['DATA'])
        }
        globalThis.queueMicrotask(() => t.mock.timers.tick(51))
        return new Readable({ read() {} })
    }
    sftpSession(t, sftp)
    const result = await syncFiles('fixture', target, source, 'download', { operationTimeout: 50 })
    assert.equal(reads, 2)
    assert.equal(fs.readFileSync(target).toString('utf8'), 'DATA')
    assert.equal(result.filesTransferred, 1)
    assert.equal(result.bytesTransferred, 4)
    assert.equal(result.verification.status, 'unknown')
})

test('SSH-16: public sync probe consumes the request deadline before acquiring SFTP', async (t) => {
    const source = path.join(temporary(t), 'source')
    fs.writeFileSync(source, 'DATA')
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
    let stats = 0
    let ended = 0
    sftpSession(
        t,
        () =>
            new Promise((resolve) =>
                setTimeout(
                    () =>
                        resolve({
                            stat(_name, callback) {
                                ++stats
                                callback(null, { size: 0, mode: 0o040755 })
                            },
                            end() {
                                ++ended
                            },
                        }),
                    30
                )
            )
    )
    const pending = handlers(registerFileTools).get('ssh_sync')({
        alias: 'fixture',
        direction: 'upload',
        localPath: source,
        remotePath: '/target',
        operationTimeout: 5,
    })
    await new Promise((resolve) => setImmediate(resolve))
    t.mock.timers.tick(5)
    const result = content(await pending)
    assert.equal(result.success, false)
    assert.match(result.error, /timeout/)
    t.mock.timers.tick(40)
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(stats, 0)
    assert.equal(ended, 1)
})

test('SSH-08: real sync consumer counts complete rsync streams beyond preview limits in both directions', async (t) => {
    const directory = temporary(t)
    const source = path.join(directory, 'source')
    fs.writeFileSync(source, 'DATA')
    patch(t, sessionManager, 'getRemotePlatform', () => 'posix')
    patch(t, sessionManager, 'getRemotePathStyle', () => 'posix')
    patch(t, sessionManager, 'getExternalTransferCapability', () => ({
        host: 'example.com',
        username: 'fixture',
        port: 22,
        rsyncEligible: true,
        rsyncTarget: { address: '127.0.0.1', hostPublicKey: 'ssh-ed25519 fixture-public-key' },
        decisionReason: 'fixture',
        commandShell: 'posix',
    }))
    patch(t, sessionManager, 'exec', async () => ({ success: true, exitCode: 0, stdout: '/usr/bin/rsync', stderr: '' }))
    patch(t, sessionManager, 'getSftp', async () => sftpFixture())
    let direction
    const spawn = childProcess.spawn
    patch(t, childProcess, 'spawn', (command, args, options) => {
        if (command === 'powershell.exe') {
            return spawn(command, args, options)
        }
        const child = new EventEmitter()
        child.stdin = new PassThrough()
        child.stdout = new PassThrough()
        child.stderr = new PassThrough()
        child.kill = () => true
        setImmediate(() => {
            child.emit('spawn')
            if (command === 'rsync') {
                const output = Buffer.from(
                    Array.from(
                        { length: 12000 },
                        (_, i) => `${direction}f+++++++++ file-${i.toString().padStart(8, '0')}\n`
                    ).join('') + '*deleting old-file\nNumber of regular files transferred: 12,000\n'
                )
                for (let offset = 0; offset < output.length; offset += 37) {
                    child.stdout.write(output.subarray(offset, offset + 37))
                }
            }
            child.emit('close', 0)
        })
        return child
    })
    syncBuiltinESMExports()
    t.after(() => syncBuiltinESMExports())
    for (direction of ['<', '>']) {
        const result = await syncFiles('rsync-fixture', source, source, direction === '<' ? 'upload' : 'download', {
            dryRun: true,
        })
        assert.equal(result.method, 'rsync')
        assert.equal(result.stats.added, 12000)
        assert.equal(result.stats.updated, 0)
        assert.equal(result.stats.deleted, 1)
        assert.equal(result.filesTransferred, 12000)
        assert.equal(result.outputTruncated, true)
        assert.equal(result.output.length, 200000)
    }
})

test('WRSYNC-008: Cygwin download derives receiver ownership before dispatch', async (t) => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' })
    t.after(() => Object.defineProperty(process, 'platform', platform))
    for (const scenario of [
        { name: 'current UID', stdout: '197608\n', uid: '197608' },
        { name: 'real zero UID', stdout: '0\r\n', uid: '0' },
        { name: 'multiple records', stdout: '197608\n197609\n' },
        { name: 'extra empty record', stdout: '197608\n\n' },
        { name: 'nondecimal UID', stdout: '197608x\n' },
        { name: 'negative UID', stdout: '-1\n' },
        { name: 'illegal UID', stdout: '4294967295\n' },
        { name: 'overflow UID', stdout: '4294967296\n' },
        { name: 'truncated stdout', stdout: '1'.repeat(200001) },
        { name: 'failed query', stdout: '197608\n', status: 1 },
        { name: 'unverified owner', identity: 'usable\nwrong-owner\n' },
        { name: 'preflight deadline', timeout: true },
        { name: 'cancelled query', cancel: true },
        { name: 'default ownership', preserveOwnerGroup: undefined, unchanged: true },
        { name: 'explicit source ownership', preserveOwnerGroup: true, unchanged: true },
        { name: 'other runtime', profile: 'msys2', unchanged: true },
        { name: 'upload', direction: 'upload', unchanged: true },
    ]) {
        await t.test(scenario.name, async (t) => {
            const root = temporary(t)
            const source = path.join(root, 'source')
            const target = path.join(root, 'target')
            const executable = path.join(root, 'runtime 例', 'rsync.exe')
            fs.writeFileSync(source, 'source content')
            fs.writeFileSync(target, 'target content')
            const controller = new AbortController()
            let queries = 0
            let dispatched = 0
            let transfers = 0
            let probe
            let unused
            let childEnv
            const alias = 'receiver-owner-fixture'
            sftpSession(t, sftpFixture())
            patch(t, sessionManager, 'exec', async () => ({ success: true, exitCode: 0, stdout: 'rsync', stderr: '' }))
            patch(t, sessionManager, 'getExternalTransferCapability', () => ({
                host: 'example.com',
                username: 'fixture',
                port: 22,
                rsyncEligible: true,
                rsyncTarget: { address: '127.0.0.1', hostPublicKey: 'ssh-ed25519 fixture-public-key' },
                decisionReason: 'fixture',
                commandShell: 'posix',
                rsyncProfile: scenario.profile ?? 'cygwin',
                agent: 'none',
            }))
            if (scenario.timeout) {
                t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
            }
            let running
            patch(t, childProcess, 'spawnSync', (command) => {
                assert.equal(command, 'taskkill.exe')
                running.kill()
                return { status: 0 }
            })
            patch(t, childProcess, 'spawn', (program, argv, options) => {
                let command = program
                let args = argv
                let marker
                if (program === 'powershell.exe' && argv[2] === '-Command') {
                    const encoded = /FromBase64String\('([^']+)'\)/.exec(argv[3])[1]
                    const script = Buffer.from(encoded, 'base64').toString('utf16le')
                    assert.ok(script.includes('CreateJobObjectW(IntPtr.Zero, null)'))
                    assert.ok(script.includes('limits.BasicLimitInformation.LimitFlags = 0x2000'))
                    assert.ok(script.includes('AssignProcessToJobObject(job, GetCurrentProcess())'))
                    assert.ok(script.includes('BaseStream.CopyToAsync([Console]::OpenStandardOutput())'))
                    command = /^\$startInfo.FileName = '((?:[^']|'')*)'$/m.exec(script)[1].replaceAll("''", "'")
                    args = argv.slice(4)
                    marker = /mcp-rsync-[a-f0-9]+/.exec(script)[0]
                    assert.equal(
                        Object.keys(options.env).some((name) => name.toLowerCase() === 'psmodulepath'),
                        false
                    )
                }
                const child = new EventEmitter()
                running = child
                child.stdin = new PassThrough()
                child.stdout = new PassThrough()
                child.stderr = new PassThrough()
                child.exitCode = null
                child.kill = () => {
                    child.exitCode = 1
                    child.stdout.end()
                    child.stderr.end()
                    child.emit('exit', 1)
                    child.emit('close', 1)
                    return true
                }
                setImmediate(() => {
                    child.emit('spawn')
                    let status = 0
                    if (marker) {
                        for (const byte of Buffer.from(`\x1e${marker}:started\x1f`)) {
                            child.stderr.write(Buffer.from([byte]))
                        }
                    }
                    if (command === 'where' || command === 'which') {
                        child.stdout.write(`${executable}\r\n${path.join(root, 'unused-rsync.exe')}\r\n`)
                    } else if (command === 'powershell.exe') {
                        const script = Buffer.from(args.at(-1), 'base64').toString('utf16le')
                        if (script.includes("WriteLine('owned')")) {
                            assert.ok(script.includes('$acl.SetOwner($identity)'))
                            assert.ok(script.includes('$owner -cne $identity.Value'))
                            probe = /^\$path = '((?:[^']|'')*)'$/m.exec(script)[1].replaceAll("''", "'")
                            unused = path.join(path.dirname(probe), 'receiver-owner-unused')
                            assert.ok(script.includes("Get-Command -ErrorAction Stop -Name 'rsync.exe'"))
                            assert.ok(script.includes('[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)'))
                            child.stdout.write(scenario.identity ?? `usable\r\nowned\r\n${executable}\r\n`)
                        } else {
                            child.stdout.write(script.includes("Write('verified')") ? 'verified' : 'usable')
                        }
                    } else if (command === executable && args.includes('--out-format=%U')) {
                        ++queries
                        childEnv = options.env
                        assert.deepEqual(args.slice(0, -2), [
                            '--dry-run',
                            '--numeric-ids',
                            '--owner',
                            '--out-format=%U',
                            '--',
                        ])
                        assert.deepEqual(args.slice(-2), [
                            convertRsyncPath(probe, 'cygwin'),
                            convertRsyncPath(unused, 'cygwin'),
                        ])
                        assert.equal(fs.statSync(probe).isFile(), true)
                        assert.equal(fs.statSync(probe).size, 0)
                        assert.equal(fs.existsSync(unused), false)
                        assert.equal(unused.endsWith('/'), false)
                        assert.equal(options.stdio[0], 'pipe')
                        assert.equal(child.stdin.writableEnded, true)
                        child.stdout.write(scenario.stdout ?? '197608\n')
                        if (scenario.timeout) {
                            t.mock.timers.tick(51)
                            return
                        }
                        if (scenario.cancel) {
                            controller.abort(new Error('fixture cancellation'))
                            return
                        }
                        status = scenario.status ?? 0
                    } else if (command === executable || command === 'rsync') {
                        ++transfers
                        if (scenario.unchanged) {
                            assert.equal(command, 'rsync')
                            assert.equal(
                                args.some((arg) => arg.startsWith('--chown=')),
                                false
                            )
                            assert.equal(args.includes('--super'), false)
                        } else {
                            assert.equal(command, executable)
                            assert.deepEqual(options.env, childEnv)
                            assert.equal(options.env.SSH_AUTH_SOCK, undefined)
                            assert.ok(args.includes(`--chown=${scenario.uid}`))
                            assert.ok(args.includes('--super'))
                            assert.equal(args.at(args.indexOf(`--chown=${scenario.uid}`) + 1), '--no-group')
                            assert.ok(args.includes('--dry-run'))
                        }
                    } else {
                        assert.equal(command, 'ssh')
                    }
                    child.exitCode = status
                    child.stdout.end()
                    child.stderr.end()
                    child.emit('exit', status)
                    child.emit('close', status)
                })
                return child
            })
            syncBuiltinESMExports()
            t.after(() => {
                syncBuiltinESMExports()
                clearRsyncCache(alias)
            })
            const pending = syncFiles(alias, target, source, scenario.direction ?? 'download', {
                dryRun: true,
                preserveOwnerGroup: Object.hasOwn(scenario, 'preserveOwnerGroup') ? scenario.preserveOwnerGroup : false,
                signal: controller.signal,
                preflightTimeout: scenario.timeout ? 50 : 5000,
                operationTimeout: 10000,
                onDispatch: () => ++dispatched,
            })
            if (scenario.cancel) {
                await assert.rejects(pending, /cancel/i)
            } else {
                const result = await pending
                assert.equal(result.success, true, JSON.stringify(result))
                if (scenario.uid || scenario.unchanged) {
                    assert.equal(result.selectedTransport, 'rsync')
                    assert.equal(transfers, 1)
                    assert.equal(dispatched, 1)
                } else {
                    assert.equal(result.transport, 'sftp')
                    assert.equal(result.method, 'sftp')
                    assert.equal(
                        result.fallbackReason,
                        scenario.timeout ? 'rsync_receiver_identity_timeout' : 'rsync_receiver_identity_unavailable'
                    )
                    assert.match(result.output, /Rsync receiver identity preparation failed/)
                    if (scenario.timeout) {
                        assert.equal(result.phaseStatus.capabilityPreflight, 'failed')
                    }
                }
            }
            if (!scenario.uid && !scenario.unchanged) {
                assert.equal(transfers, 0)
                assert.equal(dispatched, 0)
            }
            assert.equal(queries, scenario.unchanged || scenario.identity ? 0 : 1)
            if (probe) {
                assert.equal(fs.existsSync(probe), false)
                assert.equal(fs.existsSync(unused), false)
                assert.equal(fs.existsSync(path.dirname(probe)), false)
            }
            assert.equal(fs.readFileSync(source, 'utf8'), 'source content')
            assert.equal(fs.readFileSync(target, 'utf8'), 'target content')
        })
    }
})

test('WRSYNC-009: Windows Job startup and inherited output keep the actual dispatch and exit state', async (t) => {
    const { getWindowsPowerShellEnv } = await import('../dist/windows-acl.js')
    assert.deepEqual(
        getWindowsPowerShellEnv({
            PATH: 'fixture-path',
            pSmOdUlEpAtH: 'fixture-modules',
            SSH_AUTH_SOCK: 'fixture.sock',
        }),
        { PATH: 'fixture-path', SSH_AUTH_SOCK: 'fixture.sock' }
    )
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' })
    t.after(() => Object.defineProperty(process, 'platform', platform))
    for (const scenario of [
        { name: 'normal success', exit: 0 },
        { name: 'normal failure', exit: 17 },
        { name: 'initialization failure', preparationFailed: true },
        { name: 'cancel before startup acknowledgement', unconfirmed: true, cancel: true },
        { name: 'copy failure after child success', exit: 0, copyFailed: true },
        { name: 'success then inherited output cancellation', exit: 0, hold: true, cancel: true },
        { name: 'success then inherited output deadline', exit: 0, hold: true },
        { name: 'success then inherited output session change', exit: 0, hold: true, sessionChanged: true },
        { name: 'failure then inherited output cancellation', exit: 17, hold: true, cancel: true },
        { name: 'failure then inherited output deadline', exit: 17, hold: true },
        { name: 'running process cancellation', hold: true, cancel: true },
        { name: 'running process deadline', hold: true },
    ]) {
        await t.test(scenario.name, async (t) => {
            const root = temporary(t)
            const source = path.join(root, 'source')
            fs.writeFileSync(source, 'source content')
            const controller = new AbortController()
            let dispatched = 0
            let owned
            let stopped = 0
            sftpSession(t, sftpFixture())
            patch(t, sessionManager, 'exec', async () => ({ success: true, exitCode: 0, stdout: 'rsync', stderr: '' }))
            patch(t, sessionManager, 'getExternalTransferCapability', () => ({
                host: 'example.com',
                username: 'fixture',
                port: 22,
                rsyncEligible: true,
                rsyncTarget: { address: '127.0.0.1', hostPublicKey: 'ssh-ed25519 fixture-public-key' },
                decisionReason: 'fixture',
                commandShell: 'posix',
                rsyncProfile: 'msys2',
            }))
            t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
            patch(t, childProcess, 'spawnSync', (command, args) => {
                assert.equal(command, 'taskkill.exe')
                assert.deepEqual(args, ['/PID', '424242', '/T', '/F'])
                ++stopped
                owned.kill()
                return { status: 0 }
            })
            patch(t, childProcess, 'spawn', (command, args, options) => {
                const child = new EventEmitter()
                child.stdin = new PassThrough()
                child.stdout = new PassThrough()
                child.stderr = new PassThrough()
                child.exitCode = null
                child.kill = () => {
                    child.exitCode = 1
                    child.stdout.end()
                    child.stderr.end()
                    child.emit('exit', 1)
                    child.emit('close', 1)
                    return true
                }
                setImmediate(() => {
                    child.emit('spawn')
                    if (command === 'powershell.exe' && args[2] === '-Command') {
                        owned = child
                        child.pid = 424242
                        assert.equal(dispatched, 0)
                        const script = Buffer.from(/FromBase64String\('([^']+)'\)/.exec(args[3])[1], 'base64').toString(
                            'utf16le'
                        )
                        const marker = /mcp-rsync-[a-f0-9]+/.exec(script)[0]
                        assert.ok(script.indexOf('[McpRsyncJob]::Create()') < script.indexOf('$process.Start()'))
                        assert.ok(
                            script.indexOf('$exitCode = $process.ExitCode') <
                                script.indexOf('$copy.GetAwaiter().GetResult()')
                        )
                        assert.ok(script.includes('$null = $copy.GetAwaiter().GetResult()'))
                        assert.equal(options.stdio[0], 'pipe')
                        const diagnostic = 'stderr fixture 例'
                        const control = scenario.preparationFailed ? 'failed' : 'started'
                        const initial = diagnostic + (scenario.unconfirmed ? '' : `\x1e${marker}:${control}\x1f`)
                        for (const byte of Buffer.from(initial)) {
                            child.stderr.write(Buffer.from([byte]))
                        }
                        if (scenario.preparationFailed) {
                            child.kill()
                            return
                        }
                        if (scenario.exit !== undefined) {
                            for (const byte of Buffer.from(`\x1e${marker}:exit:${scenario.exit}\x1f`)) {
                                child.stderr.write(Buffer.from([byte]))
                            }
                        }
                        if (scenario.hold || scenario.unconfirmed) {
                            if (scenario.sessionChanged) {
                                controller.abort(new SessionChangedError('job-fixture'))
                            } else if (scenario.cancel) {
                                controller.abort(new Error('fixture cancellation'))
                            } else {
                                t.mock.timers.tick(10001)
                            }
                            return
                        }
                        const status = scenario.copyFailed ? 1 : scenario.exit
                        child.exitCode = status
                        child.stdout.end()
                        child.stderr.end()
                        child.emit('exit', status)
                        child.emit('close', status)
                    } else {
                        assert.ok(['where', 'which', 'ssh', 'powershell.exe'].includes(command))
                        if (command === 'powershell.exe') {
                            child.stdout.write('verified')
                        }
                        child.exitCode = 0
                        child.stdout.end()
                        child.stderr.end()
                        child.emit('exit', 0)
                        child.emit('close', 0)
                    }
                })
                return child
            })
            syncBuiltinESMExports()
            t.after(() => {
                syncBuiltinESMExports()
                clearRsyncCache('job-fixture')
            })
            const result = await syncFiles('job-fixture', source, path.join(root, 'target'), 'upload', {
                signal: controller.signal,
                operationTimeout: 10000,
                onDispatch: () => ++dispatched,
            })
            assert.equal(result.transport, 'rsync')
            assert.equal(dispatched, scenario.preparationFailed ? 0 : 1)
            assert.equal(stopped, scenario.hold || scenario.unconfirmed ? 1 : 0)
            if (scenario.preparationFailed) {
                assert.equal(result.success, false)
                assert.equal(result.failureStage, 'rsync_spawn')
                assert.equal(result.operationStatus, 'failed')
            } else if (scenario.exit === 0 && !scenario.copyFailed) {
                assert.equal(result.success, true, JSON.stringify(result))
                assert.equal(result.operationStatus, 'completed')
            } else {
                assert.equal(result.success, false, JSON.stringify(result))
                assert.equal(result.operationStatus, 'unknown')
                assert.equal(result.retryable, !scenario.cancel)
                if (!scenario.cancel) {
                    assert.ok(result.output.includes('stderr fixture 例'))
                }
            }
            assert.equal(result.output.includes('mcp-rsync-'), false)
            assert.equal(fs.readFileSync(source, 'utf8'), 'source content')
        })
    }
})

test('I009/I051/N234/N251/N255 rsync separates progress and verification from the transfer outcome', async (t) => {
    const root = temporary(t)
    const source = path.join(root, 'source')
    fs.writeFileSync(source, 'owned')
    patch(t, sessionManager, 'getRemotePlatform', () => 'posix')
    patch(t, sessionManager, 'getRemotePathStyle', () => 'posix')
    patch(t, sessionManager, 'getExternalTransferCapability', () => ({
        host: 'example.com',
        username: 'fixture',
        port: 22,
        rsyncEligible: true,
        rsyncTarget: { address: '127.0.0.1', hostPublicKey: 'ssh-ed25519 fixture-public-key' },
        decisionReason: 'owned',
        commandShell: 'posix',
    }))
    patch(t, sessionManager, 'exec', async () => ({ success: true, exitCode: 0, stdout: '/usr/bin/rsync', stderr: '' }))
    let hashStream
    let remoteHashStarted
    const hashing = new Promise((resolve) => {
        remoteHashStarted = resolve
    })
    patch(t, sessionManager, 'getSftp', async () => ({
        ...sftpFixture(),
        createReadStream(name) {
            assert.equal(name, source)
            hashStream = new Readable({ read() {} })
            remoteHashStarted()
            return hashStream
        },
    }))
    let rsyncCalls = 0
    const spawn = childProcess.spawn
    patch(t, childProcess, 'spawn', (command, args, options) => {
        if (command === 'powershell.exe') {
            return spawn(command, args, options)
        }
        const child = new EventEmitter()
        child.stdin = new PassThrough()
        child.stdout = new PassThrough()
        child.stderr = new PassThrough()
        child.kill = () => true
        setImmediate(() => {
            child.emit('spawn')
            if (command === 'rsync') {
                ++rsyncCalls
                assert.ok(args.includes('-avz'))
                assert.ok(args.includes('--progress'))
                assert.equal(args.includes('--no-owner'), rsyncCalls === 2)
                assert.equal(args.includes('--no-group'), rsyncCalls === 2)
                if (rsyncCalls === 1 && !fs.existsSync(path.dirname(args.at(-1)))) {
                    child.stderr.write('Local parent does not exist')
                    child.emit('close', 11)
                    return
                }
                const output =
                    (rsyncCalls === 2 ? '\r1,024 50% 1.00kB/s 0:00:01'.repeat(9_000) : '') +
                    '\r1,024 50% 1.00kB/s 0:00:01\r2,048 100% 1.00kB/s 0:00:00\r' +
                    `${rsyncCalls === 1 ? '>' : '<'}f+++++++++ owned\nNumber of regular files transferred: 1\n`
                for (let offset = 0; offset < output.length; offset += 7) {
                    child.stdout.write(output.slice(offset, offset + 7))
                }
            }
            child.emit('close', 0)
        })
        return child
    })
    syncBuiltinESMExports()
    t.after(() => syncBuiltinESMExports())
    const progress = []
    const target = path.join(root, 'new', 'nested', 'target')
    const result = await syncFiles('owned-rsync', target, source, 'download', {
        onProgress: (item) => progress.push(item),
    })
    assert.equal(result.success, true, JSON.stringify(result))
    assert.equal(fs.existsSync(path.dirname(target)), true)
    assert.equal(result.filesTransferred, 1)
    assert.equal(result.stats.added, 1)
    assert.deepEqual(
        progress.map((item) => [item.transferred, item.percent]),
        [
            [1024, 50],
            [2048, 100],
        ]
    )
    assert.equal(result.lastProgress.transferred, 2048)
    const call = await connectTools(t, registerFileTools)
    const tree = path.join(root, 'tree')
    fs.mkdirSync(tree)
    fs.copyFileSync(source, path.join(tree, 'owned'))
    const noOwnership = await call('ssh_sync', {
        alias: 'owned-rsync',
        localPath: tree,
        remotePath: target,
        direction: 'upload',
        preserveOwnerGroup: false,
    })
    assert.equal(noOwnership.success, true, JSON.stringify(noOwnership))
    assert.equal(noOwnership.lastProgress.percent, 100)
    assert.equal(noOwnership.filesTransferred, 1)
    assert.equal(noOwnership.commandSummary.preserveOwnerGroup, false)
    assert.equal(noOwnership.output, '<f+++++++++ owned\nNumber of regular files transferred: 1\n')
    assert.equal(noOwnership.outputTruncated, undefined)
    fs.writeFileSync(path.join(root, 'blocked'), 'preserved')
    const failed = await syncFiles('owned-rsync', path.join(root, 'blocked', 'target'), source, 'download', {
        onProgress() {},
    })
    assert.equal(failed.success, false)
    assert.equal(failed.operationStatus, 'failed')
    assert.equal(failed.failureStage, 'local_prepare')
    assert.equal(rsyncCalls, 2)
    assert.equal(fs.readFileSync(path.join(root, 'blocked')).toString('utf8'), 'preserved')

    const controller = new AbortController()
    const sync = handlers(registerFileTools).get('ssh_sync')
    const pending = sync(
        {
            alias: 'owned-rsync',
            localPath: source,
            remotePath: source,
            direction: 'upload',
            verify: { sha256: true },
            operationTimeout: 6000,
        },
        { signal: controller.signal }
    )
    let timer
    const stage = await Promise.race([
        hashing.then(() => 'hashing'),
        pending.then(() => 'completed'),
        new Promise((resolve) => {
            timer = setTimeout(() => resolve('timeout'), 5000)
        }),
    ]).finally(() => clearTimeout(timer))
    controller.abort(new Error('cancel verification only'))
    assert.equal(stage, 'hashing', 'sync must enter verification before cancellation')
    const cancelled = content(await pending)
    assert.equal(cancelled.transferSuccess, true)
    assert.equal(cancelled.phaseStatus.operation, 'completed')
    assert.equal(cancelled.phaseStatus.verification, 'error')
    assert.equal(cancelled.verification.failureStage, 'verification_cancelled')
    assert.equal(cancelled.verification.timedOut, undefined)
    assert.equal(hashStream.destroyed, true)
})

test('SSH-11: public config selection skips overridden ProxyJump validation', async (t) => {
    const directory = temporary(t)
    const configPath = path.join(directory, 'config')
    patch(t, process.env, 'SSH_MCP_ALLOWED_KEY_DIRS', directory)
    patch(t, process.env, 'SSH_MCP_TEMPLATES', '')
    fs.writeFileSync(
        configPath,
        'Host fixture\n  HostName example.com\n  User fixture\n  ProxyJump missing-user.example.com\n'
    )
    let selected
    patch(t, sessionManager, 'listSessionDetails', () => [])
    patch(t, sessionManager, 'connect', async (config) => {
        selected = config
        return 'fixture'
    })
    patch(t, sessionManager, 'getSessionConnectionInfo', () => ({
        alias: 'fixture',
        identity: 'fixture@example.com:22',
        backend: 'ssh2',
        host: 'example.com',
        port: 22,
    }))
    const connect = handlers(registerConnectionTools).get('ssh_connect')
    const explicit = content(
        await connect({ configHost: 'fixture', configPath, jumpHost: { host: 'jump.example.com', user: 'fixture' } })
    )
    assert.equal(explicit.success, true)
    assert.equal(selected.jumpHost.host, 'jump.example.com')
    fs.writeFileSync(configPath, 'Host fixture\n  HostName example.com\n  User fixture\n  ProxyJump none\n')
    assert.equal(content(await connect({ configHost: 'fixture', configPath })).success, true)
    assert.equal(selected.jumpHost, undefined)
})

test('SSH-02: directory timeout prevents a late acquired resource from making directories', async (t) => {
    const directory = temporary(t)
    const source = path.join(directory, 'source')
    fs.mkdirSync(source)
    let release
    let mkdirs = 0
    let ended = 0
    sftpSession(
        t,
        () =>
            new Promise((resolve) => {
                release = resolve
            })
    )
    const result = await syncFiles('fixture', source, '/target', 'upload', { operationTimeout: 20 })
    assert.equal(result.operationStatus, 'unknown')
    release({
        stat(_name, callback) {
            callback(Object.assign(new Error('missing'), { code: 2 }))
        },
        mkdir(_name, callback) {
            ++mkdirs
            callback(null)
        },
        end() {
            ++ended
        },
    })
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(mkdirs, 0)
    assert.equal(ended, 1)
})

test('SSH-16: SFTP acquisition and stat share one metadata deadline', async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
    let release
    let stats = 0
    let ended = 0
    patch(
        t,
        sessionManager,
        'getSftp',
        () =>
            new Promise((resolve) => {
                release = resolve
            })
    )
    const pending = getFileInfo('fixture', '/file', 100)
    const rejected = assert.rejects(pending, /timed out/)
    t.mock.timers.tick(60)
    release({
        stat() {
            ++stats
        },
        end() {
            ++ended
        },
    })
    for (let i = 0; i < 8; ++i) {
        await Promise.resolve()
    }
    assert.equal(stats, 1)
    t.mock.timers.tick(41)
    await rejected
    assert.ok(ended >= 1)
})

test('SSH-17: parser rejection closes the channel while keeping raw bytes readable', async (t) => {
    const stream = new PassThrough()
    stream.close = () => stream.emit('close')
    const manager = new PtyManager()
    const id = await manager.start(
        {
            async execPty() {
                return stream
            },
        },
        'fixture',
        'output'
    )
    t.after(() => manager.close(id))
    manager.sessions.get(id).terminal.write = () => {
        throw new Error('fixture parser rejection')
    }
    stream.emit('data', Buffer.from('READABLE RAW'))
    const result = await manager.read(id, { mode: 'raw' })
    assert.equal(result.active, false)
    assert.equal(result.data, 'READABLE RAW')
    assert.equal(result.parserError, 'fixture parser rejection')
    assert.equal(stream.destroyed, true)
    assert.equal(manager.sessions.get(id).parseWaiters.size, 0)
})

test('SSH-R8-03: public SFTP single-file verification hashes each endpoint once', async (t) => {
    sftpSession(t, sftpFixture())
    for (const direction of ['upload', 'download']) {
        const root = temporary(t)
        const source = path.join(root, 'source')
        const target = path.join(root, 'target')
        fs.writeFileSync(source, 'bounded content')
        const hashes = []
        const createHash = crypto.createHash
        const original = crypto.createHash
        crypto.createHash = (algorithm, options) => {
            hashes.push(algorithm)
            return createHash(algorithm, options)
        }
        syncBuiltinESMExports()
        try {
            const result = content(
                await handlers(registerFileTools).get('ssh_sync')({
                    alias: 'fixture',
                    direction,
                    localPath: direction === 'upload' ? source : target,
                    remotePath: direction === 'upload' ? target : source,
                    verify: { sha256: true, maxFileBytes: 1024, maxTotalBytes: 1024 },
                })
            )
            assert.equal(result.success, true, JSON.stringify(result))
            assert.deepEqual(hashes, ['sha256', 'sha256'])
            assert.equal(result.verification.checks.sha256, true)
            assert.equal(result.transportVerification.hashMatch, true)
            assert.equal(result.transportVerification.local.sha256, result.verification.local.sha256)
            assert.equal(result.transportVerification.remote.sha256, result.verification.remote.sha256)
        } finally {
            crypto.createHash = original
            syncBuiltinESMExports()
        }
    }
})

test('F425: count-only directory verification leaves unrequested checks null', async (t) => {
    const root = temporary(t)
    const source = path.join(root, 'source')
    const target = path.join(root, 'target')
    fs.mkdirSync(source)
    fs.mkdirSync(target)
    fs.writeFileSync(path.join(source, 'data'), 'content')
    sftpSession(t, () => sftpFixture())
    const result = content(
        await handlers(registerFileTools).get('ssh_sync')({
            alias: 'fixture',
            localPath: source,
            remotePath: target,
            direction: 'upload',
            verify: { count: true },
        })
    )
    assert.equal(result.success, true, JSON.stringify(result))
    assert.equal(result.verification.checks.count, true)
    for (const name of ['sha256', 'owner', 'mode', 'deletions', 'staleFiles']) {
        assert.equal(result.verification.checks[name], null, name)
    }
    assert.deepEqual(result.failedChecks, [])
})

test('F336/F405/F398: public schemas and mkdir report actual SFTP identity and metadata', async (t) => {
    const root = temporary(t)
    sftpSession(t, sftpFixture())
    patch(t, sessionManager, 'listSessionDetails', () => [{ alias: 'fixture', username: 'login', runAs: 'app' }])
    const entries = new Map()
    for (const register of [registerFileTools, registerExecTools]) {
        register({
            registerTool(name, definition, handler) {
                entries.set(name, { definition, handler })
            },
        })
    }
    const result = content(
        await entries.get('ssh_mkdir').handler({ alias: 'fixture', remotePath: path.join(root, 'new') })
    )
    const actual = fs.statSync(path.join(root, 'new'))
    assert.equal(result.success, true)
    assert.equal(result.loginUser, 'login')
    assert.equal(result.runAs, 'app')
    assert.equal(result.creationIdentity, 'sftp_login')
    assert.equal(result.owner, actual.uid)
    assert.equal(result.group, actual.gid)
    assert.equal(result.mode, actual.mode & 0o7777)
    const scriptSchema = entries.get('ssh_exec_script').definition.inputSchema
    assert.equal(scriptSchema.safeParse({ alias: 'fixture', script: '', timeout: 3600000 }).success, true)
    assert.equal(scriptSchema.safeParse({ alias: 'fixture', script: '', timeout: 3600001 }).success, false)
    const syncSchema = entries.get('ssh_sync').definition.inputSchema
    const args = { alias: 'fixture', localPath: root, remotePath: root, direction: 'upload' }
    for (const value of [0, -1, 0.5]) {
        assert.equal(syncSchema.safeParse({ ...args, bandwidthLimitKiBps: value }).success, false)
    }
    assert.equal(syncSchema.safeParse({ ...args, bandwidthLimitKiBps: 8 }).success, true)
})

test('MKDIR-METADATA: SDK results preserve acknowledged creation across later SFTP failures', async (t) => {
    const { SFTP, STATUS_CODE } = sftpProtocol
    for (const condition of [
        'normal',
        'acquire-timeout',
        'acquire-denied',
        'stat-timeout',
        'stat-denied',
        'mkdir-denied',
        'mkdir-timeout',
        'mkdir-channel-close',
    ]) {
        await t.test(condition, async (t) => {
            const remotePath = path.join(temporary(t), 'created')
            const trace = []
            const wrappers = []
            let acquisitions = 0
            let mkdirRequests = 0
            let statRequests = 0
            let releaseLate
            t.after(() => {
                releaseLate?.()
                for (const wrapper of wrappers) {
                    wrapper.end()
                }
            })
            async function acquireSftp() {
                const pair = {}
                const id = wrappers.length
                for (const side of ['client', 'server']) {
                    const peer = side === 'client' ? 'server' : 'client'
                    pair[side] = new SFTP(
                        {
                            _protocol: {
                                exitStatus(channel, code) {
                                    trace.push({ event: 'exit-status', wrapper: id, side, channel, code })
                                },
                                channelEOF(channel) {
                                    trace.push({ event: 'eof', wrapper: id, side, channel })
                                },
                                channelData(_channel, bytes) {
                                    const packet = Buffer.from(bytes)
                                    trace.push({
                                        event: 'packet',
                                        wrapper: id,
                                        side,
                                        type: packet[4],
                                        ...(packet[4] === 101 ? { status: packet.readUInt32BE(9) } : {}),
                                        hex: packet.toString('hex'),
                                    })
                                    process.nextTick(() => pair[peer].push(packet))
                                },
                                channelClose() {
                                    trace.push({ event: 'close', wrapper: id, side })
                                    process.nextTick(() => {
                                        for (const endpoint of Object.values(pair)) {
                                            endpoint.outgoing.state = 'closed'
                                            endpoint.push(null)
                                        }
                                    })
                                },
                            },
                        },
                        {
                            type: 'session',
                            incoming: { id: 0, state: 'open' },
                            outgoing: { id: 0, state: 'open', window: 1 << 20, packetSize: 32768 },
                        },
                        { server: side === 'server' }
                    )
                }
                wrappers.push(pair.client)
                pair.server.on('MKDIR', (request, name) => {
                    ++mkdirRequests
                    assert.equal(name, remotePath)
                    if (condition === 'mkdir-denied') {
                        pair.server.status(request, STATUS_CODE.PERMISSION_DENIED, 'Directory creation denied')
                        return
                    }
                    fs.mkdirSync(name, { mode: 0o751 })
                    if (condition === 'mkdir-channel-close') {
                        pair.server.end()
                    } else if (condition !== 'mkdir-timeout') {
                        pair.server.status(request, STATUS_CODE.OK)
                    }
                })
                pair.server.on('STAT', (request, name) => {
                    ++statRequests
                    assert.equal(name, remotePath)
                    if (condition === 'stat-denied') {
                        pair.server.status(request, STATUS_CODE.PERMISSION_DENIED, 'Directory metadata denied')
                    } else if (condition !== 'stat-timeout') {
                        pair.server.attrs(request, fs.statSync(name))
                    }
                })
                await new Promise((resolve, reject) => {
                    pair.client.once('ready', resolve)
                    pair.client.once('error', reject)
                    pair.server.once('error', reject)
                    pair.client._init()
                })
                return pair.client
            }
            sftpSession(t, async () => {
                ++acquisitions
                trace.push({ event: 'acquire', number: acquisitions })
                if (acquisitions === 2 && condition === 'acquire-denied') {
                    throw Object.assign(new Error('Metadata SFTP acquisition denied'), {
                        details: { stage: 'sftp_acquisition' },
                    })
                }
                const sftp = await acquireSftp()
                if (acquisitions === 2 && condition === 'acquire-timeout') {
                    return new Promise((resolve) => {
                        releaseLate = () => resolve(sftp)
                    })
                }
                return sftp
            })
            patch(t, sessionManager, 'listSessionDetails', () => [
                { alias: 'fixture', username: 'login', runAs: 'app' },
            ])
            const server = new McpServer({ name: 'ssh-mkdir-metadata-fixture', version: '1.0.0' })
            registerFileTools(server)
            const client = new Client({ name: 'ssh-mkdir-metadata-client', version: '1.0.0' })
            t.after(async () => {
                await client.close()
                await server.close()
            })
            const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
            await server.connect(serverTransport)
            await client.connect(clientTransport)
            assert.ok((await client.listTools()).tools.some((tool) => tool.name === 'ssh_mkdir'))
            const input = {
                name: 'ssh_mkdir',
                arguments: { alias: 'fixture', remotePath, recursive: false, timeout: 100 },
            }
            const response = await client.callTool(input)
            releaseLate?.()
            await new Promise((resolve) => setImmediate(resolve))
            const result = content(response)
            t.diagnostic(
                JSON.stringify({ condition, input, response, trace, acquisitions, mkdirRequests, statRequests })
            )
            assert.equal(mkdirRequests, 1)
            assert.ok(wrappers.every((wrapper) => wrapper instanceof SFTP && wrapper.outgoing.state === 'closed'))
            assert.ok(wrappers.every((wrapper) => Object.keys(wrapper._requests).length === 0))
            assert.equal(fs.existsSync(remotePath), condition !== 'mkdir-denied')
            if (condition.startsWith('mkdir-')) {
                assert.equal(response.isError, true)
                assert.equal(result.success, false)
                assert.equal(acquisitions, 1)
                assert.equal(statRequests, 0)
                assert.equal(result.metadataStatus, undefined)
                assert.equal(result.metadataError, undefined)
                if (condition === 'mkdir-denied') {
                    assert.deepEqual(result, { success: false, error: 'Directory creation denied' })
                } else {
                    assert.equal(result.operationStatus, 'unknown')
                    assert.equal(result.failureStage, 'mkdir')
                    assert.equal(result.mkdirPath, remotePath)
                    if (condition === 'mkdir-timeout') {
                        assert.equal(result.retryable, true)
                        assert.ok(result.timeout > 0 && result.timeout <= input.arguments.timeout)
                        assert.match(result.error, /SFTP operation timed out/)
                    } else {
                        assert.equal(result.retryable, false)
                        assert.match(result.error, /No response from server/)
                        assert.deepEqual(
                            trace.filter((event) => event.side === 'server' && event.event !== 'packet'),
                            [
                                { event: 'exit-status', wrapper: 0, side: 'server', channel: 0, code: 0 },
                                { event: 'eof', wrapper: 0, side: 'server', channel: 0 },
                                { event: 'close', wrapper: 0, side: 'server' },
                            ]
                        )
                    }
                }
                return
            }
            assert.equal(acquisitions, 2)
            assert.equal(statRequests, condition.startsWith('acquire-') ? 0 : 1)
            assert.ok(trace.some((event) => event.wrapper === 0 && event.side === 'server' && event.status === 0))
            assert.equal(result.success, true)
            assert.notEqual(response.isError, true)
            const creation = {
                success: true,
                path: remotePath,
                loginUser: 'login',
                runAs: 'app',
                creationIdentity: 'sftp_login',
            }
            if (condition === 'normal') {
                const actual = fs.statSync(remotePath)
                assert.deepEqual(result, {
                    ...creation,
                    owner: actual.uid,
                    group: actual.gid,
                    mode: actual.mode & 0o7777,
                    permissions: formatFilePermissions(actual.mode),
                })
                return
            }
            assert.deepEqual(result, {
                ...creation,
                operationStatus: 'completed',
                retryable: false,
                metadataStatus: 'unavailable',
                metadataError: result.metadataError,
            })
            assert.equal(result.metadataError.success, false)
            if (condition.endsWith('timeout')) {
                assert.equal(result.metadataError.operationStatus, 'unknown')
                assert.equal(result.metadataError.retryable, true)
                assert.ok(result.metadataError.timeout > 0 && result.metadataError.timeout <= input.arguments.timeout)
                assert.match(result.metadataError.error, /SFTP operation timed out/)
            } else if (condition === 'stat-denied') {
                assert.ok(trace.some((event) => event.wrapper === 1 && event.side === 'server' && event.status === 3))
                assert.deepEqual(result.metadataError, { success: false, error: 'Directory metadata denied' })
            } else {
                assert.deepEqual(result.metadataError, {
                    success: false,
                    error: 'Metadata SFTP acquisition denied',
                    details: { stage: 'sftp_acquisition' },
                })
            }
        })
    }
})

test('M23-S01: SDK mkdir cancellation stops new work and keeps acknowledged creation', async (t) => {
    for (const phase of ['preflight', 'recursive-parent', 'mkdir-pending', 'mkdir-acknowledged', 'metadata']) {
        await t.test(phase, { timeout: 6000 }, async (t) => {
            const root = temporary(t)
            const parent = path.join(root, 'parent')
            const recursive = phase === 'preflight' || phase === 'recursive-parent'
            const remotePath = path.join(recursive ? parent : root, 'created')
            const controller = new AbortController()
            const cancel = () => controller.abort(new Error('fixture cancellation'))
            const mkdirPaths = []
            const statPaths = []
            sftpSession(
                t,
                {
                    stat(name, callback) {
                        statPaths.push(name)
                        if (phase === 'preflight' || phase === 'metadata') {
                            cancel()
                            return
                        }
                        fs.stat(name, callback)
                    },
                    mkdir(name, callback) {
                        mkdirPaths.push(name)
                        fs.mkdirSync(name)
                        if (phase !== 'metadata') {
                            cancel()
                        }
                        if (phase !== 'mkdir-pending') {
                            callback(null)
                        }
                    },
                    end() {},
                },
                process.platform === 'win32' ? 'win32' : 'posix'
            )
            const result = await cancelFileTool(
                t,
                'ssh_mkdir',
                { alias: 'fixture', remotePath, recursive, timeout: 1000 },
                controller
            )
            assert.equal(result.cancelled, true)
            assert.equal(result.retryable, false)
            assert.deepEqual(mkdirPaths, phase === 'preflight' ? [] : [recursive ? parent : remotePath])
            if (recursive) {
                assert.equal(result.operationStatus, 'failed')
                assert.equal(fs.existsSync(remotePath), false)
                assert.equal(fs.existsSync(parent), phase === 'recursive-parent')
                assert.deepEqual(statPaths, phase === 'preflight' ? [remotePath] : [remotePath, parent, root])
                return
            }
            assert.equal(fs.existsSync(remotePath), true)
            assert.deepEqual(statPaths, phase === 'metadata' ? [remotePath] : [])
            if (phase === 'mkdir-pending') {
                assert.equal(result.success, false)
                assert.equal(result.operationStatus, 'unknown')
                assert.equal(result.mkdirPath, remotePath)
                return
            }
            assert.equal(result.success, true)
            assert.equal(result.operationStatus, 'completed')
            assert.equal(result.metadataStatus, 'unavailable')
        })
    }
})

test('M23-S01: SDK upload cancellation respects the completed transfer and atomic commit boundaries', async (t) => {
    for (const phase of [
        'parent-stat',
        'target-stat',
        'capability',
        'upload-open',
        'owner',
        'digest',
        'session-changed',
        'rename-setup',
        'rename-pending',
        'rename-acknowledged',
        'close-acknowledged',
    ]) {
        await t.test(phase, { timeout: 6000 }, async (t) => {
            const root = temporary(t)
            const localPath = path.join(root, 'source')
            const remotePath = path.join(root, 'target')
            fs.writeFileSync(localPath, 'replacement')
            fs.writeFileSync(remotePath, 'original')
            const controller = new AbortController()
            const cancel = () => controller.abort(new Error('fixture cancellation'))
            const fixture = sftpFixture()
            const hashing = ['owner', 'digest', 'session-changed'].includes(phase)
            const statPaths = []
            const uploads = []
            const removals = []
            const renames = []
            let acquired = 0
            let lateChannelClosed = false
            let digestStream
            const sftp = {
                ...fixture,
                _extensions: { 'posix-rename@openssh.com': '1' },
                stat(name, callback) {
                    statPaths.push(name)
                    if (
                        (phase === 'parent-stat' && name === root) ||
                        (phase === 'target-stat' && name === remotePath)
                    ) {
                        cancel()
                        return
                    }
                    fixture.stat(name, callback)
                },
                open(_name, flags, _mode, _callback) {
                    assert.equal(flags, 'wx')
                    cancel()
                },
                createWriteStream(name, options) {
                    uploads.push(name)
                    if (phase === 'upload-open') {
                        this.open(name, options.flags, options.mode, () => {})
                        return new Writable()
                    }
                    const stream = fixture.createWriteStream(name, options)
                    if (phase === 'close-acknowledged') {
                        stream.once('close', cancel)
                    }
                    return stream
                },
                createReadStream() {
                    digestStream = new Readable({ read() {} })
                    if (phase === 'session-changed') {
                        clearRsyncCache('fixture')
                    }
                    cancel()
                    return digestStream
                },
                ext_openssh_rename(source, target, callback) {
                    renames.push([source, target])
                    cancel()
                    if (phase === 'rename-acknowledged') {
                        fs.renameSync(source, target)
                        callback(null)
                    }
                },
                unlink(name, callback) {
                    removals.push(name)
                    fs.unlink(name, callback)
                },
            }
            sftpSession(
                t,
                async () => {
                    ++acquired
                    if ((phase === 'capability' && acquired === 3) || (phase === 'rename-setup' && acquired === 6)) {
                        cancel()
                        await new Promise((resolve) => setImmediate(resolve))
                        return {
                            ...sftp,
                            end() {
                                lateChannelClosed = true
                            },
                        }
                    }
                    return sftp
                },
                process.platform === 'win32' ? 'win32' : 'posix'
            )
            patch(t, sessionManager, 'exec', (_alias, _command, { signal }) => {
                assert.equal(phase, 'owner')
                return new Promise((_resolve, reject) => {
                    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
                    cancel()
                })
            })
            const result = await cancelFileTool(
                t,
                'ssh_upload',
                {
                    alias: 'fixture',
                    localPath,
                    remotePath,
                    atomic: phase !== 'close-acknowledged',
                    verifySize: true,
                    verifyMd5: hashing,
                    verifyOwner: phase === 'owner' ? 'fixture-user' : undefined,
                    timeout: 1000,
                },
                controller
            )
            await new Promise((resolve) => setImmediate(resolve))
            assert.equal(lateChannelClosed, phase === 'capability' || phase === 'rename-setup')
            assert.equal(digestStream?.destroyed, phase === 'digest' || phase === 'session-changed' ? true : undefined)
            assert.equal(
                fs.readFileSync(remotePath, 'utf8'),
                phase === 'rename-acknowledged' || phase === 'close-acknowledged' ? 'replacement' : 'original'
            )
            if (phase === 'parent-stat' || phase === 'target-stat' || phase === 'capability') {
                assert.deepEqual(statPaths, phase === 'parent-stat' ? [root] : [root, remotePath])
                assert.equal(acquired, ['parent-stat', 'target-stat', 'capability'].indexOf(phase) + 1)
                assert.deepEqual([uploads, renames, removals], [[], [], []])
                assert.equal(result.operationStatus, 'failed')
                assert.equal(result.failureStage, 'preflight')
                assert.equal(result.acknowledgedBytes, 0)
                return
            }
            assert.equal(uploads.length, 1)
            const [written] = uploads
            assert.deepEqual(
                renames,
                phase.startsWith('rename-') && phase !== 'rename-setup' ? [[written, remotePath]] : []
            )
            assert.deepEqual(removals, ['owner', 'digest', 'rename-setup'].includes(phase) ? [written] : [])
            if (phase === 'rename-acknowledged') {
                assert.equal(result.success, true)
                assert.equal(result.targetReplaced, true)
                return
            }
            assert.equal(result.cancelled, true)
            assert.equal(result.retryable, false)
            if (phase === 'upload-open') {
                assert.equal(result.operationStatus, 'unknown')
                assert.equal(result.failureStage, 'open')
                assert.equal(result.acknowledgedBytes, 0)
                assert.equal(result.targetReplaced, false)
                return
            }
            assert.equal(result.transferSuccess, true)
            assert.equal(result.acknowledgedBytes, Buffer.byteLength('replacement'))
            if (phase === 'close-acknowledged') {
                assert.deepEqual(statPaths, [root, remotePath])
                assert.equal(result.operationStatus, 'completed')
            } else if (phase === 'rename-pending') {
                assert.equal(result.operationStatus, 'unknown')
                assert.equal(result.targetReplaced, null)
                assert.match(result.cleanupWarning, /rename outcome is unknown/)
            } else {
                assert.equal(result.operationStatus, 'failed')
                assert.equal(result.targetReplaced, false)
            }
            if (hashing || phase === 'close-acknowledged') {
                assert.equal(result.verification.failureStage, 'verification_cancelled')
            }
            if (phase === 'session-changed') {
                assert.match(result.cleanupWarning, /SSH session changed/)
            }
        })
    }
})

test('M23-S01: SDK cancellation cleans only safely owned Windows upload temporary files', async (t) => {
    for (const phase of ['acl', 'cleanup-refused', 'content-open']) {
        await t.test(phase, { timeout: 6000 }, async (t) => {
            const root = temporary(t)
            const localPath = path.join(root, 'source')
            const remotePath = path.join(root, 'target')
            fs.writeFileSync(localPath, 'replacement')
            const controller = new AbortController()
            const cancel = () => controller.abort(new Error('fixture cancellation'))
            const opened = []
            const cleanup = []
            sftpSession(
                t,
                {
                    ...sftpFixture(),
                    open(_name, _flags, _mode, _callback) {
                        cancel()
                    },
                    createWriteStream(name, options) {
                        opened.push({ name, flags: options.flags })
                        if (opened.length === 2) {
                            this.open(name, options.flags, options.mode, () => {})
                            return new Writable()
                        }
                        return fs.createWriteStream(name, options)
                    },
                    unlink(name, callback) {
                        cleanup.push(name)
                        if (phase === 'cleanup-refused') {
                            callback(new Error('fixture cleanup refused'))
                        } else {
                            fs.unlink(name, callback)
                        }
                    },
                },
                process.platform === 'win32' ? 'win32' : 'posix'
            )
            patch(t, sessionManager, 'getRemotePlatform', () => 'windows')
            patch(t, sessionManager, 'execWindowsControl', async (_alias, _script, { signal }) => {
                assert.equal(fs.statSync(opened[0].name).size, 0)
                if (phase === 'content-open') {
                    return { success: true, stdout: 'usable' }
                }
                return new Promise((_resolve, reject) => {
                    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
                    cancel()
                })
            })
            const result = await cancelFileTool(
                t,
                'ssh_upload',
                { alias: 'fixture', localPath, remotePath, atomic: true, timeout: 1000 },
                controller
            )
            assert.equal(result.success, false)
            assert.equal(result.cancelled, true)
            assert.equal(result.targetReplaced, false)
            assert.equal(fs.existsSync(remotePath), false)
            const [{ name: temporaryPath }] = opened
            assert.equal(fs.existsSync(temporaryPath), phase !== 'acl')
            if (phase === 'content-open') {
                assert.deepEqual(opened, [
                    { name: temporaryPath, flags: 'wx' },
                    { name: temporaryPath, flags: 'w' },
                ])
                assert.deepEqual(cleanup, [])
                assert.equal(result.operationStatus, 'unknown')
                assert.match(result.cleanupWarning, /open outcome is unknown/)
                return
            }
            assert.deepEqual(opened, [{ name: temporaryPath, flags: 'wx' }])
            assert.deepEqual(cleanup, [temporaryPath])
            assert.equal(result.operationStatus, 'failed')
            if (phase === 'cleanup-refused') {
                assert.match(result.error, /fixture cleanup refused/)
            }
        })
    }
})

test('F398: SFTP rate is shared across recursive concurrent files in both directions', async (t) => {
    for (const direction of ['upload', 'download']) {
        const root = temporary(t)
        const source = path.join(root, 'source')
        const target = path.join(root, 'target')
        fs.mkdirSync(source)
        fs.mkdirSync(path.join(source, 'nested'))
        for (const file of ['one', 'two', 'nested/three']) {
            fs.writeFileSync(path.join(source, file), Buffer.alloc(1024, 1))
        }
        sftpSession(t, () => sftpFixture())
        const start = performance.now()
        const result = content(
            await handlers(registerFileTools).get('ssh_sync')({
                alias: 'fixture',
                direction,
                bandwidthLimitKiBps: 8,
                localPath: direction === 'upload' ? source : target,
                remotePath: direction === 'upload' ? target : source,
            })
        )
        const elapsed = performance.now() - start
        assert.equal(result.success, true, JSON.stringify(result))
        assert.equal(result.filesTransferred, 3)
        assert.ok(elapsed >= 350, `aggregate limit completed too early: ${elapsed} ms`)
        assert.equal(fs.readFileSync(path.join(target, 'nested/three')).length, 1024)
    }
})

test('SSH-R8-01/F398: cancellation waits for owned rsync and preserves partial deletion/progress', async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
    const root = temporary(t)
    const source = path.join(root, 'source')
    fs.writeFileSync(source, 'owned')
    sftpSession(t, sftpFixture())
    patch(t, sessionManager, 'getExternalTransferCapability', () => ({
        host: 'example.com',
        username: 'fixture',
        port: 22,
        rsyncEligible: true,
        rsyncTarget: { address: '127.0.0.1', hostPublicKey: 'ssh-ed25519 fixture-public-key' },
        decisionReason: 'fixture',
        commandShell: 'posix',
    }))
    patch(t, sessionManager, 'exec', async () => ({ success: true, exitCode: 0, stdout: '/usr/bin/rsync', stderr: '' }))
    const controller = new AbortController()
    const spawn = childProcess.spawn
    let owned
    patch(t, childProcess, 'spawn', (command, args, options) => {
        if (command === 'powershell.exe') {
            return spawn(command, args, options)
        }
        if (command === 'rsync') {
            assert.ok(args.includes('--bwlimit=8K'))
            owned = spawn(
                process.execPath,
                [
                    '-e',
                    `process.stdout.write('*deleting stale\\n>f+++++++++ partial\\n1,024 50% 1.00kB/s 0:00:01\\n'); ` +
                        'setInterval(() => {}, 1000)',
                ],
                options
            )
            owned.stdout.once('data', () =>
                setImmediate(() => {
                    controller.abort(new Error('owned cancellation'))
                    t.mock.timers.tick(5001)
                })
            )
            return owned
        }
        const child = new EventEmitter()
        child.stdout = new PassThrough()
        child.stderr = new PassThrough()
        child.kill = () => true
        setImmediate(() => child.emit('close', 0))
        return child
    })
    syncBuiltinESMExports()
    t.after(() => {
        syncBuiltinESMExports()
        if (owned?.exitCode === null && owned.signalCode === null) {
            owned.kill('SIGKILL')
        }
    })
    const result = await syncFiles('owned-cancel', source, source, 'upload', {
        delete: true,
        bandwidthLimitKiBps: 8,
        signal: controller.signal,
        operationTimeout: 5000,
    })
    assert.equal(result.success, false, JSON.stringify(result))
    assert.equal(result.cancelled, true)
    assert.equal(result.timedOut, undefined)
    assert.equal(result.operationStatus, 'unknown')
    assert.equal(result.stats.deleted, 1)
    assert.equal(result.lastProgress.transferred, 1024)
    assert.ok(owned.exitCode !== null || owned.signalCode !== null)
    assert.throws(() => process.kill(owned.pid, 0), { code: 'ESRCH' })
    assert.equal(process.kill(process.pid, 0), true)
})

test('F310: live and pending conflicts return field names without configuration values', async (t) => {
    const root = temporary(t)
    const manager = new SessionManager(path.join(root, 'sessions.json'))
    const config = {
        alias: 'fields',
        host: 'example.com',
        port: 22,
        username: 'fixture',
        password: 'private-original',
        env: { VALUE: 'private-env' },
    }
    manager.sessions.set('fields', { backend: 'ssh2', config, connected: true, client: { end() {} } })
    manager.isAlive = () => true
    await assert.rejects(
        manager.connect({
            ...config,
            password: 'private-new',
            env: { VALUE: 'private-changed' },
            runAs: 'private-user',
        }),
        (error) => {
            assert.deepEqual(error.details.differingFields.sort(), ['env', 'password', 'runAs'])
            assert.equal(JSON.stringify(error).includes('private-'), false)
            return true
        }
    )
    manager.sessions.clear()
    manager.connectInternal = () => new Promise(() => {})
    const pending = manager.connect(config)
    await assert.rejects(manager.connect({ ...config, runAs: 'private-user' }), (error) => {
        assert.deepEqual(error.details.differingFields, ['runAs'])
        assert.equal(JSON.stringify(error).includes('private-'), false)
        return true
    })
    manager.disconnect('fields')
    await assert.rejects(pending, /cancelled/)
})

test('SSH-R8-C01: OpenSSH preparation cancels on POSIX and rejects unsupported local platforms', async (t) => {
    const handlers = new Map()
    registerConnectionTools({
        registerTool(name, _definition, handler) {
            handlers.set(name, handler)
        },
    })
    let connections = 0
    patch(t, sessionManager, 'connect', async () => {
        ++connections
        throw new Error('late connect')
    })
    const spawn = childProcess.spawn
    let child
    patch(t, childProcess, 'spawn', (command, args, options) => {
        assert.equal(command, 'ssh')
        assert.ok(args.includes('-G'))
        child = spawn(
            process.execPath,
            [
                '-e',
                'setTimeout(() => process.stdout.write(' +
                    '"hostname example.com\\nuser fixture\\nport 22\\n" + ' +
                    '"controlpath /owned/socket\\n"), 150)',
            ],
            options
        )
        return child
    })
    syncBuiltinESMExports()
    t.after(() => syncBuiltinESMExports())
    const pending = handlers.get('ssh_connect')({
        alias: 'preparation',
        backend: 'openssh',
        host: 'example.com',
        user: 'fixture',
        controlPath: '/owned/socket',
    })
    if (process.platform === 'win32') {
        const result = content(await pending)
        assert.equal(result.success, false)
        assert.equal(result.details.code, 'unsupported_backend')
        assert.equal(result.details.backend, 'openssh')
        assert.equal(result.details.capability, 'local_platform')
        assert.equal(result.details.retryable, false)
        assert.equal(child, undefined)
        assert.equal(connections, 0)
        assert.equal(sessionManager.preparingConnections.has('preparation'), false)
        const disconnected = content(await handlers.get('ssh_disconnect')({ alias: 'preparation' }))
        assert.equal(disconnected.success, false)
        return
    }
    await new Promise((resolve) => setTimeout(resolve, 20))
    const disconnected = content(await handlers.get('ssh_disconnect')({ alias: 'preparation' }))
    const result = content(await pending)
    assert.equal(disconnected.success, true)
    assert.equal(result.success, false)
    assert.equal(connections, 0)
    assert.ok(child.exitCode !== null || child.signalCode !== null)
    assert.equal(sessionManager.preparingConnections.has('preparation'), false)
})

test('F384: input errors suppress raw input; cancellation prevents late input', async (t) => {
    const root = temporary(t)
    const manager = new SessionManager(path.join(root, 'sessions.json'))
    const secret = 'private-stdin-do-not-copy'
    const session = { backend: 'ssh2', config: { host: 'example.com', username: 'fixture', port: 22 }, client: {} }
    patch(t, manager, 'getSession', () => session)
    patch(t, manager, 'isCurrentSession', () => true)
    let writes = 0
    let deliver
    patch(t, manager, 'openCommandChannel', (_session, command, _options, callback) => {
        assert.equal(command.includes(secret), false)
        deliver = () => {
            const stream = new PassThrough()
            stream.stderr = new PassThrough()
            stream.close = () => stream.destroy()
            stream.stdin = {
                on() {},
                end() {
                    ++writes
                    throw new Error(secret)
                },
            }
            callback(undefined, stream)
        }
    })
    const first = manager.exec('fixture', 'wc -c', { stdin: secret })
    deliver()
    await assert.rejects(first, (error) => {
        assert.equal(error.message.includes(secret), false)
        assert.equal(JSON.stringify(error).includes(secret), false)
        assert.equal(error.details.operationStatus, 'unknown')
        return true
    })
    const controller = new AbortController()
    const second = manager.exec('fixture', 'wc -c', { stdin: secret, signal: controller.signal })
    controller.abort()
    deliver()
    await assert.rejects(second, (error) => error.details.operationStatus === 'unknown')
    assert.equal(writes, 1)
})

test('SSH-R8-C01: generation protects the preparation-to-connect handoff', async (t) => {
    const root = temporary(t)
    const manager = new SessionManager(path.join(root, 'sessions.json'))
    const config = { alias: 'handoff', host: 'example.com', username: 'fixture', port: 22 }
    const { result, generation } = await manager.prepareConnection('handoff', async () => config)
    manager.disconnect('handoff')
    await assert.rejects(manager.connect(result, generation), /cancelled after configuration preparation/)
    assert.equal(manager.pendingConnections.size, 0)
})

test('M16-S01: preparation uses cancellation order across resolved aliases', async (t) => {
    const manager = new SessionManager(path.join(temporary(t), 'sessions.json'))
    let connects = 0
    patch(t, manager, 'connectInternal', async (_config, alias) => {
        ++connects
        return alias
    })
    const config = { alias: 'resolved:2222', host: 'example.com', port: 2222, username: 'fixture' }
    for (let i = 0; i < 2; ++i) {
        const prepared = await manager.prepareConnection('requested:22', async () => config)
        assert.equal(await manager.connect(prepared.result, prepared.generation), config.alias)
        manager.disconnect(config.alias)
    }
    const prepared = await manager.prepareConnection(undefined, async () => config)
    manager.disconnect(config.alias)
    await assert.rejects(manager.connect(config, prepared.generation), /cancelled after configuration preparation/)
    const unrelated = await manager.prepareConnection('requested:22', async () => config)
    manager.disconnect('unrelated')
    assert.equal(await manager.connect(config, unrelated.generation), config.alias)
    assert.equal(connects, 3)
})

test('M16-S02: public SDK cancellation stops batch and parallel dispatch', async (t) => {
    for (const tool of ['ssh_exec_batch', 'ssh_exec_parallel']) {
        await t.test(tool, async (t) => {
            const server = new McpServer({ name: 'ssh-cancel-fixture', version: '1.0.0' })
            registerExecTools(server)
            const client = new Client({ name: 'ssh-cancel-client', version: '1.0.0' })
            const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
            await server.connect(serverTransport)
            await client.connect(clientTransport)
            t.after(async () => {
                await client.close()
                await server.close()
            })
            let dispatched = 0
            let started
            let stopped
            const begin = new Promise((resolve) => {
                started = resolve
            })
            const end = new Promise((resolve) => {
                stopped = resolve
            })
            patch(t, sessionManager, 'exec', async (_alias, _command, options) => {
                ++dispatched
                assert.ok(options.signal instanceof globalThis.AbortSignal)
                started()
                await new Promise((resolve) => options.signal.addEventListener('abort', resolve, { once: true }))
                stopped()
                throw new Error('cancelled by SDK')
            })
            const controller = new AbortController()
            const pending = client.callTool(
                {
                    name: tool,
                    arguments:
                        tool === 'ssh_exec_batch'
                            ? { alias: 'fixture', commands: ['one', 'two'], stopOnError: false }
                            : { aliases: ['one', 'two', 'three'], command: 'work', maxConcurrency: 1 },
                },
                undefined,
                { signal: controller.signal }
            )
            const rejected = assert.rejects(pending, /cancel/i)
            await begin
            controller.abort(new Error('fixture cancellation'))
            await rejected
            await end
            await new Promise((resolve) => setImmediate(resolve))
            assert.equal(dispatched, 1)
        })
    }
})

test('M16-S02: script upload cancellation stops chmod and execution; owned cleanup survives', async (t) => {
    const root = temporary(t)
    const controller = new AbortController()
    let releaseSftp
    let sftpRequests = 0
    let writes = 0
    let cleanup = 0
    const commands = []
    patch(t, sessionManager, 'getOpenSshConnection', () => undefined)
    patch(t, sessionManager, 'getRemotePlatform', () => 'posix')
    patch(t, sessionManager, 'listSessionDetails', () => [])
    patch(t, sessionManager, 'exec', async (_alias, command) => {
        commands.push(command)
        return { success: true, stdout: path.join(root, 'script') + '\n', stderr: '', exitCode: 0 }
    })
    patch(t, sessionManager, 'getSftp', async () => {
        if (++sftpRequests === 1) {
            return new Promise((resolve) => {
                releaseSftp = resolve
            })
        }
        return {
            unlink(_path, callback) {
                ++cleanup
                callback(null)
            },
            end() {},
        }
    })
    const pending = handlers(registerExecTools).get('ssh_exec_script')(
        { alias: 'fixture', script: 'printf never', timeout: 250, keepScript: true },
        { signal: controller.signal }
    )
    while (!releaseSftp) {
        await new Promise((resolve) => setImmediate(resolve))
    }
    controller.abort(new Error('upload cancelled'))
    const result = content(await pending)
    releaseSftp({
        createWriteStream() {
            ++writes
            throw new Error('late write')
        },
        end() {},
    })
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(result.success, false)
    assert.equal(commands.length, 1)
    assert.equal(writes, 0)
    assert.equal(cleanup, 1)
})

test('M16-S02: write and Windows private creation reject late SFTP before OPEN', async (t) => {
    for (const create of [writeFile, createEmptyRemoteFile]) {
        const controller = new AbortController()
        let release
        let opened = 0
        let ended = 0
        patch(
            t,
            sessionManager,
            'getSftp',
            () =>
                new Promise((resolve) => {
                    release = resolve
                })
        )
        const pending =
            create === writeFile
                ? create('fixture', '/owned', 'data', false, 250, controller.signal)
                : create('fixture', '/owned', 250, controller.signal)
        const rejected = assert.rejects(pending, /cancelled/)
        controller.abort(new Error('write cancelled'))
        await rejected
        release({
            createWriteStream() {
                ++opened
            },
            end() {
                ++ended
            },
        })
        await new Promise((resolve) => setImmediate(resolve))
        assert.equal(opened, 0)
        assert.equal(ended, 1)
    }
})

test('M16-S02: password sudo cancellation closes late channel without stdin', async (t) => {
    const manager = new SessionManager(path.join(temporary(t), 'sessions.json'))
    let deliver
    let writes = 0
    let closed = 0
    const session = {
        backend: 'ssh2',
        config: { host: 'example.com', username: 'fixture', port: 22 },
        client: {
            exec(_command, _options, callback) {
                deliver = callback
            },
        },
    }
    patch(t, manager, 'getSession', () => session)
    patch(t, manager, 'isCurrentSession', () => true)
    const controller = new AbortController()
    const pending = manager.execSudo('fixture', 'true', 'private-sudo', { signal: controller.signal })
    const rejected = assert.rejects(pending, /cancelled/)
    controller.abort()
    await rejected
    const channel = new PassThrough()
    channel.stderr = new PassThrough()
    channel.close = () => {
        ++closed
    }
    channel.write = () => {
        ++writes
        return true
    }
    deliver(undefined, channel)
    assert.equal(writes, 0)
    assert.equal(closed, 1)
})

test('M16-S04: download error diagnostics share the original deadline and cancellation', async (t) => {
    const timeout = 250
    for (const stage of ['timeout', 'early', 'cancel']) {
        await t.test(stage, async (t) => {
            const root = temporary(t)
            const target = path.join(root, 'target')
            fs.writeFileSync(target, 'original')
            const controller = new AbortController()
            let sftpRequests = 0
            let probes = 0
            patch(t, sessionManager, 'getRemotePathStyle', () => 'posix')
            patch(t, sessionManager, 'getOpenSshConnection', () => undefined)
            patch(t, sessionManager, 'getSftp', async () => {
                ++sftpRequests
                if (sftpRequests === 1) {
                    if (stage === 'timeout') {
                        return new Promise(() => {})
                    }
                    throw new Error('original download failure')
                }
                return {
                    stat(_name, _callback) {
                        ++probes
                        if (stage === 'cancel') {
                            process.nextTick(() => controller.abort())
                        }
                    },
                    end() {},
                }
            })
            if (stage === 'timeout') {
                // Let the SFTP timer expire while the wall clock still shows time remaining.
                const now = Date.now
                const beforeDeadline = now() + timeout - 1
                patch(t, Date, 'now', () => Math.min(now(), beforeDeadline))
            }
            const started = performance.now()
            const result = content(
                await handlers(registerFileTools).get('ssh_download')(
                    { alias: 'fixture', remotePath: '/file', localPath: target, timeout },
                    { signal: controller.signal }
                )
            )
            assert.equal(result.success, false)
            assert.equal(result.targetReplaced, false)
            assert.equal(result.diagnostics.local.exists, true)
            assert.equal(fs.readFileSync(target).toString('utf8'), 'original')
            assert.ok(performance.now() - started < 650)
            assert.equal(probes, stage === 'timeout' ? 0 : 1)
            assert.equal(sftpRequests, stage === 'timeout' ? 1 : 2)
            if (stage === 'timeout') {
                assert.match(result.error, /SFTP operation timed out/)
                assert.equal(result.diagnostics.remoteParent, undefined)
            } else {
                assert.match(result.error, /original download failure/)
            }
        })
    }
})

test('M16-S02: privilege handlers and quick connection keep the SDK signal', async (t) => {
    const signal = new AbortController().signal
    const seen = []
    patch(t, sessionManager, 'requirePosixPrivilege', () => undefined)
    patch(t, sessionManager, 'exec', async (_alias, _command, options) => {
        seen.push(options.signal)
        return { success: true, stdout: '', stderr: '', exitCode: 0 }
    })
    patch(t, sessionManager, 'execAsUser', async (_alias, _command, _user, options) => {
        seen.push(options.signal)
        return { success: true, stdout: '', stderr: '', exitCode: 0 }
    })
    patch(t, sessionManager, 'execSudo', async (_alias, _command, _password, options) => {
        seen.push(options.signal)
        return { success: true, stdout: '', stderr: '', exitCode: 0 }
    })
    const entries = handlers(registerExecTools)
    for (const [name, arguments_] of [
        ['ssh_exec_as_user', { alias: 'fixture', command: 'true' }],
        ['ssh_exec_as_user', { alias: 'fixture', command: 'true', targetUser: 'fixture' }],
        ['ssh_exec_sudo', { alias: 'fixture', command: 'true', sudoPassword: 'synthetic' }],
    ]) {
        assert.equal(content(await entries.get(name)(arguments_, { signal })).success, true)
    }
    assert.deepEqual(seen, [signal, signal, signal])
    let connected
    let disconnected
    let started
    const begin = new Promise((resolve) => {
        started = resolve
    })
    patch(t, sessionManager, 'connect', (config, _generation, requestSignal) => {
        connected = config.alias
        started()
        return new Promise((_resolve, reject) =>
            requestSignal.addEventListener('abort', () => reject(requestSignal.reason), { once: true })
        )
    })
    patch(t, sessionManager, 'disconnect', (alias) => {
        disconnected = alias
        return true
    })
    const controller = new AbortController()
    const pending = entries.get('ssh_quick_exec')(
        { host: 'example.com', user: 'fixture', command: 'never' },
        { signal: controller.signal }
    )
    await begin
    controller.abort(new Error('quick cancelled'))
    assert.equal(content(await pending).success, false)
    assert.equal(disconnected, connected)
    assert.equal(seen.length, 3)
})

test('M16-S02: a late OPEN reply never dispatches WRITE after cancellation', () => {
    const controller = new AbortController()
    let reply
    let writes = 0
    let ended = 0
    const sftp = {
        open(_name, _flags, callback) {
            reply = callback
        },
        write(_handle, _bytes, callback) {
            ++writes
            callback(null)
        },
        end() {
            ++ended
        },
    }
    const state = new SftpWriteState('/owned-script')
    const tracked = state.track(sftp, controller.signal)
    let openError
    let writeError
    tracked.open('/owned-script', 'w', (error) => {
        openError = error
    })
    controller.abort(new Error('late OPEN cancelled'))
    reply(null, Buffer.from('owned-handle'))
    tracked.write(Buffer.from('owned-handle'), Buffer.from('never'), (error) => {
        writeError = error
    })
    assert.equal(state.remoteCreated, true)
    assert.equal(ended, 1)
    assert.match(openError.message, /cancelled/)
    assert.match(writeError.message, /cancelled/)
    assert.equal(writes, 0)
})

test('M16-S02: Windows ACL cancellation removes only the created private file', async (t) => {
    const controller = new AbortController()
    const removed = []
    let started
    const begin = new Promise((resolve) => {
        started = resolve
    })
    patch(t, sessionManager, 'getSftp', async () => ({
        createWriteStream() {
            return new Writable({
                write(_chunk, _encoding, callback) {
                    callback()
                },
            })
        },
        unlink(name, callback) {
            removed.push(name)
            callback(null)
        },
        end() {},
    }))
    patch(t, sessionManager, 'execWindowsControl', (_alias, _script, options) => {
        assert.equal(options.signal, controller.signal)
        started()
        return new Promise((_resolve, reject) =>
            options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true })
        )
    })
    const pending = prepareWindowsRemotePrivateFile(
        'fixture',
        '/owned-private',
        500,
        'C:\\owned-private',
        controller.signal
    )
    const rejected = assert.rejects(pending, /ACL cancelled/)
    await begin
    controller.abort(new Error('ACL cancelled'))
    await rejected
    assert.deepEqual(removed, ['/owned-private'])
})

test('N043/N081 script stdin goes only to the execution channel and an unknown run is identified', async (t) => {
    const scriptPath = path.join(temporary(t), 'owned-script')
    const script = 'wc -c'
    const stdin = 'synthetic input: 中文\n'
    const calls = []
    const input = []
    const sftp = sftpFixture()
    sftp.unlink = fs.unlink
    sftpSession(t, sftp)
    patch(t, sessionManager, 'listSessionDetails', () => [{ alias: 'fixture', username: 'login' }])
    const execute = async (_alias, command, options) => {
        calls.push(command)
        input.push(options.stdin)
        if (command.startsWith('mktemp ')) {
            fs.writeFileSync(scriptPath, '', { flag: 'wx' })
            return { success: true, exitCode: 0, stdout: `${scriptPath}\n`, stderr: '' }
        }
        if (command.startsWith('chown ') || command.startsWith('chmod ')) {
            return { success: true, exitCode: 0, stdout: '', stderr: '' }
        }
        assert.equal(fs.readFileSync(scriptPath, 'utf8'), script)
        if (options.stdin === '') {
            throw Object.assign(new Error('Synthetic execution timed out'), { details: { timedOut: true } })
        }
        return { success: true, exitCode: 0, stdout: 'done', stderr: '' }
    }
    patch(t, sessionManager, 'exec', execute)
    patch(t, sessionManager, 'execAsUser', (alias, command, user, options) => {
        assert.equal(user, 'app')
        return execute(alias, command, options)
    })
    const call = await connectTools(t, registerExecTools)
    const args = { alias: 'fixture', script }
    assert.equal((await call('ssh_exec_script', { ...args, stdin, targetUser: 'app' })).success, true)
    const unknown = await call('ssh_exec_script', { ...args, stdin: '' })
    assert.equal(unknown.operationStatus, 'unknown')
    assert.equal(unknown.remoteProcessKnown, false)
    assert.match(unknown.trackingHint, /ssh_operation_start/)
    assert.equal(unknown.operationId, undefined)
    assert.equal((await call('ssh_exec_script', args)).success, true)
    assert.deepEqual(input, [undefined, undefined, stdin, undefined, undefined, '', undefined, undefined, undefined])
    assert.ok(calls.every((command) => !command.includes(stdin)))
    assert.equal(fs.existsSync(scriptPath), false)
})

test('S12 script upload preserves SFTP status and never dispatches the interpreter after a failed write', async (t) => {
    const script = 'printf synthetic'
    const { STATUS_CODE } = sftpProtocol
    for (const [stage, code, operationStatus] of [
        ['write', STATUS_CODE.FAILURE, 'failed'],
        ['close', STATUS_CODE.FAILURE, 'failed'],
        ['write', STATUS_CODE.CONNECTION_LOST, 'unknown'],
        ['write', 'ECONNRESET', 'unknown'],
    ]) {
        await t.test(`${stage} ${code}`, async (t) => {
            const scriptPath = path.join(temporary(t), 'owned-script')
            const commands = []
            const requests = []
            const failure = Object.assign(new Error('Failure'), { code })
            patch(t, sessionManager, 'listSessionDetails', () => [])
            patch(t, sessionManager, 'exec', async (_alias, command) => {
                commands.push(command)
                assert.match(command, /^mktemp /)
                fs.writeFileSync(scriptPath, '', { flag: 'wx' })
                return { success: true, exitCode: 0, stdout: `${scriptPath}\n`, stderr: '' }
            })
            sftpSession(t, {
                open(name, _flags, callback) {
                    assert.equal(name, scriptPath)
                    requests.push('open')
                    callback(null, Buffer.from('handle'))
                },
                write(_handle, _chunk, _start, length, _offset, callback) {
                    requests.push('write')
                    callback(stage === 'write' ? failure : null, length)
                },
                close(_handle, callback) {
                    requests.push('close')
                    callback(failure)
                },
                createWriteStream(name) {
                    let handle
                    this.open(name, 'w', (error, value) => {
                        assert.ifError(error)
                        handle = value
                    })
                    const write = (chunk, callback) => this.write(handle, chunk, 0, chunk.length, 0, callback)
                    const close = (callback) => this.close(handle, callback)
                    return new Writable({
                        write(chunk, _encoding, callback) {
                            write(chunk, callback)
                        },
                        final: close,
                    })
                },
                unlink(name, callback) {
                    requests.push('cleanup')
                    fs.unlink(name, callback)
                },
                end() {},
            })
            const call = await connectTools(t, registerExecTools)
            const result = await call('ssh_exec_script', { alias: 'fixture', script, keepScript: true })
            assert.equal(result.success, false)
            assert.equal(result.error, 'Failure')
            assert.equal(result.operationStatus, operationStatus)
            assert.equal(result.failureStage, stage)
            assert.equal(result.sftpStatusCode, typeof code === 'number' ? code : undefined)
            assert.equal(result.acknowledgedBytes, stage === 'close' ? Buffer.byteLength(script) : 0)
            assert.equal(result.retryable, false)
            assert.equal(result.trackingHint, undefined)
            assert.equal(commands.length, 1)
            assert.deepEqual(
                requests,
                stage === 'close' ? ['open', 'write', 'close', 'cleanup'] : ['open', 'write', 'cleanup']
            )
            assert.equal(fs.existsSync(scriptPath), false)
        })
    }
})

test('N121 a POSIX mode is verified on an exclusive handle before sending file contents', async (t) => {
    const files = new Map()
    const handle = Buffer.from('synthetic-handle')
    let opened = 0
    let active
    sftpSession(t, {
        open(name, flags, mode, callback) {
            ++opened
            assert.equal(flags, 'wx')
            if (files.has(name)) {
                callback(Object.assign(new Error('destination exists'), { code: 4 }))
                return
            }
            active = { mode: name.endsWith('/masked') ? 0o600 : mode, text: '', name }
            files.set(name, active)
            callback(null, handle)
        },
        fstat(input, callback) {
            assert.equal(input, handle)
            callback(null, { mode: 0o100000 | active.mode })
        },
        createWriteStream(name, options) {
            assert.deepEqual(options, { handle })
            assert.equal(name, active.name)
            return new Writable({
                write(chunk, _encoding, callback) {
                    active.text += chunk.toString('utf8')
                    callback()
                },
            })
        },
        end() {},
    })
    const call = await connectTools(t, registerFileTools)
    const args = { alias: 'fixture', remotePath: '/fresh', content: 'payload' }
    const success = await call('ssh_write_file', { ...args, mode: '0700' })
    assert.equal(success.success, true, JSON.stringify(success))
    assert.equal(success.mode, 0o700)
    assert.equal(success.permissions, '-rwx------')
    assert.equal(files.get('/fresh').text, 'payload')
    const existing = await call('ssh_write_file', { ...args, content: 'replacement', mode: '0644' })
    assert.equal(existing.success, false)
    assert.equal(files.get('/fresh').mode, 0o700)
    assert.equal(files.get('/fresh').text, 'payload')
    const masked = await call('ssh_write_file', { ...args, remotePath: '/masked', mode: '0644' })
    assert.equal(masked.success, false)
    assert.equal(masked.failureStage, 'mode_verification')
    assert.equal(masked.remoteCreated, true)
    assert.equal(masked.acknowledgedBytes, 0)
    assert.equal(masked.mode, 0o600)
    assert.equal(files.get('/masked').text, '')
    assert.equal((await call('ssh_write_file', { ...args, mode: '0600', append: true })).success, false)
    assert.match((await call('ssh_write_file', { ...args, mode: '4755' })).error, /Invalid|octal/i)
    await t.test('Windows rejects a POSIX mode before an SFTP request', async (t) => {
        patch(t, sessionManager, 'getRemotePlatform', () => 'windows')
        assert.match((await call('ssh_write_file', { ...args, mode: '600' })).error, /POSIX/)
    })
    assert.equal(opened, 3)
})

test('N122 SFTP preview lists scoped matches and sizes in both directions without moving files', async (t) => {
    const root = temporary(t)
    const source = path.join(root, 'source')
    const target = path.join(root, 'missing', 'target')
    fs.mkdirSync(path.join(source, 'nested'), { recursive: true })
    fs.writeFileSync(path.join(source, 'one'), 'abc')
    fs.writeFileSync(path.join(source, 'ignored.txt'), 'excluded')
    fs.writeFileSync(path.join(source, 'nested', 'two'), '中文')
    fs.writeFileSync(path.join(source, 'nested', 'other'), 'excluded')
    const sftp = sftpFixture()
    for (const method of ['mkdir', 'createWriteStream', 'createReadStream']) {
        sftp[method] = () => assert.fail(`dry run called ${method}`)
    }
    sftpSession(t, sftp)
    const call = await connectTools(t, registerFileTools)
    for (const direction of ['upload', 'download']) {
        const result = await call('ssh_sync', {
            alias: 'fixture',
            direction,
            localPath: direction === 'upload' ? source : target,
            remotePath: direction === 'upload' ? target : source,
            dryRun: true,
            delete: true,
            exclude: ['*.txt', 'nested/other'],
        })
        assert.equal(result.success, true, JSON.stringify(result))
        assert.equal(result.dryRun, true)
        assert.equal(result.preview.fileCount, 2)
        assert.equal(result.preview.estimatedBytes, 9)
        assert.equal(result.preview.truncated, false)
        assert.deepEqual(result.preview.files, [
            { path: 'one', size: 3 },
            { path: 'nested/two', size: 6 },
        ])
        assert.match(result.output, /delete option is not supported/)
        assert.equal(fs.existsSync(path.dirname(target)), false)
    }
})

test('R-SSH-04 SFTP single-file previews use the effective target without spending traversal bytes', async (t) => {
    const root = temporary(t)
    const localFile = path.join(root, 'upload.txt')
    const remoteDirectory = path.join(root, 'remote')
    const remoteFile = path.join(remoteDirectory, 'download.txt')
    const targetDirectory = path.join(root, 'local')
    const newDirectory = path.join(root, 'missing')
    fs.mkdirSync(remoteDirectory)
    fs.mkdirSync(targetDirectory)
    fs.writeFileSync(localFile, 'upload')
    fs.writeFileSync(remoteFile, 'download')
    const configured = Number(process.env.SSH_MCP_SFTP_MAX_BYTES)
    const size = (Number.isSafeInteger(configured) && configured > 0 ? configured : 10 * 1024 ** 3) + 1
    const attrs = Object.assign(fs.statSync(remoteFile), { size })
    const fixture = sftpFixture()
    sftpSession(
        t,
        {
            ...fixture,
            stat(name, callback) {
                if (path.normalize(name) === remoteFile) {
                    callback(null, attrs)
                } else {
                    fixture.stat(name, callback)
                }
            },
            readdir(name, callback) {
                assert.equal(path.normalize(name), remoteDirectory)
                callback(null, [{ filename: path.basename(remoteFile), attrs }])
            },
            mkdir() {
                assert.fail('preview must not send MKDIR')
            },
            createReadStream() {
                assert.fail('preview or oversized directory must not read file contents')
            },
            createWriteStream() {
                assert.fail('preview must not open a write stream')
            },
        },
        process.platform === 'win32' ? 'win32' : 'posix'
    )
    const call = await connectTools(t, registerFileTools)
    const preview = { alias: 'fixture', dryRun: true, exclude: ['*.txt'] }
    const upload = await call('ssh_sync', {
        ...preview,
        direction: 'upload',
        localPath: localFile,
        remotePath: remoteDirectory,
    })
    assert.equal(upload.success, true, JSON.stringify(upload))
    assert.deepEqual(upload.preview.files, [{ path: 'upload.txt', size: 6 }])
    assert.equal(upload.commandSummary.remoteTargetExists, false)
    assert.equal(upload.commandSummary.wouldOverwrite, false)
    assert.equal(fs.existsSync(path.join(remoteDirectory, 'upload.txt')), false)

    for (const [localPath, wouldOverwrite] of [
        [newDirectory + path.sep, false],
        [targetDirectory, false],
        [targetDirectory, true],
    ]) {
        if (wouldOverwrite) {
            fs.writeFileSync(path.join(targetDirectory, 'download.txt'), 'keep')
        }
        const download = await call('ssh_sync', {
            ...preview,
            direction: 'download',
            localPath,
            remotePath: remoteFile,
        })
        assert.equal(download.success, true, JSON.stringify(download))
        assert.equal(download.preview.fileCount, 1)
        assert.equal(download.preview.estimatedBytes, size)
        assert.deepEqual(download.preview.files, [{ path: 'download.txt', size }])
        assert.equal(download.commandSummary.wouldOverwrite, wouldOverwrite)
        assert.equal(fs.existsSync(newDirectory), false)
    }
    assert.equal(fs.readFileSync(path.join(targetDirectory, 'download.txt'), 'utf8'), 'keep')
    fs.mkdirSync(path.join(newDirectory, 'download.txt'), { recursive: true })
    const blocked = await call('ssh_sync', {
        ...preview,
        direction: 'download',
        localPath: newDirectory,
        remotePath: remoteFile,
    })
    assert.equal(blocked.success, false)
    assert.match(blocked.output, /non-regular local target/)
    for (const dryRun of [true, false]) {
        const directory = await call('ssh_sync', {
            alias: 'fixture',
            direction: 'download',
            localPath: targetDirectory,
            remotePath: remoteDirectory,
            dryRun,
        })
        assert.equal(directory.success, false)
        assert.equal(directory.filesTransferred, 0)
        assert.match(directory.output, /SFTP sync byte budget exceeded/)
    }
})

test('S06 recursive SFTP byte limits include the configured cap and keep completed transfer counts', async (t) => {
    const root = temporary(t)
    const source = path.join(root, 'source')
    const oversized = path.join(source, 'nested', 'large')
    fs.mkdirSync(path.dirname(oversized), { recursive: true })
    fs.writeFileSync(path.join(source, 'completed'), 'x')
    fs.writeFileSync(oversized, 'fixture')
    const configured = Number(process.env.SSH_MCP_SFTP_MAX_BYTES)
    const maxBytes = Number.isInteger(configured) && configured > 0 ? configured : 10 * 1024 ** 3
    for (const method of ['statSync', 'lstatSync']) {
        const stat = fs[method]
        patch(t, fs, method, (name, ...options) => {
            const result = stat(name, ...options)
            if (typeof name === 'string' && path.normalize(name) === oversized) {
                result.size = maxBytes
            }
            return result
        })
    }
    syncBuiltinESMExports()
    t.after(() => syncBuiltinESMExports())
    const sftp = sftpFixture()
    let transfers = 0
    sftpSession(
        t,
        {
            ...sftp,
            createReadStream(name) {
                ++transfers
                assert.equal(path.basename(name), 'completed')
                return sftp.createReadStream(name)
            },
            createWriteStream(name, options) {
                ++transfers
                assert.equal(path.basename(name), 'completed')
                return sftp.createWriteStream(name, options)
            },
        },
        process.platform === 'win32' ? 'win32' : 'posix'
    )
    const call = await connectTools(t, registerFileTools)
    for (const direction of ['upload', 'download']) {
        const target = path.join(root, `${direction}-target`)
        const args = {
            alias: 'fixture',
            direction,
            localPath: direction === 'upload' ? source : target,
            remotePath: direction === 'upload' ? target : source,
        }
        const allowed = await call('ssh_sync', { ...args, exclude: ['completed'], dryRun: true })
        assert.equal(allowed.success, true, JSON.stringify(allowed))
        assert.equal(allowed.preview.estimatedBytes, maxBytes)
        assert.equal(allowed.preview.maxBytes, maxBytes)
        for (const dryRun of [true, false]) {
            const before = transfers
            const result = await call('ssh_sync', { ...args, dryRun, verify: { sha256: true, maxTotalBytes: 1 } })
            assert.equal(result.success, false)
            assert.equal(result.transferSuccess, false)
            assert.equal(result.failureStage, 'sftp_traversal')
            assert.equal(result.code, 'SFTP_SYNC_BYTE_LIMIT')
            assert.equal(result.maxBytes, maxBytes)
            assert.equal(result.filesTransferred, dryRun ? 0 : 1)
            assert.equal(result.bytesTransferred, dryRun ? 0 : 1)
            assert.equal(transfers - before, dryRun ? 0 : 1)
        }
        assert.equal(fs.readFileSync(path.join(target, 'completed'), 'utf8'), 'x')
        assert.equal(fs.existsSync(path.join(target, 'nested', 'large')), false)
    }
    patch(t, sessionManager, 'getRemotePlatform', () => 'windows')
    const windows = await call('ssh_sync', {
        alias: 'fixture',
        direction: 'upload',
        localPath: source,
        remotePath: path.join(root, 'windows-target'),
        dryRun: true,
    })
    assert.equal(windows.success, false)
    assert.equal(windows.transferSuccess, false)
    assert.equal(windows.failureStage, 'sftp_traversal')
    assert.equal(windows.code, 'SFTP_SYNC_BYTE_LIMIT')
    assert.equal(windows.maxBytes, maxBytes)
    assert.equal(fs.existsSync(path.join(root, 'windows-target')), false)
})

test('recursive SFTP budgets streamed payload across files and counts completed bytes', async (t) => {
    patch(t, process.env, 'SSH_MCP_SFTP_MAX_BYTES', '12')
    patch(t, process.env, 'SSH_MCP_SFTP_PARALLEL', '2')
    const { syncFiles: limitedSync } = await import('../dist/file-ops.js?sftp-payload-budget')
    for (const direction of ['upload', 'download']) {
        await t.test(direction, async (t) => {
            const root = temporary(t)
            const source = path.join(root, 'source')
            const nested = path.join(source, 'nested')
            fs.mkdirSync(nested, { recursive: true })
            fs.writeFileSync(path.join(source, 'prefix'), 'abc')
            const names = ['left', 'right']
            for (const name of names) {
                fs.writeFileSync(path.join(nested, name), 'fresh')
            }

            // The directory scan has an older size; the file opened by the transfer has its current size.
            const scanned = new Set()
            if (direction === 'upload') {
                const lstat = fs.lstatSync
                patch(t, fs, 'lstatSync', (name, ...args) => {
                    const info = lstat(name, ...args)
                    if (typeof name === 'string' && path.dirname(name) === nested && !scanned.has(name)) {
                        scanned.add(name)
                        info.size = 2
                    }
                    return info
                })
                t.after(() => syncBuiltinESMExports())
                syncBuiltinESMExports()
            }
            sftpSession(
                t,
                () => {
                    const sftp = sftpFixture()
                    return {
                        ...sftp,
                        readdir(name, callback) {
                            sftp.readdir(name, (error, entries) => {
                                if (direction === 'download' && !error && path.normalize(name.toString()) === nested) {
                                    for (const entry of entries) {
                                        entry.attrs.size = 2
                                    }
                                }
                                callback(error, entries)
                            })
                        },
                    }
                },
                process.platform === 'win32' ? 'win32' : 'posix'
            )
            const run = (destination, options) =>
                limitedSync(
                    'fixture',
                    direction === 'upload' ? source : destination,
                    direction === 'upload' ? destination : source,
                    direction,
                    options
                )
            const single = await run(path.join(root, 'within-budget'), { exclude: ['right'] })
            assert.equal(single.success, true, JSON.stringify(single))
            assert.equal(single.filesTransferred, 2)
            assert.equal(single.bytesTransferred, 8)

            scanned.clear()
            const target = path.join(root, 'with-limit')
            if (direction === 'download') {
                fs.mkdirSync(path.join(target, 'nested'), { recursive: true })
                for (const name of names) {
                    fs.writeFileSync(path.join(target, 'nested', name), 'keep')
                }
            }
            const result = await run(target)
            assert.equal(result.success, false)
            assert.equal(result.code, 'SFTP_SYNC_BYTE_LIMIT')
            assert.equal(result.maxBytes, 12)
            assert.equal(result.filesTransferred, 2)
            assert.equal(result.bytesTransferred, 8)
            assert.equal(result.stats.failed, 1)
            assert.equal(fs.readFileSync(path.join(target, 'prefix'), 'utf8'), 'abc')
            const nestedTarget = path.join(target, 'nested')
            const copies = fs
                .readdirSync(nestedTarget)
                .map((name) => fs.readFileSync(path.join(nestedTarget, name)).toString('utf8'))
            assert.equal(copies.filter((payload) => payload === 'fresh').length, 1)
            if (direction === 'download') {
                assert.deepEqual(copies.sort(), ['fresh', 'keep'])
            }
        })
    }
})

test('N153 preview detects the transfer limit and a transfer reports any completed files', async (t) => {
    const fileLimit = Number(process.env.SSH_MCP_SFTP_MAX_FILES)
    if (Number.isInteger(fileLimit) && fileLimit > 0 && fileLimit !== 10_000) {
        t.skip('fixture exercises the default 10,000-file service limit')
        return
    }
    const root = temporary(t)
    const source = path.join(root, 'source')
    const target = path.join(root, 'missing', 'target')
    const subdir = path.join(source, 'nested')
    fs.mkdirSync(subdir, { recursive: true })
    fs.writeFileSync(path.join(source, 'completed'), 'done')
    const base = sftpFixture()
    let reads = 0
    let entries = 100
    sftpSession(t, {
        ...base,
        readdir(name, callback) {
            if (path.normalize(name) === subdir) {
                const attrs = fs.statSync(path.join(source, 'completed'))
                callback(
                    null,
                    Array.from({ length: entries }, (_, index) => ({ filename: `item-${index}`, attrs }))
                )
                return
            }
            base.readdir(name, callback)
        },
        createReadStream(name) {
            ++reads
            assert.equal(path.normalize(name), path.join(source, 'completed'))
            return fs.createReadStream(name)
        },
    })
    const call = await connectTools(t, registerFileTools)
    const args = {
        alias: 'fixture',
        direction: 'download',
        localPath: target,
        remotePath: source,
        verify: { maxEntries: 50_000 },
    }
    const sample = await call('ssh_sync', { ...args, verify: undefined, dryRun: true })
    assert.equal(sample.preview.fileCount, 101)
    assert.equal(sample.preview.estimatedBytes, 404)
    assert.equal(sample.preview.files.length, 100)
    assert.equal(sample.preview.truncated, true)
    entries = 10_000
    const preview = await call('ssh_sync', { ...args, dryRun: true })
    assert.equal(preview.success, false)
    assert.equal(preview.code, 'SFTP_SYNC_FILE_LIMIT')
    assert.equal(preview.maxFiles, 10_000)
    assert.equal(preview.filesTransferred, 0)
    assert.equal(reads, 0)
    assert.equal(fs.existsSync(target), false)
    const partial = await call('ssh_sync', args)
    assert.equal(partial.success, false)
    assert.equal(partial.code, 'SFTP_SYNC_FILE_LIMIT')
    assert.equal(partial.filesTransferred, 1)
    assert.equal(partial.bytesTransferred, 4)
    assert.equal(reads, 1)
    assert.equal(fs.readFileSync(path.join(target, 'completed'), 'utf8'), 'done')
})

test('N148/N254 a background sync survives the start and status requests and keeps its result', async (t) => {
    const root = temporary(t)
    const source = path.join(root, 'source')
    const remote = path.join(root, 'remote')
    fs.writeFileSync(source, 'transfer data')
    fs.mkdirSync(remote)
    let entered
    const startedWriting = new Promise((resolve) => {
        entered = resolve
    })
    let acknowledge
    const readyToClose = new Promise((resolve) => {
        acknowledge = resolve
    })
    const sftp = {
        ...sftpFixture(),
        createWriteStream(name, options) {
            const output = fs.createWriteStream(name, options)
            const emit = output.emit.bind(output)
            output.emit = (event, ...args) => {
                if (event === 'close') {
                    entered()
                    void readyToClose.then(() => emit(event, ...args))
                    return true
                }
                return emit(event, ...args)
            }
            return output
        },
    }
    t.after(acknowledge)
    sftpSession(t, sftp)
    patch(t, sessionManager, 'getSession', () => ({ config: {} }))
    const call = await connectTools(t, registerFileTools, registerOperationTools)
    const start = new AbortController()
    const operation = await call(
        'ssh_sync',
        {
            alias: 'fixture',
            localPath: source,
            remotePath: remote,
            direction: 'upload',
            background: true,
            operationTimeout: 5_000,
        },
        { signal: start.signal }
    )
    assert.equal(operation.status, 'starting')
    assert.equal(operation.kind, 'sync')
    assert.equal(operation.pid, null)
    await startedWriting
    start.abort(new Error('start request no longer needed'))
    const args = { operationId: operation.operationId }
    const current = await call('ssh_operation_status', { ...args, waitMs: 1 })
    assert.equal(current.status, 'running')
    assert.equal(current.waitTimedOut, true)
    assert.equal(current.lastProgress.transferred, 13)
    const cancelledWait = new AbortController()
    const waiting = call('ssh_operation_status', { ...args, waitMs: 5_000 }, { signal: cancelledWait.signal })
    const rejected = assert.rejects(waiting, /cancel/i)
    cancelledWait.abort(new Error('status request cancelled'))
    await rejected
    assert.equal((await call('ssh_operation_status', args)).status, 'running')
    acknowledge()
    const final = await call('ssh_operation_status', { ...args, waitMs: 5_000 })
    assert.equal(final.status, 'completed')
    assert.equal(final.waitTimedOut, false)
    const read = await call('ssh_operation_read', args)
    const result = JSON.parse(read.stdout)
    assert.equal(result.transferSuccess, true)
    assert.equal(result.filesTransferred, 1)
    assert.equal(fs.readFileSync(path.join(remote, 'source'), 'utf8'), 'transfer data')
    assert.equal((await call('ssh_operation_cancel', args)).cancellationStatus, 'not_applicable')
})

test('N254 cancelling a background sync with OPEN in flight preserves an unknown result', async (t) => {
    const root = temporary(t)
    const local = path.join(root, 'source')
    const remote = path.join(root, 'not-created')
    fs.writeFileSync(local, 'will not be sent')
    let openStarted
    const opened = new Promise((resolve) => {
        openStarted = resolve
    })
    const { SFTP } = sftpProtocol
    sftpSession(t, {
        ...sftpFixture(),
        incoming: { state: 'open' },
        outgoing: { state: 'open' },
        open(_name, _flags, _attributes, callback) {
            openStarted(callback)
        },
        createWriteStream: SFTP.prototype.createWriteStream,
        write() {
            assert.fail('late OPEN must not write after cancellation')
        },
    })
    patch(t, sessionManager, 'getSession', () => ({ config: {} }))
    const call = await connectTools(t, registerFileTools, registerOperationTools)
    const operation = await call('ssh_sync', {
        alias: 'fixture',
        localPath: local,
        remotePath: remote,
        direction: 'upload',
        background: true,
        operationTimeout: 5_000,
    })
    const lateOpen = await opened
    const args = { operationId: operation.operationId }
    const cancelled = await call('ssh_operation_cancel', args)
    assert.equal(cancelled.cancellationStatus, 'requested')
    const final = await call('ssh_operation_status', { ...args, waitMs: 5_000 })
    assert.equal(final.status, 'unknown')
    assert.equal(final.cancelRequested, true)
    const result = JSON.parse((await call('ssh_operation_read', args)).stdout)
    assert.equal(result.transferSuccess, false)
    assert.equal(result.filesTransferred, 0)
    assert.equal(result.operationStatus, 'unknown')
    lateOpen(null, Buffer.from('late-fixture-handle'))
    assert.equal(fs.existsSync(remote), false)
})

test(
    'R-SSH-01 cancelling after MKDIR dispatch keeps earlier files and the unknown directory outcome',
    { timeout: 10_000 },
    async (t) => {
        const root = temporary(t)
        const local = path.join(root, 'local')
        const remote = path.join(root, 'remote')
        const child = path.join(remote, 'pending')
        fs.mkdirSync(path.join(local, 'pending'), { recursive: true })
        fs.writeFileSync(path.join(local, 'completed.txt'), 'done')
        fs.writeFileSync(path.join(local, 'pending', 'not-sent.txt'), 'pending')
        fs.mkdirSync(remote)
        let sentMkdir
        const dispatched = new Promise((resolve) => {
            sentMkdir = resolve
        })
        const base = sftpFixture()
        const writes = []
        sftpSession(
            t,
            {
                ...base,
                mkdir(name, callback) {
                    assert.equal(path.normalize(name), child)
                    fs.mkdirSync(name)
                    sentMkdir(callback)
                },
                createWriteStream(name, options) {
                    writes.push(path.normalize(name))
                    return base.createWriteStream(name, options)
                },
            },
            process.platform === 'win32' ? 'win32' : 'posix'
        )
        patch(t, sessionManager, 'getSession', () => ({ config: {} }))
        const call = await connectTools(t, registerFileTools, registerOperationTools)
        const { operationId } = await call('ssh_sync', {
            alias: 'fixture',
            localPath: local,
            remotePath: remote,
            direction: 'upload',
            background: true,
            operationTimeout: 5_000,
        })
        const lateReply = await dispatched
        const args = { operationId }
        assert.equal(fs.readFileSync(path.join(remote, 'completed.txt'), 'utf8'), 'done')
        assert.equal((await call('ssh_operation_cancel', args)).cancellationStatus, 'requested')
        const final = await call('ssh_operation_status', { ...args, waitMs: 5_000 })
        assert.equal(final.status, 'unknown')
        assert.equal(final.cancelRequested, true)
        const result = JSON.parse((await call('ssh_operation_read', args)).stdout)
        assert.equal(result.success, false)
        assert.equal(result.transferSuccess, false)
        assert.equal(result.filesTransferred, 1)
        assert.equal(result.bytesTransferred, 4)
        assert.equal(result.operationStatus, 'unknown')
        assert.equal(result.failureStage, 'mkdir')
        assert.equal(path.normalize(result.mkdirPath), child)
        assert.equal(result.remotePath, remote)
        assert.equal(result.cancelled, true)
        lateReply(null)
        await new Promise((resolve) => setImmediate(resolve))
        assert.deepEqual(writes, [path.join(remote, 'completed.txt')])
    }
)

test('R-SSH-02 and R-SSH-03 background single-file downloads retain a completed transfer when later work stops', async (t) => {
    for (const interruption of ['disconnect', 'cancel-verification']) {
        await t.test(interruption, { timeout: 10_000 }, async (t) => {
            const root = temporary(t)
            const alias = `review-${interruption}`
            const remote = 'C:\\fixture\\sample.txt'
            const source = path.join(root, 'source.txt')
            const destination = path.join(root, 'local')
            const target = path.join(destination, 'sample.txt')
            fs.writeFileSync(source, 'done')
            fs.mkdirSync(destination)
            let blocked
            let hashStream
            const entered = new Promise((resolve) => {
                blocked = resolve
            })
            patch(t, sessionManager, 'persistSessions', () => {})
            sessionManager.sessions.set(alias, {
                backend: 'ssh2',
                connected: true,
                client: { end() {} },
                config: { host: 'example.invalid', username: 'fixture', remotePlatform: 'windows', agent: 'none' },
            })
            t.after(async () => {
                sessionManager.operationManager.markAliasDisconnected(alias)
                sessionManager.sessions.delete(alias)
                await sessionManager.operationManager.waitForSyncs()
            })
            patch(t, sessionManager, 'getSftp', async () => ({
                ...sftpFixture(),
                stat(name, callback) {
                    if (name === path.win32.dirname(remote)) {
                        fs.stat(root, callback)
                    } else {
                        assert.equal(name, remote)
                        if (interruption === 'disconnect' && fs.existsSync(target)) {
                            blocked()
                        } else {
                            fs.stat(source, callback)
                        }
                    }
                },
                createReadStream(name) {
                    assert.equal(name, remote)
                    if (interruption === 'cancel-verification' && fs.existsSync(target)) {
                        hashStream = new Readable({ read() {} })
                        blocked()
                        return hashStream
                    }
                    return fs.createReadStream(source)
                },
            }))
            const call = await connectTools(t, registerFileTools, registerOperationTools, registerConnectionTools)
            const started = await call('ssh_sync', {
                alias,
                localPath: destination,
                remotePath: remote,
                direction: 'download',
                background: true,
                operationTimeout: 5_000,
                ...(interruption === 'cancel-verification' ? { verify: { sha256: true } } : {}),
            })
            assert.equal(started.success, true, JSON.stringify(started))
            const { operationId } = started
            const watchdog = new AbortController()
            const gate = await Promise.race([
                entered.then(() => 'entered'),
                sessionManager.operationWait(operationId, 6_000, watchdog.signal).then(({ status }) => status),
            ])
            watchdog.abort()
            assert.equal(gate, 'entered', sessionManager.operationRead(operationId).stdout)
            assert.equal(fs.readFileSync(target, 'utf8'), 'done')
            const args = { operationId }
            if (interruption === 'disconnect') {
                assert.equal((await call('ssh_disconnect', { alias })).success, true)
                assert.throws(() => sessionManager.getRemotePathStyle(alias), /not found/)
            } else {
                assert.equal((await call('ssh_operation_cancel', args)).cancellationStatus, 'requested')
            }
            const final = await call('ssh_operation_status', { ...args, waitMs: 5_000 })
            const result = JSON.parse((await call('ssh_operation_read', args)).stdout)
            assert.equal(result.transferSuccess, true, JSON.stringify(result))
            assert.equal(result.filesTransferred, 1)
            assert.equal(result.bytesTransferred, 4)
            assert.equal(result.phaseStatus.operation, 'completed')
            if (interruption === 'disconnect') {
                assert.equal(final.status, 'completed')
                assert.equal(result.success, true)
                assert.equal(result.transportVerification.status, 'error')
            } else {
                assert.equal(final.status, 'cancelled')
                assert.equal(final.cancelRequested, true)
                assert.equal(result.success, false)
                assert.equal(result.cancelled, true)
                assert.equal(result.verificationStatus, 'error')
                assert.equal(result.verification.failureStage, 'verification_cancelled')
                assert.equal(hashStream.destroyed, true)
            }
        })
    }
})

test('B-07 foreground SFTP publication remains attributed to its original connection', { timeout: 5000 }, async (t) => {
    const root = temporary(t)
    const source = path.join(root, 'source.txt')
    const target = path.join(root, 'download.txt')
    fs.writeFileSync(source, 'from original session')
    const alias = 'publication-binding'
    const session = (host) => ({ client: { end() {} }, connected: true, config: { host, username: 'fixture' } })
    sessionManager.sessions.set(alias, session('original.example.invalid'))
    patch(t, sessionManager, 'persistSessions', () => {})
    t.after(() => sessionManager.sessions.delete(alias))
    let replacementRequests = 0
    patch(t, sessionManager, 'getSftp', async () => {
        if (sessionManager.getSession(alias).config.host === 'replacement.example.invalid') {
            ++replacementRequests
        }
        return sftpFixture()
    })
    const rename = filePromises.rename
    patch(t, filePromises, 'rename', async (from, to) => {
        await rename(from, to)
        assert.equal(to, target)
        assert.equal(sessionManager.disconnect(alias), true)
        sessionManager.sessions.set(alias, session('replacement.example.invalid'))
    })
    const call = await connectTools(t, registerFileTools)
    const result = await call('ssh_sync', {
        alias,
        direction: 'download',
        localPath: target,
        remotePath: source,
        verify: { sha256: true },
    })
    assert.equal(result.success, false, JSON.stringify(result))
    assert.equal(result.transferSuccess, true)
    assert.equal(result.phaseStatus.operation, 'completed')
    assert.equal(result.verification.failureStage, 'verification_session_changed')
    assert.equal(result.transportVerification.failureStage, 'verification_session_changed')
    assert.equal(result.transportVerification.remote, undefined)
    assert.equal(result.cancelled, undefined)
    assert.equal(replacementRequests, 0)
    assert.equal(fs.readFileSync(target, 'utf8'), 'from original session')
})

test('incremental SSH-01: every OpenSSH manifest stage receives cancellation', { timeout: 5000 }, async (t) => {
    for (const blocked of ['capture', 'stat', 'consume', 'hash']) {
        await t.test(blocked, async () => {
            const controller = new AbortController()
            let enter
            const entered = new Promise((resolve) => {
                enter = resolve
            })
            const calls = []
            const step = (name, signal, value) => {
                calls.push(name)
                assert.equal(signal, controller.signal)
                if (name === blocked) {
                    enter()
                    return new Promise((_resolve, reject) =>
                        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
                    )
                }
                return Promise.resolve(value)
            }
            const connection = {
                capture(_command, _timeout, _limit, signal) {
                    return step('capture', signal, Buffer.from('/synthetic\0'))
                },
                stat(_path, _timeout, _follow, signal) {
                    return step('stat', signal, { mode: 0o040755 })
                },
                consume(_command, callback, _timeout, signal) {
                    if (blocked !== 'consume') {
                        callback(
                            Buffer.from(
                                [
                                    '',
                                    'd',
                                    '0',
                                    '755',
                                    '1',
                                    '/synthetic',
                                    'item',
                                    'f',
                                    '4',
                                    '644',
                                    '1',
                                    '/synthetic/item',
                                    '',
                                ].join('\0')
                            )
                        )
                    }
                    return step('consume', signal)
                },
                hashFile(_path, _algorithm, _timeout, _limit, _size, signal) {
                    return step('hash', signal, 'synthetic-hash')
                },
            }
            const pending = createOpenSshDirectoryManifest(
                connection,
                '/synthetic',
                { sha256: true },
                3000,
                undefined,
                false,
                { deadline: Date.now() + 3000, signal: controller.signal }
            )
            const rejected = assert.rejects(pending, /manifest cancelled/)
            await entered
            controller.abort(new Error('manifest cancelled'))
            await rejected
            assert.equal(calls.at(-1), blocked)
        })
    }
})

test('incremental SSH-02: concurrent cancellation retains unacknowledged uploads', { timeout: 5000 }, async (t) => {
    const root = temporary(t)
    const source = path.join(root, 'source')
    fs.mkdirSync(source)
    for (const name of ['a', 'b', 'c', 'd']) {
        fs.writeFileSync(path.join(source, name), name)
    }
    let dispatched
    const sent = new Promise((resolve) => {
        dispatched = resolve
    })
    const target = '/synthetic-target'
    const outstanding = new Set()
    let completed = false
    const checkReady = () => {
        if (outstanding.size === 2 && completed) {
            setImmediate(dispatched)
        }
    }
    const sftp = {
        stat(name, callback) {
            if (name === target || name === '/') {
                callback(null, { mode: 0o040755, size: 0, uid: 1, gid: 1, mtime: 0, atime: 0 })
            } else if (!name.endsWith('/a')) {
                callback(Object.assign(new Error('missing'), { code: 2 }))
            }
        },
        open(name, _flags, _mode, callback) {
            callback(null, Buffer.from(name))
        },
        write(handle, _buffer, _offset, length, _position, callback) {
            const name = handle.toString()
            if (name.endsWith('/d')) {
                callback(null, length)
            } else {
                outstanding.add(name)
                checkReady()
            }
        },
        close(_handle, callback) {
            callback(null)
            completed = true
            checkReady()
        },
        createWriteStream(name, options) {
            let handle
            this.open(name, options.flags, options.mode, (error, value) => {
                assert.ifError(error)
                handle = value
            })
            const write = (chunk, callback) => this.write(handle, chunk, 0, chunk.length, 0, callback)
            const close = (callback) => this.close(handle, callback)
            return new Writable({
                write(chunk, _encoding, callback) {
                    write(chunk, callback)
                },
                final(callback) {
                    close(callback)
                },
            })
        },
        end() {},
    }
    sftpSession(t, sftp)
    patch(t, sessionManager, 'getSession', () => ({}))
    const sync = handlers(registerFileTools).get('ssh_sync')
    const started = content(
        await sync({
            alias: 'concurrent-synthetic',
            localPath: source,
            remotePath: target,
            direction: 'upload',
            background: true,
            operationTimeout: 3000,
        })
    )
    assert.equal(started.success, true)
    await sent
    assert.equal((await sessionManager.operationCancel(started.operationId)).cancellationStatus, 'requested')
    const final = await sessionManager.operationWait(started.operationId, 2000)
    const result = JSON.parse(sessionManager.operationRead(started.operationId).stdout)
    assert.equal(final.status, 'unknown')
    assert.equal(result.success, false)
    assert.equal(result.cancelled, true)
    assert.equal(result.operationStatus, 'unknown')
    assert.equal(result.filesTransferred, 1)
    assert.deepEqual(result.uncertainWrites.map((write) => write.remotePath).sort(), [`${target}/b`, `${target}/c`])
})

test(
    'incremental SSH-03: shutdown waits for owned transfer and leaves external process alive',
    { timeout: 10000, skip: process.platform === 'win32' },
    async (t) => {
        const root = temporary(t)
        const source = path.join(root, 'source')
        fs.writeFileSync(source, 'synthetic')
        sftpSession(t, sftpFixture())
        patch(t, sessionManager, 'getExternalTransferCapability', () => ({
            host: 'synthetic',
            username: 'fixture',
            port: 22,
            rsyncEligible: true,
            rsyncTarget: { address: '127.0.0.1', hostPublicKey: 'ssh-ed25519 fixture-public-key' },
            decisionReason: 'fixture',
            commandShell: 'posix',
        }))
        patch(t, sessionManager, 'exec', async () => ({ success: true, exitCode: 0, stdout: 'rsync', stderr: '' }))
        const spawn = childProcess.spawn
        const env = { PATH: '/usr/bin:/bin', HOME: root }
        const external = spawn(process.execPath, ['-e', 'process.stdout.write("ready"); setInterval(() => {}, 1000)'], {
            env,
            stdio: ['ignore', 'pipe', 'ignore'],
        })
        t.after(() => external.kill('SIGKILL'))
        await new Promise((resolve) => external.stdout.once('data', resolve))
        let owned
        let shutdownCompleted = false
        let ready
        const started = new Promise((resolve) => {
            ready = resolve
        })
        patch(t, childProcess, 'spawn', (command, args, options) => {
            if (command === 'rsync') {
                owned = spawn(
                    process.execPath,
                    [
                        '-e',
                        "require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], " +
                            "{ stdio: 'inherit' }); process.stdout.write('>f+++++++++ partial\\n'); " +
                            'setInterval(() => {}, 1000)',
                    ],
                    { ...options, env }
                )
                owned.stdout.once('data', ready)
                return owned
            }
            const child = new EventEmitter()
            child.stdout = new PassThrough()
            child.stderr = new PassThrough()
            child.kill = () => true
            setImmediate(() => child.emit('close', 0))
            return child
        })
        syncBuiltinESMExports()
        t.after(() => {
            syncBuiltinESMExports()
            if (!shutdownCompleted && owned?.pid) {
                try {
                    process.kill(-owned.pid, 'SIGKILL')
                } catch (error) {
                    if (error.code !== 'ESRCH') {
                        throw error
                    }
                }
            }
        })
        const pending = syncFiles('shutdown-synthetic', source, '/synthetic', 'upload', { operationTimeout: 5000 })
        await started
        await sessionManager.disconnectAll()
        shutdownCompleted = true
        const result = await pending
        assert.equal(result.operationStatus, 'unknown')
        assert.equal(result.cancelled, true)
        assert.equal(result.stats.added, 1)
        assert.ok(owned.exitCode !== null || owned.signalCode !== null)
        assert.equal(external.exitCode, null)
        assert.equal(external.signalCode, null)
    }
)

test(
    'R-08 shutdown drains standalone downloads and confirmed upload temporary files',
    { timeout: 5000, skip: process.platform === 'win32' },
    async (t) => {
        const root = temporary(t)
        const source = path.join(root, 'source')
        const download = path.join(root, 'download')
        const upload = path.join(root, 'upload')
        fs.writeFileSync(source, 'new content')
        fs.writeFileSync(download, 'keep download')
        patch(t, sessionManager, 'persistSessions', () => {})
        const tools = handlers(registerFileTools)
        let uploadTemp
        const verification = deferred()
        const removal = deferred()
        const downloadOpen = deferred()
        const downloadClose = deferred()
        let uploadCloseCount = 0
        const fileWriter = fs.createWriteStream
        patch(t, fs, 'createWriteStream', (name, options) => {
            if (String(name).startsWith(path.join(root, '.download.mcp-tmp-'))) {
                fs.writeFileSync(name, 'in progress', { flag: 'wx' })
                return new Writable({
                    write(_chunk, _encoding, callback) {
                        callback()
                    },
                    destroy(error, callback) {
                        downloadClose.resolve(() => callback(error))
                    },
                })
            }
            return fileWriter(name, options)
        })
        syncBuiltinESMExports()
        t.after(() => syncBuiltinESMExports())
        sessionManager.sessions.set('standalone-upload', {
            config: { host: 'upload.example.invalid', username: 'fixture' },
            connected: true,
            client: {
                end() {
                    ++uploadCloseCount
                },
                sftp(callback) {
                    callback(null, {
                        ...sftpFixture(),
                        stat(name, done) {
                            if (name === uploadTemp) {
                                verification.resolve(() => fs.stat(name, done))
                            } else {
                                fs.stat(name, done)
                            }
                        },
                        createWriteStream(name, options) {
                            uploadTemp = name
                            return fileWriter(name, options)
                        },
                        unlink(name, done) {
                            assert.equal(name, uploadTemp)
                            removal.resolve(() => fs.unlink(name, done))
                        },
                    })
                },
            },
        })
        sessionManager.sessions.set('standalone-download', {
            config: { host: 'download.example.invalid', username: 'fixture' },
            connected: true,
            client: {
                end() {},
                sftp(callback) {
                    callback(null, {
                        ...sftpFixture(),
                        createReadStream() {
                            return new Readable({
                                read() {
                                    downloadOpen.resolve()
                                },
                            })
                        },
                    })
                },
            },
        })
        t.after(() => {
            sessionManager.sessions.delete('standalone-upload')
            sessionManager.sessions.delete('standalone-download')
        })
        const sending = tools.get('ssh_upload')({
            alias: 'standalone-upload',
            localPath: source,
            remotePath: upload,
            atomic: true,
            verifySize: true,
            timeout: 2000,
        })
        const receiving = tools.get('ssh_download')({
            alias: 'standalone-download',
            localPath: download,
            remotePath: source,
            timeout: 2000,
        })
        let drained = false
        const beforeResponse = (stage, response, description) =>
            Promise.race([
                stage.promise,
                response.then((result) =>
                    assert.fail(`Transfer finished before ${description}: ${result.content[0].text}`)
                ),
            ])
        const [finishVerification] = await Promise.all([
            beforeResponse(verification, sending, 'upload verification'),
            beforeResponse(downloadOpen, receiving, 'download streaming'),
        ])
        const shutdown = sessionManager.disconnectAll().then(() => {
            drained = true
        })
        const [finishRemoval, finishClose] = await Promise.all([
            beforeResponse(removal, sending, 'remote cleanup'),
            beforeResponse(downloadClose, receiving, 'local close'),
        ])
        t.after(() => {
            if (!drained) {
                finishRemoval()
                finishClose()
            }
        })
        assert.equal(drained, false)
        assert.equal(uploadCloseCount, 0)
        assert.equal(fs.existsSync(uploadTemp), true)
        finishVerification()
        finishRemoval()
        assert.equal(content(await sending).targetReplaced, false)
        assert.equal(drained, false)
        finishClose()
        await shutdown
        assert.equal(content(await receiving).targetReplaced, false)
        assert.equal(uploadCloseCount, 1)
        assert.deepEqual(fs.readdirSync(root).sort(), ['download', 'source'])
        assert.equal(fs.readFileSync(download, 'utf8'), 'keep download')
    }
)

test('R-09 Windows private file ACL stays on the creation generation', async (t) => {
    let acquisitions = 0
    patch(t, sessionManager, 'getSftp', async () => {
        ++acquisitions
        return {
            createWriteStream() {
                const stream = new Writable({
                    write(_chunk, _encoding, done) {
                        done()
                    },
                })
                stream.once('close', () => clearRsyncCache('private-file'))
                return stream
            },
            end() {},
            unlink() {
                assert.fail('replacement generation must not clean the file')
            },
        }
    })
    patch(t, sessionManager, 'execWindowsControl', () => assert.fail('replacement generation must not set the ACL'))
    await assert.rejects(prepareWindowsRemotePrivateFile('private-file', '/owned'), /session changed/)
    assert.equal(acquisitions, 1)
})

test('incremental SSH-04: script cleanup remains bound to the originating session', { timeout: 5000 }, async (t) => {
    const root = temporary(t)
    const sftp = sftpFixture()
    let removed = 0
    sftp.unlink = () => {
        ++removed
    }
    sftpSession(t, sftp)
    patch(t, sessionManager, 'listSessionDetails', () => [])
    let scriptPath
    let fails = false
    let rebindAtCreation = false
    patch(t, sessionManager, 'exec', async (alias, command) => {
        if (command.startsWith('mktemp ')) {
            fs.writeFileSync(scriptPath, '')
            if (rebindAtCreation) {
                clearRsyncCache(alias)
            }
            return { success: true, stdout: `${scriptPath}\n`, stderr: '', exitCode: 0 }
        }
        if (command.startsWith('chmod ')) {
            return { success: true, stdout: '', stderr: '', exitCode: 0 }
        }
        clearRsyncCache(alias)
        if (fails) {
            throw new Error('synthetic execution failure')
        }
        return { success: true, stdout: '', stderr: '', exitCode: 0 }
    })
    const execute = handlers(registerExecTools).get('ssh_exec_script')
    for (const shouldFail of [false, true]) {
        fails = shouldFail
        scriptPath = path.join(root, `script-${shouldFail}`)
        const result = content(await execute({ alias: 'script-synthetic', script: 'printf safe' }))
        assert.equal(result.success, !shouldFail)
        assert.match(result.cleanupWarning, /SSH session changed/)
        assert.equal(removed, 0)
        assert.equal(fs.existsSync(scriptPath), true)
    }
    rebindAtCreation = true
    scriptPath = path.join(root, 'rebound-before-upload')
    const rebound = content(await execute({ alias: 'script-synthetic', script: 'printf safe' }))
    assert.equal(rebound.success, false)
    assert.match(rebound.error, /SSH session changed/)
    assert.match(rebound.cleanupWarning, /SSH session changed/)
    assert.equal(fs.readFileSync(scriptPath, 'utf8'), '')
    assert.equal(removed, 0)
})

test(
    'incremental SSH-05: download ACL respects the remaining deadline and cancellation',
    { timeout: 5000 },
    async (t) => {
        const root = temporary(t)
        const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')
        Object.defineProperty(process, 'platform', { configurable: true, value: 'win32' })
        t.after(() => Object.defineProperty(process, 'platform', originalPlatform))
        const now = Date.now
        let elapsed = 0
        let elapsedAfterOpen = 80
        t.mock.method(Date, 'now', () => now() + elapsed)
        const open = filePromises.open
        patch(t, filePromises, 'open', async (...args) => {
            const handle = await open(...args)
            elapsed = elapsedAfterOpen
            return handle
        })
        const controller = new AbortController()
        let start
        const started = new Promise((resolve) => {
            start = resolve
        })
        let child
        let launches = 0
        let terminations = 0
        let aclTimeout
        const originalTimeout = globalThis.setTimeout
        patch(t, globalThis, 'setTimeout', (callback, timeout, ...args) => {
            if (child && aclTimeout === undefined) {
                aclTimeout = timeout
            }
            return originalTimeout(callback, timeout, ...args)
        })
        patch(t, childProcess, 'spawn', (command, args) => {
            ++launches
            assert.equal(command, 'powershell.exe')
            assert.ok(args.includes('-EncodedCommand'))
            child = new EventEmitter()
            child.stdout = new PassThrough()
            child.stderr = new PassThrough()
            child.pid = 424242
            child.exitCode = null
            child.kill = () => assert.fail('taskkill must stop the owned process tree')
            start()
            return child
        })
        patch(t, childProcess, 'spawnSync', (command, args) => {
            ++terminations
            assert.equal(command, 'taskkill.exe')
            assert.deepEqual(args, ['/PID', '424242', '/T', '/F'])
            setImmediate(() => child.emit('close', null))
            return { status: 0 }
        })
        syncBuiltinESMExports()
        t.after(() => syncBuiltinESMExports())
        const sftp = {
            stat(_name, callback) {
                callback(null, { size: 4 })
            },
            createReadStream() {
                assert.fail('cancelled ACL must not start download')
            },
            end() {},
        }
        sftpSession(t, sftp)
        const target = path.join(root, 'download')
        const pending = downloadFile(
            'acl-synthetic',
            '/synthetic',
            target,
            undefined,
            undefined,
            controller.signal,
            300
        )
        const rejected = assert.rejects(pending, /ACL cancelled/)
        await started
        assert.ok(aclTimeout > 0 && aclTimeout <= 220, `unexpected ACL timeout ${aclTimeout}`)
        controller.abort(new Error('ACL cancelled'))
        await rejected
        assert.equal(terminations, 1)
        assert.equal(fs.existsSync(target), false)
        assert.deepEqual(fs.readdirSync(root), [])

        elapsed = 0
        elapsedAfterOpen = 350
        await assert.rejects(
            downloadFile('acl-synthetic', '/synthetic', target, undefined, undefined, undefined, 300),
            /timed out/
        )
        assert.equal(launches, 1)
        assert.deepEqual(fs.readdirSync(root), [])
    }
)

test(
    'B-08 Windows rsync key ACL is conditional, asynchronous and bounded by the sync deadline',
    { timeout: 5000 },
    async (t) => {
        const root = temporary(t)
        const source = path.join(root, 'local')
        const key = path.join(root, 'key')
        fs.writeFileSync(source, 'payload')
        fs.writeFileSync(key, 'synthetic key path')
        const platform = Object.getOwnPropertyDescriptor(process, 'platform')
        Object.defineProperty(process, 'platform', { configurable: true, value: 'win32' })
        t.after(() => Object.defineProperty(process, 'platform', platform))
        const alias = 'windows-key-eligibility'
        const config = { host: 'example.invalid', username: 'fixture', privateKeyPath: key, agent: 'none' }
        const session = {
            client: { end() {} },
            connected: true,
            config,
            rsyncTarget: { address: '127.0.0.1', hostPublicKey: 'ssh-ed25519 fixture-public-key' },
        }
        sessionManager.sessions.set(alias, session)
        t.after(() => sessionManager.sessions.delete(alias))
        patch(t, sessionManager, 'getSftp', async () => sftpFixture())
        patch(t, sessionManager, 'exec', () => assert.fail('rsync probe must not run without completed key preflight'))
        let launches = 0
        let stopped = 0
        let onStart
        patch(t, childProcess, 'spawnSync', () => assert.fail('rsync eligibility must not block the event loop'))
        patch(t, childProcess, 'spawn', (command, args, options) => {
            ++launches
            assert.equal(command, 'powershell.exe')
            assert.ok(args.includes('-NoProfile'))
            assert.ok(!Object.keys(options.env).some((name) => name.toLowerCase() === 'psmodulepath'))
            const script = Buffer.from(args.at(-1), 'base64').toString('utf16le')
            assert.ok(script.includes(key))
            assert.ok(!script.includes('Set-Acl'))
            const child = new EventEmitter()
            child.stdout = new PassThrough()
            child.stderr = new PassThrough()
            child.pid = 424242
            child.exitCode = null
            child.kill = () => {
                ++stopped
                setImmediate(() => child.emit('close', null))
                return true
            }
            onStart(child)
            return child
        })
        syncBuiltinESMExports()
        t.after(() => syncBuiltinESMExports())
        const sync = handlers(registerFileTools).get('ssh_sync')
        const args = {
            alias,
            direction: 'upload',
            localPath: source,
            remotePath: path.join(root, 'remote'),
            dryRun: true,
        }
        const unavailable = content(await sync({ ...args }))
        assert.equal(unavailable.success, true, JSON.stringify(unavailable))
        assert.equal(unavailable.decisionReason, 'rsync_profile_required_for_windows')
        config.rsyncProfile = 'native-win32'
        config.jumpHost = { host: 'jump.example.invalid', username: 'fixture' }
        assert.equal(
            (await sessionManager.getExternalTransferCapability(alias)).decisionReason,
            'jump_host_route_requires_live_ssh_session'
        )
        assert.equal(launches, 0)
        delete config.jumpHost

        onStart = (child) =>
            setImmediate(() => {
                child.stdout.write('usable\n')
                child.emit('close', 0)
            })
        const eligible = await sessionManager.getExternalTransferCapability(alias)
        assert.equal(eligible.rsyncEligible, true)
        assert.equal(eligible.keyPath, key)
        assert.equal(eligible.agent, 'none')
        const endpoint = session.rsyncTarget
        delete session.rsyncTarget
        const sameSession = content(await sync({ ...args }))
        assert.equal(sameSession.success, true)
        assert.equal(sameSession.transport, 'sftp')
        assert.equal(sameSession.decisionReason, 'rsync_session_identity_unavailable')
        session.rsyncTarget = endpoint

        const controller = new AbortController()
        onStart = () => setImmediate(() => controller.abort(new Error('fixture cancellation')))
        const cancelled = content(await sync({ ...args }, { signal: controller.signal }))
        assert.equal(cancelled.cancelled, true)
        assert.equal(cancelled.timedOut, undefined)
        assert.equal(stopped, 1)

        t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
        onStart = () => setImmediate(() => t.mock.timers.tick(51))
        const timeout = content(await sync({ ...args, operationTimeout: 50, preflightTimeout: 5000 }))
        assert.equal(timeout.timedOut, true)
        assert.equal(timeout.cancelled, undefined)
        assert.equal(stopped, 2)
        assert.equal(launches, 4)

        const preflight = content(await sync({ ...args, operationTimeout: 5000, preflightTimeout: 50 }))
        assert.equal(preflight.success, true)
        assert.equal(preflight.transport, 'sftp')
        assert.equal(preflight.decisionReason, 'rsync_preflight_timeout')
        assert.equal(preflight.rsyncProbe.status, 'timeout')
        assert.equal(preflight.phaseStatus.capabilityPreflight, 'failed')
        assert.equal(stopped, 3)
    }
)

test('A-03 OpenSSH rsync preflight distinguishes timeout, missing rsync and cancellation', async (t) => {
    for (const scenario of [
        'preflight deadline',
        'operation deadline',
        'utility deadline',
        'utility result after deadline',
        'local preflight deadline',
        'local operation deadline',
        'missing rsync',
        'cancelled',
    ]) {
        await t.test(scenario, { timeout: 5000 }, async (t) => {
            const overall = scenario.endsWith('operation deadline')
            const utilities = scenario.startsWith('utility ')
            const lateUtility = scenario === 'utility result after deadline'
            const localProbe = scenario.startsWith('local ')
            const root = temporary(t)
            const source = path.join(root, 'source')
            fs.writeFileSync(source, 'fixture')
            t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
            const probeStarted = deferred()
            let queries = 0
            const transport = {
                assertCurrent() {},
                isAlive: () => true,
                stat: async () => {
                    t.mock.timers.tick(7)
                    return fs.statSync(root)
                },
                capture: OpenSshConnection.prototype.capture,
                consume: OpenSshConnection.prototype.consume,
                open(command) {
                    ++queries
                    const stream = new PassThrough()
                    stream.stderr = new PassThrough()
                    stream.close = () => stream.destroy()
                    if (command.startsWith('command -v find stat head realpath') && !utilities) {
                        setImmediate(() => {
                            t.mock.timers.tick(11)
                            stream.emit('close', 0)
                        })
                    } else {
                        assert.match(command, utilities ? /^command -v find stat head realpath/ : /command -v rsync$/)
                        probeStarted.resolve(stream)
                    }
                    return stream
                },
                close: () => assert.fail('preflight must preserve the OpenSSH master'),
            }
            const alias = `openssh-rsync-${scenario.replaceAll(' ', '-')}`
            sessionManager.sessions.set(alias, {
                backend: 'openssh',
                connected: true,
                config: { host: 'example.invalid', username: 'fixture' },
                transport,
            })
            t.after(() => {
                sessionManager.sessions.delete(alias)
                clearRsyncCache(alias)
            })
            patch(t, sessionManager, 'getSftp', () => assert.fail('OpenSSH preflight must not fall back to SFTP'))
            const localStarted = deferred()
            let localStops = 0
            patch(t, childProcess, 'spawn', (command, args) => {
                assert.ok(localProbe, 'no local program or transfer should start')
                assert.ok(command === 'which' || command === 'where')
                assert.deepEqual(args, ['rsync'])
                const child = new EventEmitter()
                child.stdout = new PassThrough()
                child.stderr = new PassThrough()
                child.kill = () => {
                    ++localStops
                    setImmediate(() => child.emit('close', null))
                }
                localStarted.resolve(true)
                return child
            })
            syncBuiltinESMExports()
            t.after(() => syncBuiltinESMExports())

            const controller = new AbortController()
            const args = {
                alias,
                direction: 'upload',
                localPath: source,
                remotePath: '/fixture/target',
                preflightTimeout: 50,
                operationTimeout: overall ? 50 : 5000,
            }
            const pending = overall
                ? (async () => {
                      const call = await connectTools(t, registerFileTools, registerOperationTools)
                      const { operationId } = await call('ssh_sync', { ...args, background: true })
                      assert.equal((await call('ssh_operation_status', { operationId, waitMs: 2000 })).status, 'failed')
                      return JSON.parse((await call('ssh_operation_read', { operationId })).stdout)
                  })()
                : handlers(registerFileTools)
                      .get('ssh_sync')(args, { signal: controller.signal })
                      .then((response) => {
                          assert.equal(response.isError, true, JSON.stringify(content(response)))
                          return content(response)
                      })
            const probe = await Promise.race([probeStarted.promise, pending.then(() => null)])
            assert.ok(probe, 'the capability check must start before the fixture completes it or advances time')
            const budget = utilities ? 50 : overall ? 32 : 39
            if (scenario === 'missing rsync') {
                probe.emit('close', 1)
            } else if (scenario === 'cancelled') {
                controller.abort(new Error('fixture cancellation'))
            } else if (lateUtility) {
                t.mock.timers.setTime(Date.now() + budget + 1)
                assert.equal(probe.destroyed, false)
                probe.emit('close', 0)
            } else {
                if (localProbe) {
                    probe.write('/fixture/rsync')
                    probe.emit('close', 0)
                    assert.equal(await Promise.race([localStarted.promise, pending.then(() => false)]), true)
                }
                t.mock.timers.tick(budget - 1)
                if (localProbe) {
                    assert.equal(localStops, 0)
                } else {
                    assert.equal(probe.destroyed, false)
                }
                t.mock.timers.tick(1)
            }
            const result = await pending
            assert.equal(result.success, false)
            assert.equal(result.transferSuccess, false)
            assert.equal(result.failureStage, 'preflight')
            assert.equal(result.operationStatus, 'failed')
            assert.equal(queries, utilities ? 1 : 2)
            assert.equal(sessionManager.getOpenSshConnection(alias), transport)
            if (scenario === 'missing rsync') {
                assert.equal(result.timedOut, undefined)
                assert.deepEqual(result.details, {
                    code: 'unsupported_backend',
                    backend: 'openssh',
                    capability: 'rsync',
                    retryable: false,
                })
            } else if (scenario === 'cancelled') {
                assert.equal(result.cancelled, true)
                assert.equal(result.timedOut, undefined)
                assert.equal(probe.destroyed, true)
            } else {
                assert.equal(result.details?.code, 'openssh_timeout', JSON.stringify(result))
                assert.equal(result.details.backend, 'openssh')
                assert.equal(result.details.operationStatus, 'failed')
                assert.equal(result.timedOut, true)
                assert.equal(result.timeout, budget)
                assert.equal(result.cancelled, undefined)
                if (localProbe) {
                    assert.equal(localStops, 1)
                } else if (!lateUtility) {
                    assert.equal(probe.destroyed, true)
                }
                assert.deepEqual(result.phaseStatus, {
                    capabilityPreflight: 'failed',
                    connect: 'not_applicable',
                    operation: 'failed',
                })
                const elapsed = (overall ? 43 : 50) + (lateUtility ? 1 : 0)
                assert.deepEqual(result.phaseDurations, {
                    capabilityPreflight: elapsed,
                    operation: 0,
                    total: elapsed + 7,
                })
            }
        })
    }
})

test('R-10 remote and local rsync probes share the remaining preflight budget', { timeout: 5000 }, async (t) => {
    const root = temporary(t)
    const source = path.join(root, 'source')
    fs.writeFileSync(source, 'synthetic')
    sftpSession(t, () => sftpFixture(), process.platform === 'win32' ? 'win32' : 'posix')
    patch(t, sessionManager, 'getExternalTransferCapability', () => ({
        host: 'example.invalid',
        username: 'fixture',
        port: 22,
        rsyncEligible: true,
        decisionReason: 'fixture',
    }))
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
    patch(t, sessionManager, 'exec', async (_alias, _command, options) => {
        assert.equal(options.timeout, 100)
        t.mock.timers.tick(75)
        return { success: true, exitCode: 0, stdout: 'rsync', stderr: '' }
    })
    const started = deferred()
    let stops = 0
    patch(t, childProcess, 'spawn', (command) => {
        assert.ok(command === 'which' || command === 'where')
        const child = new EventEmitter()
        child.stdout = new PassThrough()
        child.stderr = new PassThrough()
        child.kill = () => {
            ++stops
            setImmediate(() => child.emit('close', null))
        }
        started.resolve()
        return child
    })
    syncBuiltinESMExports()
    t.after(() => syncBuiltinESMExports())
    const pending = syncFiles('shared-preflight', source, path.join(root, 'target'), 'upload', {
        dryRun: true,
        preflightTimeout: 100,
        operationTimeout: 5000,
    })
    await started.promise
    t.mock.timers.tick(24)
    assert.equal(stops, 0)
    t.mock.timers.tick(2)
    const result = await pending
    assert.equal(stops, 1)
    assert.equal(result.success, true)
    assert.equal(result.transport, 'sftp')
    assert.equal(result.fallbackReason, 'local_rsync_preflight_timeout')
    assert.equal(result.phaseStatus.capabilityPreflight, 'failed')
    assert.equal(fs.existsSync(path.join(root, 'target')), false)
})

test('R-10 Windows SSH and its rsync command share the original preflight deadline', async (t) => {
    for (const scenario of ['expires-during-probe', 'expires-during-connect', 'identity-mismatch', 'within-budget']) {
        await t.test(scenario, { timeout: 5000 }, async (t) => {
            const root = temporary(t)
            const source = path.join(root, 'source')
            const target = path.join(root, 'target')
            fs.writeFileSync(source, 'fixture data')
            const style = process.platform === 'win32' ? 'win32' : 'posix'
            sftpSession(t, () => sftpFixture(), style)
            const alias = `rsync-probe-${scenario}`
            const sftpStarted = deferred()
            const sftpReady = deferred()
            patch(t, sessionManager, 'getSftp', async (actualAlias) => {
                assert.equal(actualAlias, alias)
                sftpStarted.resolve()
                await sftpReady.promise
                return sftpFixture()
            })
            t.after(() => clearRsyncCache(alias))
            patch(t, sessionManager, 'getExternalTransferCapability', () => ({
                host: 'example.invalid',
                username: 'fixture',
                port: 22,
                rsyncEligible: true,
                rsyncTarget: { address: '127.0.0.1', hostPublicKey: 'ssh-ed25519 fixture-public-key' },
                commandShell: 'powershell',
                remotePathStyle: style,
                decisionReason: 'fixture',
            }))
            t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
            patch(t, sessionManager, 'exec', async (_alias, _command, options) => {
                assert.equal(options.timeout, 100)
                t.mock.timers.tick(55)
                return { success: true, exitCode: 0, stdout: 'rsync', stderr: '' }
            })
            const connect = deferred()
            const version = deferred()
            let versionProbes = 0
            let payloads = 0
            let stops = 0
            const controller = new AbortController()
            t.after(() => controller.abort(new Error('fixture finished')))
            patch(t, childProcess, 'spawn', (command, args) => {
                const child = new EventEmitter()
                child.stdin = new PassThrough()
                child.stdout = new PassThrough()
                child.stderr = new PassThrough()
                child.kill = () => {
                    ++stops
                    setImmediate(() => child.emit('close', null))
                    return true
                }
                setImmediate(() => {
                    child.emit('spawn')
                    if (command === 'ssh') {
                        assert.equal(args[0], '-F')
                        assert.equal(args.at(-2), 'fixture@mcp-ssh-rsync')
                        const config = fs.readFileSync(args[1], 'utf8')
                        assert.match(config, /^HostName 127\.0\.0\.1$/m)
                        assert.match(config, /^StrictHostKeyChecking yes$/m)
                        if (args.at(-1).endsWith(' --version')) {
                            ++versionProbes
                            version.resolve(child)
                            return
                        }
                        connect.resolve(child)
                        return
                    } else if (command === 'rsync') {
                        assert.ok(args.includes('--dry-run'))
                        ++payloads
                        t.mock.timers.tick(7)
                    } else if (command === 'powershell.exe') {
                        child.stdout.write('verified\n')
                    } else {
                        assert.ok(['which', 'where'].includes(command))
                    }
                    child.emit('close', 0)
                })
                return child
            })
            syncBuiltinESMExports()
            t.after(() => syncBuiltinESMExports())
            const pending = syncFiles(alias, source, target, 'upload', {
                dryRun: true,
                preflightTimeout: 100,
                connectTimeout: 500,
                operationTimeout: 5000,
                signal: controller.signal,
            })
            const attempt = await Promise.race([connect.promise, pending.then(() => null)])
            assert.ok(attempt)
            const connectTimeout = scenario === 'expires-during-connect'
            const identityMismatch = scenario === 'identity-mismatch'
            const rsync = scenario === 'within-budget'
            if (connectTimeout) {
                t.mock.timers.tick(44)
                assert.equal(stops, 0)
                t.mock.timers.tick(1)
                assert.equal(stops, 1)
            } else {
                t.mock.timers.tick(20)
                if (identityMismatch) {
                    attempt.stderr.write('Host key verification failed\n')
                }
                attempt.emit('close', identityMismatch ? 255 : 0)
            }
            if (!connectTimeout && !identityMismatch) {
                const probe = await Promise.race([version.promise, pending.then(() => null)])
                assert.ok(probe)
                t.mock.timers.tick(24)
                assert.equal(stops, 0)
                if (rsync) {
                    probe.emit('close', 0)
                } else {
                    t.mock.timers.tick(1)
                    assert.equal(stops, 1)
                }
            }
            if (!rsync) {
                assert.equal(
                    await Promise.race([sftpStarted.promise.then(() => true), pending.then(() => false)]),
                    true
                )
                t.mock.timers.tick(60)
                sftpReady.resolve()
            }
            const result = await pending
            assert.equal(result.success, true, JSON.stringify(result))
            assert.equal(result.selectedTransport, 'rsync')
            assert.equal(result.transport, rsync ? 'rsync' : 'sftp')
            assert.equal(result.phaseStatus.capabilityPreflight, rsync || identityMismatch ? 'completed' : 'failed')
            assert.equal(result.phaseStatus.connect, connectTimeout || identityMismatch ? 'failed' : 'completed')
            assert.equal(result.phaseStatus.operation, 'completed')
            const connectDuration = connectTimeout ? 45 : 20
            const preflightDuration = 55 + connectDuration + (connectTimeout || identityMismatch ? 0 : rsync ? 24 : 25)
            const operationDuration = rsync ? 7 : 60
            assert.deepEqual(result.phaseDurations, {
                capabilityPreflight: preflightDuration,
                connect: connectDuration,
                operation: operationDuration,
                total: preflightDuration + operationDuration,
            })
            assert.equal(
                result.fallbackReason,
                rsync
                    ? undefined
                    : connectTimeout
                      ? 'rsync_connect_timeout'
                      : identityMismatch
                        ? 'rsync_session_identity_unavailable'
                        : 'remote_rsync_command_timeout'
            )
            assert.equal(versionProbes, Number(!connectTimeout && !identityMismatch))
            assert.equal(payloads, Number(rsync))
            assert.equal(fs.existsSync(target), false)
        })
    }
})

test('Windows upload name timeouts retain the preflight stage before any transfer', async (t) => {
    for (const scenario of ['command timeout', 'command deadline', 'scan deadline']) {
        await t.test(scenario, { timeout: 5000 }, async (t) => {
            const root = temporary(t)
            const source = path.join(root, 'source')
            const target = path.join(root, 'destination')
            const scan = scenario === 'scan deadline'
            fs.mkdirSync(source)
            if (!scan) {
                fs.writeFileSync(path.join(source, 'α.txt'), 'one')
            }
            const scanEntry = path.join(source, 'other.txt')
            fs.writeFileSync(scanEntry, 'two')
            const sftp = sftpFixture()
            sftp.mkdir = () => assert.fail('MKDIR before a confirmed name check')
            sftp.createWriteStream = () => assert.fail('upload before a confirmed name check')
            sftpSession(t, sftp, process.platform === 'win32' ? 'win32' : 'posix')
            patch(t, sessionManager, 'getRemotePlatform', () => 'windows')
            patch(t, sessionManager, 'getExternalTransferCapability', () => assert.fail('name check must finish first'))
            t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
            const elapsed = scenario === 'command timeout' ? 40 : 50
            if (scan) {
                const lstat = fs.lstatSync
                patch(t, fs, 'lstatSync', (name, ...args) => {
                    const info = lstat(name, ...args)
                    if (name === scanEntry) {
                        t.mock.timers.tick(elapsed)
                    }
                    return info
                })
                t.after(() => syncBuiltinESMExports())
                syncBuiltinESMExports()
            }
            const queryStarted = deferred()
            const reply = deferred()
            patch(t, sessionManager, 'execWindowsControl', (_alias, _script, options) => {
                assert.equal(scan, false)
                assert.equal(options.timeout, 50)
                queryStarted.resolve()
                return reply.promise
            })
            const sync = handlers(registerFileTools).get('ssh_sync')
            const pending = sync({
                alias: 'fixture',
                direction: 'upload',
                localPath: source,
                remotePath: target,
                preflightTimeout: 50,
                operationTimeout: 5000,
            })
            if (!scan) {
                assert.equal(
                    await Promise.race([queryStarted.promise.then(() => true), pending.then(() => false)]),
                    true
                )
                t.mock.timers.tick(elapsed)
                const expiresAtDeadline = scenario === 'command deadline'
                reply.resolve({
                    success: expiresAtDeadline,
                    exitCode: expiresAtDeadline ? 0 : null,
                    timedOut: !expiresAtDeadline,
                    stdout: '{"caseSensitive":false,"collision":null}',
                    stderr: '',
                })
            }
            const response = await pending
            const result = content(response)
            assert.equal(response.isError, true)
            assert.equal(result.transferSuccess, false)
            assert.equal(result.operationStatus, 'failed')
            assert.equal(result.failureStage, 'preflight')
            assert.equal(result.timedOut, true)
            assert.equal(result.timeout, scan ? 0 : 50)
            assert.equal(result.cancelled, undefined)
            assert.match(result.error, scan ? /SFTP operation timed out/ : /case_semantics_unverified/)
            assert.deepEqual(result.phaseStatus, {
                capabilityPreflight: 'failed',
                connect: 'not_applicable',
                operation: 'failed',
            })
            assert.deepEqual(result.phaseDurations, { capabilityPreflight: elapsed, operation: 0, total: elapsed })
            assert.equal(fs.existsSync(target), false)
        })
    }
})

test('R-10 and F-06 Windows download read timeouts remain preflight failures', async (t) => {
    for (const [stage, sourceRead] of [
        ['tool-source', 1],
        ['transport-source', 2],
        ['sftp-source', 3],
        ['root-channel', undefined],
    ]) {
        await t.test(stage, { timeout: 5000 }, async (t) => {
            const root = temporary(t)
            const remote = path.join(root, 'remote')
            const local = path.join(root, 'local')
            fs.mkdirSync(remote)
            const stats = fs.statSync(remote)
            const style = process.platform === 'win32' ? 'win32' : 'posix'
            const platform = Object.getOwnPropertyDescriptor(process, 'platform')
            Object.defineProperty(process, 'platform', { configurable: true, value: 'win32' })
            t.after(() => Object.defineProperty(process, 'platform', platform))
            t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
            const blocked = deferred()
            let reads = 0
            let lateChannelCloses = 0
            sftpSession(
                t,
                () => {
                    const sftp = {
                        ...sftpFixture(),
                        stat(name, done) {
                            if (name === remote && ++reads === sourceRead) {
                                blocked.resolve(() => done(null, stats))
                            } else {
                                assert.ok(name === remote || name === root)
                                done(null, name === remote ? stats : fs.statSync(root))
                            }
                        },
                        readdir() {
                            assert.fail('the root listing must not start after a read timeout')
                        },
                    }
                    if (stage === 'root-channel' && reads === 3) {
                        return new Promise((resolve) => {
                            blocked.resolve(() => resolve({ ...sftp, end: () => ++lateChannelCloses }))
                        })
                    }
                    return sftp
                },
                style
            )
            const sync = handlers(registerFileTools).get('ssh_sync')
            const pending = sync({
                alias: 'windows-read-timeout',
                direction: 'download',
                localPath: local,
                remotePath: remote,
                operationTimeout: 100,
            }).then(content)
            const release = await Promise.race([blocked.promise, pending.then(() => null)])
            assert.ok(release)
            t.mock.timers.tick(100)
            const result = await pending
            release()
            await new Promise((resolve) => setImmediate(resolve))
            assert.equal(result.success, false, JSON.stringify(result))
            assert.equal(result.transferSuccess, false)
            assert.equal(result.operationStatus, 'failed')
            assert.equal(result.failureStage, 'preflight')
            assert.equal(result.timedOut, true)
            assert.equal(result.cancelled, undefined)
            if (sourceRead === 1 || sourceRead === 2) {
                assert.equal(result.details.operationStatus, result.operationStatus)
            } else {
                assert.equal(result.phaseStatus.operation, 'failed')
                assert.equal(result.filesTransferred, 0)
            }
            assert.equal(reads, sourceRead ?? 3)
            assert.equal(lateChannelCloses, Number(stage === 'root-channel'))
            assert.equal(fs.existsSync(local), false)
        })
    }
})

test('R-10 Windows download name checking is asynchronous and cancellable', { timeout: 5000 }, async (t) => {
    const root = temporary(t)
    const remote = path.join(root, 'remote')
    const local = path.join(root, 'local')
    fs.mkdirSync(remote)
    fs.writeFileSync(path.join(remote, 'first.txt'), 'one')
    fs.writeFileSync(path.join(remote, 'second.txt'), 'two')
    sftpSession(t, () => sftpFixture(), process.platform === 'win32' ? 'win32' : 'posix')
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')
    Object.defineProperty(process, 'platform', { configurable: true, value: 'win32' })
    t.after(() => Object.defineProperty(process, 'platform', platform))
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
    let started = deferred()
    let holdLocalRead = false
    const readdir = filePromises.readdir
    patch(t, filePromises, 'readdir', (directory, ...args) => {
        if (directory === local) {
            if (holdLocalRead) {
                return new Promise((resolve) => started.resolve(resolve))
            }
            t.mock.timers.tick(75)
        }
        return readdir(directory, ...args)
    })
    let launches = 0
    let stops = 0
    patch(t, childProcess, 'spawnSync', () => assert.fail('name checking must not block the event loop'))
    patch(t, childProcess, 'spawn', (command, args, options) => {
        ++launches
        assert.equal(command, 'powershell.exe')
        assert.ok(args.includes('-EncodedCommand'))
        assert.ok(!Object.keys(options.env).some((key) => key.toLowerCase() === 'psmodulepath'))
        const child = new EventEmitter()
        child.stdin = new PassThrough()
        child.stdout = new PassThrough()
        child.stderr = new PassThrough()
        let input = ''
        child.stdin.on('data', (chunk) => (input += chunk))
        child.stdin.on('end', () => {
            assert.deepEqual(JSON.parse(Buffer.from(input, 'base64').toString()).sort(), ['first.txt', 'second.txt'])
            setImmediate(started.resolve)
        })
        child.kill = () => {
            ++stops
            setImmediate(() => child.emit('close', null))
        }
        return child
    })
    syncBuiltinESMExports()
    t.after(() => syncBuiltinESMExports())
    const sync = handlers(registerFileTools).get('ssh_sync')
    const run = async (signal) =>
        content(
            await sync(
                {
                    alias: 'window-names',
                    localPath: local,
                    remotePath: remote,
                    direction: 'download',
                    operationTimeout: 100,
                },
                { signal }
            )
        )
    for (const stage of ['cancelled', 'case-timeout', 'readdir-timeout']) {
        started = deferred()
        holdLocalRead = stage === 'readdir-timeout'
        const controller = new AbortController()
        const pending = run(controller.signal)
        const release = await started.promise
        if (stage === 'cancelled') {
            controller.abort(new Error('fixture name check cancelled'))
        } else {
            t.mock.timers.tick(holdLocalRead ? 100 : 25)
        }
        const result = await pending
        release?.([])
        assert.equal(result.success, false, JSON.stringify(result))
        assert.equal(result.transferSuccess, false)
        assert.equal(result.cancelled, stage === 'cancelled' ? true : undefined)
        assert.equal(result.timedOut, stage === 'cancelled' ? undefined : true)
        assert.equal(result.operationStatus, 'failed')
        assert.equal(result.phaseStatus.operation, 'failed')
        assert.equal(result.failureStage, 'preflight')
        assert.equal(result.filesTransferred, 0)
        assert.equal(fs.existsSync(local), false)
    }
    holdLocalRead = false
    const missingAncestors = new Set()
    const driveRoot = path.parse(local).root
    for (let candidate = local; candidate !== driveRoot; candidate = path.dirname(candidate)) {
        missingAncestors.add(candidate)
    }
    const existsSync = fs.existsSync
    let previousProbe
    patch(t, fs, 'existsSync', (candidate) => {
        const repeatedRoot = candidate === driveRoot && previousProbe === driveRoot
        previousProbe = candidate
        assert.equal(repeatedRoot, false, 'the missing drive root must not be checked twice in a row')
        return candidate !== driveRoot && !missingAncestors.has(candidate) && existsSync(candidate)
    })
    syncBuiltinESMExports()
    const missingDrive = await run(new AbortController().signal)
    assert.equal(missingDrive.operationStatus, 'failed')
    assert.equal(missingDrive.failureStage, 'preflight')
    assert.match(missingDrive.output, /No existing local ancestor/)
    assert.equal(missingDrive.timedOut, undefined)
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(launches, 2)
    assert.equal(stops, 2)
    assert.equal(existsSync(local), false)
})

test('F-06 rsync exposes the same settled background status in stdout and status', async (t) => {
    for (const [scenario, status, transferStatus] of [
        ['launch-failed', 'failed', 'failed'],
        ['cancelled', 'unknown', 'unknown'],
        ['disconnected', 'unknown', 'unknown'],
        ['timed-out', 'unknown', 'unknown'],
        ['completed', 'completed', 'completed'],
        ['closed-stdin', 'completed', 'completed'],
        ['cancelled-after-exit', 'completed', 'completed'],
        ['timed-out-after-exit', 'completed', 'completed'],
        ['cancelled-after-failed-exit', 'unknown', 'unknown'],
        ['timed-out-after-failed-exit', 'unknown', 'unknown'],
        ['cancelled-during-exit', 'unknown', 'unknown'],
        ['timed-out-during-exit', 'unknown', 'unknown'],
    ]) {
        await t.test(scenario, { timeout: 5000 }, async (t) => {
            const timedOut = scenario.startsWith('timed-out')
            const cancelled = scenario.startsWith('cancelled')
            const interruptedAfterExit = scenario.includes('-after-')
            const exitingAfterStop = scenario.endsWith('during-exit')
            const inheritedPipes = interruptedAfterExit || exitingAfterStop
            if (timedOut) {
                t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
            }
            const root = temporary(t)
            const source = path.join(root, 'source')
            const target = path.join(root, 'target')
            fs.writeFileSync(source, 'fixture data')
            const style = process.platform === 'win32' ? 'win32' : 'posix'
            const sftp = sftpFixture()
            sftp.createWriteStream = () => assert.fail('rsync must not replay the payload via SFTP')
            sftpSession(t, sftp, style)
            const alias = `sync-settlement-${scenario}`
            patch(t, sessionManager, 'persistSessions', () => {})
            sessionManager.sessions.set(alias, { config: {}, connected: true, client: { end() {} } })
            t.after(async () => {
                sessionManager.operationManager.markAliasDisconnected(alias)
                sessionManager.sessions.delete(alias)
                await sessionManager.operationManager.waitForSyncs()
                clearRsyncCache(alias)
            })
            patch(t, sessionManager, 'getExternalTransferCapability', () => ({
                host: 'example.invalid',
                username: 'fixture',
                port: 22,
                rsyncEligible: true,
                rsyncTarget: { address: '127.0.0.1', hostPublicKey: 'ssh-ed25519 fixture-public-key' },
                commandShell: 'posix',
                remotePathStyle: style,
                decisionReason: 'fixture',
            }))
            patch(t, sessionManager, 'exec', async () => ({ success: true, exitCode: 0, stdout: 'rsync', stderr: '' }))
            const started = deferred()
            let payloads = 0
            let stops = 0
            patch(t, childProcess, 'spawn', (command) => {
                const child = new EventEmitter()
                child.stdin =
                    scenario === 'closed-stdin'
                        ? new Writable({
                              write(_chunk, _encoding, callback) {
                                  callback(Object.assign(new Error('fixture stdin is closed'), { code: 'EPIPE' }))
                              },
                          })
                        : new PassThrough()
                child.stdout = new PassThrough()
                child.stderr = new PassThrough()
                child.exitCode = null
                child.kill = () => {
                    ++stops
                    if (child.exitCode !== null) {
                        return false
                    }
                    setImmediate(() => {
                        if (exitingAfterStop) {
                            child.exitCode = 17
                            child.emit('exit', 17, null)
                        } else {
                            child.emit('close', null)
                        }
                    })
                    return true
                }
                setImmediate(() => {
                    if (command === 'rsync') {
                        ++payloads
                        if (scenario === 'launch-failed') {
                            child.emit('error', Object.assign(new Error('fixture rsync not found'), { code: 'ENOENT' }))
                            child.emit('close', -2)
                            return
                        }
                        child.emit('spawn')
                        if (inheritedPipes) {
                            let closed = 0
                            for (const stream of [child.stdout, child.stderr]) {
                                stream.once('close', () => {
                                    if (++closed === 2) {
                                        child.emit('close', child.exitCode)
                                    }
                                })
                            }
                            child.stdout.write('*deleting stale.txt\n>f+++++++++ fixture.txt')
                            if (interruptedAfterExit) {
                                child.exitCode = scenario.includes('-failed-') ? 17 : 0
                                child.emit('exit', child.exitCode, null)
                            }
                        } else if (scenario === 'completed' || scenario === 'closed-stdin') {
                            child.stdout.write('>f+++++++++ fixture.txt\n')
                            child.emit('close', 0)
                        }
                        started.resolve(child)
                        return
                    }
                    assert.ok(['where', 'which', 'ssh', 'powershell.exe'].includes(command))
                    child.emit('spawn')
                    if (command === 'powershell.exe') {
                        child.stdout.write('verified\n')
                    }
                    child.emit('close', 0)
                })
                return child
            })
            syncBuiltinESMExports()
            t.after(() => syncBuiltinESMExports())
            const call = await connectTools(t, registerFileTools, registerOperationTools)
            const sync = {
                alias,
                direction: 'upload',
                localPath: source,
                remotePath: target,
                operationTimeout: timedOut ? 100 : undefined,
            }
            const { operationId } = await call('ssh_sync', { ...sync, background: true })
            const finalResponse = call('ssh_operation_status', { operationId, waitMs: 2000 })
            if (cancelled || timedOut || scenario === 'disconnected') {
                const child = await Promise.race([started.promise, finalResponse.then(() => null)])
                assert.ok(child)
                try {
                    if (cancelled) {
                        const cancel = await call('ssh_operation_cancel', { operationId })
                        assert.equal(cancel.cancellationStatus, 'requested')
                    } else if (timedOut) {
                        t.mock.timers.tick(100)
                    } else {
                        assert.equal(sessionManager.disconnect(alias), true)
                    }
                    if (inheritedPipes) {
                        await new Promise((resolve) => setImmediate(resolve))
                        assert.equal(child.stdout.destroyed, true)
                        assert.equal(child.stderr.destroyed, true)
                    }
                } finally {
                    if (inheritedPipes) {
                        child.stdout.destroy()
                        child.stderr.destroy()
                    }
                }
            }
            const final = await finalResponse
            const output = await call('ssh_operation_read', { operationId })
            assert.equal(final.status, status, output.stdout)
            assert.equal(output.status, final.status)
            const result = JSON.parse(output.stdout)
            assert.equal(result.status, final.status)
            assert.equal(result.operationStatus, transferStatus)
            assert.equal(result.phaseStatus.operation, transferStatus)
            assert.equal(result.transferSuccess, transferStatus === 'completed')
            assert.equal(result.cancelled, cancelled && transferStatus === 'unknown' ? true : undefined)
            assert.equal(result.timedOut, timedOut && transferStatus === 'unknown' ? true : undefined)
            assert.equal(payloads, 1)
            assert.equal(stops, Number(transferStatus === 'unknown' || interruptedAfterExit))
            if (scenario === 'launch-failed') {
                assert.equal(result.failureStage, 'rsync_spawn')
                assert.match(result.output, /no transfer was dispatched/)
                assert.doesNotMatch(result.output, /state is unknown/)
                const foreground = await call('ssh_sync', sync)
                assert.equal(foreground.operationStatus, transferStatus)
                assert.equal(foreground.failureStage, result.failureStage)
            }
            if (transferStatus === 'completed') {
                assert.equal(result.filesTransferred, 1)
                assert.equal(result.stats.added, 1)
            }
            if (interruptedAfterExit && transferStatus === 'completed') {
                assert.equal(result.stats.deleted, 1)
                assert.equal(result.outputTruncated, true)
            }
            assert.equal(fs.existsSync(target), false)
        })
    }
})

test('R-12 alias disconnect during deletion baseline cancels before transfer', { timeout: 5000 }, async (t) => {
    const root = temporary(t)
    const local = path.join(root, 'source')
    const remote = path.join(root, 'target')
    fs.mkdirSync(local)
    fs.mkdirSync(remote)
    const baseline = deferred()
    sftpSession(
        t,
        {
            ...sftpFixture(),
            stat(name, done) {
                if (name === remote) {
                    baseline.resolve(() => fs.stat(remote, done))
                } else {
                    fs.stat(name, done)
                }
            },
            createWriteStream() {
                assert.fail('a transfer was dispatched after the baseline was cancelled')
            },
        },
        process.platform === 'win32' ? 'win32' : 'posix'
    )
    const alias = 'baseline-cancelled'
    patch(t, sessionManager, 'persistSessions', () => {})
    sessionManager.sessions.set(alias, { config: {}, connected: true, client: { end() {} } })
    t.after(() => sessionManager.sessions.delete(alias))
    const call = await connectTools(t, registerFileTools, registerOperationTools)
    const { operationId } = await call('ssh_sync', {
        alias,
        localPath: local,
        remotePath: remote,
        direction: 'upload',
        background: true,
        delete: true,
        verify: { deletions: true },
    })
    const finish = await baseline.promise
    assert.equal(sessionManager.disconnect(alias), true)
    const final = await call('ssh_operation_status', { operationId, waitMs: 2000 })
    finish()
    assert.equal(final.status, 'cancelled')
    assert.deepEqual(fs.readdirSync(remote), [])
})

test('incremental SSH-06: directory previews reject existing file targets', { timeout: 5000 }, async (t) => {
    const root = temporary(t)
    const source = path.join(root, 'source')
    const target = path.join(root, 'target')
    fs.mkdirSync(source)
    fs.writeFileSync(path.join(source, 'item'), 'content')
    fs.writeFileSync(target, 'keep')
    const sftp = sftpFixture()
    sftp.mkdir = () => assert.fail('preview must not create directories')
    sftp.createWriteStream = () => assert.fail('preview must not write')
    sftpSession(t, sftp)
    for (const direction of ['upload', 'download']) {
        const result = await syncFiles(
            'preview-synthetic',
            direction === 'upload' ? source : target,
            direction === 'upload' ? target : source,
            direction,
            { dryRun: true }
        )
        assert.equal(result.success, false)
        assert.match(result.output, /not a directory/)
        assert.equal(fs.readFileSync(target, 'utf8'), 'keep')
    }
    const nestedTarget = path.join(root, 'nested-target')
    fs.mkdirSync(nestedTarget)
    fs.mkdirSync(path.join(source, 'nested'))
    fs.writeFileSync(path.join(nestedTarget, 'nested'), 'do not replace')
    const conflicting = await syncFiles('preview-synthetic', source, nestedTarget, 'upload', { dryRun: true })
    assert.equal(conflicting.success, false)
    assert.match(conflicting.output, /not a directory: .*nested/)
    assert.equal(fs.readFileSync(path.join(nestedTarget, 'nested'), 'utf8'), 'do not replace')
    const excluded = await syncFiles('preview-synthetic', source, nestedTarget, 'upload', {
        dryRun: true,
        exclude: ['nested/'],
    })
    assert.equal(excluded.success, true, JSON.stringify(excluded))
    assert.equal(excluded.preview.fileCount, 1)
    const downloadTarget = path.join(root, 'download-target')
    const occupied = path.join(downloadTarget, 'item')
    fs.mkdirSync(occupied, { recursive: true })
    fs.writeFileSync(path.join(occupied, 'keep'), 'original')
    const call = await connectTools(t, registerFileTools)
    const args = { alias: 'preview-synthetic', localPath: downloadTarget, remotePath: source, direction: 'download' }
    for (const dryRun of [true, false]) {
        const result = await call('ssh_sync', { ...args, dryRun })
        assert.equal(result.success, false)
        assert.match(result.output, /non-regular local target/)
        assert.equal(fs.readFileSync(path.join(occupied, 'keep'), 'utf8'), 'original')
    }
    const available = await call('ssh_sync', { ...args, dryRun: true, exclude: ['item'] })
    assert.equal(available.success, true)
    assert.deepEqual(
        available.preview.files.map(({ path: name }) => name),
        []
    )
})

test(
    'incremental SSH-09: rsync and SFTP previews follow links only on upload',
    { timeout: 5000, skip: process.platform === 'win32' },
    async (t) => {
        const root = temporary(t)
        const source = path.join(root, 'source')
        fs.mkdirSync(source)
        fs.writeFileSync(path.join(source, 'item'), 'content')
        fs.symlinkSync('item', path.join(source, 'link'))
        sftpSession(t, () => {
            const sftp = sftpFixture()
            sftp.readdir = (directory, callback) =>
                callback(
                    null,
                    fs.readdirSync(directory).map((filename) => ({
                        filename,
                        attrs: fs.lstatSync(path.join(directory, filename)),
                    }))
                )
            return sftp
        })
        const capability = {
            host: 'synthetic',
            username: 'fixture',
            port: 22,
            rsyncEligible: true,
            rsyncTarget: { address: '127.0.0.1', hostPublicKey: 'ssh-ed25519 fixture-public-key' },
            decisionReason: 'fixture',
            commandShell: 'posix',
        }
        patch(t, sessionManager, 'getExternalTransferCapability', () => capability)
        patch(t, sessionManager, 'exec', async () => ({ success: true, exitCode: 0, stdout: 'rsync', stderr: '' }))
        const calls = []
        patch(t, childProcess, 'spawn', (command, args) => {
            if (command === 'rsync') {
                calls.push(args)
            }
            const child = new EventEmitter()
            child.stdin = new PassThrough()
            child.stdout = new PassThrough()
            child.stderr = new PassThrough()
            child.kill = () => true
            setImmediate(() => {
                child.emit('spawn')
                child.emit('close', 0)
            })
            return child
        })
        syncBuiltinESMExports()
        t.after(() => syncBuiltinESMExports())
        for (const direction of ['upload', 'download']) {
            const result = await syncFiles(`links-${direction}`, source, source, direction, {
                dryRun: true,
                followSymlinks: true,
            })
            assert.equal(result.success, true, JSON.stringify(result))
            assert.equal(result.commandSummary.followSymlinks, direction === 'upload')
            assert.equal(calls.at(-1).includes('-L'), direction === 'upload')
            assert.equal(calls.at(-1).includes('--no-links'), direction === 'download')
        }
        const linkedFile = path.join(root, 'file-source')
        const linkedDirectory = path.join(root, 'directory-source')
        fs.symlinkSync(path.join(source, 'item'), linkedFile)
        fs.symlinkSync(source, linkedDirectory)
        const rsyncDownload = await syncFiles('links-file', path.join(root, 'rsync-target'), linkedFile, 'download', {
            dryRun: true,
            delete: true,
        })
        assert.equal(rsyncDownload.success, true, JSON.stringify(rsyncDownload))
        assert.ok(calls.at(-1).includes('--copy-links'))
        assert.ok(calls.at(-1).includes('--no-recursive'))
        assert.ok(calls.at(-1).includes('--no-dirs'))
        assert.ok(!calls.at(-1).includes('--delete'))

        capability.rsyncEligible = false
        const fileTarget = path.join(root, 'file-target')
        const file = await syncFiles('sftp-file-link', fileTarget, linkedFile, 'download')
        assert.equal(file.success, true, JSON.stringify(file))
        assert.equal(fs.readFileSync(fileTarget, 'utf8'), 'content')
        const directoryTarget = path.join(root, 'directory-target')
        const directory = await syncFiles('sftp-directory-link', directoryTarget, linkedDirectory, 'download')
        assert.equal(directory.success, true, JSON.stringify(directory))
        assert.deepEqual(fs.readdirSync(directoryTarget), ['item'])
        for (const direction of ['upload', 'download']) {
            const destination = path.join(root, `target-${direction}`)
            const result = await syncFiles(
                `sftp-links-${direction}`,
                direction === 'upload' ? source : destination,
                direction === 'upload' ? destination : source,
                direction,
                { dryRun: true, followSymlinks: true }
            )
            assert.equal(result.success, true, JSON.stringify(result))
            assert.equal(result.commandSummary.followSymlinks, direction === 'upload')
            assert.equal(result.preview.skippedSymlinks, direction === 'download' ? 1 : 0)
        }
    }
)
