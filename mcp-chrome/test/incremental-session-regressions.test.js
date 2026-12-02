import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate, setTimeout } from 'node:timers';
import { runInNewContext } from 'node:vm';
import { CDPClient } from '../dist/cdp/client.js';
import { CDPError, TimeoutError } from '../dist/core/errors.js';
import { getSession } from '../dist/core/session.js';
import { getUnifiedSession } from '../dist/core/unified-session.js';
import { ExtensionBridge } from '../dist/extension/bridge.js';
import { CHALLENGE_INSPECT_SCRIPT } from '../dist/tools/challenge.js';
import { registerInputTool } from '../dist/tools/input.js';
import { registerLogsTool } from '../dist/tools/logs.js';
import { registerManageTool } from '../dist/tools/manage.js';

function patch(object, values) {
    const descriptors = new Map(Object.keys(values).map((key) => [key, Object.getOwnPropertyDescriptor(object, key)]));
    Object.assign(object, values);
    return () => {
        for (const [key, descriptor] of descriptors) {
            if (descriptor) {
                Object.defineProperty(object, key, descriptor);
            } else {
                Reflect.deleteProperty(object, key);
            }
        }
    };
}

function registeredTool(register) {
    let callback;
    let schema;
    register({
        registerTool(_name, options, handler) {
            callback = handler;
            schema = options.inputSchema;
        },
    });
    return (args, extra) => callback(schema.parse(args), extra);
}

function deferred() {
    let resolve;
    const promise = new Promise((done) => {
        resolve = done;
    });
    return { promise, resolve };
}

function syntheticConnection() {
    const session = Reflect.construct(getSession().constructor, []);
    const calls = [];
    const pages = ['first', 'second'].map((id) => ({
        id,
        type: 'page',
        url: `https://example.invalid/${id}`,
        title: id,
    }));
    const endpoint = 'ws://127.0.0.1:1/synthetic';
    const client = {
        endpoint,
        isConnected: true,
        async send(method, params, sid) {
            calls.push({ method, params, sid });
            if (method === 'Target.attachToTarget') {
                return { sessionId: `${params.targetId}-session` };
            }
            return {};
        },
        close() {},
    };
    session.cdp = client;
    session.stealthMode = 'off';
    session.setupEventListeners = () => {};
    session.ensureEventController = () => ({});
    session.updateState = async () => {};
    session.send = async (method) => {
        calls.push({ method, sid: session.sessionId });
        if (method === 'Page.getFrameTree') {
            return { frameTree: { frame: { id: 'root', loaderId: 'loader' } } };
        }
        if (method === 'Page.addScriptToEvaluateOnNewDocument') {
            return { identifier: `script-${session.sessionId}` };
        }
        return {};
    };
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url) => ({
        ok: true,
        async json() {
            return String(url).endsWith('/json/version') ? { webSocketDebuggerUrl: endpoint } : pages;
        },
    });
    return {
        session,
        client,
        calls,
        restore: () => {
            globalThis.fetch = originalFetch;
        },
    };
}

test('CH-02 reconnect retries incomplete initialization before reporting success', async () => {
    const f = syntheticConnection();
    const send = f.session.send;
    let fail = true;
    f.session.send = async (method, ...args) => {
        if (method === 'DOM.enable' && fail) {
            fail = false;
            throw new TimeoutError('synthetic initialization timeout');
        }
        return send(method, ...args);
    };
    try {
        await assert.rejects(f.session.connect({ port: 1, stealth: 'off' }), TimeoutError);
        assert.equal(f.session.incompleteSessions.has('first-session'), true);
        assert.equal((await f.session.connect({ port: 1, stealth: 'off' })).targetId, 'first');
        assert.equal(f.session.incompleteSessions.has('first-session'), false);
        assert.equal(f.calls.filter((call) => call.method === 'Page.enable').length, 2);
        assert.equal(f.calls.filter((call) => call.method === 'Target.attachToTarget').length, 1);
        await f.session.connect({ port: 1, stealth: 'off' });
        assert.equal(f.calls.filter((call) => call.method === 'Page.enable').length, 2);
    } finally {
        f.restore();
    }
});

