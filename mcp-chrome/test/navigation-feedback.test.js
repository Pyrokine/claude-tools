import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from '../extension/node_modules/vite/dist/node/index.js';

function chromeEvent() {
    const listeners = new Set();
    return {
        addListener: (listener) => listeners.add(listener),
        removeListener: (listener) => listeners.delete(listener),
        emit: (details) => listeners.forEach((listener) => listener(details)),
        listeners,
    };
}

test('Extension conditional navigation and networkidle use the current main document', async (t) => {
    const outDir = await mkdtemp(join(tmpdir(), 'mcp-navigation-test-'));
    t.after(() => rm(outDir, { recursive: true, force: true }));
    await build({
        configFile: false,
        logLevel: 'silent',
        build: {
            outDir,
            minify: false,
            lib: {
                entry: fileURLToPath(new URL('./review-c31f4-extension.ts', import.meta.url)),
                formats: ['es'],
                fileName: () => 'extension.mjs',
            },
        },
    });
    const { ActionHandler, markManagedTab } = await import(pathToFileURL(join(outDir, 'extension.mjs')));
    const events = Object.fromEntries(
        [
            'Committed',
            'DOMContentLoaded',
            'Completed',
            'HistoryStateUpdated',
            'ReferenceFragmentUpdated',
            'BeforeNavigate',
            'ErrorOccurred',
        ].map((name) => [`on${name}`, chromeEvent()])
    );
    const tab = { id: 11, url: 'https://example.com/current', status: 'complete' };
    const main = { tabId: tab.id, frameId: 0, url: tab.url, documentId: 'current' };
    let frame = main;
    const writes = [];
    const store = { get: async () => ({}), set: async () => {} };
    const previousChrome = globalThis.chrome;
    globalThis.chrome = {
        storage: { local: store, session: store },
        tabs: {
            query: async () => [tab],
            get: async () => ({ ...tab }),
            update: async (id, update) => writes.push({ id, update }),
            reload: async (id) => writes.push({ id }),
            onRemoved: chromeEvent(),
        },
        webNavigation: { ...events, getFrame: async () => frame },
        debugger: {
            onEvent: chromeEvent(),
            onDetach: chromeEvent(),
            sendCommand: async (_target, method) =>
                method === 'Page.getFrameTree' ? { frameTree: { frame: { id: 'main' } } } : {},
        },
    };
    t.after(() => {
        globalThis.chrome = previousChrome;
    });
    await markManagedTab(tab.id);
    const handler = new ActionHandler();
    t.after(() => globalThis.clearInterval(handler.logManager.sweepTimer));
    handler.debuggerManager.ensureAttached = async () => {};
    handler.debuggerManager.isAttached = () => true;
    const context = { serverInstanceId: 'synthetic', mcpTabGroupId: null, mcpWindowId: null };
    const execute = (action, params) => handler.execute(action, { tabId: tab.id, ...params }, context);
    const { revision } = await execute('page_snapshot', {});
    const request = {
        expectedUrl: tab.url,
        expectedRevision: revision,
        url: 'https://example.com/next',
        waitUntil: 'load',
    };
    tab.status = 'unloaded';
    frame = null;
    await assert.rejects(execute('navigate', request), (error) => {
        const detail = JSON.parse(error.message).error;
        assert.equal(detail.code, 'ACTION_PRECONDITION_FAILED');
        assert.equal(detail.context.reason, 'document_unavailable');
        assert.equal(detail.context.tabStatus, 'unloaded');
        assert.equal(detail.context.actionExecuted, false);
        assert.equal(detail.context.actionStatus, 'not_started');
        assert.equal(detail.context.retryable, false);
        return true;
    });
    assert.equal((await execute('page_snapshot', {})).revision, revision);
    assert.deepEqual(writes, []);
    tab.status = 'complete';
    frame = main;
    const opened = execute('navigate', request);
    await tick();
    assert.deepEqual(writes, [{ id: tab.id, update: { url: request.url } }]);
    events.onCommitted.emit(main);
    events.onCompleted.emit(main);
    await opened;
    await assert.rejects(execute('navigate', request), /ACTION_PRECONDITION_FAILED/);
    assert.equal(writes.length, 1);

    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    const reload = () => execute('reload', { waitUntil: 'networkidle', timeout: 1200 });
    const network = (event, data = {}) =>
        handler.logManager.handleEvent(tab.id, `Network.${event}`, {
            requestId: 'resource',
            timestamp: 1,
            ...data,
        });
    const startRequest = () =>
        network('requestWillBeSent', {
            request: { method: 'GET', url: 'https://example.com/private-resource' },
            type: 'Fetch',
            wallTime: 1,
        });
    const complete = () => {
        events.onCommitted.emit(main);
        events.onCompleted.emit(main);
    };
    const pending = assert.rejects(reload(), (error) => {
        const detail = JSON.parse(error.message).error;
        assert.equal(detail.code, 'TIMEOUT');
        assert.equal(detail.context.waitUntil, 'networkidle');
        assert.equal(detail.context.loadObserved, true);
        assert.equal(detail.context.pendingRequestCount, 1);
        assert.equal(detail.context.pendingUncertain, false);
        assert.equal(detail.context.actionStatus, 'unknown');
        assert.equal(detail.context.retryable, false);
        assert.match(detail.suggestion, /wait="load"/);
        assert.doesNotMatch(error.message, /private-resource/);
        return true;
    });
    await tick();
    assert.equal(writes.length, 2);
    startRequest();
    network('responseReceived', { response: { status: 200 } });
    complete();
    t.mock.timers.tick(1200);
    await pending;
    network('loadingFinished');

    let settled = false;
    const quiet = reload().then(() => {
        settled = true;
    });
    await tick();
    assert.equal(writes.length, 3);
    complete();
    t.mock.timers.tick(400);
    startRequest();
    network('loadingFinished');
    t.mock.timers.tick(100);
    await tick();
    assert.equal(settled, false, 'a request between polls restarts the quiet window');
    t.mock.timers.tick(500);
    await quiet;

    const replaced = assert.rejects(reload(), (error) => {
        const detail = JSON.parse(error.message).error;
        assert.equal(detail.code, 'TIMEOUT');
        assert.equal(detail.context.loadObserved, false);
        return true;
    });
    await tick();
    assert.equal(writes.length, 4);
    complete();
    t.mock.timers.tick(400);
    events.onCommitted.emit({ ...main, documentId: 'replacement' });
    events.onCompleted.emit(main);
    t.mock.timers.tick(600);
    await tick();
    t.mock.timers.tick(200);
    await replaced;

    const refused = reload().catch((error) => error);
    await tick();
    assert.equal(writes.length, 5);
    events.onBeforeNavigate.emit({ ...main, timeStamp: 10 });
    frame = {
        ...main,
        url: 'https://example.com/redirect?ticket=synthetic-value',
        documentId: 'error-document',
        errorOccurred: true,
    };
    events.onErrorOccurred.emit({ ...frame, timeStamp: 11, error: 'net::ERR_CONNECTION_REFUSED' });
    await tick();
    t.mock.timers.tick(1200);
    const failure = await refused;
    assert.equal(failure.name, 'ExpectedOperationError');
    const detail = JSON.parse(failure.message).error;
    assert.equal(detail.code, 'NAVIGATION_ERROR');
    assert.equal(detail.context.failureStage, 'load');
    assert.equal(detail.context.errorText, 'net::ERR_CONNECTION_REFUSED');
    assert.equal(detail.context.urlRedacted, true);
    assert.doesNotMatch(failure.message, /synthetic-value/);
    for (const event of Object.values(events)) {
        assert.equal(event.listeners.size, 0);
    }
    assert.equal(writes.length, 5);
});
