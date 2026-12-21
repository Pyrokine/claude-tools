import assert from 'node:assert/strict'
import { exec as execCallback, execFile as execFileCallback } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { format, promisify } from 'node:util'
import ssh2 from 'ssh2'
import { SessionManager } from '../dist/session-manager.js'

/** @type {(command: string, options?: import('node:child_process').ExecOptions) =>
 * Promise<{stdout: string, stderr: string}>} */
const exec = promisify(execCallback)
const execFile = promisify(execFileCallback)

function createManager(t) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-ssh-session-manager-'))
    const manager = new SessionManager(path.join(directory, 'sessions.json'))
    manager.persistSessions = () => {}
    t.after(() => {
        for (const alias of manager.sessions.keys()) {
            manager.disconnect(alias)
        }
        manager.operationManager.close()
        fs.rmSync(directory, { recursive: true, force: true })
    })
    return { directory, manager }
}

function createSession(client) {
    return {
        client,
        config: {
            host: 'example.com',
            port: 22,
            username: 'tester',
        },
        connectedAt: 1,
        lastUsedAt: 1,
        reconnectAttempts: 0,
        connected: true,
        manualClose: false,
    }
}

function createChannel() {
    const channel = new PassThrough()
    channel.stderr = new PassThrough()
    let closeCalled = false
    channel.close = () => {
        closeCalled = true
        channel.destroy()
    }
    return { channel, closeCalled: () => closeCalled }
}

async function createBlackholeServer(t) {
    const sockets = new Set()
    const server = net.createServer((socket) => {
        sockets.add(socket)
        socket.once('close', () => sockets.delete(socket))
    })
    await new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(0, '127.0.0.1', () => resolve())
    })
    t.after(() => {
        for (const socket of sockets) {
            socket.destroy()
        }
        server.close()
    })
    return server.address().port
}

function pendingConnect(manager, alias, port) {
    return manager.connect({
        alias,
        host: '127.0.0.1',
        port,
        username: 'tester',
        readyTimeout: 5000,
    })
}

test('MH-SSH-03 real ssh2 channel closure retains unknown or known exit metadata', async (t) => {
    const key = /** @type {import('node:crypto').KeyObject} */ (
        generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey
    ).export({ type: 'sec1', format: 'pem' })
    for (const code of [undefined, 0, 7]) {
        await t.test(String(code), async (t) => {
            const { manager } = createManager(t)
            const peers = new Set()
            const errors = []
            const server = new ssh2.Server({ hostKeys: [key] }, (peer) => {
                peers.add(peer)
                peer.on('close', () => peers.delete(peer))
                peer.on('error', (error) => errors.push(error))
                peer.on('authentication', (context) => context.accept())
                peer.on('ready', () =>
                    peer.on('session', (accept) => {
                        const session = accept()
                        session.on('exec', (accept) => {
                            const stream = accept()
                            const records = /** @type {Map<string, {marker: string}>} */ (
                                Reflect.get(manager.operationManager, 'operations')
                            )
                            const record = records.values().next().value
                            stream.stderr.write(`__MCP_SSH_OPERATION__:${record.marker}:4321:0\n`)
                            if (code !== undefined) {
                                stream.exit(code)
                            }
                            stream.end('fixture output', () => stream.close())
                        })
                    })
                )
            })
            await new Promise((resolve, reject) => {
                server.once('error', reject)
                server.listen(0, '127.0.0.1', () => resolve())
            })
            const client = /** @type {ssh2.Client & {_sock: PassThrough}} */ (new ssh2.Client())
            t.after(async () => {
                client.end()
                for (const peer of peers) {
                    peer.end()
                }
                await new Promise((resolve) => server.close(resolve))
            })
            await new Promise((resolve, reject) => {
                client.once('ready', () => resolve())
                client.once('error', reject)
                client.connect({
                    host: '127.0.0.1',
                    port: server.address().port,
                    username: 'fixture',
                    password: 'synthetic',
                    hostVerifier: () => true,
                    readyTimeout: 10000,
                })
            })
            manager.sessions.set('fixture', createSession(client))
            const started = await manager.operationManager.start('fixture', 'fixture')
            const records = /** @type {Map<string, {finishedAt: number | null, stream: PassThrough}>} */ (
                Reflect.get(manager.operationManager, 'operations')
            )
            const record = records.get(started.operationId)
            if (record.finishedAt === null) {
                await new Promise((resolve) => record.stream.once('close', resolve))
            }
            const result = manager.operationManager.status(started.operationId)
            assert.equal(result.status, code === undefined ? 'unknown' : code === 0 ? 'completed' : 'failed')
            assert.equal(result.exitCode, code ?? null)
            assert.equal(JSON.parse(JSON.stringify(result)).exitCode, code ?? null)
            assert.equal(result.markerVerified, true)
            assert.equal(result.pid, 4321)
            assert.equal(manager.operationManager.read(started.operationId).stdout, 'fixture output')
            assert.equal(client._sock.destroyed, false)
            assert.deepEqual(errors, [])
        })
    }
})