test('W-04 same-endpoint reconnect refuses a conflicting page-script mode until the old scripts are removed', async () => {
    const f = syntheticConnection();
    try {
        await f.session.connect({ port: 1, stealth: 'safe' });
        await f.session.selectPage('second');
        const previous = f.calls.slice();
        await assert.rejects(f.session.connect({ port: 1, stealth: 'aggressive' }), /仍保留旧页面脚本/);
        assert.equal(f.session.stealthMode, 'safe');
        assert.equal(f.session.currentTargetId, 'second');
        assert.deepEqual(f.calls, previous);
        assert.deepEqual(
            [...f.session.ownedScripts.values()].flat().map((script) => script.mode),
            ['safe', 'safe']
        );
        await f.session.connect({ port: 1, stealth: 'off' });
        assert.equal(f.session.ownedScripts.size, 0);
        assert.equal(f.session.incompleteSessions.size, 0);
        await f.session.connect({ port: 1, stealth: 'aggressive' });
        await f.session.selectPage('first');
        assert.deepEqual(
            [...f.session.ownedScripts.values()].flat().map((script) => script.mode),
            ['aggressive', 'aggressive']
        );
        assert.equal(f.calls.filter(({ method }) => method === 'Target.attachToTarget').length, 2);
    } finally {
        f.restore();
    }
});

test('CH-09 disabling removes each owned registration and retains failures for retry', async () => {
    const f = syntheticConnection();
    const send = f.client.send;
    let failRemoval = true;
    f.client.send = async (method, params, sid) => {
        if (method === 'Page.removeScriptToEvaluateOnNewDocument' && sid === 'second-session' && failRemoval) {
            failRemoval = false;
            throw new Error('synthetic removal failure');
        }
        return send(method, params, sid);
    };
    try {
        await f.session.connect({ port: 1, stealth: 'safe' });
        await f.session.selectPage('second');
        assert.equal(f.calls.filter((call) => call.method === 'Page.addScriptToEvaluateOnNewDocument').length, 2);
        await assert.rejects(f.session.connect({ port: 1, stealth: 'off' }), /synthetic removal failure/);
        assert.equal(f.session.stealthMode, 'safe');
        assert.deepEqual([...f.session.ownedScripts.keys()], ['second-session']);
        await f.session.connect({ port: 1, stealth: 'off' });
        assert.equal(f.session.ownedScripts.size, 0);
        assert.deepEqual(
            f.calls
                .filter((call) => call.method === 'Page.removeScriptToEvaluateOnNewDocument')
                .map(({ params, sid }) => [sid, params.identifier]),
            [
                ['first-session', 'script-first-session'],
                ['second-session', 'script-second-session'],
            ]
        );
        await f.session.selectPage('first');
        assert.equal(f.calls.filter((call) => call.method === 'Page.addScriptToEvaluateOnNewDocument').length, 2);
    } finally {
        f.restore();
    }
});

test('CH-09 reports unknown registration outcome rather than claiming disabled mode', async () => {
    const f = syntheticConnection();
    const send = f.session.send;
    f.session.send = async (method, ...args) => {
        if (method === 'Page.addScriptToEvaluateOnNewDocument') {
            throw new CDPError('synthetic timeout', { actionStatus: 'unknown', errorSource: 'budget' });
        }
        return send(method, ...args);
    };
    try {
        await assert.rejects(f.session.connect({ port: 1, stealth: 'safe' }), /synthetic timeout/);
        await assert.rejects(f.session.connect({ port: 1, stealth: 'safe' }), /registration outcome is unknown/);
        await assert.rejects(f.session.connect({ port: 1, stealth: 'aggressive' }), /注册结果未知/);
        await assert.rejects(f.session.connect({ port: 1, stealth: 'off' }), /registration outcome is unknown/);
    } finally {
        f.restore();
    }
});

test('W-04 an unconfirmed script removal does not permit registration or removal replay', async () => {
    const f = syntheticConnection();
    const send = f.client.send;
    let removals = 0;
    f.client.send = async (method, params, sid) => {
        if (method === 'Page.removeScriptToEvaluateOnNewDocument') {
            ++removals;
            throw new CDPError('synthetic removal acknowledgement lost', { actionStatus: 'unknown' });
        }
        return send(method, params, sid);
    };
    try {
        await f.session.connect({ port: 1, stealth: 'safe' });
        await assert.rejects(f.session.connect({ port: 1, stealth: 'off' }), /acknowledgement lost/);
        assert.equal(f.session.stealthMode, 'safe');
        await assert.rejects(f.session.connect({ port: 1, stealth: 'off' }), /registration outcome is unknown/);
        await assert.rejects(f.session.connect({ port: 1, stealth: 'aggressive' }), /注册结果未知/);
        assert.equal(removals, 1);
        assert.equal(f.calls.filter(({ method }) => method === 'Page.addScriptToEvaluateOnNewDocument').length, 1);
    } finally {
        f.restore();
    }
});

