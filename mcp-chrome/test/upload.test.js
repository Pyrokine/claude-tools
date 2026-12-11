import assert from 'node:assert/strict';
import { Buffer, File } from 'node:buffer';
import fs from 'node:fs';
import fsPromises, { mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import process from 'node:process';
import { after, test } from 'node:test';
import { clearTimeout, setImmediate, setTimeout } from 'node:timers';
import { createContext, runInContext } from 'node:vm';

// 被测模块导入前设置隔离 HOME
// noinspection ES6TopLevelAwaitExpression
const home = await mkdtemp(join(tmpdir(), 'mcp-upload-unit-'));
process.env.HOME = home;
process.env.USERPROFILE = home;
// noinspection ES6TopLevelAwaitExpression
const { registerInputTool } = await import('../dist/tools/input.js');
// noinspection ES6TopLevelAwaitExpression
const { prepareUploadFiles, uploadInPage } = await import('../dist/core/file-upload.js');
// noinspection ES6TopLevelAwaitExpression
const { selectNativeFiles } = await import('../dist/core/native-file-upload.js');
// noinspection ES6TopLevelAwaitExpression
const { getSession, getUnifiedSession } = await import('../dist/core/index.js');
// noinspection ES6TopLevelAwaitExpression
const { CDPError, StructuredToolError, TimeoutError } = await import('../dist/core/errors.js');
// noinspection ES6TopLevelAwaitExpression
const { CDPClient } = await import('../dist/cdp/client.js');
// noinspection ES6TopLevelAwaitExpression
const { WebSocketServer } = await import('ws');
after(() => rm(home, { recursive: true, force: true }));
const file = join(home, '附件.txt');
const binary = join(home, 'payload.unknown-extension');
const bytes = Buffer.from([0, 255, 1, 13, 10, 128]);
// 测试开始前准备合成文件
// noinspection ES6TopLevelAwaitExpression
await writeFile(file, '中文内容\n');
// noinspection ES6TopLevelAwaitExpression
await writeFile(binary, bytes);

function realm() {
    const document = {};
    const events = [];
    class Element {
        isConnected = true;
        ownerDocument = document;
    }
    class HTMLInputElement extends Element {
        type = 'file';
        multiple = false;
        webkitdirectory = false;
        assignments = 0;
        selected = [];
        get files() {
            return this.selected;
        }

        set files(value) {
            this.assignments++;
            this.selected = value;
        }

        dispatchEvent(event) {
            events.push({ type: event.type, bubbles: event.bubbles, composed: event.composed });
            if (event.type === 'change' && this.clearOnChange) {
                this.selected = [];
            }
            return true;
        }
    }
    class HTMLLabelElement extends Element {}
    class DataTransfer {
        files = [];
        items = { add: (item) => this.files.push(item) };
    }
    const input = new HTMLInputElement();
    const context = createContext({
        document,
        HTMLInputElement,
        HTMLLabelElement,
        DataTransfer,
        Element,
        File,
        Event: globalThis.Event,
        atob: globalThis.atob,
        WeakRef,
        setTimeout: (callback, delay) => setTimeout(callback, delay).unref(),
        clearTimeout,
    });
    context.__mcpElementMap = { ref1: new WeakRef(input) };
    return { context, input, HTMLInputElement, HTMLLabelElement, events };
}

function patch(object, values) {
    const before = new Map(Object.keys(values).map((key) => [key, Object.getOwnPropertyDescriptor(object, key)]));
    Object.assign(object, values);
    return () => {
        for (const [key, descriptor] of before) {
            if (descriptor) {
                Object.defineProperty(object, key, descriptor);
            } else {
                delete object[key];
            }
        }
    };
}

async function withInput(options, run) {
    const page = realm();
    if (options.setup) {
        options.setup(page);
    }
    const calls = [];
    const releases = [];
    const execute = async (code, _mode, _timeout, args, execution = {}) => {
        calls.push({ operation: args?.[0], mode: _mode, args });
        if (!args) {
            return { title: 'Upload', inspected: true };
        }
        if (options.denied && args[0] === 'prepare') {
            throw new StructuredToolError('PAGE_NOT_MANAGED', 'Read grant does not allow evaluate', 'Adopt this page', {
                actionExecuted: false,
            });
        }
        if (options.csp && args[0] === 'prepare') {
            throw new Error('Content Security Policy blocks eval');
        }
        if (options.beforeDispatchError && args[0] === 'commit') {
            throw new TimeoutError('CDP timeout before dispatch', { actionExecuted: false });
        }
        if (execution.userAction === 'input') {
            getUnifiedSession().tabLockContext.getStore().userAction.dispatched = true;
        }
        page.context.__args = args;
        page.context.__target = options.backend === 'cdp' ? page.input : undefined;
        const result = runInContext(`(${code}).apply(__target, __args)`, page.context);
        if (args[0] === 'prepare' && options.onPrepare) {
            await options.onPrepare(page);
        }
        if (args[0] === 'commit' && options.lostReceipt) {
            throw new Error('disconnected');
        }
        return result;
    };
    const session = getSession();
    const unified = getUnifiedSession();
    const restoreUnified = patch(unified, {
        withTabId: (_id, fn) => fn(),
        withInputCleanup: (fn) => fn(),
        withPageCondition: (_args, fn) => fn(),
        withFrame: (_frame, fn) => fn(),
        getMode: () => options.backend ?? 'extension',
        getCurrentTargetId: () => 'test-upload',
        getPageSnapshot: async () => ({ url: 'http://localhost/upload', title: 'Upload', revision: '1' }),
        listTargets: async () => [{ targetId: 'test-upload' }],
        listTopology: async () => null,
        getTargetRestoration: () => undefined,
        assertRequestActive: () => {},
        hasBrowserEventObservation: () => false,
        getChallengeState: async () => null,
        getState: () => ({ title: 'Upload', url: 'http://localhost/upload' }),
        getLiveState: async () => ({ title: 'Upload', url: 'http://localhost/upload' }),
        inspectChallenge: async () => ({ title: 'Upload', inspected: true }),
        find: async (...args) => {
            calls.push({ find: args });
            return [{ refId: 'ref1' }];
        },
        evaluate: execute,
        uploadNativeFiles: (backend, query, paths, deadline) => {
            assert.equal(backend, options.backend ?? 'extension');
            return selectNativeFiles(
                async (method, params, stage) => {
                    calls.push({ method, params, stage });
                    if (method === 'Page.createIsolatedWorld') {
                        assert.equal(params.frameId, 'test-frame');
                        return { executionContextId: 12 };
                    }
                    if (method === 'Runtime.evaluate') {
                        assert.equal(params.contextId, 12);
                        assert.match(params.expression, /"selector":"input"/);
                        return { result: { subtype: 'node', objectId: 'file-object' } };
                    }
                    if (stage === 'cleanup') {
                        assert.equal(method, 'Runtime.releaseObjectGroup');
                        assert.equal(
                            params.objectGroup,
                            calls.findLast((item) => item.method === 'Runtime.evaluate').params.objectGroup
                        );
                        return {};
                    }
                    assert.equal(params.objectId, 'file-object');
                    if (stage === 'assignment') {
                        assert.equal(method, paths.length === 0 ? 'Runtime.callFunctionOn' : 'DOM.setFileInputFiles');
                        unified.tabLockContext.getStore().userAction.dispatched = true;
                        if (options.nativeError) {
                            throw options.nativeError;
                        }
                        return paths.length === 0 ? { result: { value: true } } : {};
                    }
                    if (stage === 'observation') {
                        assert.equal(method, 'Runtime.callFunctionOn');
                        assert.deepEqual(params.arguments, [{ value: paths.length === 0 ? [] : ['附件.txt'] }]);
                        if (options.nativeReadError) {
                            throw options.nativeReadError;
                        }
                        const files = paths.length === 0 ? [] : [{ name: '附件.txt', size: 53 * 1024 * 1024 }];
                        return { result: { value: { files } } };
                    }
                    return {};
                },
                'test-frame',
                query,
                paths,
                deadline
            );
        },
        wait: async () => {},
    });
    const restoreSession = patch(session, {
        createLocator: (target) => ({
            find: async () => {
                calls.push({ locator: target });
                return 42;
            },
        }),
        send: async (method, params, _timeout, dispatchedAction) => {
            if (method === 'DOM.resolveNode') {
                return { object: { objectId: 'fixed-object' } };
            }
            if (method === 'DOM.describeNode') {
                assert.equal(params.objectId, 'fixed-object');
                if (options.cdpTargetError) {
                    throw options.cdpTargetError;
                }
                return { node: { nodeId: 42 } };
            }
            if (method === 'Runtime.releaseObject') {
                releases.push(params.objectId);
                return {};
            }
            assert.equal(method, 'Runtime.callFunctionOn');
            assert.equal(params.objectId, 'fixed-object');
            const args = params.arguments.map((arg) => arg.value);
            const runInPage = async () => ({
                result: {
                    value: await execute(params.functionDeclaration, undefined, 500, args, {
                        userAction: dispatchedAction,
                    }),
                },
            });
            if (args[0] === 'commit' && options.cdpCommit) {
                unified.tabLockContext.getStore().userAction.dispatched = true;
                return options.cdpCommit(runInPage);
            }
            return runInPage();
        },
    });
    let handler;
    let schema;
    registerInputTool({
        registerTool: (_name, config, callback) => {
            handler = callback;
            schema = config.inputSchema;
        },
    });
    try {
        await run({
            page,
            calls,
            releases,
            schema,
            call: async (args, signal) => {
                const response = await handler(
                    {
                        expectedUrl: 'http://localhost/upload',
                        events: [{ type: 'upload', target: { css: 'input[type=file]' }, files: [file] }],
                        ...args,
                    },
                    { signal }
                );
                return { response, body: JSON.parse(response.content[0].text) };
            },
        });
    } finally {
        restoreSession();
        restoreUnified();
    }
}

async function trackReads(run) {
    let reads = 0;
    let stats = 0;
    const originalStat = fsPromises.stat;
    const originalStream = fs.createReadStream;
    const restoreStream = patch(fs, {
        /** @param {Parameters<typeof fs.createReadStream>} args */
        createReadStream: (...args) => {
            reads++;
            return originalStream(...args);
        },
    });
    const restoreStat = patch(fsPromises, {
        /** @param {Parameters<typeof fsPromises.stat>} args */
        stat: (...args) => {
            stats++;
            return originalStat(...args);
        },
    });
    syncBuiltinESMExports();
    try {
        await run(() => ({ reads, stats }));
    } finally {
        restoreStream();
        restoreStat();
        syncBuiltinESMExports();
    }
}

test('ordinary CDP commands retain their results without negotiating permessage-deflate', async () => {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0, perMessageDeflate: true });
    await new Promise((resolve) => server.once('listening', resolve));
    let extensions;
    server.on('connection', (/** @type {import('ws').WebSocket} */ socket) => {
        extensions = socket.extensions;
        socket.on('message', (raw) => {
            const message = JSON.parse(raw.toString());
            socket.send(JSON.stringify({ id: message.id, result: { value: 42 } }));
        });
    });
    const client = new CDPClient();
    try {
        await client.connect(`ws://127.0.0.1:${server.address().port}`, 1000);
        assert.deepEqual(await client.send('Runtime.evaluate', { expression: '6 * 7' }), { value: 42 });
        assert.equal(extensions, '');
    } finally {
        client.close();
        await new Promise((resolve) => server.close(resolve));
    }
});

