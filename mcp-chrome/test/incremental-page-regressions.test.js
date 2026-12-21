import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { crc32, deflateSync } from 'node:zlib';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { CDPClient } from '../dist/cdp/client.js';
import { getSession, getUnifiedSession } from '../dist/core/index.js';
import { Locator } from '../dist/core/locator.js';
import { resolveScopedOutputPath, writePrivateFile, writePrivateFiles } from '../dist/core/utils.js';
import { ExtensionBridge } from '../dist/extension/bridge.js';
import { comparePngImages } from '../dist/tools/png.js';
import { registerExtractTool } from '../dist/tools/extract.js';
import { registerInputTool } from '../dist/tools/input.js';

function override(object, values) {
    const descriptors = new Map(Object.keys(values).map((key) => [key, Object.getOwnPropertyDescriptor(object, key)]));
    Object.assign(object, values);
    return () => {
        for (const [key, descriptor] of descriptors) {
            if (descriptor) {
                Object.defineProperty(object, key, descriptor);
            } else {
                delete object[key];
            }
        }
    };
}

function tool(register) {
    let handler;
    register({
        registerTool: (_name, _schema, callback) => {
            handler = callback;
        },
    });
    return handler;
}

async function withInputFixture(mode, values, run) {
    const unified = getUnifiedSession();
    const restore = override(unified, {
        getMode: () => mode,
        getCurrentTargetId: () => 'owned',
        getTargetRestoration: () => undefined,
        getPageSnapshot: async () => ({ targetId: 'owned', url: 'about:blank', revision: 'r1' }),
        listTargets: async () => [{ targetId: 'owned' }],
        listTopology: async () => ({ activeTargetId: 'owned' }),
        withTabId: async (_target, fn) => fn(),
        withInputCleanup: async (fn) => fn(),
        withPageCondition: async (_condition, fn) => fn(),
        withFrame: async (_frame, fn) => fn(),
        hasBrowserEventObservation: () => false,
        getChallengeState: async () => null,
        getState: () => ({ title: 'Owned fixture', url: 'about:blank' }),
        getLiveState: async () => ({ title: 'Owned fixture', url: 'about:blank' }),
        inspectChallenge: async () => ({
            title: 'Owned fixture',
            inspected: true,
            selectorHits: [],
            deniedHits: [],
            textHits: [],
        }),
        ...values,
    });
    try {
        return await run(tool(registerInputTool), unified);
    } finally {
        restore();
    }
}

test('CH-05 background click reports an unacknowledged synthetic dispatch as unknown', async () => {
    for (const abortAt of ['DOM.resolveNode', 'Runtime.callFunctionOn']) {
        const controller = new AbortController();
        const unified = getUnifiedSession();
        const cdp = new CDPClient(() => unified.tabLockContext.getStore());
        const dispatched = [];
        cdp.ws = {
            readyState: 1,
            send(message) {
                const { id, method } = JSON.parse(message);
                dispatched.push(method);
                if (method === abortAt) {
                    setImmediate(() => controller.abort(new Error('owned input cancelled')));
                    return;
                }
                const result = {
                    'Runtime.evaluate': { result: { objectId: 'query' } },
                    'Runtime.getProperties': {
                        result: [
                            { name: 'count', value: { value: 1 } },
                            { name: 'node', value: { objectId: 'node' } },
                        ],
                    },
                    'DOM.getDocument': { root: { nodeId: 1 } },
                    'DOM.requestNode': { nodeId: 2 },
                    'DOM.resolveNode': { object: { objectId: 'element' } },
                    'Runtime.releaseObject': {},
                }[method];
                assert.ok(result, method);
                globalThis.queueMicrotask(() => cdp.handleMessage(Buffer.from(JSON.stringify({ id, result }))));
            },
        };
        const session = getSession();
        let locators = 0;
        const restore = override(session, {
            evaluate: async () => true,
            getModifiers: () => 0,
            createLocator: (target) =>
                ++locators === 1
                    ? { find: async () => 2, getClickablePoint: async () => ({ x: 15, y: 15 }) }
                    : new Locator(cdp, target, 'owned-session', { timeout: 2000 }),
            createAutoWait: () => ({ waitForClickable: async () => {} }),
            getBehaviorSimulator: () => ({ setCurrentPosition() {} }),
        });
        try {
            await withInputFixture('cdp', { getDriver: async () => session }, async (input) => {
                const response = await input(
                    { events: [{ type: 'click', target: { css: '#owned' } }], timeout: 2000 },
                    { signal: controller.signal }
                );
                assert.equal(response.isError, true);
                const body = JSON.parse(response.content[0].text);
                assert.equal(body.actionExecuted, abortAt === 'Runtime.callFunctionOn' ? 'unknown' : false);
                assert.equal(body.actionStatus, abortAt === 'Runtime.callFunctionOn' ? 'unknown' : 'not_started');
                assert.equal(body.retryable, false);
                assert.equal(
                    dispatched.filter((method) => method === 'Runtime.callFunctionOn').length,
                    abortAt === 'Runtime.callFunctionOn' ? 1 : 0
                );
            });
        } finally {
            restore();
        }
    }
});