test('new direct and jump connections disable Nagle after socket creation', async (t) => {
    const { manager } = createManager(t)
    let accepted = 0
    const server = net.createServer((socket) => {
        ++accepted
        socket.resume()
        socket.end()
    })
    await new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(0, '127.0.0.1', () => resolve())
    })
    t.after(() => new Promise((resolve) => server.close(resolve)))
    const port = server.address().port
    const calls = []
    const original = ssh2.Client.prototype.setNoDelay
    t.mock.method(ssh2.Client.prototype, 'setNoDelay', function (enabled) {
        calls.push({ enabled, socketCreated: Boolean(this._sock) })
        return original.call(this, enabled)
    })

    for (const jumpHost of [undefined, { host: '127.0.0.1', port, username: 'tester' }]) {
        await assert.rejects(
            manager.connect({
                alias: jumpHost ? 'jumped' : 'direct',
                host: '127.0.0.1',
                port,
                username: 'tester',
                agent: 'none',
                jumpHost,
            }),
            /Connection lost before handshake/
        )
    }

    assert.equal(accepted, 2)
    assert.deepEqual(calls, [
        { enabled: true, socketCreated: true },
        { enabled: true, socketCreated: true },
    ])
    assert.equal(manager.pendingConnections.size, 0)
})

test('buildCommand gates shell operators behind successful cwd and env setup', async (t) => {
    if (process.platform === 'win32') {
        t.skip('command grouping test uses a POSIX shell')
        return
    }

    const { directory, manager } = createManager(t)
    const missingCwd = path.join(directory, 'missing')
    const cases = [
        ['semicolon', (outputPath) => `:; printf executed > ${JSON.stringify(outputPath)}`],
        ['newline', (outputPath) => `:\nprintf executed > ${JSON.stringify(outputPath)}`],
        ['or', (outputPath) => `: || printf executed > ${JSON.stringify(outputPath)}`],
    ]

    for (const [name, command] of cases) {
        const outputPath = path.join(directory, `${name}.txt`)
        const fullCommand = manager.buildCommand(command(outputPath), createSession({}), {
            cwd: missingCwd,
            env: { MCP_TEST_VALUE: 'injected' },
        })

        assert.match(fullCommand, /^cd .* && export MCP_TEST_VALUE=.* && eval /)
        // noinspection JSCheckFunctionSignatures — util.promisify 保留 exec 的参数签名
        await assert.rejects(exec(fullCommand))
        assert.equal(fs.existsSync(outputPath), false, `${name} command escaped the cwd guard`)
    }
})

test('buildCommand preserves the active shell syntax while keeping prerequisite guards', async (t) => {
    if (process.platform === 'win32') {
        t.skip('shell semantics test requires Bash')
        return
    }

    const { manager } = createManager(t)
    const directCommand = '[[ -n $BASH_VERSION ]] && printf direct-ok'
    assert.equal(manager.buildCommand(directCommand, createSession({}), {}), directCommand)

    const fullCommand = manager.buildCommand(
        'set -o pipefail; values=(alpha beta); [[ ${values[1]} == beta ]] && printf bash-ok',
        createSession({}),
        { env: { MCP_TEST_VALUE: 'injected' } }
    )
    // noinspection JSCheckFunctionSignatures — util.promisify 保留 execFile 的参数签名
    const { stdout } = await execFile('bash', ['-c', fullCommand])

    assert.equal(stdout, 'bash-ok')
    assert.match(fullCommand, / && eval /)
    assert.doesNotMatch(fullCommand, / && sh -c /)
})