test('upload schema exposes files and accepts clearing, rejects empty path strings', async () => {
    await withInput({}, async ({ schema }) => {
        assert.equal(
            schema.safeParse({ events: [{ type: 'upload', target: { css: 'input' }, files: [] }] }).success,
            true
        );
        assert.equal(
            schema.safeParse({ events: [{ type: 'upload', target: { css: 'input' }, files: [''] }] }).success,
            false
        );
    });
});

test('the upload method is opt-in, and native paths never access the Server filesystem', async () => {
    await trackReads(async (counts) =>
        withInput({}, async ({ schema, call, calls, page }) => {
            const event = { type: 'upload', target: { css: 'input' }, uploadMethod: 'native', files: [file] };
            assert.equal(schema.safeParse({ events: [event] }).success, true);
            assert.equal(schema.safeParse({ events: [{ ...event, uploadMethod: 'auto' }] }).success, false);
            const success = await call({ events: [event] });
            assert.equal(success.body.actionStatus, 'completed');
            assert.equal(success.body.eventResults[0].uploadMethod, 'native');
            assert.equal(success.body.eventResults[0].selectionStatus, 'observed');
            assert.deepEqual(calls.find((item) => item.stage === 'assignment').params.files, [file]);
            assert.equal(JSON.stringify(success.body).includes(file), false);
            for (const invalid of ['./附件.txt', '~/附件.txt', 'Z:relative.txt']) {
                const { body } = await call({ events: [{ ...event, files: [invalid] }] });
                assert.equal(body.error.code, 'INVALID_ARGUMENT');
                assert.equal(body.actionExecuted, false);
                assert.equal(body.actionStatus, 'not_started');
            }
            const otherEvent = await call({ events: [{ type: 'wait', ms: 0, uploadMethod: 'native' }] });
            assert.equal(otherEvent.body.error.code, 'INVALID_ARGUMENT');
            assert.equal(calls.filter((item) => item.stage === 'assignment').length, 1);
            assert.equal(page.input.assignments, 0);
            assert.deepEqual(counts(), { reads: 0, stats: 0 });
        })
    );
});

