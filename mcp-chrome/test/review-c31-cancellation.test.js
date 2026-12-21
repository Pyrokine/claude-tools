import assert from 'node:assert/strict';
import test from 'node:test';
import childProcess from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { access, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

// Install before module initialization so the real OS path uses a controlled execFile.
let execScenario;
const nativeExecFile = childProcess.execFile;
/** @param {Parameters<typeof nativeExecFile>} args */
function controlledExecFile(...args) {
    return Reflect.apply(nativeExecFile, undefined, args);
}
controlledExecFile[promisify.custom] = (file, args, options) => {
    assert.ok(execScenario, `Unexpected system command: ${file}`);
    return execScenario(file, args, options);
};
childProcess.execFile = controlledExecFile;
syncBuiltinESMExports();
const { getUnifiedSession } = await import('../dist/core/unified-session.js');
const { getSession } = await import('../dist/core/session.js');
const { osLeftClick, resolveTurnstileOsClickPoint } = await import('../dist/core/os-mouse.js');
const { CDPClient } = await import('../dist/cdp/client.js');
const { TimeoutError } = await import('../dist/core/errors.js');
const { BrowserLauncher } = await import('../dist/cdp/launcher.js');
const { registerBrowseTool } = await import('../dist/tools/browse.js');
const { ExtensionBridge } = await import('../dist/extension/bridge.js');
childProcess.execFile = nativeExecFile;
syncBuiltinESMExports();

function patch(object, values) {
    const originals = new Map(Object.keys(values).map((key) => [key, Object.getOwnPropertyDescriptor(object, key)]));
    Object.assign(object, values);
    return () => {
        for (const [key, value] of originals) {
            if (value) {
                Object.defineProperty(object, key, value);
            } else {
                Reflect.deleteProperty(object, key);
            }
        }
    };
}
function deferred() {
    let resolve;
    const promise = new Promise((done) => {
        resolve = done;
    });
    return { promise, resolve };
}
function browse() {
    let schema;
    let callback;
    registerBrowseTool({
        registerTool(_name, options, handler) {
            schema = options.inputSchema;
            callback = handler;
        },
    });
    return async (args, signal) => {
        const response = await callback(schema.parse(args), { signal });
        return { response, body: JSON.parse(response.content[0].text) };
    };
}
const tick = () => new Promise((resolve) => setImmediate(resolve));
const viewport = {
    screenX: 0,
    screenY: 0,
    outerWidth: 800,
    outerHeight: 680,
    innerWidth: 800,
    innerHeight: 600,
    devicePixelRatio: 1,
};
const point = { clickPoint: { x: 12, y: 34 }, clickSource: 'iframe', title: 'Owned page', viewport };
const tab = {
    id: 101,
    targetId: '101',
    type: 'page',
    url: 'https://example.com/owned',
    title: 'Owned page',
    managed: true,
    active: true,
    revision: 'r1',
};
const targets = [{ id: '101', type: 'page', url: tab.url, title: tab.title }];
const endpoint = 'ws://127.0.0.1:9333/devtools/browser/c31';
const json = (value) =>
    new globalThis.Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });

async function extensionFixture(run, pointerRead = () => ({ x: 0, y: 80 })) {
    const unified = getUnifiedSession();
    const bridge = new ExtensionBridge({ requestContext: () => unified.tabLockContext.getStore() });
    bridge.setCurrentTargetId('101');
    bridge.updateState(tab);
    bridge.httpServer.clientSocket = { readyState: 1 };
    bridge.httpServer.helloReceived = true;
    const requests = [];
    const topology = {
        windows: [{ id: 1, focused: true, activeTabId: 101, tabs: [tab] }],
        groups: [],
        activeTargetId: '101',
        windowCount: 1,
    };
    bridge.httpServer.sendMessage = (_socket, message) => {
        requests.push(message);
        if (message.type === 'cancel') {
            return;
        }
        globalThis.queueMicrotask(() => {
            const data = {
                page_snapshot: { targetId: '101', url: tab.url, revision: 'r1' },
                tabs_list: [tab],
                tabs_topology: topology,
                tabs_get: tab,
                reload: tab,
                debugger_detach: {},
                viewport_metrics:
                    message.params.pointerProbe?.operation === 'start'
                        ? { documentId: 'owned-pointer-document' }
                        : message.params.pointerProbe?.operation === 'stop'
                          ? { stopped: true }
                          : message.params.pointerProbe?.operation === 'read'
                            ? pointerRead(message)
                            : { x: 0, y: 80 },
            }[message.action];
            assert.notEqual(data, undefined, `Unexpected Extension action: ${message.action}`);
            bridge.httpServer.handleMessage(JSON.stringify({ id: message.id, success: true, data }));
        });
    };
    const restore = patch(unified, {
        extensionBridge: bridge,
        activeMode: 'extension',
        cdpExplicitlySelected: false,
        pageMetadata: new Map(),
        hasBrowserEventObservation: () => false,
        getChallengeState: async () => null,
        inspectChallenge: async () => ({
            ...point,
            turnstilePresent: true,
            inspected: true,
            selectorHits: [],
            deniedHits: [],
        }),
        readViewportMetrics: async () => viewport,
    });
    try {
        return await run({ unified, bridge, requests });
    } finally {
        for (const handler of bridge.httpServer.messageHandlers.values()) {
            handler.cleanup();
            handler.reject(new Error('fixture cleanup'));
        }
        bridge.httpServer.messageHandlers.clear();
        execScenario = undefined;
        restore();
    }
}

