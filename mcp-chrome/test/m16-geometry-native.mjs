import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { clearTimeout } from 'node:timers'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { finished } from 'node:stream/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { inflateSync } from 'node:zlib'
// noinspection JSFileReferences,JSUnresolvedReference,NpmUsedModulesInstalled -- public SDK wildcard export
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { Client } from '@modelcontextprotocol/sdk/client'
// noinspection JSFileReferences,JSUnresolvedReference,NpmUsedModulesInstalled -- public SDK wildcard export
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { CDPClient } from '../dist/cdp/client.js'
import { ExtensionBridge } from '../dist/extension/bridge.js'
import { getSession, getUnifiedSession } from '../dist/core/index.js'
import { registerExtractTool } from '../dist/tools/extract.js'
import { comparePngImages } from '../dist/tools/png.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-m16-geometry-'))
const output = process.argv[3] ?? path.join(work, 'results.json')
const result = { status: 'running', work, checks: [], failures: [], browser: null }
const extension = path.join(work, 'extension')
fs.mkdirSync(extension)
fs.writeFileSync(
    path.join(extension, 'manifest.json'),
    JSON.stringify({
        manifest_version: 3,
        name: 'Owned geometry regression',
        version: '1.0.0',
        permissions: ['tabs', 'tabGroups', 'scripting', 'storage', 'webNavigation', 'debugger'],
        host_permissions: ['http://127.0.0.1/*'],
        background: { service_worker: 'review.js', type: 'module' },
    })
)
const { build } = await import(pathToFileURL(path.join(root, 'extension/node_modules/vite/dist/node/index.js')))
await build({
    configFile: false,
    logLevel: 'warn',
    build: {
        outDir: extension,
        emptyOutDir: false,
        minify: false,
        lib: {
            entry: path.join(root, 'test/review-c31f6-coordinates-extension.ts'),
            formats: ['es'],
            fileName: () => 'review.js',
        },
    },
})
const http = createServer((request, response) => {
    response.setHeader('Content-Type', 'text/html')
    const child =
        '<!doctype html><body style="margin:0"><div id="target" role="button" aria-label="frame-only" data-value="readable" ' +
        'style="position:absolute;left:20px;top:30px;width:40px;height:30px;background:red">readable</div></body>'
    response.end(
        request.url === '/child'
            ? child
            : request.url === '/outer'
              ? '<!doctype html><body style="margin:0"><iframe id="nested" src="/child" ' +
                'style="border:0;width:200px;height:200px;transform:rotate(8deg);transform-origin:0 0"></iframe></body>'
              : '<!doctype html><body style="margin:0;position:relative;height:3000px"></body>'
    )
})
await new Promise((resolve) => http.listen(0, '127.0.0.1', () => resolve()))
const base = `http://127.0.0.1:${http.address().port}`
const chrome = spawn(
    process.argv[2] ?? process.env.CHROME_PATH ?? '/usr/bin/google-chrome',
    [
        '--headless=new',
        '--no-sandbox',
        '--window-size=1200,900',
        '--disable-background-networking',
        '--disable-component-update',
        '--disable-default-apps',
        '--disable-sync',
        '--no-first-run',
        '--no-proxy-server',
        '--remote-debugging-port=0',
        '--remote-debugging-pipe',
        '--enable-unsafe-extension-debugging',
        `--user-data-dir=${path.join(work, 'profile')}`,
        base,
    ],
    { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] }
)
let chromeClosed = false
let chromeError
const closed = new Promise((resolve) =>
    chrome.once('close', () => {
        chromeClosed = true
        resolve()
    })
)
let sequence = 0,
    buffer = ''