test('native failure receipts distinguish unavailability, unknown execution and completed selection', async () => {
    const event = { type: 'upload', target: { css: 'input' }, uploadMethod: 'native', files: [file] };
    for (const scenario of [
        {
            options: { nativeError: new CDPError('Unknown method', { nativeCode: -32601 }) },
            code: 'UPLOAD_NATIVE_UNAVAILABLE',
            executed: false,
            status: 'not_started',
        },
        {
            options: { nativeError: new CDPError('Disconnected after send', { actionExecuted: 'unknown' }) },
            code: 'UPLOAD_RESULT_UNKNOWN',
            executed: 'unknown',
            status: 'unknown',
        },
        {
            options: { nativeReadError: new Error('The page navigated') },
            executed: true,
            status: 'completed',
        },
    ]) {
        await trackReads(async (counts) =>
            withInput(scenario.options, async ({ call, calls, page }) => {
                const { body } = await call({ events: [event] });
                assert.equal(body.error?.code, scenario.code);
                assert.equal(body.actionExecuted, scenario.executed);
                assert.equal(body.actionStatus, scenario.status);
                assert.equal(body.retryable, false);
                assert.equal(calls.filter((item) => item.stage === 'assignment').length, 1);
                assert.equal(calls.filter((item) => item.operation === 'commit').length, 0);
                assert.equal(page.input.assignments, 0);
                assert.deepEqual(counts(), { reads: 0, stats: 0 });
                if (scenario.code === 'UPLOAD_NATIVE_UNAVAILABLE') {
                    assert.match(body.error.suggestion, /uploadMethod="relay"/);
                } else if (scenario.code === undefined) {
                    assert.equal(body.eventResults[0].selectionStatus, 'unavailable');
                    assert.equal(body.eventResults[0].files, undefined);
                }
            })
        );
    }
});