test(
    'C31-02A public refresh cancels getactivewindow, releases the lock, and never dispatches late native input',
    { skip: process.platform !== 'linux' ? 'X11 command fixture' : false },
    async () => {
        await extensionFixture(async ({ unified, requests }) => {
            const entered = deferred();
            const held = deferred();
            const native = [];
            execScenario = async (file, args, options) => {
                native.push([file, ...args]);
                assert.ok(options.signal);
                assert.deepEqual(args, ['getactivewindow']);
                entered.resolve();
                return held.promise;
            };
            const abort = new AbortController();
            const operation = browse()({ action: 'refresh', timeout: 4000 }, abort.signal);
            await entered.promise;
            abort.abort(new Error('cancelled during native read'));
            const { response, body } = await operation;
            assert.equal(response.isError, true);
            assert.equal(body.error.context.actionStatus, 'completed');
            assert.equal(body.error.context.actionExecuted, true);
            assert.equal(body.error.context.verificationStatus, 'cancelled');
            assert.equal(body.error.context.verificationActionExecuted, 'unknown');
            let lockReleased = false;
            await unified.withTabLock(async () => {
                lockReleased = true;
            });
            assert.equal(lockReleased, true);
            held.resolve({ stdout: '42', stderr: '' });
            await tick();
            await tick();
            assert.deepEqual(native, [['xdotool', 'getactivewindow']]);
            assert.equal(
                requests.filter(
                    ({ action, params }) => action === 'viewport_metrics' && params.pointerProbe?.operation === 'stop'
                ).length,
                1
            );
            assert.equal(requests.filter(({ action }) => action === 'reload').length, 1);
            assert.equal(
                requests.some(({ action }) => /focus|activate/.test(action ?? '')),
                false
            );
        });
    }
);

test(
    'native calibration revalidates page, controls and active window before its single press',
    { skip: process.platform !== 'linux' ? 'X11 command fixture' : false },
    async (t) => {
        for (const change of ['none', 'point', 'title', 'stage', 'focus', 'active', 'permission']) {
            await t.test(change, async () => {
                await extensionFixture(async ({ unified, bridge, requests }) => {
                    let calibrated = false;
                    let pointer = { x: 12, y: 114 };
                    const commands = [];
                    const getViewportMetrics = bridge.getViewportMetrics.bind(bridge);
                    const restoreBridge = patch(bridge, {
                        async getViewportMetrics(frame, probe, timeout) {
                            const result = await getViewportMetrics(frame, probe, timeout);
                            if (probe?.operation === 'read') {
                                calibrated = true;
                            }
                            return result;
                        },
                    });
                    const restoreUnified = patch(unified, {
                        currentFrameOffset: null,
                        async listTopology() {
                            return {
                                windows: [
                                    {
                                        id: 1,
                                        focused: !(calibrated && change === 'focus'),
                                        tabs: [
                                            {
                                                ...tab,
                                                active: !(calibrated && change === 'active'),
                                                managed: !(calibrated && change === 'permission'),
                                            },
                                        ],
                                    },
                                ],
                            };
                        },
                    });
                    const snapshot = { ...point, url: tab.url, clickTargetKind: 'widget' };
                    execScenario = async (_file, args) => {
                        commands.push([...args]);
                        if (args[0] === 'getactivewindow') {
                            return { stdout: '42', stderr: '' };
                        }
                        if (args[0] === 'getwindowname') {
                            return {
                                stdout:
                                    calibrated && change === 'title'
                                        ? 'Other page - Google Chrome'
                                        : 'Owned page - Google Chrome',
                                stderr: '',
                            };
                        }
                        if (args[0] === 'getwindowgeometry') {
                            return { stdout: 'X=0\nY=0\nWIDTH=800\nHEIGHT=680\n', stderr: '' };
                        }
                        if (args[0] === '-id') {
                            return { stdout: '_GTK_FRAME_EXTENTS:  not found.\n', stderr: '' };
                        }
                        if (args[0] === 'mousemove') {
                            pointer = { x: Number(args.at(-2)), y: Number(args.at(-1)) };
                        }
                        if (args[0] === 'mousemove_relative') {
                            pointer.x += Number(args[2]);
                        }
                        return { stdout: `X=${pointer.x}\nY=${pointer.y}\n`, stderr: '' };
                    };
                    const operation = unified.clickTurnstile(snapshot, 4000, undefined, async () => ({
                        ...snapshot,
                        ...(calibrated && change === 'stage' ? { clickTargetKind: 'verify' } : {}),
                        ...(calibrated && change === 'point' ? { clickPoint: { x: 32, y: 54 } } : {}),
                    }));
                    try {
                        if (change === 'none' || change === 'point') {
                            await operation;
                            assert.equal(commands.filter(([command]) => command === 'mousedown').length, 1);
                            assert.equal(commands.filter(([command]) => command === 'mouseup').length, 1);
                            assert.deepEqual(pointer, change === 'point' ? { x: 32, y: 134 } : { x: 12, y: 114 });
                        } else {
                            await assert.rejects(operation, (error) => error.code === 'TURNSTILE_OS_CLICK_UNAVAILABLE');
                            assert.equal(commands.filter(([command]) => command === 'mousedown').length, 0);
                        }
                        assert.equal(calibrated, true);
                        assert.equal(
                            requests.filter(
                                ({ action, params }) =>
                                    action === 'viewport_metrics' && params.pointerProbe?.operation === 'stop'
                            ).length,
                            1
                        );
                        assert.equal(bridge.httpServer.messageHandlers.size, 0);
                    } finally {
                        await operation.catch(() => {});
                        restoreUnified();
                        restoreBridge();
                    }
                });
            });
        }
    }
);