const pending = new Map()
const rejectPending = (error) => {
    chromeError ??= error
    for (const callback of pending.values()) {
        clearTimeout(callback.timer)
        callback.reject(chromeError)
    }
    pending.clear()
}
chrome.once('error', rejectPending)
chrome.once('exit', (code, signal) => rejectPending(new Error(`Chrome exited: code=${code}, signal=${signal}`)))
const log = fs.createWriteStream(path.join(work, 'chrome.log'), { mode: 0o600 })
chrome.stderr.on('error', rejectPending)
log.on('error', rejectPending)
chrome.stderr.pipe(log)
chrome.stdio[3].on('error', rejectPending)
chrome.stdio[4].on('error', rejectPending)
chrome.stdio[4].on('data', (chunk) => {
    buffer += chunk.toString()
    let end
    while ((end = buffer.indexOf('\0')) >= 0) {
        const raw = buffer.slice(0, end)
        buffer = buffer.slice(end + 1)
        if (!raw) {
            continue
        }
        const reply = JSON.parse(raw),
            callback = pending.get(reply.id)
        if (!callback) {
            continue
        }
        pending.delete(reply.id)
        clearTimeout(callback.timer)
        if (reply.error) {
            callback.reject(new Error(JSON.stringify(reply.error)))
        } else {
            callback.resolve(reply.result)
        }
    }
})
function pipe(method, params = {}, sessionId) {
    return new Promise((resolve, reject) => {
        if (chromeError) {
            reject(chromeError)
            return
        }
        const id = ++sequence
        const timer = setTimeout(() => {
            pending.delete(id)
            reject(new Error(`CDP timeout: ${method}`))
        }, 10000)
        pending.set(id, { resolve, reject, timer })
        chrome.stdio[3].write(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }) + '\0')
    })
}
async function until(read) {
    const deadline = Date.now() + 8000
    while (Date.now() < deadline) {
        if (chromeError) {
            throw chromeError
        }
        const value = await read()
        if (value) {
            return value
        }
        await delay(15)
    }
    throw new Error('Owned browser fixture did not become ready')
}
let observer, pageSession, workerSession, client, server, bridge
const session = getSession(),
    unified = getUnifiedSession()
