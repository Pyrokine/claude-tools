import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { Client } from '@modelcontextprotocol/sdk/client'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { sessionManager } from '../dist/session-manager.js'
import { registerFileTools } from '../dist/tools/file.js'

for (const [algorithm, failedSide, remoteMethod] of [
    ['sha256', 'local', 'sftp'],
    ['sha256', 'remote', 'sftp'],
    ['sha256', 'local', 'remote'],
    ['md5', 'local', 'sftp'],
    ['md5', 'remote', 'sftp'],
]) {
    test(
        `${algorithm} ${failedSide} failure stops both verification reads (${remoteMethod})`,
        { timeout: 5000 },
        async (t) => {
            const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-hash-peer-')))
            const source = path.join(directory, 'source')
            const target = path.join(directory, 'target')
            const remoteDirectory = '/checksum-fixture'
            const remoteTarget = remoteMethod === 'remote' ? `${remoteDirectory}/target` : target
            const fixturePath = (name) => {
                if (remoteMethod !== 'remote') {
                    return name
                }
                if (name === remoteDirectory) {
                    return directory
                }
                assert.equal(name, remoteTarget, 'unexpected remote fixture path')
                return target
            }
            const atomic = algorithm === 'md5'
            const oldContent = 'existing content'
            const data = Buffer.from('DATA')
            fs.writeFileSync(source, data)
            if (atomic) {
                fs.writeFileSync(target, oldContent)
            }
            const local = new PassThrough()
            const remote = new PassThrough()
            const failure = new Error(`synthetic ${failedSide} checksum read failure`)
            const bothOpened = Promise.withResolvers()
            const opened = new Set()
            let uploadedPath
            let digestSftpEnded = false
            let closedBeforeUnlink
            let renames = 0
            let execSignal
            const remoteExec = Promise.withResolvers()
            const openedDigest = (side) => {
                opened.add(side)
                if (opened.size === 2) {
                    bothOpened.resolve()
                }
            }
            const realRead = fs.createReadStream
            t.mock.method(fs, 'createReadStream', (name, options) => {
                if (!uploadedPath || name !== source) {
                    return realRead(name, options)
                }
                openedDigest('local')
                return local
            })
            syncBuiltinESMExports()
            t.mock.method(sessionManager, 'getRemotePlatform', () => 'posix')
            t.mock.method(sessionManager, 'getRemotePathStyle', () => 'posix')
            t.mock.method(sessionManager, 'getCommandShell', () => 'posix')
            t.mock.method(sessionManager, 'getExternalTransferCapability', () => ({
                rsyncEligible: false,
                decisionReason: 'fixture',
            }))
            t.mock.method(sessionManager, 'getSftp', async () => {
                let digest = false
                return {
                    _extensions: { 'posix-rename@openssh.com': '1' },
                    stat: (name, callback) => fs.stat(fixturePath(name), callback),
                    lstat: (name, callback) => fs.lstat(fixturePath(name), callback),
                    createWriteStream(name, options) {
                        const stream = fs.createWriteStream(fixturePath(name), options)
                        stream.once('finish', () => {
                            uploadedPath = name
                        })
                        return stream
                    },
                    createReadStream(name) {
                        assert.equal(remoteMethod, 'sftp')
                        assert.equal(name, uploadedPath)
                        digest = true
                        openedDigest('remote')
                        return remote
                    },
                    end() {
                        if (digest) {
                            digestSftpEnded = true
                        }
                    },
                    unlink(name, callback) {
                        assert.equal(name, uploadedPath)
                        closedBeforeUnlink = local.destroyed && remote.destroyed && digestSftpEnded
                        fs.unlink(name, callback)
                    },
                    ext_openssh_rename(from, to, callback) {
                        ++renames
                        fs.rename(from, to, callback)
                    },
                }
            })
            if (remoteMethod === 'remote') {
                t.mock.method(sessionManager, 'exec', (alias, command, options) => {
                    assert.equal(alias, 'fixture')
                    assert.ok(command.endsWith(`< '${remoteTarget}' | sha256sum`), command)
                    execSignal = options.signal
                    openedDigest('remote')
                    return new Promise((resolve, reject) => {
                        const onAbort = () => reject(execSignal.reason)
                        execSignal.addEventListener('abort', onAbort, { once: true })
                        void remoteExec.promise.then((result) => {
                            execSignal.removeEventListener('abort', onAbort)
                            resolve(result)
                        })
                    })
                })
            }
            const server = new McpServer({ name: 'ssh-synthetic-checksum-qa', version: '1.0.0' })
            const client = new Client({ name: 'ssh-synthetic-checksum-consumer', version: '1.0.0' })
            const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
            registerFileTools(server)
            try {
                await server.connect(serverTransport)
                await client.connect(clientTransport)
                const request = { alias: 'fixture', localPath: source, remotePath: remoteTarget }
                const pending = client.callTool(
                    atomic
                        ? {
                              name: 'ssh_upload',
                              arguments: { ...request, atomic: true, verifyMd5: true, timeout: 3000 },
                          }
                        : {
                              name: 'ssh_sync',
                              arguments: {
                                  ...request,
                                  direction: 'upload',
                                  operationTimeout: 3000,
                                  verify: {
                                      sha256: true,
                                      ...(remoteMethod === 'remote' ? { sha256Method: 'remote' } : {}),
                                  },
                              },
                          },
                    undefined,
                    { timeout: 4000 }
                )
                await Promise.race([bothOpened.promise, pending.then(() => null)])
                assert.deepEqual(opened, new Set(['local', 'remote']))
                assert.deepEqual(
                    fs.readFileSync(fixturePath(uploadedPath)),
                    data,
                    'transfer must precede the verification failure'
                )
                ;(failedSide === 'local' ? local : remote).destroy(failure)
                const result = JSON.parse((await pending).content[0].text)
                assert.equal(result.success, false)
                assert.equal(result.transferSuccess, true)
                assert.equal(result.verificationStatus, 'error')
                assert.ok(result.error.endsWith(failure.message), result.error)
                assert.ok(result.verification.error.endsWith(failure.message), result.verification.error)
                if (atomic) {
                    assert.equal(result.targetReplaced, false)
                    assert.equal(result.size, data.length)
                    assert.equal(fs.readFileSync(target, 'utf8'), oldContent)
                    assert.equal(fs.existsSync(uploadedPath), false)
                    assert.equal(renames, 0)
                    assert.equal(closedBeforeUnlink, true)
                } else {
                    assert.equal(result.operationStatus, 'completed')
                    assert.equal(result.filesTransferred, 1)
                    assert.equal(result.bytesTransferred, data.length)
                    assert.equal(result.cancelled, undefined)
                    assert.equal(result.timedOut, undefined)
                    assert.deepEqual(fs.readFileSync(target), data)
                    assert.equal(local.destroyed, true)
                    if (remoteMethod === 'remote') {
                        assert.equal(execSignal?.aborted, true)
                    } else {
                        assert.equal(remote.destroyed && digestSftpEnded, true)
                    }
                }
            } finally {
                for (const stream of [local, remote]) {
                    if (!stream.destroyed) {
                        stream.end(data)
                    }
                }
                remoteExec.resolve({
                    success: true,
                    stdout: `${createHash('sha256').update(data).digest('hex')}  -`,
                    stderr: 'mcp-ssh:sha256-read-complete',
                })
                await setImmediate()
                await client.close()
                await server.close()
                t.mock.restoreAll()
                syncBuiltinESMExports()
                fs.rmSync(directory, { recursive: true, force: true })
            }
        }
    )
}