test(
    'native calibration resamples moving targets within its original deadline before one press',
    { skip: process.platform !== 'linux' ? 'X11 command fixture' : false },
    async (t) => {
        for (const state of ['settled', 'legacy', 'cancelled', 'timeout', 'focus', 'stage', 'unbounded']) {
            await t.test(state, async () => {
                const originalNow = Date.now;
                let now = originalNow();
                if (state === 'timeout') {
                    Date.now = () => now;
                }
                const abort = new AbortController();
                const commands = [];
                let pointer = { x: 12, y: 114 };
                let reads = 0;
                let refreshes = 0;
                try {
                    await extensionFixture(
                        async ({ unified, bridge, requests }) => {
                            const listTopology = unified.listTopology.bind(unified);
                            const restore = patch(unified, {
                                currentFrameOffset: null,
                                async listTopology(timeout) {
                                    const topology = await listTopology(timeout);
                                    return state === 'focus' && reads > 0
                                        ? {
                                              ...topology,
                                              windows: topology.windows.map((window) => ({
                                                  ...window,
                                                  focused: false,
                                              })),
                                          }
                                        : topology;
                                },
                            });
                            execScenario = async (_file, args) => {
                                commands.push([...args]);
                                if (args[0] === 'getactivewindow') {
                                    return { stdout: '42', stderr: '' };
                                }
                                if (args[0] === 'getwindowname') {
                                    return { stdout: 'Owned page - Google Chrome', stderr: '' };
                                }
                                if (args[0] === 'getwindowgeometry') {
                                    return { stdout: 'X=0\nY=0\nWIDTH=800\nHEIGHT=680\n', stderr: '' };
                                }
                                if (args[0] === '-id') {
                                    return { stdout: '_GTK_FRAME_EXTENTS:  not found.\n', stderr: '' };
                                }
                                if (args[0] === 'mousemove') {
                                    pointer = { x: Number(args.at(-2)), y: Number(args.at(-1)) };
                                }
                                if (args[0] === 'mousemove_relative') {
                                    pointer.x += Number(args[2]);
                                }
                                return { stdout: `X=${pointer.x}\nY=${pointer.y}\n`, stderr: '' };
                            };
                            const snapshot = { ...point, url: tab.url, clickTargetKind: 'widget' };
                            try {
                                const operation = unified.clickTurnstile(
                                    snapshot,
                                    state === 'unbounded' ? undefined : 4000,
                                    abort.signal,
                                    async () => {
                                        ++refreshes;
                                        if (reads > 0 && state === 'cancelled') {
                                            abort.abort(new Error('owned animation cancelled'));
                                        }
                                        if (reads > 0 && state === 'timeout') {
                                            now += 10_000;
                                        }
                                        return {
                                            ...snapshot,
                                            ...(reads > 0 && state === 'stage' ? { clickTargetKind: 'verify' } : {}),
                                        };
                                    }
                                );
                                if (state === 'settled' || state === 'legacy') {
                                    await operation;
                                    assert.equal(reads, state === 'settled' ? 3 : 1);
                                    assert.deepEqual(pointer, { x: 12, y: state === 'settled' ? 58 : 114 });
                                    assert.equal(commands.filter(([command]) => command === 'mousedown').length, 1);
                                    assert.equal(commands.filter(([command]) => command === 'mouseup').length, 1);
                                } else {
                                    await assert.rejects(operation, (error) =>
                                        state === 'timeout'
                                            ? error.code === 'TIMEOUT'
                                            : state === 'cancelled'
                                              ? /owned animation cancelled/.test(error.message)
                                              : error.code === 'TURNSTILE_OS_CLICK_UNAVAILABLE'
                                    );
                                    assert.equal(reads, 1);
                                    assert.equal(
                                        commands.filter(([command]) => /^(?:mousedown|mouseup)$/.test(command)).length,
                                        0
                                    );
                                }
                                assert.ok(refreshes >= (state === 'legacy' || state === 'unbounded' ? 1 : 2));
                                const probes = requests.filter(
                                    ({ action, params }) =>
                                        action === 'viewport_metrics' && params.pointerProbe?.operation === 'read'
                                );
                                assert.equal(new Set(probes.map(({ params }) => params.pointerProbe.id)).size, 1);
                                if (state !== 'unbounded') {
                                    assert.ok(
                                        probes.every(({ params }) => params.timeout > 0 && params.timeout <= 4000)
                                    );
                                }
                                assert.equal(
                                    requests.filter(
                                        ({ action, params }) =>
                                            action === 'viewport_metrics' && params.pointerProbe?.operation === 'stop'
                                    ).length,
                                    1
                                );
                                assert.equal(bridge.httpServer.messageHandlers.size, 0);
                            } finally {
                                restore();
                            }
                        },
                        () => {
                            ++reads;
                            return state !== 'legacy' && reads === 1
                                ? { documentId: 'owned-pointer-document', stable: false }
                                : { x: 0, y: state === 'legacy' ? 80 : 24 };
                        }
                    );
                } finally {
                    Date.now = originalNow;
                }
            });
        }
    }
);