test('CH-03 and CH-04 use the persistent default without waiting for a temporary page action', async () => {
    const unified = getUnifiedSession();
    const state = { target: '101', calls: [] };
    const driver = {
        isConnected: () => true,
        getCurrentTargetId: () => state.target,
        listTargets: async () => [{ targetId: '101' }, { targetId: '202' }],
        selectPage: async (target) => {
            state.target = target;
        },
        setCurrentTargetId: (target) => {
            state.target = target;
        },
        browserEvents: async (action, command, target) => {
            state.calls.push([action, command, target]);
            return { target };
        },
        browserFetchCommand: async (method, _params, target) => {
            state.calls.push([method, target]);
            return { target };
        },
    };
    const restore = patch(unified, {
        extensionBridge: driver,
        activeMode: 'extension',
        temporaryDefaultTarget: undefined,
    });
    const started = deferred();
    const release = deferred();
    const pending = unified.withTabId('202', async () => {
        started.resolve();
        await release.promise;
    });
    try {
        await started.promise;
        assert.equal(state.target, '202');
        const read = await Promise.race([
            unified.browserEvents('read', { type: 'network', view: 'paused' }),
            new Promise((_, reject) => setTimeout(() => reject(new Error('read blocked by page action')), 300)),
        ]);
        assert.equal(read.target, '101');
        const logs = await registeredTool(registerLogsTool)({ type: 'network', view: 'paused' });
        assert.equal(JSON.parse(logs.content[0].text).target, '101');
        const disabled = await registeredTool(registerManageTool)({ action: 'cdp', cdpMethod: 'Fetch.disable' });
        assert.equal(JSON.parse(disabled.content[0].text).result.target, '101');
        assert.equal((await unified.browserFetchCommand('Fetch.disable')).target, '101');
        assert.equal((await unified.browserFetchCommand('Fetch.continueRequest', {}, '202')).target, '202');
        assert.equal(
            (await unified.browserEvents('dialog', { op: 'handle', ref: 'be:extension:202:a:b:c:d' })).target,
            '202'
        );
        let configured = false;
        const configuration = unified.browserEvents('route', { op: 'enable' }).then((value) => {
            configured = true;
            return value;
        });
        await new Promise((done) => setImmediate(done));
        assert.equal(configured, false);
        release.resolve();
        await pending;
        assert.equal((await configuration).target, '101');
        assert.equal(state.target, '101');
    } finally {
        release.resolve();
        await pending;
        restore();
    }
});

test('CH-03 fails safely when a temporary page has no persistent default', async () => {
    const unified = getUnifiedSession();
    let target = null;
    const driver = {
        isConnected: () => true,
        getCurrentTargetId: () => target,
        listTargets: async () => [{ targetId: '202' }],
        selectPage: async (value) => {
            target = value;
        },
        setCurrentTargetId: (value) => {
            target = value;
        },
        browserEvents: async () => assert.fail('temporary page must not become the default'),
        browserFetchCommand: async () => assert.fail('temporary page must not become the default'),
    };
    const restore = patch(unified, {
        extensionBridge: driver,
        activeMode: 'extension',
        temporaryDefaultTarget: undefined,
    });
    const started = deferred();
    const release = deferred();
    const pending = unified.withTabId('202', async () => {
        started.resolve();
        await release.promise;
    });
    try {
        await started.promise;
        await assert.rejects(unified.browserEvents('read', { type: 'dialog' }), /没有操作目标/);
        await assert.rejects(unified.browserFetchCommand('Fetch.disable'), /没有操作目标/);
    } finally {
        release.resolve();
        await pending;
        restore();
    }
});