test('EX02 Extension bridge dispatch preserves the originally selected frame document', async () => {
    const unified = getUnifiedSession();
    const bridge = new ExtensionBridge();
    bridge.setCurrentTargetId('101');
    bridge.setCurrentFrameId(7, 'previous-document');
    const requests = [];
    let documentId = 'selected-document';
    bridge.httpServer.sendCommand = async (action, params) => {
        if (action === 'resolve_frame') {
            return { frameId: 3, offset: null, frameContext: { documentId } };
        }
        requests.push([action, params.tabId, params.frameId, params.documentId]);
        return { success: true };
    };
    const restore = override(unified, { extensionBridge: bridge, getDriver: async () => bridge });
    try {
        await unified.withFrame('#owned', async () => {
            await bridge.stealthClick(1, 2);
            await bridge.stealthType('abc');
            await bridge.stealthKey('a');
            await bridge.stealthMouse('mousemove', 1, 2);
        });
        assert.deepEqual(
            requests,
            ['stealth_click', 'stealth_type', 'stealth_key', 'stealth_mouse'].map((action) => [
                action,
                101,
                3,
                'selected-document',
            ])
        );
        documentId = undefined;
        await assert.rejects(
            unified.withFrame('#owned', () => bridge.stealthClick(1, 2)),
            (error) => error.code === 'ACTION_PRECONDITION_FAILED'
        );
        assert.equal(requests.length, 4);
        assert.equal(bridge.getCurrentFrameId(), 7);
        assert.equal(bridge.getCurrentFrameDocumentId(), 'previous-document');
    } finally {
        restore();
    }
});

test('CH-08 cancelled preparation has no late page scroll', async () => {
    const controller = new AbortController();
    const messages = [];
    let channel;
    let scrolls = 0;
    let pagePromise;
    let started;
    const pageStarted = new Promise((resolve) => {
        started = resolve;
    });
    const document = {
        visibilityState: 'hidden',
        addEventListener() {},
        removeEventListener() {},
    };
    const element = {
        isConnected: true,
        ownerDocument: document,
        parentElement: null,
        scrollLeft: 0,
        scrollTop: 0,
        getRootNode: () => document,
        addEventListener() {},
        removeEventListener() {},
        getBoundingClientRect: () => ({ x: 5, y: 5, top: 5, left: 5, right: 15, bottom: 15, width: 10, height: 10 }),
        scrollIntoView() {
            ++scrolls;
            if (scrolls <= 2) {
                ++this.scrollTop;
            }
        },
    };
    const window = {
        __mcpElementMap: { ref: { deref: () => element } },
        scrollX: 0,
        scrollY: 0,
        innerWidth: 100,
        innerHeight: 100,
        addEventListener() {},
        removeEventListener() {},
    };
    const helpers = { elements: () => [] };
    class MessageChannel {
        constructor() {
            this.port1 = { onmessage: null, close() {} };
            this.port2 = { postMessage: (data) => messages.push(data), close() {} };
            channel = { port1: this.port1 };
        }
    }
    await withInputFixture(
        'extension',
        {
            find: async () => [{ refId: 'ref' }],
            evaluate: (script) => {
                pagePromise = vm.runInNewContext(script, {
                    window,
                    document,
                    MessageChannel,
                    globalThis: { __mcpDomHelpers: helpers },
                    setTimeout,
                    clearTimeout,
                    Date,
                });
                started();
                return Promise.race([
                    pagePromise,
                    new Promise((_, reject) =>
                        controller.signal.addEventListener('abort', () => reject(controller.signal.reason), {
                            once: true,
                        })
                    ),
                ]);
            },
            mouseMove: async () => assert.fail('cancelled input must not move pointer'),
        },
        async (input) => {
            const pending = input(
                { events: [{ type: 'click', target: { css: '#owned' } }], timeout: 2000 },
                { signal: controller.signal }
            );
            const withinDeadline = async (operation, label) => {
                let timer;
                try {
                    return await Promise.race([
                        operation,
                        new Promise((_, reject) => {
                            timer = setTimeout(() => reject(new Error(label)), 1500);
                        }),
                    ]);
                } finally {
                    clearTimeout(timer);
                }
            };
            const cancelled = new Error('owned input cancelled');
            let preparationError;
            let cleanupError;
            try {
                await withinDeadline(
                    Promise.race([
                        pageStarted,
                        pending.then((response) =>
                            assert.fail(`Input returned before preparation: ${response.content[0].text}`)
                        ),
                    ]),
                    'Input preparation did not start'
                );
                assert.equal(scrolls, 1);
                controller.abort(cancelled);
                assert.equal((await withinDeadline(pending, 'Cancelled input did not return')).isError, true);
            } catch (error) {
                preparationError = error;
            } finally {
                controller.abort(cancelled);
                const flush = async () => {
                    for (const data of messages.splice(0)) {
                        channel.port1.onmessage?.({ data });
                        await Promise.resolve();
                    }
                };
                try {
                    await withinDeadline(
                        Promise.all([pending, pagePromise, flush()]),
                        'Input preparation cleanup timed out'
                    );
                } catch (error) {
                    cleanupError = error;
                }
            }
            if (preparationError && cleanupError) {
                throw new AggregateError([preparationError, cleanupError], 'Input preparation and cleanup failed');
            }
            if (preparationError || cleanupError) {
                throw preparationError || cleanupError;
            }
            assert.equal(scrolls, 1);
        }
    );
});