test('native pointer observer cleanup retains its own budget after the request expires', async (context) => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    context.after(() => Object.defineProperty(process, 'platform', platform));
    Object.defineProperty(process, 'platform', { value: 'linux' });
    await extensionFixture(async ({ unified, requests }) => {
        const scope = { session: unified, deadline: Date.now() + 1000 };
        const failure = new Error('owned coordinate timeout');
        const restore = patch(unified, {
            readViewportMetrics: async () => {
                scope.deadline = Date.now() - 1;
                throw failure;
            },
        });
        try {
            await unified.tabLockContext.run(scope, () =>
                assert.rejects(unified.clickTurnstile(point, 1000), (error) => error === failure)
            );
            const cleanup = requests.filter(
                ({ action, params }) => action === 'viewport_metrics' && params.pointerProbe?.operation === 'stop'
            );
            assert.equal(cleanup.length, 1);
            assert.ok(cleanup[0].params.deadline > Date.now());
            assert.ok(scope.deadline < Date.now());
            assert.equal(failure.pointerCleanupError, undefined);
        } finally {
            restore();
        }
    });
});

test('C31-02A cancelled coordinate read and movement waits have no later native dispatch', async () => {
    for (const stage of ['coordinates', 'movement']) {
        const abort = new AbortController();
        const held = deferred();
        const entered = deferred();
        const calls = [];
        const execFile = async (_file, args) => {
            calls.push([...args]);
            entered.resolve();
            return held.promise;
        };
        const operation =
            stage === 'coordinates'
                ? resolveTurnstileOsClickPoint(point, { platform: 'linux', execFile, signal: abort.signal })
                : osLeftClick(12, 34, {
                      platform: 'linux',
                      path: [
                          { x: 1, y: 2 },
                          { x: 12, y: 34 },
                      ],
                      execFile,
                      signal: abort.signal,
                  });
        const result = assert.rejects(operation);
        await entered.promise;
        abort.abort(new Error(`cancelled ${stage}`));
        await result;
        held.resolve({ stdout: '42', stderr: '' });
        await tick();
        assert.equal(calls.length, 1);
    }
    const abort = new AbortController();
    const calls = [];
    await assert.rejects(
        osLeftClick(12, 34, {
            platform: 'linux',
            path: [
                { x: 1, y: 2 },
                { x: 12, y: 34 },
            ],
            signal: abort.signal,
            execFile: async (_file, args) => {
                calls.push([...args]);
                return { stdout: '', stderr: '' };
            },
            sleep: async () => {
                abort.abort(new Error('cancelled between moves'));
            },
        })
    );
    assert.deepEqual(calls, [['mousemove', '--', '1', '2']]);
});