test('native clear distinguishes an empty selection from a lost observation', async () => {
    const event = { type: 'upload', target: { css: 'input' }, uploadMethod: 'native', files: [] };
    for (const nativeReadError of [undefined, new Error('The page navigated')]) {
        await withInput({ nativeReadError }, async ({ call, calls }) => {
            const { body } = await call({ events: [event] });
            assert.equal(body.actionExecuted, true);
            assert.equal(body.actionStatus, 'completed');
            assert.equal(body.retryable, false);
            assert.equal(body.eventResults[0].selectionStatus, nativeReadError ? 'unavailable' : 'observed');
            assert.deepEqual(body.eventResults[0].files, nativeReadError ? undefined : []);
            assert.deepEqual(
                calls.filter((item) => item.stage).map((item) => item.stage),
                ['assignment', 'observation', 'cleanup']
            );
        });
    }
});

test('local paths preserve Unicode names, MIME, order, modification time and binary bytes', async () => {
    const payloads = await prepareUploadFiles([relative(process.cwd(), file), binary], Date.now() + 2000.5);
    assert.deepEqual(
        payloads.map((item) => item.name),
        ['附件.txt', 'payload.unknown-extension']
    );
    assert.deepEqual(
        payloads.map((item) => item.mimeType),
        ['text/plain', 'application/octet-stream']
    );
    assert.deepEqual(Buffer.from(payloads[1].buffer, 'base64'), bytes);
    assert.ok(payloads[0].lastModified > 0);
    assert.equal((await prepareUploadFiles(['~/附件.txt'], Date.now() + 2000))[0].name, '附件.txt');
});