test('reconnect invalidates old client resources before publishing the replacement session', async (t) => {
    const { manager } = createManager(t)
    const events = []
    const oldClient = {
        end() {
            events.push('end')
        },
    }
    manager.sessions.set('server', createSession(oldClient))
    manager.operationManager.markAliasDisconnected = (alias) => events.push(`operation:${alias}`)
    manager.ptyManager.closeByAlias = (alias) => events.push(`pty:${alias}`)
    manager.forwardManager.closeByAlias = (alias) => events.push(`forward:${alias}`)
    manager.connect = async () => {
        events.push('connect')
        manager.sessions.set('server', createSession({ end() {} }))
        return 'server'
    }

    await manager.reconnect('server')

    assert.deepEqual(events, ['operation:server', 'pty:server', 'forward:server', 'end', 'connect'])
    assert.notEqual(manager.sessions.get('server').client, oldClient)
})

test('auto-reconnect timer ignores a replacement session with the same alias', async (t) => {
    const { manager } = createManager(t)
    const oldSession = createSession({ end() {} })
    manager.sessions.set('server', oldSession)
    manager.reconnectDelay = 5
    let reconnectCalls = 0
    manager.reconnect = async () => {
        ++reconnectCalls
    }

    manager.scheduleReconnect('server')
    let replacementEnded = false
    manager.sessions.set(
        'server',
        createSession({
            end() {
                replacementEnded = true
            },
        })
    )
    await new Promise((resolve) => setTimeout(resolve, 20))

    assert.equal(reconnectCalls, 0)
    assert.equal(replacementEnded, false)
})

test('auto-reconnect warnings keep aliases and errors literal', async (t) => {
    const { manager } = createManager(t)
    const warnings = []
    t.mock.timers.enable({ apis: ['setTimeout'] })
    t.mock.method(console, 'error', (...args) => warnings.push(format(...args)))
    manager.maxReconnectAttempts = 1
    manager.reconnectDelay = 1
    manager.reconnect = async () => {
        throw new Error('fixture-error %s')
    }

    for (const alias of ['test-%s', 'test-%j', 'test-%%']) {
        manager.sessions.set(alias, createSession({ end() {} }))
        manager.scheduleReconnect(alias)
        t.mock.timers.tick(1)
        await Promise.resolve()
        assert.equal(warnings.at(-1), `Auto-reconnect failed for ${alias} (1/1): fixture-error %s`)
    }
    assert.equal(warnings.length, 3)
})

test('connect rejects conflicting configurations that reuse the same alias', async (t) => {
    const { manager } = createManager(t)
    let resolveConnection
    let connectCalls = 0
    const originalConnectInternal = manager.connectInternal
    manager.connectInternal = async (_config, alias) => {
        ++connectCalls
        return new Promise((resolve) => {
            resolveConnection = () => resolve(alias)
        })
    }

    const firstConfig = {
        host: 'host-a.example.com',
        port: 22,
        username: 'tester',
        alias: 'shared',
        runAs: 'app',
        env: { REGION: 'one' },
    }
    const first = manager.connect(firstConfig)
    const same = manager.connect({ ...firstConfig, env: { REGION: 'one' } })
    await assert.rejects(
        manager.connect({ ...firstConfig, host: 'host-b.example.com' }),
        /different connection attempt/
    )
    await assert.rejects(manager.connect({ ...firstConfig, runAs: 'other' }), /different connection attempt/)
    assert.equal(connectCalls, 1)

    resolveConnection()
    assert.equal(await first, 'shared')
    assert.equal(await same, 'shared')
    manager.connectInternal = originalConnectInternal

    manager.sessions.set('active', {
        ...createSession({ end() {} }),
        config: { ...firstConfig, alias: 'active' },
    })
    await assert.rejects(
        manager.connect({ ...firstConfig, alias: 'active', env: { REGION: 'two' } }),
        /different session configuration/
    )
    const info = manager.getSessionConnectionInfo('active')
    assert.equal(info.identity, 'tester@host-a.example.com:22')
    assert.equal(info.runAs, 'app')
    assert.deepEqual(info.envKeys, ['REGION'])
})