for (const platform of ['linux', 'darwin', 'win32']) {
    test(`C31-02A ${platform} cancellation after a press dispatches only the necessary release`, async () => {
        const abort = new AbortController();
        const calls = [];
        await assert.rejects(
            osLeftClick(12, 34, {
                platform,
                signal: abort.signal,
                path: [{ x: 12, y: 34 }],
                sleep: async () => {},
                execFile: async (file, args, options) => {
                    calls.push({ file, args: [...args], cancelled: options.signal?.aborted });
                    if (args[0] === 'mousedown' || args[0] === 'dd:.' || /mouse_event\(2,/.test(args.at(-1))) {
                        abort.abort(new Error('cancelled after press'));
                    }
                    return { stdout: '', stderr: '' };
                },
            })
        );
        const release = calls.at(-1);
        assert.equal(release.cancelled, undefined);
        assert.ok(
            release.args[0] === 'mouseup' || release.args[0] === 'du:.' || /mouse_event\(4,/.test(release.args.at(-1))
        );
        assert.equal(calls.length, 3);
    });
}

test('C31-02A normal native path clicks once and focus/permission rejection remains visible', async () => {
    const calls = [];
    await osLeftClick(12, 34, {
        platform: 'linux',
        path: [{ x: 12, y: 34 }],
        sleep: async () => {},
        execFile: async (_file, args) => {
            calls.push([...args]);
            return { stdout: '', stderr: '' };
        },
    });
    assert.deepEqual(calls, [
        ['mousemove', '--', '12', '34'],
        ['click', '--delay', '80', '1'],
    ]);
    await assert.rejects(
        resolveTurnstileOsClickPoint(point, {
            platform: 'linux',
            execFile: async (_file, args) => ({
                stdout: args[0] === 'getactivewindow' ? '42' : 'Other page - Google Chrome',
                stderr: '',
            }),
        }),
        /不是该受控测试页/
    );
    await assert.rejects(
        osLeftClick(12, 34, {
            platform: 'darwin',
            path: [{ x: 12, y: 34 }],
            execFile: async () => {
                throw new Error('Accessibility permission denied');
            },
        }),
        /permission denied/
    );
});

async function launchFixture(run, { realLauncher = false, realConnect = false } = {}) {
    const unified = getUnifiedSession();
    const session = getSession();
    const effects = [];
    const restoreSession = patch(session, {
        launcher: null,
        cdp: null,
        operationLock: Promise.resolve(),
        connectedPort: 0,
        requestContext: () => unified.tabLockContext.getStore(),
        isConnected: () => false,
        resetState() {
            effects.push('reset');
            this.cdp = null;
            this.launcher = null;
        },
        attachToTargetInternal: async () => {
            effects.push('attach');
        },
        newPageInternal: async () => {
            effects.push('newPage');
            return { targetId: '101', ...targets[0] };
        },
    });
    const restoreUnified = patch(unified, {
        extensionBridge: null,
        activeMode: 'none',
        cdpExplicitlySelected: false,
        pageMetadata: new Map(),
        isExtensionModeEnabled: () => true,
        getCurrentTargetId: () => null,
        getPageSnapshot: async () => ({ targetId: '101', url: tab.url, revision: 'r1' }),
        listTargets: async () => [tab],
        listTopology: async () => null,
    });
    const restores = [restoreSession, restoreUnified];
    if (!realLauncher) {
        restores.push(
            patch(BrowserLauncher.prototype, {
                async launch() {
                    effects.push('spawn');
                    this._port = 9333;
                    return endpoint;
                },
                close() {
                    effects.push('kill-owned');
                },
            })
        );
    }
    if (!realConnect) {
        restores.push(
            patch(CDPClient.prototype, {
                async connect() {
                    effects.push('handshake');
                    this.ws = {
                        readyState: 1,
                        close() {
                            effects.push('disconnect');
                        },
                    };
                },
            })
        );
    }
    const urls = [];
    let fetchScenario = async (url) =>
        json(String(url).endsWith('/json/version') ? { webSocketDebuggerUrl: endpoint } : targets);
    restores.push(
        patch(globalThis, {
            fetch: (url, options) => {
                urls.push(String(url));
                return fetchScenario(url, options);
            },
        })
    );
    try {
        return await run({
            unified,
            session,
            effects,
            urls,
            setFetch: (scenario) => {
                fetchScenario = scenario;
            },
        });
    } finally {
        session.cdp?.close();
        session.launcher?.close();
        for (const restore of restores.reverse()) {
            restore();
        }
    }
}

for (const stage of ['first HTTP', 'second HTTP', 'port reuse targets']) {
    test(
        'C31-02B public launch cancellation during ' + `${stage}` + ' never starts a browser after a late response',
        async () => {
            await launchFixture(async ({ effects, urls, setFetch }) => {
                const entered = deferred();
                const held = deferred();
                let index = 0;
                setFetch(async (url, options) => {
                    assert.ok(options.signal);
                    if (++index === (stage === 'first HTTP' ? 1 : 2)) {
                        entered.resolve();
                        return held.promise;
                    }
                    return json({ webSocketDebuggerUrl: endpoint });
                });
                const abort = new AbortController();
                const operation = browse()(
                    {
                        action: 'launch',
                        port: 9333,
                        ...(stage === 'port reuse targets' ? {} : { headless: true }),
                        timeout: 1000,
                    },
                    abort.signal
                );
                await entered.promise;
                abort.abort(new Error(`cancelled ${stage}`));
                const { response } = await operation;
                assert.equal(response.isError, true);
                held.resolve(json(targets));
                await tick();
                await tick();
                assert.equal(effects.includes('spawn'), false);
                assert.equal(effects.includes('newPage'), false);
                assert.equal(effects.includes('attach'), false);
                assert.equal(urls.length, stage === 'first HTTP' ? 1 : 2);
                if (stage !== 'port reuse targets') {
                    assert.deepEqual(effects, []);
                } else {
                    assert.deepEqual(effects, ['reset', 'handshake', 'disconnect']);
                }
            });
        }
    );
}

test('C31-02B cancelled pre-dispatch and queued launch requests perform zero HTTP/profile/spawn work', async () => {
    await launchFixture(async ({ unified, effects, urls }) => {
        const abort = new AbortController();
        abort.abort(new Error('pre-cancelled'));
        assert.equal((await browse()({ action: 'launch' }, abort.signal)).response.isError, true);
        const entered = deferred();
        const release = deferred();
        const blocking = unified.withTabLock(async () => {
            entered.resolve();
            await release.promise;
        });
        await entered.promise;
        const queuedAbort = new AbortController();
        const queued = browse()({ action: 'launch', port: 9333 }, queuedAbort.signal);
        queuedAbort.abort(new Error('queue cancelled'));
        assert.equal((await queued).response.isError, true);
        assert.deepEqual(urls, []);
        assert.deepEqual(effects, []);
        release.resolve();
        await blocking;
    });
});

test('C31-02B port reuse, conflict and normal startup each retain their single execution path', async () => {
    for (const scenario of ['reuse', 'conflict', 'new', 'unavailable']) {
        await launchFixture(async ({ effects, setFetch }) => {
            if (scenario === 'unavailable') {
                setFetch(async (url) => {
                    if (String(url).endsWith('/json/version')) {
                        throw new Error('no endpoint');
                    }
                    return json(targets);
                });
            }
            const { response, body } = await browse()({
                action: 'launch',
                ...(scenario === 'new' ? {} : { port: 9333 }),
                ...(scenario === 'conflict' ? { headless: true } : {}),
                timeout: 1000,
            });
            assert.equal(Boolean(response.isError), scenario === 'conflict');
            assert.equal(
                effects.filter((effect) => effect === 'spawn').length,
                ['new', 'unavailable'].includes(scenario) ? 1 : 0
            );
            if (scenario === 'reuse') {
                assert.equal(body.target.reused, true);
            }
            if (scenario === 'conflict') {
                assert.deepEqual(effects, []);
            } else {
                assert.equal(effects.filter((effect) => effect === 'attach').length, 1);
            }
        });
    }
});

test('C31-02B cancellation immediately before startup prevents launcher dispatch', async () => {
    await launchFixture(async ({ session, effects }) => {
        const abort = new AbortController();
        const restore = patch(session, {
            resetState() {
                abort.abort(new Error('cancelled before spawn'));
            },
        });
        try {
            assert.equal((await browse()({ action: 'launch' }, abort.signal)).response.isError, true);
        } finally {
            restore();
        }
        assert.deepEqual(effects, []);
    });
});

async function markerFixture(run, longTempOnLinux = false) {
    const root = await mkdtemp(join(tmpdir(), 'mcp-chrome-c31-'));
    const executable = join(root, 'marker-browser');
    const marker = join(root, 'started');
    const profile = join(root, 'profile');
    const inheritedTemp = longTempOnLinux && process.platform === 'linux' ? join(root, '路'.repeat(32)) : undefined;
    const writeMarker = async (endpointLine = '', exitCode = undefined) => {
        await writeFile(
            executable,
            '#!' +
                `${process.execPath}` +
                "\nimport('node:fs').then(({appendFileSync}) => " +
                '{ appendFileSync(' +
                `${JSON.stringify(marker)}` +
                ", JSON.stringify({ pid: process.pid, temp: process.env.TMPDIR }) + '\\n'); " +
                (endpointLine
                    ? 'process.stderr.write(' + `${JSON.stringify(`DevTools listening on ${endpointLine}\n`)}` + ');'
                    : '') +
                (exitCode === undefined ? ' setInterval(() => {}, 1000);' : ` process.exit(${exitCode});`) +
                ' });\n'
        );
        await chmod(executable, 0o700);
    };
    let restoreTemp;
    try {
        if (inheritedTemp) {
            await mkdir(inheritedTemp);
            restoreTemp = patch(process.env, { TMPDIR: inheritedTemp });
        }
        return await run({ root, executable, marker, profile, writeMarker, inheritedTemp });
    } finally {
        restoreTemp?.();
        await rm(root, { recursive: true, force: true });
    }
}
const posixOnly = { skip: process.platform === 'win32' ? 'POSIX executable marker fixture' : false };

test('C31-02B launcher rejects pre-cancelled requests before creating a profile or process', posixOnly, async () => {
    await markerFixture(async ({ executable, profile, marker, writeMarker }) => {
        await writeMarker();
        const abort = new AbortController();
        abort.abort(new Error('cancelled before profile'));
        const launcher = new BrowserLauncher();
        await assert.rejects(
            launcher.launch({ executablePath: executable, userDataDir: profile }, abort.signal),
            /cancelled before profile/
        );
        await assert.rejects(readFile(marker), { code: 'ENOENT' });
        await assert.rejects(readFile(profile), { code: 'ENOENT' });
        assert.equal(launcher.process, null);
    });
});

test(
    'C31-02B cancellation after spawn stops the marker process and preserves the inherited TMPDIR',
    posixOnly,
    async () => {
        await markerFixture(async ({ executable, profile, marker, writeMarker, inheritedTemp }) => {
            await writeMarker();
            const abort = new AbortController();
            const launcher = new BrowserLauncher();
            const operation = launcher.launch(
                { executablePath: executable, userDataDir: profile, timeout: 2000 },
                abort.signal
            );
            const rejected = assert.rejects(operation, /cancelled endpoint wait/);
            const child = launcher.process;
            const exited = once(child, 'exit');
            try {
                let started;
                for (let attempt = 0; ; ++attempt) {
                    try {
                        started = await readFile(marker, 'utf8');
                        if (started.endsWith('\n')) {
                            break;
                        }
                    } catch (error) {
                        if (error.code !== 'ENOENT') {
                            throw error;
                        }
                    }
                    assert.ok(attempt <= 100, 'Marker process did not report startup');
                    await delay(5);
                }
                abort.abort(new Error('cancelled endpoint wait'));
                await rejected;
                await exited;
                assert.equal(launcher.process, null);
                assert.equal(child.listenerCount('error'), 0);
                assert.equal(child.stderr.listenerCount('data'), 0);
                assert.equal((await readFile(marker, 'utf8')).trim().split('\n').length, 1);
                if (inheritedTemp) {
                    const { temp } = JSON.parse(started);
                    assert.match(temp, /^\/tmp\/mcp-cdp-/);
                    await assert.rejects(access(temp), { code: 'ENOENT' });
                    assert.equal(process.env.TMPDIR, inheritedTemp);
                    await access(inheritedTemp);
                }
            } finally {
                launcher.close();
            }
        }, true);
    }
);

test(
    'Linux browser startup failure preserves the inherited TMPDIR and profile',
    { skip: process.platform !== 'linux' },
    async () => {
        await markerFixture(async ({ executable, profile, marker, writeMarker, inheritedTemp }) => {
            await writeMarker('', 25);
            const launcher = new BrowserLauncher();
            try {
                await assert.rejects(
                    launcher.launch({ executablePath: executable, userDataDir: profile }),
                    /代码: 25\b/
                );
                const { temp } = JSON.parse(await readFile(marker, 'utf8'));
                assert.match(temp, /^\/tmp\/mcp-cdp-/);
                await assert.rejects(access(temp), { code: 'ENOENT' });
                assert.equal(process.env.TMPDIR, inheritedTemp);
                await access(inheritedTemp);
                await access(profile);
            } finally {
                launcher.close();
            }
        }, true);
    }
);

test(
    'Linux private TMPDIR survives the launcher until Chrome exits',
    { skip: process.platform !== 'linux' },
    async () => {
        await markerFixture(async ({ root, executable, profile, marker, inheritedTemp }) => {
            const release = join(root, 'release');
            await writeFile(
                executable,
                `#!${process.execPath}
const { existsSync, writeFileSync } = require('node:fs');
const release = ${JSON.stringify(release)};
const timer = setTimeout(() => process.exit(2), 8000);
process.on('SIGTERM', () => {
    setInterval(() => {
        if (existsSync(release)) {
            clearTimeout(timer);
            process.exit(0);
        }
    }, 20);
});
writeFileSync(${JSON.stringify(marker)}, process.env.TMPDIR);
process.stderr.write('DevTools listening on ws://127.0.0.1:9222/devtools/browser/fixture\\n');
`,
                { mode: 0o700 }
            );
            const parent = childProcess.spawn(
                process.execPath,
                [
                    '--input-type=module',
                    '-e',
                    `import { BrowserLauncher } from ${JSON.stringify(new URL('../dist/cdp/launcher.js', import.meta.url).href)};
const launcher = new BrowserLauncher();
await launcher.launch({ executablePath: process.argv[1], userDataDir: process.argv[2], timeout: 4000 });
launcher.close();
process.exit(0);`,
                    executable,
                    profile,
                ],
                { stdio: 'ignore' }
            );
            let temp;
            try {
                const [code] = await once(parent, 'exit');
                assert.equal(code, 0);
                temp = await readFile(marker, 'utf8');
                assert.match(temp, /^\/tmp\/mcp-cdp-/);
                await access(temp);
            } finally {
                await writeFile(release, '');
                if (temp) {
                    const deadline = Date.now() + 4000;
                    while (existsSync(temp)) {
                        assert.ok(Date.now() < deadline, `Chrome temp directory was not removed: ${temp}`);
                        await delay(20);
                    }
                }
            }
            await access(inheritedTemp);
            await access(profile);
        }, true);
    }
);

test(
    'C31-02B public launch cancellation during real WebSocket handshake closes the owned marker process',
    posixOnly,
    async () => {
        await markerFixture(async ({ executable, profile, marker, writeMarker }) => {
            const connected = deferred();
            const sockets = new Set();
            const server = createServer((socket) => {
                sockets.add(socket);
                socket.on('close', () => sockets.delete(socket));
                connected.resolve();
            });
            server.listen(0, '127.0.0.1');
            await once(server, 'listening');
            await writeMarker(`ws://127.0.0.1:${server.address().port}/devtools/browser/c31`);
            try {
                await launchFixture(
                    async ({ session, effects }) => {
                        const abort = new AbortController();
                        const operation = browse()(
                            { action: 'launch', executablePath: executable, userDataDir: profile, timeout: 3000 },
                            abort.signal
                        );
                        await connected.promise;
                        const child = session.launcher.process;
                        const exited = once(child, 'exit');
                        abort.abort(new Error('cancelled WebSocket handshake'));
                        assert.equal((await operation).response.isError, true);
                        await exited;
                        assert.equal(session.launcher, null);
                        assert.equal(session.cdp, null);
                        assert.equal(effects.includes('attach'), false);
                        assert.equal((await readFile(marker, { encoding: 'utf8' })).trim().split('\n').length, 1);
                    },
                    { realLauncher: true, realConnect: true }
                );
            } finally {
                for (const socket of sockets) {
                    socket.destroy();
                }
                await new Promise((resolve) => server.close(resolve));
            }
        });
    }
);

test('C31-02A cancellation terminates an actual harmless execFile child without another move', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mcp-chrome-c31-exec-'));
    const marker = join(root, 'started');
    const abort = new AbortController();
    let child;
    let dispatches = 0;
    const operation = osLeftClick(12, 34, {
        platform: 'linux',
        path: [
            { x: 1, y: 2 },
            { x: 12, y: 34 },
        ],
        signal: abort.signal,
        execFile: (_file, _args, options) => {
            ++dispatches;
            const pending = nativeExecFile[promisify.custom](
                process.execPath,
                [
                    '-e',
                    `require('fs').writeFileSync(${JSON.stringify(marker)}, 'started'); setInterval(() => {}, 1000)`,
                ],
                options
            );
            child = pending.child;
            return pending;
        },
    });
    const rejected = assert.rejects(operation);
    try {
        for (let attempt = 0; ; ++attempt) {
            try {
                await readFile(marker);
                break;
            } catch (error) {
                if (error.code !== 'ENOENT' || attempt > 100) {
                    throw error;
                }
                await delay(5);
            }
        }
        const exited = new Promise((resolve) => child.once('exit', resolve));
        abort.abort(new Error('cancelled marker execFile'));
        await rejected;
        await exited;
        await tick();
        assert.equal(child.killed, true);
        assert.equal(dispatches, 1);
    } finally {
        child?.kill();
        await rm(root, { recursive: true, force: true });
    }
});

test('C31-02B the original public deadline expires during HTTP without a late spawn', async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    await launchFixture(async ({ effects, urls, setFetch }) => {
        const held = deferred();
        let request;
        setFetch(async (_url, options) => {
            request = options.signal;
            return held.promise;
        });
        const operation = browse()({ action: 'launch', port: 9333, timeout: 20 });
        await tick();
        assert.equal(urls.length, 1);
        assert.equal(request.aborted, false);
        t.mock.timers.tick(20);
        const { response, body } = await operation;
        assert.equal(response.isError, true);
        assert.equal(body.error.code, 'TIMEOUT');
        assert.equal(request.aborted, true);
        held.resolve(json({ webSocketDebuggerUrl: endpoint }));
        await tick();
        await tick();
        assert.equal(urls.length, 1);
        assert.deepEqual(effects, []);
    });
});

