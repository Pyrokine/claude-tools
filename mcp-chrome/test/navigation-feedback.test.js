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

test('F1229-01 navigation wait retains its result and a bounded final page read', async (t) => {
    const { getSession, getUnifiedSession } = await import('../dist/core/index.js');
    const { ExtensionBridge } = await import('../dist/extension/bridge.js');
    const { CDPClient } = await import('../dist/cdp/client.js');
    const { registerWaitTool } = await import('../dist/tools/wait.js');
    const unified = getUnifiedSession();
    const session = getSession();
    const savedUnified = {
        extensionBridge: unified.extensionBridge,
        activeMode: unified.activeMode,
        cdpExplicitlySelected: unified.cdpExplicitlySelected,
    };
    const savedSession = {
        cdp: session.cdp,
        sessionId: session.sessionId,
        currentTargetId: session.currentTargetId,
        state: session.state,
        mainFrameId: session.mainFrameId,
        waitForNavigation: session.waitForNavigation,
    };
    t.after(() => {
        Object.assign(unified, savedUnified);
        Object.assign(session, savedSession);
    });
    let wait;
    registerWaitTool({ registerTool: (_name, _schema, handler) => (wait = handler) });

    for (const mode of ['extension', 'cdp']) {
        const scenarios = ['timeout', 'read-denied', 'read-timeout', 'success', 'cancel', 'pre-cancel', 'read-cancel'];
        if (mode === 'extension') {
            scenarios.push('poll-timeout');
        }
        for (const scenario of scenarios) {
            await t.test(`${mode} ${scenario}`, async (st) => {
                if (scenario === 'poll-timeout') {
                    st.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
                }
                const controller = new AbortController();
                const requests = [];
                const preparationRequests = [];
                const replyTimers = new Set();
                const pages = [101, 202].map((id) => ({
                    id,
                    targetId: String(id),
                    type: 'page',
                    url: `https://wait.example.test/${id}`,
                    title: 'Synthetic wait page',
                    status: 'complete',
                    managed: true,
                    active: id === 101,
                    windowId: 1,
                }));
                let mainDeadline;
                let evaluations = 0;
                let snapshots = 0;
                let finalReads = 0;
                let mainScope;
                let bridge;
                let cdp;
                const later = (reply) => {
                    const timer = setTimeout(() => {
                        replyTimers.delete(timer);
                        reply();
                    }, 20);
                    replyTimers.add(timer);
                };
                const inspect = (message, snapshot) => {
                    const scope = unified.tabLockContext.getStore();
                    const final = snapshot && mainDeadline !== undefined && scope.deadline > mainDeadline;
                    const request = {
                        ...message,
                        at: Date.now(),
                        scopeDeadline: scope.deadline,
                        hasSignal: scope.signal === controller.signal,
                        final,
                    };
                    requests.push(request);
                    if (mainDeadline === undefined) {
                        preparationRequests.push(request);
                    }
                    if (final) {
                        ++finalReads;
                        assert.equal(scope.budgetError, undefined, 'The final read uses the original parent budget');
                        assert.equal(scope.signal, controller.signal);
                        assert.ok(scope.deadline > mainDeadline);
                        assert.ok(scope.deadline <= mainDeadline + 1000);
                        assert.ok(scope.deadline - Date.now() > 1, 'The final read has more than a 1 ms budget');
                    }
                    return final;
                };
                const respond = (final, success, denied) => {
                    if (final && scenario === 'read-timeout') {
                        return;
                    }
                    if (final && scenario === 'read-cancel') {
                        controller.abort(new Error('synthetic final read cancellation'));
                        return;
                    }
                    if (final) {
                        later(scenario === 'read-denied' ? denied : success);
                    } else {
                        globalThis.queueMicrotask(success);
                    }
                };
                const cancel = () => controller.abort(new Error('synthetic wait cancellation'));
                if (mode === 'extension') {
                    bridge = new ExtensionBridge({ requestContext: () => unified.tabLockContext.getStore() });
                    bridge.setCurrentTargetId('101');
                    bridge.setCurrentFrameId(4, 'previous-frame');
                    const rpc = bridge.httpServer;
                    rpc.helloReceived = true;
                    rpc.clientSocket = {
                        readyState: 1,
                        close() {},
                        send(text) {
                            const message = JSON.parse(text);
                            if (message.type === 'cancel') {
                                requests.push(message);
                                return;
                            }
                            const final = inspect(message, message.action === 'page_snapshot' && snapshots > 0);
                            let data;
                            switch (message.action) {
                                case 'page_snapshot':
                                    ++snapshots;
                                    if (scenario === 'poll-timeout' && snapshots === 1) {
                                        st.mock.timers.tick(1);
                                    }
                                    data = {
                                        targetId: String(message.params.tabId),
                                        url: pages.find((page) => page.id === message.params.tabId).url,
                                        revision: final ? 'after' : 'before',
                                    };
                                    break;
                                case 'tabs_list':
                                    data = pages;
                                    break;
                                case 'tabs_topology':
                                    data = { windows: [{ id: 1, tabs: pages }], activeTargetId: '101' };
                                    break;
                                case 'resolve_frame':
                                    data = { frameId: 7, offset: null, frameContext: { documentId: 'wait-frame' } };
                                    break;
                                case 'evaluate':
                                    mainScope = unified.tabLockContext.getStore();
                                    mainDeadline = mainScope.deadline;
                                    ++evaluations;
                                    if (scenario === 'poll-timeout') {
                                        return;
                                    }
                                    if (scenario === 'cancel') {
                                        globalThis.queueMicrotask(cancel);
                                        return;
                                    }
                                    data = {
                                        success: true,
                                        result: JSON.stringify({
                                            readyState: 'complete',
                                            url: 'https://wait.example.test/202',
                                            title: scenario === 'success' && evaluations > 1 ? 'Changed' : 'Initial',
                                        }),
                                    };
                                    break;
                                default:
                                    throw new Error(`Unexpected Extension action: ${message.action}`);
                            }
                            respond(
                                final,
                                () => rpc.handleMessage(JSON.stringify({ id: message.id, success: true, data })),
                                () =>
                                    rpc.handleMessage(
                                        JSON.stringify({
                                            id: message.id,
                                            success: false,
                                            error: 'Page read permission denied',
                                        })
                                    )
                            );
                        },
                    };
                    unified.extensionBridge = bridge;
                    unified.activeMode = 'extension';
                    unified.cdpExplicitlySelected = false;
                } else {
                    cdp = new CDPClient(() => unified.tabLockContext.getStore());
                    cdp.ws = {
                        readyState: 1,
                        close() {},
                        send(text) {
                            const message = JSON.parse(text);
                            const final = inspect(message, message.method === 'Target.getTargetInfo');
                            let data;
                            switch (message.method) {
                                case 'Target.getTargetInfo':
                                    data = { targetInfo: pages[0] };
                                    break;
                                case 'Target.getTargets':
                                    data = { targetInfos: pages };
                                    break;
                                default:
                                    throw new Error(`Unexpected CDP method: ${message.method}`);
                            }
                            respond(
                                final,
                                () => cdp.handleMessage(Buffer.from(JSON.stringify({ id: message.id, result: data }))),
                                () =>
                                    cdp.handleMessage(
                                        Buffer.from(
                                            JSON.stringify({
                                                id: message.id,
                                                error: { code: -32000, message: 'Page read permission denied' },
                                            })
                                        )
                                    )
                            );
                        },
                    };
                    session.cdp = cdp;
                    session.sessionId = 'synthetic-wait-session';
                    session.currentTargetId = '101';
                    session.state = { ...pages[0] };
                    session.mainFrameId = 'main';
                    session.waitForNavigation = (...args) => {
                        mainScope = unified.tabLockContext.getStore();
                        mainDeadline = mainScope.deadline;
                        const operation = savedSession.waitForNavigation.apply(session, args);
                        if (scenario === 'success') {
                            globalThis.queueMicrotask(() =>
                                cdp.handleMessage(
                                    Buffer.from(
                                        JSON.stringify({
                                            method: 'Page.loadEventFired',
                                            sessionId: session.sessionId,
                                            params: {},
                                        })
                                    )
                                )
                            );
                        } else if (scenario === 'cancel') {
                            globalThis.queueMicrotask(cancel);
                        }
                        return operation;
                    };
                    unified.extensionBridge = null;
                    unified.activeMode = 'cdp';
                    unified.cdpExplicitlySelected = true;
                }
                if (scenario === 'pre-cancel') {
                    cancel();
                }
                const started = Date.now();
                try {
                    const pending = wait(
                        {
                            for: 'navigation',
                            timeout: 100,
                            ...(mode === 'extension' ? { targetId: '202', frame: '#wait-frame' } : {}),
                        },
                        { signal: controller.signal }
                    );
                    if (scenario === 'poll-timeout') {
                        await tick();
                        assert.equal(evaluations, 1);
                        st.mock.timers.tick(99);
                        await tick();
                        assert.equal(finalReads, 1);
                        st.mock.timers.tick(20);
                    }
                    const response = await pending;
                    const body = JSON.parse(response.content[0].text);
                    st.diagnostic(JSON.stringify({ body, elapsedMs: Date.now() - started, requests }));
                    if (mainDeadline !== undefined) {
                        assert.ok(preparationRequests.length > 0);
                        for (const request of preparationRequests) {
                            assert.equal(
                                request.scopeDeadline,
                                mainDeadline,
                                'All preparation shares the main deadline'
                            );
                        }
                    }
                    if (scenario === 'success') {
                        assert.equal(response.isError, undefined);
                        assert.equal(body.success, true);
                    } else {
                        assert.equal(response.isError, true);
                        if (scenario === 'cancel' || scenario === 'pre-cancel') {
                            assert.match(body.error.message, /cancell/i);
                            assert.equal(finalReads, 0);
                        } else {
                            if (scenario === 'poll-timeout') {
                                assert.equal(body.error.code, 'EXECUTION_RESULT_UNKNOWN');
                                assert.ok(mainScope.budgetError);
                            } else {
                                assert.match(body.error.code, /TIMEOUT/);
                            }
                            assert.equal(
                                mainDeadline,
                                requests[0].scopeDeadline,
                                'Preparation and waiting keep the original deadline'
                            );
                            assert.ok(mainDeadline - requests[0].at <= 100);
                            assert.ok(Date.now() >= mainDeadline);
                        }
                    }
                    if (['timeout', 'poll-timeout', 'success'].includes(scenario)) {
                        assert.equal(finalReads, 1);
                        assert.ok(body.pageContext.after);
                        assert.equal(body.pageContext.after.targetId, mode === 'extension' ? '202' : '101');
                        assert.equal(body.pageContext.contextError, undefined);
                    } else if (scenario.startsWith('read-')) {
                        assert.equal(finalReads, 1);
                        assert.equal(body.pageContext.after, null);
                        assert.ok(body.pageContext.contextError);
                        if (scenario === 'read-timeout') {
                            assert.ok(body.pageContext.contextFailure);
                            assert.ok(
                                Date.now() <= mainDeadline + 1200,
                                'The final read shares the finite request budget'
                            );
                        }
                    }
                    if (scenario === 'pre-cancel') {
                        assert.deepEqual(requests, []);
                    } else if (mode === 'extension') {
                        assert.equal(bridge.getCurrentTargetId(), '101');
                        assert.equal(bridge.getCurrentFrameId(), 4);
                        assert.equal(bridge.getCurrentFrameDocumentId(), 'previous-frame');
                        assert.equal(body.pageContext.defaultTargetChanged, false);
                        assert.equal(body.pageContext.targetRestoration.status, 'restored');
                        assert.equal(bridge.httpServer.messageHandlers.size, 0);
                        assert.ok(
                            requests.every(
                                (request) =>
                                    !request.action ||
                                    [
                                        'page_snapshot',
                                        'tabs_list',
                                        'tabs_topology',
                                        'resolve_frame',
                                        'evaluate',
                                    ].includes(request.action)
                            )
                        );
                        assert.ok(
                            requests
                                .filter((request) => request.action === 'evaluate')
                                .every((request) => request.params.frameId === 7)
                        );
                    } else {
                        assert.equal(session.currentTargetId, '101');
                        assert.equal(cdp.callbacks.size, 0);
                        assert.equal(
                            [...cdp.eventListeners.values()].reduce((count, listeners) => count + listeners.size, 0),
                            0
                        );
                    }
                    if (mainScope?.budgetError) {
                        assert.throws(
                            () => unified.assertRequestActive(mainScope),
                            (error) => error === mainScope.budgetError
                        );
                    }
                } finally {
                    for (const timer of replyTimers) {
                        clearTimeout(timer);
                    }
                    cdp?.close();
                    bridge?.httpServer.clientSocket.close();
                }
            });
        }
    }
});