test('I065 session listings use the ssh2 transport state before delayed close events', (t) => {
    const { manager } = createManager(t)
    const client = /** @type {ssh2.Client & {_sock: PassThrough}} */ (new ssh2.Client())
    manager.sessions.set('owned-stale', createSession(client))
    assert.throws(() => client.exec('true', () => {}), /Not connected/)
    assert.equal(manager.listSessions()[0].connected, false)
    assert.equal(manager.listSessionDetails()[0].connected, false)
    assert.throws(() => manager.getSession('owned-stale'), /disconnected/)
    client._sock = new PassThrough()
    assert.equal(manager.listSessions()[0].connected, true)
    client._sock.end()
    assert.equal(manager.listSessions()[0].connected, false)
    client._sock.destroy()
})

test('I066 implicit jump alias conflicts preserve existing sessions and share compatible jumps', async (t) => {
    for (const scenario of ['implicit conflict', 'explicit conflict', 'compatible default']) {
        await t.test(scenario, async (st) => {
            const { manager } = createManager(st)
            const jump = { host: 'jump.example.com', port: 22, username: 'owned', readyTimeout: 30000 }
            const occupiedAlias = 'owned@jump.example.com:22'
            let ended = 0
            const originalClient = {
                end() {
                    ++ended
                },
            }
            const original = {
                ...createSession(originalClient),
                config: { ...jump, ...(scenario === 'compatible default' ? {} : { runAs: 'application' }) },
            }
            manager.sessions.set(occupiedAlias, original)
            const internal = manager.connectInternal.bind(manager)
            let generated
            let forwarded
            const jumpClient = { end() {} }
            manager.connectInternal = async (config, alias, pending) => {
                if (config.host === jump.host && alias !== occupiedAlias) {
                    generated = alias
                    manager.sessions.set(alias, { ...createSession(jumpClient), config })
                    return alias
                }
                return internal(config, alias, pending)
            }
            manager.forwardConnection = async (client) => {
                forwarded = client
                throw new Error('Owned forward boundary')
            }
            const target = {
                host: 'target.example.com',
                port: 22,
                username: 'owned',
                alias: 'owned-target',
                readyTimeout: 30000,
                jumpHost: { ...jump, ...(scenario === 'explicit conflict' ? { alias: occupiedAlias } : {}) },
            }
            await assert.rejects(
                manager.connect(target),
                scenario === 'explicit conflict' ? /different session configuration/ : /Owned forward boundary/
            )
            assert.equal(manager.sessions.get(occupiedAlias), original)
            assert.equal(ended, 0)
            if (scenario === 'implicit conflict') {
                assert.match(generated, /^owned-target:jump:/)
                assert.equal(forwarded, jumpClient)
            } else if (scenario === 'compatible default') {
                assert.equal(generated, undefined)
                assert.equal(forwarded, originalClient)
            } else {
                assert.equal(forwarded, undefined)
            }
        })
    }
})

test('cancelled jump-host connection closes a delayed forward channel', async (t) => {
    const { manager } = createManager(t)
    const jumpConfig = {
        host: 'jump.example.com',
        port: 22,
        username: 'jump-user',
        alias: 'jump',
    }
    manager.sessions.set('jump', {
        ...createSession({ end() {} }),
        config: { ...jumpConfig, readyTimeout: 30000 },
    })

    let resolveForward
    manager.forwardConnection = async () =>
        new Promise((resolve) => {
            resolveForward = resolve
        })
    const targetConfig = {
        host: 'target.example.com',
        port: 22,
        username: 'target-user',
        alias: 'target',
        jumpHost: jumpConfig,
    }
    const pending = {
        signal: new AbortController().signal,
        generation: manager.getConnectionGeneration('target'),
        fingerprint: manager.connectionFingerprint(targetConfig),
        cancel() {},
    }
    manager.pendingConnections.set('target', pending)
    const connection = manager.connectInternal(targetConfig, 'target', pending)
    await new Promise((resolve) => setImmediate(resolve))
    manager.cancelPendingConnection('target')

    const { channel, closeCalled } = createChannel()
    resolveForward(channel)

    await assert.rejects(connection, /cancelled before SSH setup started/)
    assert.equal(channel.destroyed, true)
    assert.equal(closeCalled(), true)
})