for (const phase of ['reuse-endpoint', 'explicit-endpoint', 'explicit-targets']) {
    test(`C31F6 typed HTTP timeout ends ${phase} before another wall clock sample`, async (t) => {
        t.mock.timers.enable({ apis: ['Date'] });
        await launchFixture(async ({ effects, urls, setFetch }) => {
            setFetch(async (url) => {
                if (phase === 'explicit-targets' && String(url).endsWith('/json/version')) {
                    return json({ webSocketDebuggerUrl: endpoint });
                }
                throw new TimeoutError('HTTP timeout before the next deadline sample');
            });
            const { response } = await browse()({
                action: 'launch',
                port: 9333,
                timeout: 20,
                ...(phase === 'reuse-endpoint' ? {} : { headless: false }),
            });
            assert.equal(response.isError, true);
            assert.equal(urls.length, phase === 'explicit-targets' ? 2 : 1);
            assert.deepEqual(effects, []);
        });
    });
}

test(
    'C31-02B a delivered endpoint keeps its single owned process when the old request is later cancelled',
    posixOnly,
    async () => {
        await markerFixture(async ({ executable, profile, marker, writeMarker }) => {
            await writeMarker(endpoint);
            const abort = new AbortController();
            const launcher = new BrowserLauncher();
            try {
                assert.equal(
                    await launcher.launch(
                        { executablePath: executable, userDataDir: profile, timeout: 2000 },
                        abort.signal
                    ),
                    endpoint
                );
                const child = launcher.process;
                abort.abort(new Error('old completed request cancelled'));
                await tick();
                assert.equal(child.killed, false);
                assert.equal((await readFile(marker, { encoding: 'utf8' })).trim().split('\n').length, 1);
            } finally {
                const child = launcher.process;
                // noinspection ES6MissingAwait -- 关闭前订阅 exit，关闭后等待同一 Promise
                const exited = child ? once(child, 'exit') : Promise.resolve();
                launcher.close();
                await exited;
            }
        });
    }
);
