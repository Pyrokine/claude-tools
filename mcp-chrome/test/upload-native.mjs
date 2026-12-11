import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { createReadStream } from 'node:fs'
import { mkdir, mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { clearTimeout, setTimeout } from 'node:timers'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, URL } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { CDPClient } from '../dist/cdp/client.js'
import { getSession, getUnifiedSession } from '../dist/core/index.js'
import { ExtensionBridge } from '../dist/extension/bridge.js'
import { registerInputTool } from '../dist/tools/input.js'

const chromePath = process.argv[2] ?? process.env.CHROME_PATH
assert.ok(chromePath, 'Pass CHROME_PATH for the isolated native upload test')
const work = await mkdtemp(join(tmpdir(), 'mcp-native-upload-'))
const extension = join(work, 'extension')
const profile = join(work, 'profile')
const large = join(work, 'large.bin')
const empty = join(work, 'empty.txt')
const small = join(work, 'small.txt')
const byteCount = 53 * 1024 * 1024
await mkdir(extension)
await writeFile(empty, '')
await writeFile(small, 'local fixture')
const file = await open(large, 'w')
try {
    await file.truncate(byteCount)
    await file.write(Buffer.from('first'), 0, 5, 0)
    await file.write(Buffer.from('last'), 0, 4, byteCount - 4)
} finally {
    await file.close()
}
const digest = async (stream) => {
    const hash = createHash('sha256')
    let size = 0
    for await (const chunk of stream) {
        hash.update(chunk)
        size += chunk.length
    }
    return { size, digest: hash.digest('hex') }
}
const expected = await digest(createReadStream(large))
const receipts = []
const http = createServer(async (request, response) => {
    if (request.method === 'POST' && request.url === '/receive') {
        const receipt = await digest(request)
        receipts.push(receipt)
        response.writeHead(receipt.digest === expected.digest && receipt.size === byteCount ? 204 : 400).end()
        return
    }
    response.writeHead(200, { 'Content-Type': 'text/html', 'Content-Security-Policy': "script-src 'nonce-test'" })
    const frame = request.url === '/frame'
    response.end(`<!doctype html><title>Native upload fixture</title>
        <label class="picker" for="decoy">Decoy</label><input id="decoy" type="file" hidden>
        <label class="picker" for="picker">Target</label><input id="picker" type="file" multiple hidden>
        <output id="receipt"></output>${frame ? '' : `<iframe id="nested" src="http://localhost:${http.address().port}/frame"></iframe>`}
        <script nonce="test">
        const picker = document.getElementById('picker');
        globalThis.selectionEvents = [];
        for (const name of ['input', 'change']) {
            picker.addEventListener(name, event => selectionEvents.push([event.type, event.isTrusted]));
        }
        picker.addEventListener('change', async event => {
            const file = picker.files[0];
            if (event.isTrusted && file?.size === ${byteCount}) {
                const response = await fetch('/receive', { method: 'POST', body: file });
                if (response.ok) document.querySelector('#receipt').dataset.received = 'yes';
            }
        });
        </script>`)
})
const until = async (probe) => {
    const deadline = Date.now() + 12_000
    while (Date.now() < deadline) {
        const value = await probe()
        if (value) {
            return value
        }
        await delay(25)
    }
    throw new Error('Isolated Chrome fixture did not become ready')
}
const cdp = new CDPClient()
const session = getSession()
const unified = getUnifiedSession()
const server = new McpServer({ name: 'native-upload-fixture', version: '1' })
const sdk = new Client({ name: 'native-upload-test', version: '1' })
let chrome
let workerSession
let tabId
let dropUploadReceipt = false
let uploadCommands = 0
let seq = 0
let pipeBuffer = ''
const pending = new Map()
const pipe = (method, params = {}, sessionId) =>
    new Promise((resolve, reject) => {
        const id = ++seq
        const timer = setTimeout(() => {
            pending.delete(id)
            reject(new Error('Chrome pipe timeout: ' + method))
        }, 8000)
        pending.set(id, { resolve, reject, timer })
        chrome.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + '\0')
    })