for (const backend of ['extension', 'cdp']) {
    test(`${backend} public input sets hidden file controls and consumes the fixed target once`, async () => {
        await withInput({ backend }, async ({ page, calls, releases, call }) => {
            const { response, body } = await call({
                events: [{ type: 'upload', target: { css: 'input', nth: 1 }, files: [binary] }],
            });
            assert.equal(response.isError, undefined);
            assert.equal(body.actionStatus, 'completed');
            assert.equal(body.eventsExecuted, 1);
            assert.equal(page.input.assignments, 1);
            assert.deepEqual(Buffer.from(await page.input.files[0].arrayBuffer()), bytes);
            assert.deepEqual(page.events, [
                { type: 'input', bubbles: true, composed: true },
                { type: 'change', bubbles: true, composed: false },
            ]);
            assert.equal(Object.keys(page.context).filter((key) => key.startsWith('__mcpUpload_')).length, 0);
            assert.equal(calls.filter((item) => item.operation === 'commit').length, 1);
            assert.equal(JSON.stringify(body).includes(binary), false);
            assert.equal(JSON.stringify(body).includes(bytes.toString('base64')), false);
            if (backend === 'cdp') {
                assert.equal(calls.find((item) => item.locator).locator.nth, 1);
                assert.deepEqual(releases, ['fixed-object']);
            } else {
                assert.equal(calls.find((item) => item.find).find[5], 1);
            }
        });
    });
}

test('basename-relative paths retain their filename in successful upload metadata', async () => {
    const cwd = process.cwd();
    process.chdir(home);
    try {
        await withInput({}, async ({ call }) => {
            const { body } = await call({
                events: [{ type: 'upload', target: { css: 'input' }, files: ['附件.txt'] }],
            });
            assert.equal(body.success, true);
            assert.equal(body.eventResults[0].files[0].name, '附件.txt');
        });
    } finally {
        process.chdir(cwd);
    }
});

test('multiple, label and clear uploads preserve assignment-time file metadata', async () => {
    await withInput(
        {
            setup: (page) => {
                page.input.multiple = true;
                const label = new page.HTMLLabelElement();
                label.control = page.input;
                page.context.__mcpElementMap.ref1 = new WeakRef(label);
            },
        },
        async ({ call, page }) => {
            const { body } = await call({
                events: [{ type: 'upload', target: { label: 'Attachment' }, files: [file, binary] }],
            });
            assert.equal(body.success, true);
            assert.equal(body.eventResults[0].files.length, 2);
            await call({ events: [{ type: 'upload', target: { css: 'input' }, files: [] }] });
            assert.equal(page.input.files.length, 0);
            page.input.clearOnChange = true;
            const result = await call({});
            assert.equal(result.body.success, true);
            assert.equal(result.body.eventResults[0].files[0].name, '附件.txt');
            assert.equal(page.input.files.length, 0);
        }
    );
});