test('disconnect cancels a pending connection and delayed ready cannot publish it', async (t) => {
    const { manager } = createManager(t)
    const port = await createBlackholeServer(t)
    const connection = pendingConnect(manager, 'server', port)
    const pending = manager.pendingConnections.get('server')

    assert.ok(pending?.client)
    assert.equal(manager.disconnect('server'), true)
    await assert.rejects(connection, /cancelled/)

    pending.client.emit('ready')
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(manager.sessions.has('server'), false)
    assert.equal(manager.pendingConnections.has('server'), false)
})

test('a cancelled connection finalizer cannot remove a newer connection attempt', async (t) => {
    const { manager } = createManager(t)
    const port = await createBlackholeServer(t)
    const firstConnection = pendingConnect(manager, 'server', port)
    const firstPending = manager.pendingConnections.get('server')

    assert.ok(firstPending?.client)
    assert.equal(manager.disconnect('server'), true)
    const secondConnection = pendingConnect(manager, 'server', port)
    const secondPending = manager.pendingConnections.get('server')
    assert.ok(secondPending?.client)
    assert.notEqual(secondPending, firstPending)

    await assert.rejects(firstConnection, /cancelled/)
    assert.equal(manager.pendingConnections.get('server'), secondPending)
    assert.equal(manager.connectInFlight.has('server'), true)

    firstPending.client.emit('ready')
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(manager.pendingConnections.get('server'), secondPending)
    assert.equal(manager.sessions.has('server'), false)

    assert.equal(manager.disconnect('server'), true)
    await assert.rejects(secondConnection, /cancelled/)
})

test('disconnectAll cancels aliases that only have pending connections', async (t) => {
    const { manager } = createManager(t)
    const port = await createBlackholeServer(t)
    const firstConnection = pendingConnect(manager, 'first', port)
    const secondConnection = pendingConnect(manager, 'second', port)

    assert.equal(manager.pendingConnections.size, 2)
    await Promise.all([
        assert.rejects(firstConnection, /cancelled/),
        assert.rejects(secondConnection, /cancelled/),
        manager.disconnectAll(),
    ])
    assert.equal(manager.pendingConnections.size, 0)
    assert.equal(manager.connectInFlight.size, 0)
    assert.equal(manager.sessions.size, 0)
})

test(
    'W-05 shutdown closes admission and waits for connection preparation and owned resources',
    { timeout: 5000 },
    async (t) => {
        const { manager } = createManager(t)
        const config = { alias: 'existing', host: 'example.invalid', port: 22, username: 'fixture' }
        manager.sessions.set('existing', createSession({ end() {} }))
        manager.scheduleReconnect('existing')
        const existing = manager.sessions.get('existing')
        let release
        const work = new Promise((resolve) => {
            release = resolve
        })
        let preparingSignal
        const prepared = manager.prepareConnection(undefined, async (signal) => {
            preparingSignal = signal
            await work
            return config
        })
        const rejectedPreparation = assert.rejects(prepared, /shutting down/)
        let finishConnect
        let connectingSignal
        manager.connectInternal = async (_config, _alias, pending) => {
            connectingSignal = pending.signal
            await new Promise((resolve) => {
                finishConnect = resolve
            })
            connectingSignal.throwIfAborted()
        }
        const pending = manager.connect({ ...config, alias: 'in-flight' })
        const rejectedConnect = assert.rejects(pending, /cancelled/)
        let stopped = false
        const child = new EventEmitter()
        manager.trackLocalResource(child, () => {
            stopped = true
        })
        let drained = false
        const shutdown = manager.shutdown().then(() => {
            drained = true
        })
        await assert.rejects(manager.connect(config), /shutting down/)
        await assert.rejects(manager.reconnect('existing'), /shutting down/)
        await assert.rejects(
            manager.prepareConnection('late', () => assert.fail('late OpenSSH preparation')),
            /shutting down/
        )
        assert.equal(preparingSignal.aborted, true)
        assert.equal(connectingSignal.aborted, true)
        await rejectedConnect
        assert.equal(existing.reconnectTimer, undefined)
        assert.equal(manager.sessions.size, 0)
        assert.equal(stopped, true)
        child.emit('close')
        await new Promise((resolve) => setImmediate(resolve))
        assert.equal(drained, false)
        release()
        await rejectedPreparation
        await new Promise((resolve) => setImmediate(resolve))
        assert.equal(drained, false)
        finishConnect()
        await shutdown
        await assert.rejects(manager.connect(config), /shutting down/)
    }
)