function eventFixture(t, hold = () => false) {
    const session = getSession();
    const unified = getUnifiedSession();
    const cdp = new CDPClient(() => unified.tabLockContext.getStore());
    const calls = [];
    const receive = (message) => cdp.handleMessage(Buffer.from(JSON.stringify(message)));
    const reply = (command, result = {}) => receive({ id: command.id, result });
    cdp.ws = {
        readyState: 1,
        send(message) {
            const command = JSON.parse(message);
            calls.push(command);
            if (!hold(command.method)) {
                globalThis.queueMicrotask(() => reply(command));
            }
        },
    };
    const targetId = 'owned';
    const sessionId = 'owned-session';
    const url = 'https://example.invalid/owned';
    const restoreSession = patch(session, {
        cdp,
        sessionId,
        currentTargetId: targetId,
        listTargets: async () => [{ targetId }],
        targetSessions: new Map([[targetId, sessionId]]),
        incompleteSessions: new Set(),
        eventControllers: new Map(),
        listenersInstalled: false,
        networkRequests: [],
        requestMap: new Map(),
    });
    const restoreUnified = patch(unified, {
        extensionBridge: null,
        activeMode: 'cdp',
        cdpExplicitlySelected: true,
        getPageSnapshot: async () => ({ targetId, url, revision: 'r1' }),
        listTargets: async () => [{ targetId }],
        pageMetadata: new Map(),
    });
    session.setupEventListeners();
    session.ensureEventController(targetId, sessionId);
    t.after(() => {
        cdp.rejectAllPending('Synthetic fixture closed');
        for (const controller of session.eventControllers.values()) {
            for (const pause of controller.pauses.values()) {
                clearTimeout(pause.timer);
            }
        }
        restoreUnified();
        restoreSession();
    });
    const emit = (method, params) => receive({ method, params, sessionId });
    return {
        calls,
        reply,
        session,
        unified,
        waitTurn: () => new Promise((resolve) => setImmediate(resolve)),
        pause: () =>
            emit('Fetch.requestPaused', { requestId: 'pause', resourceType: 'XHR', request: { url, method: 'GET' } }),
        request: ({ id = 'observed', requestUrl = url, finished = true } = {}) => {
            emit('Network.requestWillBeSent', {
                requestId: id,
                request: { url: requestUrl, method: 'GET' },
                type: 'XHR',
                timestamp: 1,
                wallTime: 1,
            });
            if (finished) {
                emit('Network.loadingFinished', { requestId: id, timestamp: 2 });
            }
        },
        finishRequest: (id) => emit('Network.loadingFinished', { requestId: id, timestamp: 2 }),
        logs: registeredTool(registerLogsTool),
        manage: registeredTool(registerManageTool),
    };
}

test('W-01 queued Fetch.disable checks cancellation and deadline before cleanup and settles admitted cleanup once', async (t) => {
    for (const phase of ['cancelled', 'expired', 'dispatched']) {
        await t.test(phase, { timeout: 5000 }, async (st) => {
            const f = eventFixture(st, (method) => ['Fetch.enable', 'Fetch.failRequest'].includes(method));
            const stop = new AbortController();
            const enable = f.unified.browserFetchCommand('Fetch.enable', { patterns: [{ urlPattern: '*' }] });
            void enable.catch(() => {});
            await f.waitTurn();
            const enableCommand = f.calls.find(({ method }) => method === 'Fetch.enable');
            assert.ok(enableCommand);
            f.pause();
            const disable = f.manage({ action: 'cdp', cdpMethod: 'Fetch.disable' }, { signal: stop.signal });
            await f.waitTurn();
            assert.deepEqual(
                f.calls.map(({ method }) => method),
                ['Fetch.enable']
            );
            if (phase === 'cancelled') {
                stop.abort(new Error('Queued disable cancelled'));
            } else if (phase === 'expired') {
                const afterDeadline = Date.now() + 120_000;
                st.mock.method(Date, 'now', () => afterDeadline);
            }
            f.reply(enableCommand);
            await enable;
            if (phase === 'dispatched') {
                await f.waitTurn();
                const cleanup = f.calls.find(({ method }) => method === 'Fetch.failRequest');
                assert.ok(cleanup);
                stop.abort(new Error('Disable cancelled after cleanup dispatch'));
                f.reply(cleanup);
            }
            const response = await disable;
            if (phase === 'dispatched') {
                assert.notEqual(response.isError, true, response.content[0].text);
                assert.deepEqual(
                    f.calls.map(({ method }) => method),
                    ['Fetch.enable', 'Fetch.failRequest', 'Fetch.disable']
                );
            } else {
                assert.equal(response.isError, true, response.content[0].text);
                const error = JSON.parse(response.content[0].text).error;
                assert.match(error.message, phase === 'cancelled' ? /Queued disable cancelled/ : /deadline exceeded/);
                assert.deepEqual(
                    f.calls.map(({ method }) => method),
                    ['Fetch.enable']
                );
                st.mock.restoreAll();
                const paused = await f.logs({ type: 'network', view: 'paused' });
                assert.equal(JSON.parse(paused.content[0].text).logs[0].state, 'pending');
            }
        });
    }
});