for (const scenario of [
    'denied',
    'csp',
    'not-file',
    'multiple',
    'directory',
    'missing-target',
    'missing-files',
    'coordinate',
]) {
    test(`${scenario} rejects before any server file access`, async () => {
        const options = {
            denied: scenario === 'denied',
            csp: scenario === 'csp',
            setup: (page) => {
                if (scenario === 'not-file') {
                    page.input.type = 'text';
                }
                if (scenario === 'directory') {
                    page.input.webkitdirectory = true;
                }
            },
        };
        await trackReads(async (counts) =>
            withInput(options, async ({ call, page }) => {
                const event = {
                    type: 'upload',
                    target: { css: 'input' },
                    files: scenario === 'multiple' ? [file, binary] : [file],
                };
                if (scenario === 'missing-target') {
                    delete event.target;
                }
                if (scenario === 'missing-files') {
                    delete event.files;
                }
                if (scenario === 'coordinate') {
                    event.target = { x: 1, y: 1 };
                }
                const { body } = await call({ events: [event] });
                assert.equal(body.actionExecuted, false);
                assert.equal(body.actionStatus, 'not_started');
                assert.deepEqual(counts(), { reads: 0, stats: 0 });
                assert.equal(page.input.assignments, 0);
            })
        );
    });
}

test('missing files and directories preserve the existing file selection without path disclosure', async () => {
    for (const badFile of [join(home, 'missing-secret.txt'), home]) {
        await withInput({}, async ({ page, call }) => {
            page.input.multiple = true;
            page.input.selected = [new File(['old'], 'old.txt')];
            const { response, body } = await call({
                events: [{ type: 'upload', target: { css: 'input' }, files: [file, badFile] }],
            });
            assert.equal(response.isError, true);
            assert.equal(body.error.code, 'UPLOAD_FILE_READ_FAILED');
            assert.equal(body.actionStatus, 'not_started');
            assert.equal(page.input.files[0].name, 'old.txt');
            assert.equal(JSON.stringify(body).includes(home), false);
        });
    }
});

test('stat and actual sequential read both enforce the strict 50 MiB total limit', async () => {
    const big = join(home, 'large.bin');
    const handle = await open(big, 'w');
    await handle.truncate(50 * 1024 * 1024);
    await handle.close();
    await trackReads(async (counts) =>
        withInput({}, async ({ call, page }) => {
            const old = new File(['old'], 'old.txt');
            page.input.selected = [old];
            const { response, body } = await call({
                events: [{ type: 'upload', target: { css: 'input' }, files: [big] }],
            });
            assert.equal(response.isError, true);
            assert.equal(body.error.code, 'UPLOAD_TOO_LARGE');
            assert.match(body.error.suggestion, /Chrome.*uploadMethod="native"/);
            assert.equal(body.error.context.limitBytes, 50 * 1024 * 1024);
            assert.equal(body.actionStatus, 'not_started');
            assert.equal(body.actionExecuted, false);
            assert.equal(body.retryable, false);
            assert.equal(body.eventsExecuted, 0);
            assert.equal(counts().reads, 0);
            assert.equal(page.input.assignments, 0);
            assert.deepEqual(page.input.files, [old]);
            assert.deepEqual(page.events, []);
        })
    );
    const original = fsPromises.stat;
    const restore = patch(fsPromises, {
        /** @param {Parameters<typeof fsPromises.stat>} args */
        stat: async (...args) => {
            const actual = await original(...args);
            return { size: 1, mtimeMs: actual.mtimeMs, isFile: () => true };
        },
    });
    syncBuiltinESMExports();
    try {
        await assert.rejects(prepareUploadFiles([big], Date.now() + 4000), { code: 'UPLOAD_TOO_LARGE' });
    } finally {
        restore();
        syncBuiltinESMExports();
    }
});