test('CH-10 prepares all private files before publishing and reports partial publication', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'owned-page-output-'));
    const first = path.join(directory, 'diff.png');
    const second = path.join(directory, 'main.png');
    const published = [];
    let checks = 0;
    try {
        await writeFile(first, 'old diff');
        await writeFile(second, 'old main');
        await assert.rejects(
            writePrivateFiles(
                [
                    { path: first, data: Buffer.from('new diff') },
                    { path: second, data: Buffer.from('new main') },
                ],
                undefined,
                async () => {
                    if (++checks === 1) {
                        assert.equal(await readFile(first, 'utf8'), 'old diff');
                        assert.equal(await readFile(second, 'utf8'), 'old main');
                        assert.equal((await readdir(directory)).filter((name) => name.includes('.tmp-')).length, 2);
                    } else {
                        throw new Error('owned document changed');
                    }
                },
                (file) => published.push(file)
            ),
            /owned document changed/
        );
        assert.deepEqual(published, [first]);
        assert.equal(await readFile(first, 'utf8'), 'new diff');
        assert.equal(await readFile(second, 'utf8'), 'old main');
        assert.equal((await readdir(directory)).filter((name) => name.includes('.tmp-')).length, 0);
        if (process.platform !== 'win32') {
            assert.equal((await stat(first)).mode & 0o777, 0o600);
        }
        await writeFile(first, 'old diff');
        const controller = new AbortController();
        const cancelled = [];
        await assert.rejects(
            writePrivateFiles(
                [
                    { path: first, data: 'cancelled diff' },
                    { path: second, data: 'cancelled main' },
                ],
                () => controller.signal.throwIfAborted(),
                undefined,
                (file) => {
                    cancelled.push(file);
                    controller.abort(new Error('owned publication cancelled'));
                }
            ),
            /owned publication cancelled/
        );
        assert.deepEqual(cancelled, [first]);
        assert.equal(await readFile(first, 'utf8'), 'cancelled diff');
        assert.equal(await readFile(second, 'utf8'), 'old main');
        assert.equal((await readdir(directory)).filter((name) => name.includes('.tmp-')).length, 0);
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
});