test('B-04 cancelling a public response body read preserves the observed request and unrelated pause', async (t) => {
    const f = eventFixture(t, (method) => method === 'Network.getResponseBody');
    await f.unified.browserFetchCommand('Fetch.enable', { patterns: [{ urlPattern: '*' }] });
    f.pause();
    f.request();
    const summary = await f.logs({ type: 'network', view: 'summary' });
    const [{ ref }] = JSON.parse(summary.content[0].text).logs;
    const stop = new AbortController();
    const pending = f.logs({ type: 'network', view: 'responseBody', ref, clear: true }, { signal: stop.signal });
    await f.waitTurn();
    const bodyRead = f.calls.find(({ method }) => method === 'Network.getResponseBody');
    assert.ok(bodyRead);
    stop.abort(new Error('Body read cancelled'));
    const response = await pending;
    assert.equal(response.isError, true);
    assert.match(JSON.parse(response.content[0].text).error.message, /cancelled/i);
    f.reply(bodyRead, { body: 'late response' });
    assert.deepEqual(
        f.calls.map(({ method }) => method),
        ['Fetch.enable', 'Network.getResponseBody']
    );
    const readback = await f.logs({ type: 'network', view: 'summary', ref });
    assert.equal(JSON.parse(readback.content[0].text).logs[0].ref, ref);
    const paused = await f.logs({ type: 'network', view: 'paused' });
    assert.equal(JSON.parse(paused.content[0].text).logs[0].state, 'pending');
    const continued = await f.manage({
        action: 'cdp',
        cdpMethod: 'Fetch.continueRequest',
        cdpParams: { requestId: 'pause' },
    });
    assert.notEqual(continued.isError, true, continued.content[0].text);
    assert.equal(f.calls.filter(({ method }) => method === 'Fetch.continueRequest').length, 1);
});

test('default and explicit CDP logs reject an incomplete session without clearing captured entries', async (t) => {
    const f = eventFixture(t);
    f.session.incompleteSessions.add(f.session.sessionId);
    f.request();
    for (const args of [
        { type: 'network' },
        { type: 'network', targetId: 'owned' },
        { type: 'network', targetId: 'owned', view: 'summary' },
        { type: 'console' },
    ]) {
        const response = await f.logs({ clear: true, ...args });
        assert.equal(response.isError, true, response.content[0].text);
        assert.match(JSON.parse(response.content[0].text).error.message, /尚未完成初始化/);
    }
    assert.deepEqual(f.calls, []);
    f.session.incompleteSessions.clear();
    const response = await f.logs({ type: 'network' });
    const body = JSON.parse(response.content[0].text);
    assert.equal(body.requests.length, 1);
    assert.equal(body.eventReferences.length, 1);
});

test('CDP public URL-filtered clear preserves other network entries and later completions', async (t) => {
    const f = eventFixture(t);
    const matching = 'https://example.invalid/selected';
    const other = 'https://example.invalid/retain';
    for (const [id, requestUrl] of [
        ['1', matching],
        ['2', other],
        ['3', matching],
        ['4', other],
    ]) {
        f.request({ id, requestUrl });
    }
    f.request({ id: 'pending', requestUrl: matching, finished: false });
    const read = async (options = {}) => {
        const response = await f.logs({ type: 'network', ...options });
        assert.notEqual(response.isError, true, response.content[0].text);
        return JSON.parse(response.content[0].text);
    };
    const initial = (await read()).requests;
    const retained = initial.filter(({ url }) => url === other);
    const selected = initial.filter(({ url }) => url === matching);
    assert.equal(retained.length, 2);
    assert.equal(selected.length, 2);
    const result = await read({ urlPattern: '*SeL?cted*', clear: true, limit: 1 });
    assert.deepEqual(result.requests, selected.slice(-1));
    assert.equal(result.totalBuffered, 2);
    assert.deepEqual((await read()).requests, retained);
    f.finishRequest('pending');
    const [late] = (await read({ urlPattern: 'selected' })).requests;
    assert.equal(late.url, matching);
    assert.deepEqual((await read()).requests, [...retained, late]);
    assert.deepEqual((await read({ clear: true })).requests, [...retained, late]);
    assert.deepEqual((await read()).requests, []);
});