test('cancellation during sequential reading stops before page assignment', async () => {
    const controller = new globalThis.AbortController();
    const original = fs.createReadStream;
    const restore = patch(fs, {
        /** @param {Parameters<typeof fs.createReadStream>} args */
        createReadStream: (...args) => {
            const stream = original(...args);
            stream.once('data', () => controller.abort(new Error('test cancellation')));
            return stream;
        },
    });
    syncBuiltinESMExports();
    try {
        await withInput({}, async ({ call, page }) => {
            const { body } = await call({}, controller.signal);
            assert.equal(body.actionExecuted, false);
            assert.equal(body.actionStatus, 'not_started');
            assert.equal(page.input.assignments, 0);
        });
    } finally {
        restore();
        syncBuiltinESMExports();
    }
});

test('pre-commit deadline exhaustion has zero assignments', async () => {
    await withInput(
        { onPrepare: async () => new Promise((resolve) => setTimeout(resolve, 30)) },
        async ({ call, page }) => {
            const { body } = await call({ timeout: 10 });
            assert.equal(body.actionExecuted, false);
            assert.equal(body.actionStatus, 'not_started');
            assert.equal(page.input.assignments, 0);
        }
    );
});

for (const stop of ['timeout', 'cancel']) {
    test(`pending stat ${stop} returns promptly and ignores late completion`, async (t) => {
        const info = await fsPromises.stat(file);
        let finishStat;
        const pendingStat = new Promise((resolve, reject) => {
            finishStat = () => (stop === 'timeout' ? resolve(info) : reject(new Error('late stat failure')));
        });
        let statStarted = false;
        let reads = 0;
        const originalStream = fs.createReadStream;
        const restoreStat = patch(fsPromises, {
            stat: () => {
                statStarted = true;
                return pendingStat;
            },
        });
        const restoreStream = patch(fs, {
            /** @param {Parameters<typeof fs.createReadStream>} args */
            createReadStream: (...args) => {
                reads++;
                return originalStream(...args);
            },
        });
        syncBuiltinESMExports();
        try {
            await withInput({}, async ({ call, page }) => {
                const controller = new globalThis.AbortController();
                const started = Date.now();
                const pending = call({ timeout: stop === 'timeout' ? 10 : 1000 }, controller.signal);
                let abortTimer;
                let responseTimer;
                if (stop === 'cancel') {
                    abortTimer = setTimeout(() => controller.abort(new Error('stat cancelled')), 10);
                }
                try {
                    const { body } = await Promise.race([
                        pending,
                        new Promise((_resolve, reject) => {
                            responseTimer = setTimeout(() => reject(new Error('input waited for pending stat')), 80);
                        }),
                    ]);
                    t.diagnostic(`${stop} response: ${Date.now() - started} ms while stat remained pending`);
                    assert.equal(statStarted, true);
                    assert.equal(body.actionExecuted, false);
                    assert.equal(body.actionStatus, 'not_started');
                    assert.equal(reads, 0);
                    assert.equal(page.input.assignments, 0);
                } finally {
                    clearTimeout(abortTimer);
                    clearTimeout(responseTimer);
                    finishStat();
                    await pending;
                }
                await new Promise((resolve) => setImmediate(resolve));
                assert.equal(reads, 0);
                assert.equal(page.input.assignments, 0);
            });
        } finally {
            finishStat();
            restoreStat();
            restoreStream();
            syncBuiltinESMExports();
        }
    });
}

test('navigation and reused element refs cannot redirect an in-flight upload', async () => {
    let replacement;
    await withInput(
        {
            onPrepare: (page) => {
                page.input.isConnected = false;
                replacement = new page.HTMLInputElement();
                page.context.__mcpElementMap.ref1 = new WeakRef(replacement);
            },
        },
        async ({ call, page }) => {
            const { body } = await call({});
            assert.equal(body.actionExecuted, false);
            assert.equal(body.actionStatus, 'not_started');
            assert.equal(page.input.assignments, 0);
            assert.equal(replacement.assignments, 0);
        }
    );
});