test('F1229-01 queue and target preparation retain the original deadline', async (t) => {
    const { getUnifiedSession } = await import('../dist/core/index.js');
    const { ExtensionBridge } = await import('../dist/extension/bridge.js');
    const { registerWaitTool } = await import('../dist/tools/wait.js');
    const unified = getUnifiedSession();
    const saved = {
        extensionBridge: unified.extensionBridge,
        activeMode: unified.activeMode,
        cdpExplicitlySelected: unified.cdpExplicitlySelected,
    };
    t.after(() => Object.assign(unified, saved));
    let wait;
    registerWaitTool({ registerTool: (_name, _schema, handler) => (wait = handler) });
    for (const scenario of [
        'queue-timeout',
        'queue-cancel',
        'lookup-timeout',
        'selection-timeout',
        'frame-timeout',
        'lookup-cancel',
        'selection-before-cancel',
        'selection-ack-cancel',
        'selection-cancel',
        'frame-cancel',
    ]) {
        await t.test(scenario, async (st) => {
            const controller = new AbortController();
            const requests = [];
            const scopes = [];
            const pages = [101, 202].map((id) => ({
                id,
                targetId: String(id),
                type: 'page',
                url: `https://wait.example.test/${id}`,
                title: 'Synthetic wait page',
                status: 'complete',
                managed: true,
            }));
            const bridge = new ExtensionBridge({ requestContext: () => unified.tabLockContext.getStore() });
            bridge.setCurrentTargetId('101');
            bridge.setCurrentFrameId(4, 'previous-frame');
            unified.extensionBridge = bridge;
            unified.activeMode = 'extension';
            unified.cdpExplicitlySelected = false;
            let lists = 0;
            let snapshots = 0;
            const rpc = bridge.httpServer;
            rpc.helloReceived = true;
            rpc.clientSocket = {
                readyState: 1,
                close() {},
                send(text) {
                    const message = JSON.parse(text);
                    if (message.type === 'cancel') {
                        return;
                    }
                    const scope = unified.tabLockContext.getStore();
                    scopes.push(scope);
                    requests.push({ ...message, at: Date.now(), scopeDeadline: scope.deadline });
                    if (scope.signal === undefined) {
                        assert.equal(
                            controller.signal.aborted,
                            true,
                            'Only target restoration uses independent cancellation cleanup'
                        );
                        assert.equal(message.action, 'tabs_list');
                        assert.equal(scope.budgetError, undefined);
                        assert.equal(scope.pendingPageCondition, null);
                        assert.equal(scope.userAction, undefined);
                    } else {
                        assert.equal(scope.signal, controller.signal);
                    }
                    if (message.action === 'tabs_list') {
                        ++lists;
                    }
                    const suspended =
                        (scenario.startsWith('lookup-') && message.action === 'tabs_list' && lists === 1) ||
                        (['selection-timeout', 'selection-cancel'].includes(scenario) &&
                            message.action === 'tabs_list' &&
                            lists === 2) ||
                        (scenario.startsWith('frame-') && message.action === 'resolve_frame');
                    if (suspended) {
                        if (scenario.endsWith('cancel')) {
                            globalThis.queueMicrotask(() =>
                                controller.abort(new Error('synthetic preparation cancellation'))
                            );
                        }
                        return;
                    }
                    let data;
                    switch (message.action) {
                        case 'page_snapshot':
                            data = {
                                targetId: String(message.params.tabId),
                                url: pages.find((page) => page.id === message.params.tabId).url,
                                revision: ++snapshots === 1 ? 'before' : 'after',
                            };
                            break;
                        case 'tabs_list':
                            data = pages;
                            break;
                        case 'tabs_topology':
                            data = { windows: [{ id: 1, tabs: pages }], activeTargetId: '101' };
                            break;
                        default:
                            assert.fail(`Preparation failure must prevent ${message.action}`);
                    }
                    globalThis.queueMicrotask(() => {
                        rpc.handleMessage(JSON.stringify({ id: message.id, success: true, data }));
                        if (
                            message.action === 'tabs_list' &&
                            ((scenario === 'selection-before-cancel' && lists === 1) ||
                                (scenario === 'selection-ack-cancel' && lists === 2))
                        ) {
                            controller.abort(new Error('synthetic preparation boundary cancellation'));
                        }
                    });
                },
            };
            let holder;
            let holderReleased = false;
            let releaseHolder;
            let releaseTimer;
            let cancelTimer;
            const queued = scenario.startsWith('queue-');
            const timeout = queued ? 80 : 100;
            const started = Date.now();
            try {
                if (queued) {
                    holder = unified.withTabLock(() => new Promise((resolve) => (releaseHolder = resolve)));
                    await tick();
                    releaseTimer = setTimeout(() => {
                        holderReleased = true;
                        releaseHolder();
                    }, 250);
                    if (scenario.endsWith('cancel')) {
                        cancelTimer = setTimeout(() => controller.abort(new Error('synthetic queue cancellation')), 20);
                    }
                }
                const response = await wait(
                    { for: 'navigation', targetId: '202', frame: '#wait-frame', timeout },
                    { signal: controller.signal }
                );
                const body = JSON.parse(response.content[0].text);
                st.diagnostic(JSON.stringify({ body, elapsedMs: Date.now() - started, holderReleased, requests }));
                assert.equal(response.isError, true);
                assert.equal(rpc.messageHandlers.size, 0);
                assert.equal(bridge.getCurrentTargetId(), '101');
                assert.equal(bridge.getCurrentFrameId(), 4);
                assert.equal(bridge.getCurrentFrameDocumentId(), 'previous-frame');
                assert.ok(!requests.some((request) => request.action === 'evaluate'));
                if (queued) {
                    assert.equal(holderReleased, false, 'Queue expiry/cancellation settles before the holder releases');
                    assert.deepEqual(requests, [], 'A queued request dispatches no browser or final metadata reads');
                    if (scenario.endsWith('timeout')) {
                        assert.equal(body.error.code, 'TIMEOUT');
                        assert.equal(body.error.context.failureStage, 'queue');
                        assert.equal(body.error.context.actionExecuted, false);
                        assert.equal(body.error.context.actionStatus, 'failed');
                    }
                } else {
                    const deadline = requests[0].scopeDeadline;
                    const preparation = requests.filter((request) =>
                        ['tabs_list', 'resolve_frame'].includes(request.action)
                    );
                    const count =
                        scenario.startsWith('lookup-') || scenario === 'selection-before-cancel'
                            ? 1
                            : scenario.startsWith('selection-')
                              ? 2
                              : 3;
                    assert.ok(preparation.length >= count);
                    for (const request of preparation.slice(0, count)) {
                        assert.equal(
                            request.scopeDeadline,
                            deadline,
                            'Every target/frame preparation uses the main deadline'
                        );
                    }
                    if (scenario.endsWith('cancel')) {
                        assert.equal(snapshots, 1, 'Cancellation prevents final page reads');
                        assert.match(body.error.message, /cancell/i);
                        assert.equal(body.pageContext.after, null);
                        assert.equal(body.pageContext.contextPhase, 'preparation');
                        assert.equal(body.pageContext.defaultTargetChanged, false);
                        if (scenario === 'selection-ack-cancel') {
                            assert.equal(body.pageContext.targetRestoration.status, 'restored');
                            const restoration = requests.filter((_, index) => scopes[index].signal === undefined);
                            assert.ok(restoration.length > 0);
                            assert.ok(
                                restoration.every(
                                    (request) =>
                                        request.scopeDeadline > request.at && request.scopeDeadline <= deadline + 1000
                                )
                            );
                        }
                    } else {
                        assert.match(body.error.code, /TIMEOUT/);
                        assert.ok(
                            scopes.some((scope) => scope.budgetError),
                            'The suspended preparation retains its budget failure'
                        );
                        assert.equal(body.pageContext.after.targetId, '202');
                        assert.equal(body.pageContext.after.revision, 'after');
                        assert.ok(requests.at(-1).scopeDeadline > deadline);
                        assert.ok(requests.at(-1).scopeDeadline <= deadline + 1000);
                    }
                }
            } finally {
                clearTimeout(cancelTimer);
                clearTimeout(releaseTimer);
                releaseHolder?.();
                await holder;
                rpc.clientSocket.close();
            }
        });
    }
});