async function frameInputScenario({
    ownerChanged = false,
    includeScript = false,
    disconnect = false,
    lostSession = false,
    scriptPhase,
} = {}) {
    const unified = getUnifiedSession();
    const session = getSession();
    const parent = { id: 1, frameId: 'root', isDefault: true };
    const oldContext = { id: 2, frameId: 'child', isDefault: true };
    const nextContext = { id: 3, frameId: 'child', isDefault: true };
    const oldSession = lostSession ? 'oopif-old' : 'sid';
    const newSession = lostSession ? 'oopif-new' : 'sid';
    const owner = {
        parentSessionId: 'sid',
        parentContext: parent,
        backendNodeId: 7,
        frameId: 'child',
        sessionId: oldSession,
        context: oldContext,
    };
    const frame = { targetId: '101', frameId: 'child', contextId: 2, sessionId: oldSession, owners: [owner] };
    const staleContext = () =>
        new CDPError(
            `Runtime.evaluate: ${lostSession ? 'Session with given id not found.' : 'Execution context was destroyed.'}`,
            { method: 'Runtime.evaluate', errorSource: 'context', nativeCode: lostSession ? -32001 : -32000 }
        );
    let actions = 0;
    let reads = 0;
    let scripts = 0;
    const native = {
        isConnected: true,
        async send(method) {
            if (method === 'DOM.resolveNode') {
                return { object: { objectId: 'owner' } };
            }
            if (method === 'Runtime.callFunctionOn') {
                return { result: { value: true } };
            }
            if (method === 'DOM.describeNode') {
                if (disconnect) {
                    native.isConnected = false;
                }
                return { node: { frameId: ownerChanged ? 'replacement' : 'child', backendNodeId: 7 } };
            }
            return {};
        },
    };
    const restoreSession = patch(session, {
        cdp: native,
        currentTargetId: '101',
        sessionId: 'sid',
        selectedFrame: 0,
        frameScopes: new Map([[1, frame]]),
        frameSessions: new Map(lostSession ? [['child', oldSession]] : []),
        contexts: lostSession
            ? new Map([
                  ['sid', [parent]],
                  [oldSession, [oldContext]],
              ])
            : new Map([['sid', [parent, oldContext]]]),
        resolveFrame: async () => ({ frameId: 1, offset: null }),
        evaluate: async (script) => {
            if (script === CHALLENGE_INSPECT_SCRIPT) {
                return { title: 'Page', inspected: true };
            }
            if (script === 'document.hidden') {
                return false;
            }
            if (script.includes('async (source)')) {
                ++scripts;
                if (scriptPhase === 'unknown') {
                    throw staleContext();
                }
                return { matched: scriptPhase !== 'next-poll' };
            }
            ++reads;
            if (frame.contextId === 2 && (!scriptPhase || scripts > 0)) {
                throw staleContext();
            }
            return 1;
        },
    });
    const restoreUnified = patch(unified, {
        extensionBridge: null,
        activeMode: 'cdp',
        cdpExplicitlySelected: true,
        getMode: () => 'cdp',
        getDriver: async () => session,
        isExtensionConnected: () => false,
        assertCdpFallbackAllowed: () => {},
        getChallengeState: async () => null,
        hasBrowserEventObservation: () => false,
        getPageSnapshot: async (targetId) => ({
            targetId: targetId ?? '101',
            url: 'https://example.invalid/',
            revision: 'r1',
        }),
        listTopology: async () => ({ activeTargetId: '101' }),
        getLiveState: async () => ({ url: 'https://example.invalid/', title: 'Page' }),
        inspectChallenge: async () => ({ title: 'Page', inspected: true }),
        keyDown: async () => {
            ++actions;
            if (lostSession) {
                session.contexts.delete(oldSession);
                session.contexts.set(newSession, [nextContext]);
                session.frameSessions.set('child', newSession);
            } else {
                session.contexts.set('sid', [parent, nextContext]);
            }
        },
        pageMetadata: new Map(),
        pressedKeys: new Set(),
        modifiers: 0,
    });
    try {
        const response = await registeredTool(registerInputTool)({
            frame: '#frame',
            events: [{ type: 'keydown', key: 'a' }],
            postCondition: {
                selector: '#done',
                ...(includeScript ? { script: 'true' } : {}),
                timeout: 250,
                interval: 50,
            },
        });
        return {
            body: JSON.parse(response.content[0].text),
            actions,
            reads,
            scripts,
            contextId: frame.contextId,
            sessionId: frame.sessionId,
        };
    } finally {
        restoreUnified();
        restoreSession();
    }
}