const worker = async (expression) => {
    const reply = await pipe('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, workerSession)
    assert.equal(reply.exceptionDetails, undefined, JSON.stringify(reply.exceptionDetails))
    return reply.result.value
}
const call = async (targetId, files, extra, method = 'native') => {
    const response = await sdk.callTool({
        name: 'input',
        arguments: {
            targetId,
            timeout: 8000,
            frame: '#nested',
            events: [{ type: 'upload', target: { css: '.picker', nth: 1 }, files, uploadMethod: method }],
            ...extra,
        },
    })
    return JSON.parse(response.content[0].text)
}
try {
    await writeFile(
        join(extension, 'manifest.json'),
        JSON.stringify({
            manifest_version: 3,
            name: 'Isolated native upload fixture',
            version: '1.0.0',
            permissions: ['tabs', 'tabGroups', 'scripting', 'storage', 'webNavigation', 'debugger'],
            host_permissions: ['http://127.0.0.1/*', 'http://localhost/*'],
            background: { service_worker: 'review.js', type: 'module' },
        })
    )
    const { build } = await import('../extension/node_modules/vite/dist/node/index.js')
    await build({
        configFile: false,
        logLevel: 'warn',
        build: {
            outDir: extension,
            emptyOutDir: false,
            lib: {
                entry: fileURLToPath(new URL('./review-c31f6-coordinates-extension.ts', import.meta.url)),
                formats: ['es'],
                fileName: () => 'review.js',
            },
        },
    })
    await new Promise((resolve) => http.listen(0, '127.0.0.1', resolve))
    const url = `http://127.0.0.1:${http.address().port}/`
    chrome = spawn(
        chromePath,
        [
            '--headless=new',
            '--site-per-process',
            '--no-first-run',
            '--no-default-browser-check',
            '--disable-background-networking',
            '--disable-component-update',
            '--disable-default-apps',
            '--disable-sync',
            '--no-proxy-server',
            '--host-resolver-rules=MAP localhost 127.0.0.1, MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
            '--remote-debugging-port=0',
            '--remote-debugging-pipe',
            '--enable-unsafe-extension-debugging',
            `--user-data-dir=${profile}`,
            'about:blank',
        ],
        {
            stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'],
            env: {
                PATH: process.env.PATH,
                HOME: work,
                USERPROFILE: work,
                XDG_CONFIG_HOME: work,
                XDG_CACHE_HOME: work,
            },
        }
    )
    chrome.stdio[4].setEncoding('utf8').on('data', (data) => {
        pipeBuffer += data
        let end
        while ((end = pipeBuffer.indexOf('\0')) >= 0) {
            const reply = JSON.parse(pipeBuffer.slice(0, end))
            pipeBuffer = pipeBuffer.slice(end + 1)
            const entry = pending.get(reply.id)
            if (entry) {
                pending.delete(reply.id)
                clearTimeout(entry.timer)
                if (reply.error) {
                    entry.reject(new Error(JSON.stringify(reply.error)))
                } else {
                    entry.resolve(reply.result)
                }
            }
        }
    })
    const port = await until(
        async () => (await readFile(join(profile, 'DevToolsActivePort'), 'utf8').catch(() => '')).split('\n')[0]
    )
    const version = await (await globalThis.fetch(`http://127.0.0.1:${port}/json/version`)).json()
    await cdp.connect(version.webSocketDebuggerUrl)
    const { targetId: uploadTargetId } = await cdp.send('Target.createTarget', { url, background: true })
    const root = await until(async () =>
        (await cdp.send('Target.getTargets')).targetInfos.find((t) => t.targetId === uploadTargetId && t.url === url)
    )
    const { id } = await pipe('Extensions.loadUnpacked', { path: extension })
    const serviceWorker = await until(async () =>
        (await pipe('Target.getTargets')).targetInfos.find((t) => t.type === 'service_worker' && t.url.includes(id))
    )
    workerSession = (await pipe('Target.attachToTarget', { targetId: serviceWorker.targetId, flatten: true })).sessionId
    await until(() => worker('Boolean(globalThis.coordinates)'))
    const tab = await until(async () => (await worker('coordinates.tabs()')).find((tab) => tab.url === url))
    tabId = tab.id
    const active = (await worker('coordinates.tabs()')).find((tab) => tab.active)?.id
    assert.ok(active !== undefined && active !== tabId, 'Upload target must start in the background')
    await worker(`coordinates.adopt(${tabId})`)
    const child = await until(async () =>
        (await worker(`coordinates.frames(${tabId})`)).find((item) => item.url.endsWith('/frame'))
    )
    const nativeWatch = await worker(`(() => {
        globalThis.nativeAssignments = [];
        const send = chrome.debugger.sendCommand;
        chrome.debugger.sendCommand = async (target, method, params) => {
            if (method === 'DOM.setFileInputFiles') nativeAssignments.push({ target, params });
            return send(target, method, params);
        };
        return true;
    })()`)
    assert.equal(nativeWatch, true)
    const bridge = new ExtensionBridge({ requestContext: () => unified.tabLockContext.getStore() })
    bridge.httpServer.helloReceived = true
    bridge.httpServer.clientSocket = { readyState: 1 }
    bridge.httpServer.sendMessage = (_socket, message) => {
        if (message.type === 'cancel') {
            return
        }
        const { action, params } = message
        if (action === 'upload_native') {
            ++uploadCommands
        }
        void worker(`(async () => {
            try { return { success: true, data: await coordinates.command(${JSON.stringify(action)}, ${JSON.stringify(params)}) } }
            catch (error) { return { success: false, error: error.message } }
        })()`).then(
            (reply) => {
                if (action !== 'upload_native' || !dropUploadReceipt || !reply.success) {
                    bridge.httpServer.handleMessage(JSON.stringify({ id: message.id, ...reply }))
                }
            },
            (error) =>
                bridge.httpServer.handleMessage(
                    JSON.stringify({ id: message.id, success: false, error: String(error) })
                )
        )
    }
    unified.extensionBridge = bridge
    registerInputTool(server)
    const [a, b] = InMemoryTransport.createLinkedPair()
    await server.connect(a)
    await sdk.connect(b)
    const list = await sdk.listTools()
    assert.deepEqual(list.tools[0].inputSchema.properties.events.items.properties.uploadMethod.enum, [
        'native',
        'relay',
    ])
    const childTarget = await until(async () =>
        (await cdp.send('Target.getTargets')).targetInfos.find(
            (target) => target.type === 'iframe' && target.url === child.url
        )
    )
    const peerSessions = await Promise.all(
        [root, childTarget].map(
            async (target) =>
                (await cdp.send('Target.attachToTarget', { targetId: target.targetId, flatten: true })).sessionId
        )
    )
    const readFrame = async (frameId, expression) => {
        const { result, exceptionDetails } = await cdp.send(
            'Runtime.evaluate',
            { expression, returnByValue: true },
            peerSessions[Number(frameId !== 0)]
        )
        assert.equal(exceptionDetails, undefined, JSON.stringify(exceptionDetails))
        return result.value
    }
    const files = (frameId) =>
        readFrame(frameId, 'Array.from(document.querySelector("#picker").files, file => file.name)')
    for (const mode of ['cdp', 'extension']) {
        if (mode === 'cdp') {
            await session.connect({ port: Number(port), stealth: 'off' })
        } else {
            await session.close()
        }
        await unified.setActiveMode(mode, mode === 'cdp')
        const targetId = mode === 'cdp' ? root.targetId : String(tabId)
        const wrongRevision = await call(targetId, [large], { expectedRevision: 'stale' })
        assert.equal(wrongRevision.actionStatus, 'not_started', JSON.stringify(wrongRevision))
        assert.deepEqual(await files(child.frameId), [])
        await readFrame(child.frameId, 'delete document.querySelector("#receipt").dataset.received')
        const body = await call(targetId, [large], { postCondition: { selector: '#receipt[data-received=yes]' } })
        assert.equal(body.actionStatus, 'completed', JSON.stringify(body))
        assert.equal(body.verificationStatus, 'matched', JSON.stringify(body))
        assert.equal(body.eventResults[0].selectionStatus, 'observed', JSON.stringify(body))
        assert.equal(body.eventResults[0].files[0].size, byteCount)
        assert.deepEqual(receipts.at(-1), expected)
        assert.deepEqual(await files(0), [])
        assert.deepEqual(await files(child.frameId), ['large.bin'])
        assert.deepEqual((await readFrame(child.frameId, 'selectionEvents')).slice(-2), [
            ['input', true],
            ['change', true],
        ])
        const nativeClear = await call(targetId, [])
        assert.equal(nativeClear.actionStatus, 'completed', JSON.stringify(nativeClear))
        assert.equal(nativeClear.eventResults[0].selectionStatus, 'observed', JSON.stringify(nativeClear))
        assert.deepEqual(nativeClear.eventResults[0].files, [])
        assert.deepEqual(await files(child.frameId), [])
        await readFrame(
            child.frameId,
            `
            (() => {
                const control = document.querySelector('#picker');
                control.addEventListener('change', () => {
                    const replacement = control.cloneNode();
                    control.replaceWith(replacement);
                    globalThis.restoreFixturePicker = () => replacement.replaceWith(control);
                }, { once: true });
            })()
        `
        )
        const replacedClear = await call(targetId, [])
        assert.equal(replacedClear.actionStatus, 'completed', JSON.stringify(replacedClear))
        assert.equal(replacedClear.eventResults[0].selectionStatus, 'unavailable', JSON.stringify(replacedClear))
        assert.equal(replacedClear.eventResults[0].files, undefined)
        assert.deepEqual(await files(child.frameId), [])
        await readFrame(child.frameId, 'restoreFixturePicker(); delete globalThis.restoreFixturePicker')
        const multi = await call(targetId, [small, empty])
        assert.equal(multi.actionStatus, 'completed', JSON.stringify(multi))
        assert.deepEqual(
            multi.eventResults[0].files.map((item) => item.name),
            ['small.txt', 'empty.txt']
        )
        const missing = await call(targetId, [join(work, 'missing.txt')])
        assert.equal(missing.error.code, 'UPLOAD_NATIVE_FILE_UNREADABLE', JSON.stringify(missing))
        assert.equal(missing.actionExecuted, true)
        assert.equal(missing.actionStatus, 'failed')
        assert.equal(missing.retryable, false)
        await call(targetId, [])
        if (mode === 'extension') {
            const frameSessions = await worker('nativeAssignments.map(entry => entry.target.sessionId)')
            assert.ok(
                frameSessions.length >= 3 && frameSessions.every(Boolean),
                'OOPIF commands use their child sessions'
            )
            const rootSelection = await call(targetId, [small], { frame: undefined, expectedUrl: url })
            assert.equal(rootSelection.actionStatus, 'completed', JSON.stringify(rootSelection))
            assert.deepEqual(await files(0), ['small.txt'])
            assert.deepEqual(await files(child.frameId), [])
            await call(targetId, [], { frame: undefined, expectedUrl: url })
            const before = uploadCommands
            dropUploadReceipt = true
            const lost = await call(targetId, [small], { timeout: 3000 })
            dropUploadReceipt = false
            assert.equal(lost.actionExecuted, 'unknown', JSON.stringify(lost))
            assert.equal(lost.actionStatus, 'unknown')
            assert.equal(lost.retryable, false)
            assert.equal(uploadCommands, before + 1)
            assert.deepEqual(await files(child.frameId), ['small.txt'])
            await bridge.releasePage(String(tabId))
            await bridge.setReadAccess(String(tabId), true)
            const denied = await call(targetId, [large], { frame: undefined, expectedUrl: url })
            assert.equal(denied.error.code, 'PAGE_NOT_MANAGED', JSON.stringify(denied))
            assert.equal(denied.actionStatus, 'not_started')
            assert.deepEqual(await files(0), [])
        }
        globalThis.console.log(
            `${mode}: ${byteCount} bytes received and verified; trusted events, frame, multi-select, clear, unreadable-path states`
        )
    }
    assert.equal(receipts.length, 2)
    assert.equal((await worker('coordinates.tabs()')).find((tab) => tab.active)?.id, active)
} finally {
    await sdk.close()
    await server.close()
    await session.close()
    cdp.close()
    if (chrome && chrome.exitCode === null) {
        try {
            await pipe('Browser.close')
        } catch {
            chrome.kill()
        }
        if (chrome.exitCode === null) {
            await once(chrome, 'exit')
        }
    }
    http.closeAllConnections()
    await new Promise((resolve) => http.close(resolve))
    await rm(work, { recursive: true, force: true })
}