test('CH-10 staged files retain the shared temporary output lock', async () => {
    const prefix = `tmp:owned-lock-${randomUUID()}`;
    const files = await Promise.all(
        ['first', 'second', 'other'].map(
            async (name) => (await resolveScopedOutputPath(`${prefix}/${name}`, 'mcp-chrome')).absolutePath
        )
    );
    let release;
    let ready;
    const gate = new Promise((resolve) => {
        release = resolve;
    });
    const staged = new Promise((resolve) => {
        ready = resolve;
    });
    let checks = 0;
    let otherStarted = false;
    const batch = writePrivateFiles(
        [
            { path: files[0], data: 'first' },
            { path: files[1], data: 'second' },
        ],
        undefined,
        async () => {
            if (++checks === 1) {
                ready();
                await gate;
            }
        }
    );
    let other;
    try {
        await Promise.race([
            staged,
            batch.then(() => {
                throw new Error('batch finished before preparation');
            }),
        ]);
        other = writePrivateFile(files[2], 'other', undefined, () => {
            otherStarted = true;
        });
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(otherStarted, false);
        release();
        await Promise.all([batch, other]);
        assert.equal(await readFile(files[0], 'utf8'), 'first');
        assert.equal(await readFile(files[1], 'utf8'), 'second');
        assert.equal(await readFile(files[2], 'utf8'), 'other');
    } finally {
        release();
        await Promise.allSettled([batch, ...(other ? [other] : [])]);
        await rm(path.dirname(files[0]), { recursive: true, force: true });
    }
});

test('CH-10 screenshot response identifies a diff published before document change', async () => {
    const chunk = (type, data) => {
        const buffer = Buffer.alloc(data.length + 12);
        buffer.writeUInt32BE(data.length, 0);
        buffer.write(type, 4, 'ascii');
        data.copy(buffer, 8);
        buffer.writeUInt32BE(crc32(buffer.subarray(4, -4)), buffer.length - 4);
        return buffer;
    };
    const header = Buffer.alloc(13);
    header.writeUInt32BE(1, 0);
    header.writeUInt32BE(1, 4);
    header[8] = 8;
    header[9] = 6;
    const png = Buffer.concat([
        Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
        chunk('IHDR', header),
        chunk('IDAT', deflateSync(Buffer.from([0, 255, 0, 0, 255]))),
        chunk('IEND', Buffer.alloc(0)),
    ]);
    const prefix = `tmp:owned-shot-${randomUUID()}`;
    const baseline = `${prefix}/baseline.png`;
    const output = `${prefix}/main.png`;
    const diff = `${prefix}/diff.png`;
    const baselinePath = (await resolveScopedOutputPath(baseline, 'mcp-chrome')).absolutePath;
    const outputPath = (await resolveScopedOutputPath(output, 'mcp-chrome')).absolutePath;
    const diffPath = (await resolveScopedOutputPath(diff, 'mcp-chrome')).absolutePath;
    await writePrivateFile(baselinePath, png);
    const unified = getUnifiedSession();
    let checks = 0;
    let controller;
    let cancel = false;
    const restore = override(unified, {
        getMode: () => 'cdp',
        getCurrentTargetId: () => 'owned',
        getPageSnapshot: async () => ({ targetId: 'owned', url: 'about:blank', revision: 'r1' }),
        getTargetRestoration: () => undefined,
        listTargets: async () => [{ targetId: 'owned' }],
        withTabId: async (_target, fn) => fn(),
        withFrame: async (_frame, fn) => fn(),
        getScreenshotDocument: async () => {
            ++checks;
            if (cancel && checks === 3) {
                controller.abort(new Error('owned screenshot cancelled'));
            }
            return { root: !cancel && checks >= 3 ? 'changed' : 'original' };
        },
        screenshot: async () => ({ format: 'png', data: png.toString('base64') }),
    });
    try {
        for (cancel of [false, true]) {
            checks = 0;
            controller = new AbortController();
            await writePrivateFile(outputPath, 'old main');
            await writePrivateFile(diffPath, 'old diff');
            const response = await tool(registerExtractTool)(
                { type: 'screenshot', output, diffOutput: diff, compareWith: baseline },
                { signal: controller.signal }
            );
            assert.equal(response.isError, true);
            const { error } = JSON.parse(response.content[0].text);
            if (!cancel) {
                assert.equal(error.code, 'SCREENSHOT_DOCUMENT_CHANGED');
            }
            assert.equal(error.context.actionStatus, 'partial');
            assert.deepEqual(error.context.publishedOutputs, [diffPath]);
            assert.equal(await readFile(outputPath, 'utf8'), 'old main');
            assert.notEqual(await readFile(diffPath, 'utf8'), 'old diff');
            assert.equal((await readdir(path.dirname(outputPath))).filter((name) => name.includes('.tmp-')).length, 0);
        }
    } finally {
        restore();
        await rm(path.dirname(outputPath), { recursive: true, force: true });
    }
});