test('CH-06 postcondition recovers a built-in read under the original owner without replaying input', async () => {
    for (const options of [{}, { includeScript: true }, { includeScript: true, lostSession: true }]) {
        const result = await frameInputScenario(options);
        assert.equal(result.actions, 1, JSON.stringify(result.body));
        assert.equal(result.body.actionStatus, 'completed');
        assert.equal(result.body.verificationStatus, 'matched');
        assert.equal(result.contextId, 3);
        assert.equal(result.sessionId, options.lostSession ? 'oopif-new' : 'sid');
        assert.equal(result.reads, 2);
        assert.equal(result.scripts, options.includeScript ? 1 : 0);
    }
});

test('CH-06 rejects replacement owners and keeps a dispatched script bound to its original context', async () => {
    for (const options of [
        { ownerChanged: true, includeScript: true },
        { disconnect: true },
        { includeScript: true, scriptPhase: 'unknown' },
        { includeScript: true, scriptPhase: 'next-poll' },
    ]) {
        const result = await frameInputScenario(options);
        assert.equal(result.actions, 1);
        assert.equal(result.body.actionStatus, 'completed');
        assert.equal(result.body.verificationStatus, 'unavailable');
        assert.equal(result.contextId, 2);
        assert.equal(result.scripts, options.scriptPhase ? 1 : 0);
    }
});

test('CH-07 CDP owner clipping respects parent overflow and detects owner replacement', async () => {
    const session = getSession();
    const parentContext = { id: 1, frameId: 'root', isDefault: true };
    const childContext = { id: 2, frameId: 'child', isDefault: true };
    const owner = {
        parentSessionId: 'sid',
        parentContext,
        backendNodeId: 7,
        frameId: 'child',
        sessionId: 'sid',
        context: childContext,
    };
    const frame = { targetId: '101', frameId: 'child', contextId: 2, sessionId: 'sid', owners: [owner] };
    const viewport = {
        transform: 'none',
        perspective: 'none',
        filter: 'none',
        contain: 'none',
        position: 'static',
        overflowX: 'visible',
        overflowY: 'visible',
        rotate: 'none',
        scale: 'none',
        zoom: '1',
    };
    let renderScale = 1;
    const container = {
        clientLeft: 0,
        clientTop: 0,
        clientWidth: 60,
        clientHeight: 60,
        offsetWidth: 60,
        offsetHeight: 60,
        parentElement: null,
        getRootNode: () => ({}),
        getBoundingClientRect: () => ({ left: 30, top: 10, width: 60 * renderScale, height: 60 * renderScale }),
        style: { ...viewport, overflowX: 'hidden', overflowY: 'hidden' },
    };
    const document = {};
    const element = {
        isConnected: true,
        ownerDocument: document,
        parentElement: container,
        clientLeft: 0,
        clientTop: 0,
        clientWidth: 100,
        clientHeight: 100,
        offsetWidth: 100,
        offsetHeight: 100,
        getRootNode: () => ({}),
        getBoundingClientRect: () => ({ left: 0, top: 0, width: 100 * renderScale, height: 100 * renderScale }),
        style: { ...viewport },
    };
    let frameId = 'child';
    const cdp = {
        isConnected: true,
        async send(method, params) {
            if (method === 'DOM.resolveNode') {
                return { object: { objectId: 'owner' } };
            }
            if (method === 'DOM.describeNode') {
                return { node: { frameId, backendNodeId: 7 } };
            }
            if (method === 'Runtime.callFunctionOn') {
                const result = runInNewContext(`(${params.functionDeclaration}).call(element)`, {
                    element,
                    document,
                    innerWidth: 500,
                    innerHeight: 500,
                    getComputedStyle: (node) => node.style,
                    DOMMatrix: class {
                        is2D = true;
                        a = 1;
                        b = 0;
                        c = 0;
                        d = 1;
                    },
                });
                return { result: { value: result } };
            }
            return {};
        },
    };
    const restore = patch(session, {
        cdp,
        sessionId: 'sid',
        currentTargetId: '101',
        selectedFrame: 1,
        frameScopes: new Map([[1, frame]]),
        contexts: new Map([['sid', [parentContext, childContext]]]),
        frameSessions: new Map(),
    });
    try {
        assert.deepEqual(await session.getFrameVisibleClip(1000), { x: 30, y: 10, width: 60, height: 60 });
        element.style.position = 'fixed';
        container.style.willChange = 'opacity';
        assert.deepEqual(await session.getFrameVisibleClip(1000), { x: 0, y: 0, width: 100, height: 100 });
        container.style.willChange = 'opacity, transform';
        assert.deepEqual(await session.getFrameVisibleClip(1000), { x: 30, y: 10, width: 60, height: 60 });
        element.style.position = 'static';
        container.style.willChange = 'auto';
        renderScale = 2;
        container.style.zoom = '2';
        container.style.overflowX = 'visible';
        container.style.overflowY = 'visible';
        assert.deepEqual(await session.getFrameVisibleClip(1000), { x: 0, y: 0, width: 200, height: 200 });
        container.style.overflowX = 'hidden';
        container.style.overflowY = 'hidden';
        assert.deepEqual(await session.getFrameVisibleClip(1000), { x: 30, y: 10, width: 120, height: 120 });
        container.style.borderTopLeftRadius = '12px';
        await assert.rejects(session.getFrameVisibleClip(1000), (error) => error.code === 'FRAME_GEOMETRY_UNAVAILABLE');
        container.style.borderTopLeftRadius = '0px';
        renderScale = 1;
        container.style.zoom = '1';
        element.style.rotate = '8deg';
        container.style.overflowX = 'visible';
        container.style.overflowY = 'visible';
        assert.deepEqual(await session.getFrameVisibleClip(1000), { x: 0, y: 0, width: 100, height: 100 });
        container.style.overflowX = 'hidden';
        container.style.overflowY = 'hidden';
        element.getBoundingClientRect = () => ({ left: 40, top: 20, width: 40, height: 40 });
        assert.deepEqual(await session.getFrameVisibleClip(1000), { x: 40, y: 20, width: 40, height: 40 });
        element.getBoundingClientRect = () => ({ left: 0, top: 0, width: 100, height: 100 });
        await assert.rejects(session.getFrameVisibleClip(1000), (error) => error.code === 'FRAME_GEOMETRY_UNAVAILABLE');
        element.style.rotate = 'none';
        container.clientWidth = 0;
        assert.equal((await session.getFrameVisibleClip(1000)).width, 0);
        frameId = 'replacement';
        await assert.rejects(session.getFrameVisibleClip(1000), (error) => error.code === 'FRAME_GEOMETRY_UNAVAILABLE');
    } finally {
        restore();
    }
});