test('openOperationStream rejects a delayed exec callback after disconnect and reconnect', async (t) => {
    const { manager } = createManager(t)
    let execCallbackRef
    let oldClientEnded = false
    const oldClient = {
        exec(_command, _options, callback) {
            execCallbackRef = callback
        },
        end() {
            oldClientEnded = true
        },
    }
    manager.sessions.set('server', createSession(oldClient))

    let adopted = false
    const pending = manager.openOperationStream('server', 'sleep 1', 'marker-token', {}, () => {
        adopted = true
    })
    assert.equal(typeof execCallbackRef, 'function')
    assert.equal(manager.disconnect('server'), true)
    assert.equal(oldClientEnded, true)

    const newClient = { end() {} }
    manager.sessions.set('server', createSession(newClient))

    const channel = new PassThrough()
    channel.stderr = new PassThrough()
    let closeCalled = false
    channel.close = () => {
        closeCalled = true
        channel.destroy()
    }
    execCallbackRef(null, channel)

    await assert.rejects(pending, /SSH session changed/)
    assert.equal(adopted, false)
    assert.equal(channel.destroyed, true)
    assert.equal(closeCalled, true)
})

test('getSftp rejects a delayed callback after disconnect and reconnect', async (t) => {
    const { manager } = createManager(t)
    let sftpCallbackRef
    const oldClient = {
        sftp(callback) {
            sftpCallbackRef = callback
        },
        end() {},
    }
    manager.sessions.set('server', createSession(oldClient))

    const pending = manager.getSftp('server')
    assert.equal(typeof sftpCallbackRef, 'function')
    assert.equal(manager.disconnect('server'), true)
    manager.sessions.set('server', createSession({ end() {} }))

    let destroyed = false
    sftpCallbackRef(undefined, {
        destroy() {
            destroyed = true
        },
    })

    await assert.rejects(pending, /SSH session changed/)
    assert.equal(destroyed, true)
})

test('exec rejects a delayed callback after disconnect and reconnect', async (t) => {
    const { manager } = createManager(t)
    let execCallbackRef
    const oldClient = {
        exec(_command, _options, callback) {
            execCallbackRef = callback
        },
        end() {},
    }
    manager.sessions.set('server', createSession(oldClient))

    const pending = manager.exec('server', 'printf old-session')
    assert.equal(typeof execCallbackRef, 'function')
    assert.equal(manager.disconnect('server'), true)
    manager.sessions.set('server', createSession({ end() {} }))

    const { channel, closeCalled } = createChannel()
    execCallbackRef(null, channel)

    await assert.rejects(pending, /SSH session changed/)
    assert.equal(channel.destroyed, true)
    assert.equal(closeCalled(), true)
})

test('exec incrementally decodes UTF-8 split across stdout and stderr chunks', async (t) => {
    const { manager } = createManager(t)
    let channel
    const client = {
        exec(_command, _options, callback) {
            channel = createChannel().channel
            callback(null, channel)
        },
        end() {},
    }
    manager.sessions.set('server', createSession(client))

    const pending = manager.exec('server', 'printf output')
    const stdout = Buffer.from('中😀')
    const stderr = Buffer.from('😀中')
    channel.emit('data', stdout.subarray(0, 1))
    channel.emit('data', stdout.subarray(1, 4))
    channel.emit('data', stdout.subarray(4))
    channel.stderr.emit('data', stderr.subarray(0, 2))
    channel.stderr.emit('data', stderr.subarray(2, 5))
    channel.stderr.emit('data', stderr.subarray(5))
    channel.emit('close', 0)

    const result = await pending
    assert.equal(result.stdout, '中😀')
    assert.equal(result.stderr, '😀中')
    assert.equal(result.stdoutBytes, stdout.length)
    assert.equal(result.stderrBytes, stderr.length)
})