test('F1229-01 request phases inherit the enclosing deadline, cancellation and existing failure', async () => {
    const { getUnifiedSession } = await import('../dist/core/index.js');
    const unified = getUnifiedSession();
    const controller = new AbortController();
    await unified.withTabLock(
        async () => {
            const parent = unified.tabLockContext.getStore();
            await unified.withRequestDeadline(async () => {
                const child = unified.tabLockContext.getStore();
                assert.notEqual(child, parent);
                assert.equal(child.deadline, parent.deadline);
                assert.equal(child.signal, controller.signal);
                unified.preserveTargetAfterLookup();
            }, parent.deadline + 1000);
            assert.equal(parent.restoreTargetAfterLookup, true);
            assert.equal(parent.budgetError, undefined);
            const failure = new Error('existing request budget failure');
            parent.budgetError = failure;
            await assert.rejects(
                unified.withRequestDeadline(
                    async () => assert.fail('A failed parent must remain failed'),
                    parent.deadline + 1000
                ),
                (error) => error === failure
            );
        },
        Date.now() + 1000,
        controller.signal
    );
    controller.abort(new Error('cancelled parent'));
    await assert.rejects(
        unified.withTabLock(
            () =>
                unified.withRequestDeadline(
                    async () => assert.fail('Cancelled requests perform no reads'),
                    Date.now() + 1000
                ),
            Date.now() + 1000,
            controller.signal
        ),
        /cancelled parent/
    );
});