test('CH-07 Extension forwards bound identity and rejects unsupported or invalid geometry', async () => {
    const bridge = new ExtensionBridge();
    bridge.setCurrentTargetId('101');
    bridge.setCurrentFrameId(7, 'doc-7');
    const frameContext = {
        documentId: 'doc-7',
        rootDocumentId: 'doc-root',
        path: [{ extensionFrameId: 7, documentId: 'doc-7' }],
    };
    let sent;
    const visibleClip = { x: 3, y: 4, width: 5, height: 6 };
    const offset = { x: -10, y: -12 };
    bridge.httpServer.sendCommand = async (action, params) => {
        sent = { action, params };
        return { visibleClip, offset };
    };
    assert.deepEqual(await bridge.getFrameScreenshotGeometry(frameContext, 1000), { visibleClip, offset });
    assert.equal(sent.action, 'frame_visible_clip');
    assert.equal(sent.params.frameId, 7);
    assert.equal(sent.params.documentId, 'doc-7');
    assert.equal(sent.params.frameContext, frameContext);
    assert.ok(sent.params.deadline > Date.now());
    bridge.httpServer.sendCommand = async () => ({ visibleClip });
    await assert.rejects(bridge.getFrameScreenshotGeometry(frameContext, 1000), (error) => {
        assert.equal(error.code, 'DRIVER_CAPABILITY_ERROR');
        assert.match(error.message, /frame 偏移/);
        return true;
    });
    bridge.httpServer.sendCommand = async () => {
        throw new Error('Unknown action: frame_visible_clip');
    };
    await assert.rejects(
        bridge.getFrameScreenshotGeometry(frameContext, 1000),
        (error) => error.code === 'FRAME_GEOMETRY_UNAVAILABLE'
    );
    for (const invalid of [
        { visibleClip: { ...visibleClip, width: -1 }, offset },
        { visibleClip, offset: { ...offset, y: 'invalid' } },
    ]) {
        bridge.httpServer.sendCommand = async () => invalid;
        await assert.rejects(
            bridge.getFrameScreenshotGeometry(frameContext, 1000),
            (error) => error.code === 'FRAME_GEOMETRY_UNAVAILABLE'
        );
    }
});