test('execSudo incrementally decodes UTF-8 split across stdout and stderr chunks', async (t) => {
    const { manager } = createManager(t)
    const channel = new EventEmitter()
    channel.stderr = new EventEmitter()
    channel.write = () => true
    channel.end = () => {}
    channel.close = () => channel.emit('close', 0)
    const client = {
        exec(_command, _options, callback) {
            callback(null, channel)
        },
        end() {},
    }
    manager.sessions.set('server', createSession(client))

    const pending = manager.execSudo('server', 'printf output', 'test-password')
    const stdout = Buffer.from('中😀')
    const stderr = Buffer.from('😀中')
    channel.emit('data', stdout.subarray(0, 2))
    channel.emit('data', stdout.subarray(2, 5))
    channel.emit('data', stdout.subarray(5))
    channel.stderr.emit('data', stderr.subarray(0, 1))
    channel.stderr.emit('data', stderr.subarray(1, 6))
    channel.stderr.emit('data', stderr.subarray(6))
    channel.emit('close', 0)

    const result = await pending
    assert.equal(result.stdout, '中😀')
    assert.equal(result.stderr, '😀中')
    assert.equal(result.stdoutBytes, stdout.length)
    assert.equal(result.stderrBytes, stderr.length)
})

test('execSudo closes a delayed callback without writing the password after timeout', async (t) => {
    const { manager } = createManager(t)
    let execCallbackRef
    const client = {
        exec(_command, _options, callback) {
            execCallbackRef = callback
        },
        end() {},
    }
    manager.sessions.set('server', createSession(client))

    const pending = manager.execSudo('server', 'id', 'test-password', { timeout: 10 })
    assert.equal(typeof execCallbackRef, 'function')
    await assert.rejects(pending, /timed out/)

    const { channel, closeCalled } = createChannel()
    let wrotePassword = false
    channel.write = () => {
        wrotePassword = true
        return true
    }
    execCallbackRef(null, channel)

    assert.equal(wrotePassword, false)
    assert.equal(channel.destroyed, true)
    assert.equal(closeCalled(), true)
})

test('execSudo applies the same effective-user precedence as ssh_exec', async (t) => {
    const { manager } = createManager(t)
    const commands = []
    let currentChannel
    const client = {
        exec(command, _options, callback) {
            commands.push(command)
            currentChannel = createChannel().channel
            callback(null, currentChannel)
        },
        end() {},
    }
    manager.sessions.set('server', {
        ...createSession(client),
        config: { username: 'login-user', runAs: 'application-user' },
    })

    const asConfiguredUser = manager.execSudo('server', 'id', 'password')
    assert.match(commands[0], /^su - application-user -c /)
    currentChannel.emit('close', 0)
    assert.equal((await asConfiguredUser).effectiveUser, 'application-user')

    const asLoginUser = manager.execSudo('server', 'id', 'password', { useLoginUser: true })
    assert.doesNotMatch(commands[1], /^su - /)
    currentChannel.emit('close', 0)
    assert.equal((await asLoginUser).effectiveUser, 'login-user')
})

test('ptyStart rejects a delayed callback after disconnect and reconnect', async (t) => {
    const { manager } = createManager(t)
    let execCallbackRef
    const oldClient = {
        exec(_command, _options, callback) {
            execCallbackRef = callback
        },
        end() {},
    }
    manager.sessions.set('server', createSession(oldClient))

    const pending = manager.ptyStart('server', 'top')
    assert.equal(typeof execCallbackRef, 'function')
    assert.equal(manager.disconnect('server'), true)
    manager.sessions.set('server', createSession({ end() {} }))

    const { channel, closeCalled } = createChannel()
    execCallbackRef(null, channel)

    await assert.rejects(pending, /SSH session changed/)
    assert.equal(channel.destroyed, true)
    assert.equal(closeCalled(), true)
    assert.deepEqual(manager.ptyList(), [])
})