async function evaluate(expression, id = pageSession) {
    const value = await pipe('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, id)
    if (value.exceptionDetails) {
        throw new Error(JSON.stringify(value.exceptionDetails))
    }
    return value.result.value
}
async function check(name, run) {
    const entry = { name }
    try {
        await run(entry)
        entry.status = 'pass'
    } catch (error) {
        entry.status = 'fail'
        entry.error = String(error)
        result.failures.push(name)
    }
    result.checks.push(entry)
    fs.writeFileSync(output, JSON.stringify(result, null, 2) + '\n')
}
function payload(response) {
    return JSON.parse(response.content.find((item) => item.type === 'text').text)
}
function onePixel(base64) {
    const bytes = Buffer.from(base64, 'base64'),
        chunks = []
    assert.equal(bytes.readUInt32BE(16), 1)
    assert.equal(bytes.readUInt32BE(20), 1)
    assert.equal(bytes[24], 8)
    assert.ok([2, 6].includes(bytes[25]))
    for (let offset = 8; offset < bytes.length;) {
        const size = bytes.readUInt32BE(offset)
        if (bytes.toString('ascii', offset + 4, offset + 8) === 'IDAT') {
            chunks.push(bytes.subarray(offset + 8, offset + 8 + size))
        }
        offset += size + 12
    }
    return [...inflateSync(Buffer.concat(chunks)).subarray(1, 4)]
}
try {
    const port = await until(() => {
        try {
            return Number(fs.readFileSync(path.join(work, 'profile/DevToolsActivePort'), 'utf8').split('\n')[0])
        } catch {
            return false
        }
    })
    observer = new CDPClient()
    const version = await (await globalThis.fetch(`http://127.0.0.1:${port}/json/version`)).json()
    await observer.connect(version.webSocketDebuggerUrl)
    result.browser = await observer.send('Browser.getVersion')
    const page = (await pipe('Target.getTargets')).targetInfos.find(
        (target) => target.type === 'page' && target.url.startsWith(base)
    )
    pageSession = (await pipe('Target.attachToTarget', { targetId: page.targetId, flatten: true })).sessionId
    const loaded = await pipe('Extensions.loadUnpacked', { path: extension })
    const worker = await until(async () =>
        (await pipe('Target.getTargets')).targetInfos.find(
            (target) => target.type === 'service_worker' && target.url.includes(loaded.id)
        )
    )
    workerSession = (await pipe('Target.attachToTarget', { targetId: worker.targetId, flatten: true })).sessionId
    await until(() => evaluate('Boolean(globalThis.coordinates)', workerSession))
    const tab = await until(async () =>
        (await evaluate('coordinates.tabs()', workerSession)).find((value) => value.url.startsWith(base))
    )
    await evaluate(`coordinates.adopt(${tab.id})`, workerSession)
    await session.connect({ port, stealth: 'off' })
    await session.selectPage(page.targetId)
    bridge = new ExtensionBridge({ requestContext: () => unified.tabLockContext.getStore() })
    bridge.httpServer.helloReceived = true
    bridge.httpServer.clientSocket = { readyState: 1, close() {} }
    bridge.httpServer.sendMessage = (_socket, message) => {
        if (message.type === 'cancel') {
            return
        }
        void evaluate(
            '(async()=>{try{return {success:true,data:await coordinates.command(' +
                `${JSON.stringify(message.action)},${JSON.stringify(message.params)})}}` +
                'catch(error){return {success:false,error:String(error.message)}}})()',
            workerSession
        ).then(
            (reply) => bridge.httpServer.handleMessage(JSON.stringify({ id: message.id, ...reply })),
            (error) =>
                bridge.httpServer.handleMessage(
                    JSON.stringify({ id: message.id, success: false, error: String(error) })
                )
        )
    }
    unified.extensionBridge = bridge
    server = new McpServer({ name: 'owned-geometry', version: '1.0.0' })
    registerExtractTool(server)
    const [a, b] = InMemoryTransport.createLinkedPair()
    await server.connect(a)
    client = new Client({ name: 'owned-geometry-client', version: '1.0.0' })
    await client.connect(b)
    for (const mode of ['extension', 'cdp']) {
        if (mode === 'extension') {
            unified.activeMode = 'extension'
            bridge.currentTabId = tab.id
            unified.cdpExplicitlySelected = false
        } else {
            unified.activeMode = 'cdp'
            unified.cdpExplicitlySelected = true
        }
        const targetId = mode === 'extension' ? String(tab.id) : page.targetId
        await check(`M16-C05-${mode}`, async (entry) => {
            await evaluate(
                'document.body.innerHTML=\'<iframe id="frame" src="/child" ' +
                    'style="position:absolute;left:500px;top:1000px;border:0;width:200px;height:200px">' +
                    '</iframe><iframe id="previous" src="/previous" ' +
                    'style="position:absolute;left:0;top:850px;width:100px;height:100px;border:0"></iframe>\';' +
                    'window.scrollTo(0,800);true'
            )
            await until(() =>
                evaluate('Boolean(document.querySelector("#frame").contentDocument?.querySelector("#target"))')
            )
            if (mode === 'extension') {
                const frames = await until(async () => {
                    const list = await evaluate(`coordinates.frames(${tab.id})`, workerSession)
                    const previous = list.find((frame) => frame.url === `${base}/previous`)
                    const requested = list.find((frame) => frame.url === `${base}/child`)
                    return previous?.documentId && requested?.documentId && { previous, requested }
                })
                assert.notEqual(frames.previous.frameId, frames.requested.frameId)
                assert.notEqual(frames.previous.documentId, frames.requested.documentId)
                bridge.setCurrentFrameId(frames.previous.frameId, frames.previous.documentId)
            }
            const scope = async () => ({
                scroll: await evaluate('({x:scrollX,y:scrollY})'),
                target: mode === 'extension' ? bridge.getCurrentTargetId() : session.getCurrentTargetId(),
                frame: mode === 'extension' ? bridge.getCurrentFrameId() : session.getCurrentFrameId(),
                document: mode === 'extension' ? bridge.getCurrentFrameDocumentId() : undefined,
                offset: unified.getFrameOffset(),
            })
            entry.scopeBefore = await scope()
            assert.equal(entry.scopeBefore.scroll.y, 800)
            const response = await client.callTool({
                name: 'extract',
                arguments: { type: 'screenshot', target: { css: '#target' }, frame: '#frame', targetId, timeout: 7000 },
            })
            entry.reply = payload(response)
            assert.equal(entry.reply.success, true, JSON.stringify(entry.reply))
            assert.deepEqual(entry.reply.metadata.clip, { x: 520, y: 1030, width: 40, height: 30 })
            entry.scopeAfter = await scope()
            assert.deepEqual(entry.scopeAfter, entry.scopeBefore)
            const actual = Buffer.from(response.content.find((item) => item.type === 'image').data, 'base64')
            const native = await pipe(
                'Page.captureScreenshot',
                { format: 'png', clip: { ...entry.reply.metadata.clip, scale: 1 }, captureBeyondViewport: true },
                pageSession
            )
            const pixel = await pipe(
                'Page.captureScreenshot',
                {
                    format: 'png',
                    clip: { x: 555, y: 1055, width: 1, height: 1, scale: 1 },
                    captureBeyondViewport: true,
                },
                pageSession
            )
            entry.nativePixel = onePixel(pixel.data)
            assert.deepEqual(entry.nativePixel, [255, 0, 0])
            const comparison = comparePngImages(actual, Buffer.from(native.data, 'base64'))
            entry.pixelComparison = {
                width: comparison.width,
                height: comparison.height,
                differentPixels: comparison.differentPixels,
                totalPixels: comparison.totalPixels,
            }
            assert.equal(comparison.differentPixels, 0, JSON.stringify(entry.pixelComparison))
            fs.writeFileSync(path.join(work, `c05-${mode}.png`), actual)
        })
        if (mode === 'extension') {
            bridge.setCurrentFrameId(0)
            await evaluate(
                `(async()=>{
                await coordinates.command('debugger_detach',{tabId:${tab.id}});
                globalThis.geometryAttaches=0;
                const attach=chrome.debugger.attach.bind(chrome.debugger);
                chrome.debugger.attach=(...args)=>{++globalThis.geometryAttaches;return attach(...args)};
                return true;
            })()`,
                workerSession
            )
            for (const [name, css, frame, src] of [
                ['scale', 'transform:scale(1.4)', '#frame', '/child'],
                ['rotate', 'transform:rotate(12deg)', '#frame', '/child'],
                ['nested', 'transform:scale(1.2)', ['#frame', '#nested'], '/outer'],
            ]) {
                await check(`M16-C02-${name}`, async (entry) => {
                    await evaluate(
                        `window.scrollTo(0,0);document.body.innerHTML='<div id="target" role="button" aria-label="root-only">root</div><iframe id="frame" src="${src}" ` +
                            'style="position:absolute;left:250px;top:100px;border:0;width:300px;height:300px;' +
                            `transform-origin:0 0;${css}"></iframe>';true`
                    )
                    await until(() =>
                        evaluate(
                            "Boolean(document.querySelector('iframe').contentDocument?.querySelector('" +
                                `${src === '/outer' ? '#nested' : '#target'}'))`
                        )
                    )
                    entry.attachCountBefore = await evaluate('globalThis.geometryAttaches', workerSession)
                    entry.reads = []
                    for (const type of ['text', 'attribute', 'state']) {
                        const response = await client.callTool({
                            name: 'extract',
                            arguments: {
                                type,
                                target: { css: '#target' },
                                ...(type === 'attribute' ? { attribute: 'data-value' } : {}),
                                frame,
                                targetId,
                                timeout: 7000,
                            },
                        })
                        const body = payload(response)
                        entry.reads.push(body)
                        assert.equal(body.success, true, JSON.stringify(body))
                        if (type === 'text') {
                            assert.equal(body.content, 'readable')
                        }
                        if (type === 'attribute') {
                            assert.equal(body.value, 'readable')
                        }
                        if (type === 'state') {
                            assert.ok(Array.isArray(body.state.interactiveElements), JSON.stringify(body.state))
                            assert.ok(body.state.interactiveElements.some((element) => element.name === 'frame-only'))
                            assert.ok(body.state.interactiveElements.every((element) => element.name !== 'root-only'))
                        }
                    }
                })
            }
        }
        if (mode === 'extension') {
            assert.equal(await evaluate('globalThis.geometryAttaches', workerSession), 0)
        }
        await check(`R04-${mode}-iframe-content-box`, async (entry) => {
            const markup =
                '<iframe id="frame" src="/child" style="position:absolute;left:300px;top:150px;' +
                'border:4px solid blue;padding:13px 19px 23px 11px;width:50px;height:50px;background:green"></iframe>'
            await evaluate(`window.scrollTo(0,0);document.body.innerHTML=${JSON.stringify(markup)};true`)
            await until(() =>
                evaluate('Boolean(document.querySelector("iframe").contentDocument?.querySelector("#target"))')
            )
            // 保留元素溢出，让像素断言只检查内容盒边界，不受滚动条绘制影响
            await evaluate(
                `document.querySelector('#frame').contentDocument.documentElement.style.overflow = 'hidden'; true`
            )
            const response = await client.callTool({
                name: 'extract',
                arguments: { type: 'screenshot', target: { css: '#target' }, frame: '#frame', targetId, timeout: 7000 },
            })
            entry.reply = payload(response)
            assert.equal(entry.reply.success, true, JSON.stringify(entry.reply))
            const clip = { x: 335, y: 197, width: 30, height: 20 }
            assert.deepEqual(entry.reply.metadata.clip, clip)
            assert.equal(entry.reply.metadata.clippedToVisibleArea, true)
            const pixel = await pipe(
                'Page.captureScreenshot',
                {
                    format: 'png',
                    clip: { x: 364, y: 216, width: 1, height: 1, scale: 1 },
                    captureBeyondViewport: true,
                },
                pageSession
            )
            assert.deepEqual(onePixel(pixel.data), [255, 0, 0])
            const native = await pipe(
                'Page.captureScreenshot',
                {
                    format: 'png',
                    clip: { ...clip, scale: 1 },
                    captureBeyondViewport: true,
                },
                pageSession
            )
            const actual = response.content.find((item) => item.type === 'image').data
            assert.equal(
                comparePngImages(Buffer.from(actual, 'base64'), Buffer.from(native.data, 'base64')).differentPixels,
                0
            )
        })
        if (mode === 'cdp') {
            await check('R03-cdp-frame-moves-within-stable-overflow-clip', async (entry) => {
                const markup =
                    '<div style="position:absolute;left:300px;top:150px;width:100px;height:100px;overflow:hidden">' +
                    '<iframe id="frame" src="/child" style="position:absolute;left:-10px;top:0;border:0;' +
                    'width:200px;height:200px"></iframe></div>'
                await evaluate(`document.body.innerHTML=${JSON.stringify(markup)};true`)
                await until(() =>
                    evaluate('Boolean(document.querySelector("iframe").contentDocument?.querySelector("#target"))')
                )
                const request = {
                    name: 'extract',
                    arguments: {
                        type: 'screenshot',
                        target: { css: '#target' },
                        frame: '#frame',
                        targetId,
                        timeout: 7000,
                    },
                }
                const cdp = session.cdp
                const send = cdp.send
                let ownerReads = 0
                let screenshotSent = false
                cdp.send = async function (method, params, ...rest) {
                    const result = await send.call(this, method, params, ...rest)
                    if (method === 'DOM.getBoxModel' && params.backendNodeId && ++ownerReads === 1) {
                        await evaluate('document.querySelector("iframe").style.left = "-5px";true')
                    }
                    screenshotSent ||= method === 'Page.captureScreenshot'
                    return result
                }
                try {
                    entry.reply = payload(await client.callTool(request))
                    assert.equal(entry.reply.error?.code, 'FRAME_GEOMETRY_UNAVAILABLE', JSON.stringify(entry.reply))
                    assert.equal(ownerReads, 1)
                    assert.equal(screenshotSent, false)
                } finally {
                    cdp.send = send
                }
                const stable = payload(await client.callTool(request))
                assert.equal(stable.success, true, JSON.stringify(stable))
                assert.deepEqual(stable.metadata.clip, { x: 315, y: 180, width: 40, height: 30 })
            })
            await check('F05-cdp-fixed-element-overflow-scale', async (entry) => {
                const markup =
                    '<div id="container" style="position:absolute;left:300px;top:150px;width:50px;height:50px;' +
                    'overflow:hidden;scale:1">' +
                    '<div id="target" style="position:fixed;left:20px;top:30px;width:40px;height:30px;' +
                    'background:red"></div></div>'
                await evaluate(`window.scrollTo(0,0);document.body.innerHTML=${JSON.stringify(markup)};true`)
                const request = {
                    name: 'extract',
                    arguments: { type: 'screenshot', target: { css: '#target' }, targetId, timeout: 7000 },
                }
                const response = await client.callTool(request)
                entry.reply = payload(response)
                assert.equal(entry.reply.success, true, JSON.stringify(entry.reply))
                const clip = { x: 320, y: 180, width: 30, height: 20 }
                assert.deepEqual(entry.reply.metadata.clip, clip)
                assert.equal(entry.reply.metadata.clippedToVisibleArea, true)
                const native = await pipe(
                    'Page.captureScreenshot',
                    { format: 'png', clip: { ...clip, scale: 1 }, captureBeyondViewport: true },
                    pageSession
                )
                const actual = response.content.find((item) => item.type === 'image').data
                assert.equal(
                    comparePngImages(Buffer.from(actual, 'base64'), Buffer.from(native.data, 'base64')).differentPixels,
                    0
                )
                await evaluate('document.querySelector("#container").style.scale = "2";true')
                entry.rejected = payload(await client.callTool(request))
                assert.equal(entry.rejected.error?.code, 'FRAME_GEOMETRY_UNAVAILABLE', JSON.stringify(entry.rejected))

                await evaluate(`Object.assign(document.querySelector('#container').style, {
                    scale: '1', overflow: 'clip', overflowClipMargin: '0px',
                }); true`)
                const defaultEdge = payload(await client.callTool(request))
                assert.deepEqual(defaultEdge.metadata?.clip, clip)
                await evaluate('document.querySelector("#container").style.overflowClipMargin = "10px";true')
                const extendedEdge = await pipe(
                    'Page.captureScreenshot',
                    {
                        format: 'png',
                        clip: { x: 355, y: 205, width: 1, height: 1, scale: 1 },
                        captureBeyondViewport: true,
                    },
                    pageSession
                )
                assert.deepEqual(onePixel(extendedEdge.data), [255, 0, 0])
                entry.clipMargin = payload(await client.callTool(request))
                assert.equal(
                    entry.clipMargin.error?.code,
                    'FRAME_GEOMETRY_UNAVAILABLE',
                    JSON.stringify(entry.clipMargin)
                )
            })
            for (const { name, css, rejectedRotation, clipped = true, table } of [
                { name: 'rotate', css: 'rotate:0deg', rejectedRotation: '10deg' },
                { name: 'rotate-x', css: 'rotate:x 0deg', rejectedRotation: 'x 10deg' },
                { name: 'rotate-y', css: 'rotate:y 0deg', rejectedRotation: 'y 10deg' },
                { name: 'rotate-zero-vector', css: 'rotate:0 0 0 10deg' },
                { name: 'will-change-rotate', css: 'will-change:rotate' },
                { name: 'will-change-translate', css: 'will-change:translate' },
                { name: 'will-change-scale', css: 'will-change:opacity, scale, scroll-position' },
                { name: 'will-change-rotate-uppercase', css: 'will-change:opacity, ROTATE' },
                { name: 'will-change-translate-mixed-case', css: 'will-change:Translate' },
                { name: 'will-change-scale-uppercase', css: 'will-change:SCALE' },
                {
                    name: 'will-change-without-box',
                    css: 'display:contents;will-change:rotate, translate, scale',
                    clipped: false,
                },
                {
                    name: 'will-change-inline-list-item',
                    css: 'position:static;display:inline list-item;will-change:rotate',
                    clipped: false,
                },
                {
                    name: 'will-change-ruby-text',
                    css: 'position:static;display:ruby-text;will-change:rotate',
                    clipped: false,
                },
                {
                    name: 'will-change-table-row',
                    css: 'position:static;display:table-row;will-change:rotate',
                    table: 'row',
                    clipped: false,
                },
                {
                    name: 'will-change-table-row-group',
                    css: 'position:static;display:table-row-group;will-change:rotate',
                    table: 'group',
                    clipped: false,
                },
            ]) {
                for (const iframe of [false, true]) {
                    await check(`ET-C-cdp-fixed-${iframe ? 'frame' : 'element'}-overflow-${name}`, async (entry) => {
                        const target = iframe
                            ? '<iframe id="frame" src="/child" style="position:fixed;inset:0;border:0;width:160px;height:160px"></iframe>'
                            : '<div id="target" style="position:fixed;left:20px;top:30px;width:40px;height:30px;background:red"></div>'
                        const cell = `<div style="display:table-cell;width:50px;height:50px">${target}</div>`
                        const child =
                            table === 'group' ? `<div style="display:table-row">${cell}</div>` : table ? cell : target
                        const container =
                            '<div id="container" style="position:absolute;left:300px;top:150px;width:50px;' +
                            `height:50px;overflow:hidden;${css}">${child}</div>`
                        const markup = table
                            ? `<div style="display:table;position:absolute;left:300px;top:150px;border-spacing:0">${container}</div>`
                            : container
                        await evaluate(`window.scrollTo(0,0);document.body.innerHTML=${JSON.stringify(markup)};true`)
                        if (iframe) {
                            await until(() =>
                                evaluate(
                                    'Boolean(document.querySelector("#frame").contentDocument?.querySelector("#target"))'
                                )
                            )
                        }
                        const clip = {
                            x: clipped || table ? 320 : 20,
                            y: clipped || table ? 180 : 30,
                            width: clipped ? 30 : 40,
                            height: clipped ? 20 : 30,
                        }
                        entry.nativePixels = {}
                        for (const [position, dx, dy, expected] of [
                            ['inside', 10, 10, [255, 0, 0]],
                            ['subjectEdge', 35, 25, clipped ? [255, 255, 255] : [255, 0, 0]],
                        ]) {
                            const pixel = await pipe(
                                'Page.captureScreenshot',
                                {
                                    format: 'png',
                                    clip: { x: clip.x + dx, y: clip.y + dy, width: 1, height: 1, scale: 1 },
                                    captureBeyondViewport: true,
                                },
                                pageSession
                            )
                            entry.nativePixels[position] = onePixel(pixel.data)
                            assert.deepEqual(entry.nativePixels[position], expected)
                        }
                        const request = {
                            name: 'extract',
                            arguments: {
                                type: 'screenshot',
                                target: { css: '#target' },
                                targetId,
                                timeout: 7000,
                                ...(iframe ? { frame: '#frame' } : {}),
                            },
                        }
                        const response = await client.callTool(request)
                        entry.reply = payload(response)
                        assert.equal(entry.reply.success, true, JSON.stringify(entry.reply))
                        assert.deepEqual(entry.reply.metadata.clip, clip)
                        assert.equal(entry.reply.metadata.clippedToVisibleArea, clipped ? true : undefined)
                        const native = await pipe(
                            'Page.captureScreenshot',
                            { format: 'png', clip: { ...clip, scale: 1 }, captureBeyondViewport: true },
                            pageSession
                        )
                        const image = response.content.find((item) => item.type === 'image').data
                        entry.differentPixels = comparePngImages(
                            Buffer.from(image, 'base64'),
                            Buffer.from(native.data, 'base64')
                        ).differentPixels
                        assert.equal(entry.differentPixels, 0)
                        if (rejectedRotation) {
                            await evaluate(
                                `document.querySelector("#container").style.rotate = ${JSON.stringify(rejectedRotation)};true`
                            )
                            entry.rejected = payload(await client.callTool(request))
                            assert.equal(
                                entry.rejected.error?.code,
                                'FRAME_GEOMETRY_UNAVAILABLE',
                                JSON.stringify(entry.rejected)
                            )
                        }
                    })
                }
            }
        }
        for (const [name, position, targetPosition, clipped] of [
            ['direct', 'static', 'absolute', false],
            ['static-descendant', 'static', 'static', false],
            ['positioned-container', 'relative', 'static', true],
            ['transform-container', 'transform', 'static', true],
            ['translate-container', 'translate', 'fixed', true],
        ]) {
            await check(`O-C01-${mode}-${name}`, async (entry) => {
                const ancestor =
                    position === 'transform'
                        ? 'position:static;transform:translate(0,0)'
                        : position === 'translate'
                          ? 'position:static;translate:5px 0'
                          : `position:${position}`
                const markup =
                    `<div style="${ancestor};overflow:hidden;width:50px;height:50px;margin-left:10px">` +
                    (targetPosition !== 'static'
                        ? `<div id="target" style="position:${targetPosition};left:140px;top:20px;` +
                          'width:40px;height:30px;background:red"></div>'
                        : '<div style="position:absolute;left:140px;top:20px">' +
                          '<div id="target" style="width:40px;height:30px;background:red"></div></div>') +
                    '</div>'
                await evaluate(`window.scrollTo(0,0);document.body.innerHTML=${JSON.stringify(markup)};true`)
                entry.rect = await evaluate(
                    '(()=>{const r=document.querySelector("#target").getBoundingClientRect();' +
                        'return {x:r.x,y:r.y,width:r.width,height:r.height}})()'
                )
                const native = await pipe(
                    'Page.captureScreenshot',
                    {
                        format: 'png',
                        clip: { x: entry.rect.x + 5, y: entry.rect.y + 5, width: 1, height: 1, scale: 1 },
                        captureBeyondViewport: true,
                    },
                    pageSession
                )
                entry.nativePixel = onePixel(native.data)
                const proof = await pipe(
                    'Page.captureScreenshot',
                    {
                        format: 'png',
                        clip: { ...entry.rect, scale: 1 },
                        captureBeyondViewport: true,
                    },
                    pageSession
                )
                fs.writeFileSync(path.join(work, `${name}-${mode}-native.png`), Buffer.from(proof.data, 'base64'))
                assert.deepEqual(entry.nativePixel, clipped ? [255, 255, 255] : [255, 0, 0])
                const response = await client.callTool({
                    name: 'extract',
                    arguments: { type: 'screenshot', target: { css: '#target' }, targetId, timeout: 7000 },
                })
                entry.reply = payload(response)
                if (clipped) {
                    assert.equal(
                        entry.reply.error?.code ?? entry.reply.code,
                        'ELEMENT_NOT_VISIBLE',
                        JSON.stringify(entry.reply)
                    )
                } else {
                    assert.equal(entry.reply.success, true, JSON.stringify(entry.reply))
                    assert.deepEqual(entry.reply.metadata.clip, entry.rect)
                }
            })
        }
    }
} catch (error) {
    result.error = String(error)
    result.stack = error.stack
} finally {
    const cdp = session.cdp
    result.cleanupErrors = []
    const bounded = async (name, operation, timeout = 3000) => {
        let timer
        try {
            return await Promise.race([
                Promise.resolve().then(operation),
                new Promise((_, reject) => {
                    timer = setTimeout(() => reject(new Error(`${name} timed out`)), timeout)
                }),
            ])
        } finally {
            clearTimeout(timer)
        }
    }
    const cleanup = async (name, operation) => {
        try {
            await bounded(name, operation)
        } catch (error) {
            result.cleanupErrors.push({ resource: name, error: String(error) })
        }
    }
    await cleanup('pipe', () => rejectPending(new Error('Owned browser closing')))
    await cleanup('client', () => client?.close())
    await cleanup('server', () => server?.close())
    await cleanup('session', () => session.close())
    await cleanup('observer', () => observer?.close())
    await cleanup('bridge', () => bridge?.stop())
    await cleanup('chrome', async () => {
        if (!chromeClosed && chrome.pid && chrome.exitCode === null && chrome.signalCode === null) {
            chrome.kill('SIGTERM')
        }
        if (!chromeClosed) {
            await bounded('Chrome SIGTERM', () => closed, 1000).catch(() => {})
        }
        if (!chromeClosed && chrome.pid && chrome.exitCode === null && chrome.signalCode === null) {
            chrome.kill('SIGKILL')
        }
        if (!chromeClosed) {
            await bounded('Chrome close', () => closed, 1500)
        }
    })
    await cleanup('http', async () => {
        http.closeAllConnections()
        await new Promise((resolve, reject) => http.close((error) => (error ? reject(error) : resolve())))
    })
    await cleanup('log', () => finished(log))
    await cleanup('profile', () => {
        if (!chromeClosed) {
            throw new Error('Chrome is still open; its profile was retained')
        }
        fs.rmSync(path.join(work, 'profile'), { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    })
    result.resources = {
        chromeClosed,
        chromeExitCode: chrome.exitCode,
        chromeSignal: chrome.signalCode,
        httpListening: http.listening,
        profileExists: fs.existsSync(path.join(work, 'profile')),
        pipePending: pending.size,
        logClosed: log.closed,
        observerCallbacks: observer?.callbacks.size ?? null,
        sessionCallbacks: cdp?.callbacks.size ?? null,
        bridgePending: bridge?.httpServer.messageHandlers.size ?? null,
        clientPending: client?._responseHandlers.size ?? null,
        serverPending: server?.server._responseHandlers.size ?? null,
    }
    const residual = Object.entries(result.resources).filter(([name, value]) => {
        if (name === 'chromeClosed' || name === 'logClosed') {
            return value !== true
        }
        if (name === 'httpListening' || name === 'profileExists') {
            return value !== false
        }
        return name.endsWith('Pending') || name.endsWith('Callbacks') ? value !== null && value !== 0 : false
    })
    if (residual.length) {
        result.cleanupErrors.push({ resource: 'remaining resources', details: Object.fromEntries(residual) })
    }
    result.status = result.error || result.failures.length || result.cleanupErrors.length ? 'fail' : 'pass'
    fs.writeFileSync(output, JSON.stringify(result, null, 2) + '\n')
}
if (result.status !== 'pass') {
    process.exitCode = 1
}