test(
    'CH-01 and CH-07 use an isolated synthetic browser page',
    { skip: !process.env.CHROME_PATH, timeout: 60_000 },
    async () => {
        const profile = await mkdtemp(path.join(tmpdir(), 'owned-page-profile-'));
        const browser = spawn(
            process.env.CHROME_PATH,
            [
                '--headless=new',
                '--no-sandbox',
                '--disable-gpu',
                '--disable-background-networking',
                '--host-resolver-rules=MAP * 0.0.0.0,EXCLUDE localhost',
                '--remote-debugging-port=0',
                `--user-data-dir=${profile}`,
                'about:blank',
            ],
            { stdio: ['ignore', 'ignore', 'pipe'] }
        );
        let stderr = '';
        browser.stderr?.setEncoding('utf8').on('data', (chunk) => {
            stderr = (stderr + chunk).slice(-4096);
        });
        let launchError;
        browser.once('error', (error) => {
            launchError = error;
        });
        const closed = new Promise((resolve) => browser.once('close', resolve));
        const session = getSession();
        const unified = getUnifiedSession();
        const saved = {
            extensionBridge: unified.extensionBridge,
            activeMode: unified.activeMode,
            cdpExplicitlySelected: unified.cdpExplicitlySelected,
        };
        try {
            let port;
            const deadline = Date.now() + 30_000;
            while (!port && Date.now() < deadline) {
                if (launchError) {
                    throw launchError;
                }
                if (browser.exitCode !== null || browser.signalCode !== null) {
                    throw new Error(
                        `Owned Chrome exited before publishing DevToolsActivePort: ${browser.exitCode ?? browser.signalCode}\n${stderr}`
                    );
                }
                try {
                    port = Number((await readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]);
                } catch (error) {
                    if (!['ENOENT', 'EBUSY'].includes(error.code)) {
                        throw error;
                    }
                }
                if (!port) {
                    await delay(20);
                }
            }
            assert.ok(port, `Owned Chrome did not publish DevToolsActivePort within 30 seconds\n${stderr}`);
            await session.connect({ port, stealth: 'off' });
            unified.extensionBridge = null;
            unified.activeMode = 'cdp';
            unified.cdpExplicitlySelected = true;
            const pngPrefix = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nG';
            const rootImage = `${pngPrefix}P4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC`;
            const frameImage = `${pngPrefix}Ng+M8AAAICAQB7CYF4AAAAAElFTkSuQmCC`;
            const outsideImage = `${pngPrefix}NgYPgPAAEDAQAIicLsAAAAAElFTkSuQmCC`;
            const src = (data) => `data:image/png;base64,${data}`;
            const image = (alt, data, left) =>
                `<img alt="${alt}" style="position:absolute;left:${left}px;top:50px;width:10px;height:10px" src="${src(data)}">`;
            const frameHtml =
                '<body style="margin:0"><div id="inside" ' +
                'style="position:absolute;left:20px;top:20px;width:100px;height:100px;background:red">inside' +
                `${image('frame-image', frameImage, 50)}</div>${image('outside-frame-target', outsideImage, 150)}</body>`;
            const html =
                '<body style="margin:0"><div id="root" ' +
                'style="position:absolute;left:10px;top:10px;width:100px;height:100px;background:red">root' +
                `${image('root-image', rootImage, 50)}</div>${image('outside-root-target', outsideImage, 130)}` +
                '<div style="position:absolute;left:200px;top:50px;width:40px;height:40px;overflow:hidden">' +
                '<iframe id="owned" style="width:200px;height:200px;border:0"></iframe></div></body>';
            const assertImage = (response, id, mode, alt, data) => {
                assert.notEqual(response.isError, true, response.content[0].text);
                const body = JSON.parse(response.content[0].text);
                assert.ok(body.content.includes(`id="${id}"`));
                assert.doesNotMatch(body.content, /outside-(?:root|frame)-target|<iframe/);
                const blocks = response.content.filter((item) => item.type === 'image');
                if (mode === 'info') {
                    assert.deepEqual(
                        body.images.map(({ src, alt }) => ({ src, alt })),
                        [{ src: src(data), alt }]
                    );
                    assert.deepEqual(blocks, []);
                } else {
                    assert.equal(body.imageCount, 1);
                    assert.equal(body.omittedImages, 0);
                    assert.ok(
                        response.content.some((item) => item.type === 'text' && item.text.includes(`alt="${alt}"`))
                    );
                    assert.deepEqual(blocks, [{ type: 'image', mimeType: 'image/png', data }]);
                }
            };
            await session.navigate(`data:text/html,${encodeURIComponent(html)}`);
            await session.evaluate(
                `new Promise(resolve => { const frame = document.querySelector('iframe'); frame.onload = resolve; frame.srcdoc = ${JSON.stringify(frameHtml)}; })`
            );
            const extract = tool(registerExtractTool);
            for (const images of ['info', 'data']) {
                const rootResult = await extract({ type: 'html', images, target: { x: 15, y: 15 } });
                assertImage(rootResult, 'root', images, 'root-image', rootImage);
                const frameResult = await extract({
                    type: 'html',
                    images,
                    frame: 'iframe#owned',
                    target: { x: 25, y: 25 },
                });
                assertImage(frameResult, 'inside', images, 'frame-image', frameImage);
            }
            for (const [target, images] of [
                [{ x: -10, y: -10 }, 'info'],
                [{ x: 15, y: 15, nth: 1 }, 'data'],
            ]) {
                const response = await extract({ type: 'html', images, target, timeout: 600 });
                const text = response.content[0].text;
                assert.equal(response.isError, true, text);
                const { error } = JSON.parse(text);
                if (error.code === 'CDP_ERROR') {
                    assert.equal(error.context?.errorSource, 'budget', text);
                    assert.equal(error.context.retryable, false, text);
                } else {
                    assert.match(error.code, /^(?:ELEMENT_NOT_FOUND|TARGET_NOT_FOUND|TIMEOUT)$/, text);
                }
            }
            const clipped = await extract({ type: 'screenshot', target: { css: '#inside' }, frame: 'iframe#owned' });
            assert.notEqual(clipped.isError, true, clipped.content[0].text);
            const metadata = JSON.parse(clipped.content[0].text).metadata;
            assert.deepEqual(metadata.clip, { x: 220, y: 70, width: 20, height: 20 });
            assert.equal(metadata.clippedToVisibleArea, true);
            const expected = await unified.screenshot({ clip: metadata.clip, fullPage: false });
            assert.equal(
                comparePngImages(Buffer.from(clipped.content[1].data, 'base64'), Buffer.from(expected.data, 'base64'))
                    .differentPixels,
                0
            );
            for (const [willChange, translate, scale, expectedClip] of [
                ['opacity', 'none', 'none', { x: 20, y: 20, width: 100, height: 100 }],
                ['opacity, transform', 'none', 'none', metadata.clip],
                ['auto', '5px 0', 'none', { ...metadata.clip, x: 225 }],
                ['auto', 'none', '1', metadata.clip],
                ['auto', 'none', '0.5', { x: 220, y: 70, width: 10, height: 10 }],
            ]) {
                await session.evaluate(
                    `(hint, translate, scale) => {
                        const frame = document.querySelector('#owned');
                        Object.assign(frame.style, { position: 'fixed', top: '0', left: '0' });
                        Object.assign(frame.parentElement.style, { willChange: hint, translate, scale });
                    }`,
                    [willChange, translate, scale]
                );
                const response = await extract({
                    type: 'screenshot',
                    target: { css: '#inside' },
                    frame: 'iframe#owned',
                });
                assert.notEqual(response.isError, true, response.content[0].text);
                assert.deepEqual(JSON.parse(response.content[0].text).metadata.clip, expectedClip);
            }
            await session.evaluate(`Object.assign(document.querySelector('#owned').parentElement.style, {
                scale: '1', overflow: 'clip', overflowClipMargin: '10px',
            }); true`);
            const clipMargin = await extract({ type: 'screenshot', target: { css: '#inside' }, frame: 'iframe#owned' });
            assert.equal(clipMargin.isError, true);
            assert.equal(JSON.parse(clipMargin.content[0].text).error.code, 'FRAME_GEOMETRY_UNAVAILABLE');
            await session.evaluate(`(() => {
                const frame = document.querySelector('#owned');
                Object.assign(frame.style, { position: '', top: '', left: '', transform: 'translateX(100px)' });
                Object.assign(frame.parentElement.style, {
                    willChange: '', translate: '', scale: '', overflow: 'hidden', overflowClipMargin: '',
                });
            })()`);
            const invisible = await extract({ type: 'screenshot', target: { css: '#inside' }, frame: 'iframe#owned' });
            assert.equal(invisible.isError, true);
            assert.equal(JSON.parse(invisible.content[0].text).error.code, 'ELEMENT_NOT_VISIBLE');
            await session.evaluate('document.querySelector("iframe").style.transform=""');
            const nestedHtml =
                '<body style="margin:0"><div id="deep" style="position:absolute;left:5px;top:5px;width:80px;height:80px;background:red"></div></body>';
            await unified.withTabLock(() =>
                unified.withFrame('iframe#owned', () =>
                    session.evaluate(
                        `new Promise(resolve => { const frame = document.createElement('iframe'); frame.id = 'nested'; frame.style.cssText = 'position:absolute;left:10px;top:10px;width:100px;height:100px;border:0'; frame.onload = resolve; frame.srcdoc = ${JSON.stringify(nestedHtml)}; document.body.append(frame); })`
                    )
                )
            );
            const nested = await extract({
                type: 'screenshot',
                target: { css: '#deep' },
                frame: ['iframe#owned', 'iframe#nested'],
            });
            assert.notEqual(nested.isError, true, nested.content[0].text);
            assert.deepEqual(JSON.parse(nested.content[0].text).metadata.clip, {
                x: 215,
                y: 65,
                width: 25,
                height: 25,
            });
            await session.evaluate(
                'const frame=document.querySelector("iframe"); frame.style.transformOrigin="0 0"; frame.style.transform="scale(0.5)"'
            );
            const scaled = await extract({ type: 'screenshot', target: { css: '#inside' }, frame: 'iframe#owned' });
            assert.notEqual(scaled.isError, true, scaled.content[0].text);
            assert.deepEqual(JSON.parse(scaled.content[0].text).metadata.clip, {
                x: 210,
                y: 60,
                width: 30,
                height: 30,
            });
            await session.evaluate('document.querySelector("iframe").parentElement.style.overflow="visible"');
            const uncutScale = await extract({ type: 'screenshot', target: { css: '#inside' }, frame: 'iframe#owned' });
            assert.notEqual(uncutScale.isError, true, uncutScale.content[0].text);
            assert.deepEqual(JSON.parse(uncutScale.content[0].text).metadata.clip, {
                x: 210,
                y: 60,
                width: 50,
                height: 50,
            });
            await session.evaluate(
                '(() => { const frame=document.querySelector("iframe"); frame.parentElement.style.overflow="hidden"; frame.style.transform=""; frame.style.zoom="0.5"; })()'
            );
            const zoomed = await extract({ type: 'screenshot', target: { css: '#inside' }, frame: 'iframe#owned' });
            assert.notEqual(zoomed.isError, true, zoomed.content[0].text);
            assert.deepEqual(JSON.parse(zoomed.content[0].text).metadata.clip, {
                x: 210,
                y: 60,
                width: 30,
                height: 30,
            });
            await session.evaluate(
                '(() => { const frame=document.querySelector("iframe"); frame.parentElement.style.overflow="visible"; frame.style.zoom=""; frame.style.transform="rotate(8deg)"; })()'
            );
            const rotated = await extract({ type: 'screenshot', target: { css: '#inside' }, frame: 'iframe#owned' });
            assert.notEqual(rotated.isError, true, rotated.content[0].text);
            await session.evaluate(
                '(() => { const frame=document.querySelector("iframe"); frame.parentElement.style.cssText += ";overflow:hidden;width:300px;height:300px"; frame.style.marginLeft="40px"; })()'
            );
            const rotatedInside = await extract({
                type: 'screenshot',
                target: { css: '#inside' },
                frame: 'iframe#owned',
            });
            assert.notEqual(rotatedInside.isError, true, rotatedInside.content[0].text);
            await session.evaluate('document.querySelector("iframe").parentElement.style.width="40px"');
            const rotatedClipped = await extract({
                type: 'screenshot',
                target: { css: '#inside' },
                frame: 'iframe#owned',
            });
            assert.equal(rotatedClipped.isError, true);
            assert.equal(JSON.parse(rotatedClipped.content[0].text).error.code, 'FRAME_GEOMETRY_UNAVAILABLE');
        } finally {
            try {
                await session.close();
            } finally {
                Object.assign(unified, saved);
                if (browser.exitCode === null && browser.signalCode === null) {
                    browser.kill();
                }
                await closed;
                await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
            }
        }
    }
);