test('native CDP rejection before dispatch preserves not_started and zero assignments', async () => {
    await withInput({ backend: 'cdp', beforeDispatchError: true }, async ({ call, page }) => {
        const { body } = await call({});
        assert.equal(body.actionExecuted, false);
        assert.equal(body.actionStatus, 'not_started');
        assert.equal(page.input.assignments, 0);
    });
});

test('CDP relay upload distinguishes missing targets before assignment from unknown commit results', async (t) => {
    const method = 'Runtime.callFunctionOn';
    const targetCheck = 'DOM.describeNode';
    const missingContext = 'Cannot find context with specified id';
    const protocolError = (command, message) =>
        new CDPError(`${command}: ${message}`, {
            method: command,
            protocolError: true,
            errorSource: 'context',
            nativeCode: -32000,
        });
    for (const [label, failure, assigned, expected] of [
        ['missing object', protocolError(targetCheck, 'Could not find object with given id'), false, 'UPLOAD_FAILED'],
        ['missing context', protocolError(targetCheck, missingContext), false, 'UPLOAD_FAILED'],
        ['same native error after assignment', protocolError(method, missingContext), true, 'UPLOAD_RESULT_UNKNOWN'],
        [
            'context destroyed after assignment',
            protocolError(method, 'Execution context was destroyed.'),
            true,
            'UPLOAD_RESULT_UNKNOWN',
        ],
        [
            'same text in a page exception',
            { exceptionDetails: { text: `${method}: ${missingContext}` } },
            true,
            'UPLOAD_RESULT_UNKNOWN',
        ],
        [
            'lost native reply',
            new CDPError('Connection closed', { method, errorSource: 'transport' }),
            true,
            'UPLOAD_RESULT_UNKNOWN',
        ],
    ]) {
        await t.test(label, async () => {
            let attempts = 0;
            await withInput(
                {
                    backend: 'cdp',
                    cdpTargetError: assigned ? undefined : failure,
                    cdpCommit: async (runInPage) => {
                        attempts++;
                        await runInPage();
                        if (failure instanceof Error) {
                            throw failure;
                        }
                        return failure;
                    },
                },
                async ({ call, page, releases }) => {
                    const { response, body } = await call({});
                    assert.equal(response.isError, true);
                    assert.equal(body.error.code, expected);
                    assert.equal(body.eventsExecuted, 0);
                    assert.equal(body.actionStatus, assigned ? 'unknown' : 'not_started');
                    assert.equal(body.actionExecuted, assigned);
                    assert.equal(body.retryable, false);
                    assert.equal(page.input.assignments, Number(assigned));
                    assert.equal(attempts, Number(assigned));
                    assert.deepEqual(releases, ['fixed-object']);
                }
            );
        });
    }
});

test('lost commit receipt is unknown, nonretryable, and never replayed', async () => {
    await withInput({ lostReceipt: true }, async ({ call, page, calls }) => {
        const { body } = await call({});
        assert.equal(body.actionExecuted, true);
        assert.equal(body.actionStatus, 'unknown');
        assert.equal(body.retryable, false);
        assert.equal(page.input.assignments, 1);
        assert.equal(calls.filter((item) => item.operation === 'commit').length, 1);
    });
});

test('earlier events remain counted when upload preparation fails', async () => {
    await withInput({}, async ({ call }) => {
        const { body } = await call({
            events: [
                { type: 'wait', ms: 0 },
                { type: 'upload', target: { css: 'input' }, files: [home] },
            ],
        });
        assert.equal(body.eventsExecuted, 1);
        assert.equal(body.actionExecuted, true);
        assert.equal(body.actionStatus, 'failed');
    });
});

test('page-side orphaned weak references expire at the request deadline', async () => {
    const page = realm();
    page.context.fn = uploadInPage.toString();
    const result = runInContext(
        `eval('(' + fn + ')')('prepare', '__mcpUpload_expiring', 'ref1', Date.now() + 20, 0)`,
        page.context
    );
    assert.equal(result.success, true);
    await new Promise((resolve) => setTimeout(resolve, 35));
    assert.equal(page.context.__mcpUpload_expiring, undefined);
});
