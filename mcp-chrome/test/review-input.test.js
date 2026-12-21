import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { EventEmitter, getEventListeners } from 'node:events';
import { performance } from 'node:perf_hooks';
import { ExtensionHttpServer } from '../dist/extension/http-server.js';
import { CDPClient } from '../dist/cdp/client.js';
import { getSession, getUnifiedSession } from '../dist/core/index.js';
import {
    CDPError,
    formatErrorResponse,
    getErrorPageContext,
    getErrorSource,
    setErrorSource,
    StructuredToolError,
    TimeoutError,
} from '../dist/core/errors.js';
import { classifyEvaluateFailure, registerEvaluateTool } from '../dist/tools/evaluate.js';
import { installDomHelpers } from '../dist/core/dom-helpers.js';
import { ExtensionBridge } from '../dist/extension/bridge.js';
import { registerInputTool } from '../dist/tools/input.js';
import { waitForPostCondition } from '../dist/tools/post-condition.js';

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

async function withInput(overrides, action) {
    const session = getUnifiedSession();
    const restore = override(session, {
        getMode: () => 'extension',
        getCurrentTargetId: () => '801',
        getTargetRestoration: () => undefined,
        getPageSnapshot: async (targetId) => ({ targetId, url: 'https://example.com/input', revision: 'r1' }),
        listTargets: async () => [{ targetId: '801' }],
        listTopology: async () => ({ activeTargetId: '801' }),
        withTabId: async (_target, fn) => fn(),
        withInputCleanup: async (fn) => fn(),
        prepareKeyboardFocus: async () => undefined,
        withPageCondition: async (_condition, fn) => fn(),
        withFrame: async (_frame, fn) => fn(),
        hasBrowserEventObservation: () => false,
        getChallengeState: async () => null,
        getState: () => ({ title: 'Input fixture', url: 'https://example.com/input' }),
        getLiveState: async () => ({ title: 'Input fixture', url: 'https://example.com/input' }),
        inspectChallenge: async () => ({
            title: 'Input fixture',
            url: 'https://example.com/input',
            inspected: true,
            selectorHits: [],
            deniedHits: [],
            textHits: [],
            originResponsePending: false,
            turnstilePresent: false,
            clickPoint: null,
            clickTargetKind: null,
        }),
        getFrameOffset: () => null,
        getInputMode: () => 'precise',
        ...overrides,
    });
    let handler;
    registerInputTool({
        registerTool: (_name, _config, callback) => {
            handler = callback;
        },
    });
    try {
        await action(handler, session);
    } finally {
        restore();
    }
}

test('Extension hover can choose synthetic input without changing the next event', async () => {
    const calls = [];
    await withInput(
        {
            inputMode: 'precise',
            isExtensionConnected: () => true,
            getDriver: async () => ({
                stealthMouse: async (type, x, y) => calls.push([type, x, y]),
                inputMouse: async (type, x, y) => calls.push([type, x, y]),
            }),
        },
        async (handle) => {
            const response = await handle({
                events: [
                    { type: 'mousemove', target: { x: 11, y: 12 }, inputMode: 'stealth' },
                    { type: 'mousemove', target: { x: 13, y: 14 } },
                ],
            });
            assert.notEqual(response.isError, true);
            assert.deepEqual(calls, [
                ['mousemove', 11, 12],
                ['mouseMoved', 13, 14],
            ]);
            const invalid = await handle({ events: [{ type: 'click', inputMode: 'stealth' }] });
            assert.equal(JSON.parse(invalid.content[0].text).error.code, 'INVALID_ARGUMENT');
            assert.equal(calls.length, 2);
        }
    );
});

test('Extension checks a transient cover again before dispatching one click', async () => {
    let checks = 0;
    let clicks = 0;
    await withInput(
        {
            inputMode: 'precise',
            isExtensionConnected: () => true,
            getDriver: async () => ({
                checkActionability: async () =>
                    ++checks === 1
                        ? { success: false, reason: 'covered' }
                        : { success: true, clickPoint: { x: 23, y: 24 } },
            }),
            mouseClick: async () => {
                ++clicks;
            },
        },
        async (_handle, session) => {
            const result = await session.actionableClick('owned-target', false, 'left', 1, undefined, 1000);
            assert.equal(result.success, true);
            assert.equal(checks, 2);
            assert.equal(clicks, 1);
            checks = 0;
            const covered = await session.actionableClick('owned-target', false, 'left', 1, undefined, 10);
            assert.equal(covered.reason, 'covered');
            assert.equal(checks, 1);
            assert.equal(clicks, 1);
        }
    );
});

test('a background click is sent once even when a dialog stays in the DOM', async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    const detached = `document.querySelectorAll('[role="dialog"]').length === 0`;
    const hidden = `Array.from(document.querySelectorAll('[role="dialog"]')).every(d => d.hidden)`;
    for (const [outcome, script, status] of [
        ['removed', detached, 'matched'],
        ['hidden', detached, 'not_matched'],
        ['hidden', hidden, 'matched'],
        ['visible', hidden, 'not_matched'],
        ['visible', '() => { throw new Error("verification failed") }', 'error'],
        ['blocked', detached, 'unavailable'],
    ]) {
        const dialog = { hidden: false };
        const dialogs = [dialog];
        const clicks = [];
        const driver = {
            checkActionability: async () =>
                outcome === 'blocked' ? { success: false, reason: 'pointer-events-none' } : { success: true },
            actionableClick: async (refId, force) => {
                clicks.push({ refId, force });
                if (outcome === 'removed') {
                    dialogs.pop();
                }
                dialog.hidden = outcome === 'hidden';
                return { success: true };
            },
        };
        await withInput(
            {
                inputMode: 'precise',
                isExtensionConnected: () => true,
                getDriver: async () => driver,
                find: async () => [{ refId: 'cancel' }],
                mouseClick: async () => {
                    throw new StructuredToolError('NATIVE_INPUT_UNAVAILABLE', 'background tab', '', {
                        actionExecuted: false,
                    });
                },
                evaluate: async (code, _mode, _timeout, args) => {
                    if (!args) {
                        return { x: 20, y: 30, width: 80, height: 30 };
                    }
                    return vm.runInNewContext(`(${code})`, { document: { querySelectorAll: () => dialogs } })(...args);
                },
            },
            async (handler) => {
                const pending = handler({
                    targetId: '801',
                    expectedUrl: 'https://example.com/input',
                    events: [{ type: 'click', target: { css: '[role="dialog"] button', text: 'Cancel', exact: true } }],
                    postCondition: { script, timeout: 80 },
                });
                await new Promise((resolve) => setImmediate(resolve));
                t.mock.timers.tick(80);
                const response = await pending;
                const body = JSON.parse(response.content[0].text);
                assert.equal(body.retryable, false);
                assert.equal(body.verificationStatus, status);
                if (outcome === 'blocked') {
                    assert.equal(body.error.code, 'ACTIONABILITY_FAILED');
                    assert.match(body.error.message, /pointer-events-none/);
                    assert.equal(body.actionExecuted, false);
                    assert.equal(body.eventsExecuted, 0);
                    assert.equal(body.hint, undefined);
                    assert.deepEqual(clicks, []);
                    return;
                }
                assert.deepEqual(clicks, [{ refId: 'cancel', force: false }]);
                assert.equal(body.actionExecuted, true);
                assert.equal(body.actionStatus, 'completed');
                assert.equal(body.eventsExecuted, 1);
                assert.match(body.warnings[0], /isTrusted=false/);
                assert.equal(body.success, status === 'matched');
                assert.equal(body.failureStage, status === 'matched' ? undefined : 'verification');
                assert.equal(body.postCondition.retryable, status === 'not_matched');
                if (status === 'not_matched') {
                    assert.match(body.hint, /wait.*hidden.*detached/);
                    assert.doesNotMatch(body.hint, /force|activatePage/);
                } else {
                    assert.equal(body.hint, undefined);
                }
            }
        );
    }
});

test('CDP background element clicks keep actionability and report synthetic dispatch', async (t) => {
    for (const scenario of [
        { name: 'hidden', synthetic: true },
        { name: 'hidden-frame', synthetic: true, frame: 'iframe#owned' },
        { name: 'visible', hidden: false },
        { name: 'coordinate', target: { x: 33, y: 44 } },
        { name: 'right', button: 'right' },
        { name: 'double', clickCount: 2 },
        { name: 'modified', modifiers: 2 },
        { name: 'humanized', humanize: true },
        { name: 'force', force: true, synthetic: true },
        { name: 'covered', failure: 'actionability' },
        { name: 'expired', failure: 'budget' },
        { name: 'page-error', failure: 'script' },
    ]) {
        await t.test(scenario.name, async () => {
            const calls = { checks: 0, native: [], synthetic: [], visibility: 0, focuses: 0 };
            const element = {
                isConnected: true,
                getBoundingClientRect: () => ({ x: 23, y: 34, width: 20, height: 20 }),
                focus: () => ++calls.focuses,
                dispatchEvent: (event) => {
                    calls.synthetic.push({ type: event.type, detail: event.detail, trusted: event.isTrusted });
                    return true;
                },
            };
            const simulator = { getCurrentPosition: () => ({ x: 0, y: 0 }), setCurrentPosition: () => {} };
            const restore = override(getSession(), {
                evaluate: async (script) => {
                    assert.equal(script, 'document.hidden');
                    ++calls.visibility;
                    return scenario.hidden !== false;
                },
                createLocator: () => ({
                    find: async () => 41,
                    getClickablePoint: async () => ({ x: 33, y: 44 }),
                    evaluateOn: async (script) => {
                        if (scenario.failure === 'script') {
                            throw new Error('owned page-click failed');
                        }
                        vm.runInNewContext(`(${script}).call(element)`, {
                            element,
                            window: {},
                            MouseEvent: class {
                                constructor(type, options) {
                                    Object.assign(this, { type, ...options, isTrusted: false });
                                }
                            },
                        });
                    },
                }),
                createAutoWait: () => ({
                    waitForClickable: async () => {
                        ++calls.checks;
                        if (scenario.failure === 'actionability') {
                            throw new StructuredToolError(
                                'ACTIONABILITY_FAILED',
                                'owned target covered',
                                'Read target',
                                {
                                    actionExecuted: false,
                                }
                            );
                        }
                        if (scenario.failure === 'budget') {
                            throw new TimeoutError('input timeout during target checks');
                        }
                    },
                }),
                getBehaviorSimulator: () => simulator,
                getModifiers: () => scenario.modifiers ?? 0,
                mouseMove: async () => calls.native.push('move'),
                mouseDown: async () => calls.native.push('down'),
                mouseUp: async () => calls.native.push('up'),
            });
            try {
                await withInput(
                    {
                        getMode: () => 'cdp',
                        getDriver: async () => getSession(),
                        evaluate: async () => ({ title: 'Input fixture', inspected: true }),
                    },
                    async (handler) => {
                        const response = await handler({
                            targetId: '801',
                            frame: scenario.frame,
                            timeout: 5000,
                            humanize: scenario.humanize ?? false,
                            events: [
                                {
                                    type: 'click',
                                    target: scenario.target ?? { css: '#owned' },
                                    button: scenario.button ?? 'left',
                                    clickCount: scenario.clickCount ?? 1,
                                    ...(scenario.force ? { force: true, forceReason: 'Owned covered target' } : {}),
                                },
                            ],
                        });
                        const body = JSON.parse(response.content[0].text);
                        if (scenario.failure) {
                            assert.equal(response.isError, true);
                            assert.equal(body.eventsExecuted, 0);
                            assert.equal(calls.synthetic.length, 0);
                            assert.equal(calls.native.length, 0);
                            assert.match(
                                body.error.message,
                                /owned target covered|input timeout|owned page-click failed/
                            );
                            return;
                        }
                        assert.notEqual(response.isError, true, response.content[0].text);
                        assert.equal(body.success, true);
                        assert.equal(body.eventsExecuted, 1);
                        assert.equal(body.actionStatus, 'completed');
                        if (scenario.synthetic) {
                            assert.deepEqual(
                                calls.synthetic.map((event) => event.type),
                                ['mousedown', 'mouseup', 'click']
                            );
                            assert.ok(calls.synthetic.every((event) => event.detail === 1 && event.trusted === false));
                            assert.equal(calls.focuses, 1);
                            assert.equal(calls.native.length, 0);
                            assert.equal(calls.checks, scenario.force ? 0 : 1);
                            if (!scenario.force) {
                                assert.ok(body.warnings.some((warning) => warning.includes('isTrusted=false')));
                            }
                        } else {
                            assert.equal(calls.synthetic.length, 0);
                            assert.ok(calls.native.includes('move'));
                            assert.equal(
                                calls.native.filter((type) => type === 'down').length,
                                scenario.clickCount ?? 1
                            );
                            assert.equal(body.warnings, undefined);
                        }
                        if (
                            scenario.force ||
                            scenario.target ||
                            scenario.button ||
                            scenario.clickCount ||
                            scenario.modifiers ||
                            scenario.humanize
                        ) {
                            assert.equal(calls.visibility, 0);
                        }
                    }
                );
            } finally {
                restore();
            }
        });
    }
});

test('C31F9 input diagnostics budget errors preserve preparation state and stop input', async (t) => {
    for (const phase of ['enableConsole', 'enableNetwork', 'getConsoleLogs', 'getNetworkRequests']) {
        for (const code of ['TIMEOUT', 'EXECUTION_RESULT_UNKNOWN']) {
            await t.test(`${phase} ${code}`, async () => {
                const context = {
                    actionExecuted: 'unknown',
                    actionStatus: 'unknown',
                    failureStage: 'rpc',
                    retryable: false,
                };
                const failure = setErrorSource(
                    code === 'TIMEOUT'
                        ? new TimeoutError('navigation timeout: request budget exhausted', context)
                        : new StructuredToolError(
                              code,
                              'Owned diagnostics request timeout',
                              'Read the owned page',
                              context
                          ),
                    'budget'
                );
                let dispatches = 0;
                let evaluations = 0;
                const evaluate = async () => {
                    ++evaluations;
                    assert.fail('postcondition after diagnostic budget failure');
                };
                await withInput(
                    {
                        enableConsole: async () => {
                            if (phase === 'enableConsole') {
                                throw failure;
                            }
                        },
                        enableNetwork: async () => {
                            if (phase === 'enableNetwork') {
                                throw failure;
                            }
                        },
                        getConsoleLogs: async () => {
                            if (phase === 'getConsoleLogs') {
                                throw failure;
                            }
                            return [];
                        },
                        getNetworkRequests: async () => {
                            if (phase === 'getNetworkRequests') {
                                throw failure;
                            }
                            return [];
                        },
                        keyDown: async () => {
                            ++dispatches;
                        },
                        keyUp: async () => {
                            ++dispatches;
                        },
                        evaluate,
                    },
                    async (handler, session) => {
                        assert.equal(session.evaluate, evaluate);
                        const response = await handler({
                            targetId: '801',
                            expectedRevision: 'r1',
                            timeout: 1000,
                            diagnostics: true,
                            postCondition: { script: 'true', timeout: 10 },
                            events: [
                                { type: 'keydown', key: 'x' },
                                { type: 'keyup', key: 'x' },
                            ],
                        });
                        const body = JSON.parse(response.content[0].text);
                        assert.equal(response.isError, true);
                        assert.equal(body.error.code, code);
                        assert.equal(body.error.context.actionExecuted, 'unknown');
                        assert.equal(body.actionExecuted, false);
                        assert.equal(body.actionStatus, 'not_started');
                        assert.equal(body.failureStage, 'context');
                        assert.equal(body.eventsExecuted, 0);
                        assert.equal(body.remainingEventsNotExecuted, 2);
                        assert.equal(body.retryable, false);
                        assert.equal(body.verificationRequested, true);
                        assert.equal(body.verificationStatus, 'unavailable');
                        assert.equal(body.diagnosticsStatus, 'unavailable');
                        assert.equal(dispatches, 0);
                        assert.equal(getErrorSource(failure), 'budget');
                        const followup = JSON.parse(
                            (await handler({ targetId: '801', events: [{ type: 'wait', ms: 0 }] })).content[0].text
                        );
                        assert.equal(followup.success, true);
                        assert.equal(followup.eventsExecuted, 1);
                        assert.equal(followup.actionStatus, 'completed');
                    }
                );
                assert.equal(evaluations, 0);
            });
        }
    }
});

test('C31F9 title preparation errors stop input before any event', async (t) => {
    for (const source of ['budget', 'cancelled']) {
        await t.test(source, async () => {
            const failure = setErrorSource(
                new TimeoutError('Owned title preparation stopped', {
                    actionExecuted: 'unknown',
                    actionStatus: 'unknown',
                    retryable: false,
                }),
                source
            );
            let inspections = 0;
            let dispatches = 0;
            await withInput(
                {
                    getLiveState: async () => {
                        throw failure;
                    },
                    inspectChallenge: async () => {
                        ++inspections;
                        return { title: 'Owned ready page', inspected: true };
                    },
                    keyDown: async () => {
                        ++dispatches;
                    },
                    keyUp: async () => {
                        ++dispatches;
                    },
                },
                async (handler) => {
                    const response = await handler({
                        targetId: '801',
                        timeout: 1_000,
                        events: [
                            { type: 'keydown', key: 'x' },
                            { type: 'keyup', key: 'x' },
                        ],
                    });
                    const body = JSON.parse(response.content[0].text);
                    assert.equal(response.isError, true);
                    assert.equal(body.error.code, failure.code);
                    if (source === 'budget') {
                        assert.match(body.error.message, /页面状态检查超过请求期限/);
                        assert.equal(body.error.context.verificationActionExecuted, 'unknown');
                        assert.equal(body.error.context.verificationActionStatus, 'unknown');
                        assert.equal(body.verificationStatus, 'unavailable');
                        assert.equal(body.challengeState, 'unverified');
                        assert.equal(body.autoRetry, false);
                    } else {
                        assert.equal(body.error.message, failure.message);
                        assert.equal(body.error.context.actionExecuted, 'unknown');
                    }
                    assert.equal(body.actionExecuted, false);
                    assert.equal(body.actionStatus, 'not_started');
                    assert.equal(body.failureStage, 'context');
                    assert.equal(body.eventsExecuted, 0);
                    assert.equal(body.remainingEventsNotExecuted, 2);
                    assert.equal(body.retryable, false);
                }
            );
            assert.equal(inspections, 0);
            assert.equal(dispatches, 0);
            assert.equal(getErrorSource(failure), source);
        });
    }
});

test('C15 completed input reports a lost receipt only for the later Challenge inspection', async () => {
    const failure = new TimeoutError('Owned completed-input inspection timeout', {
        actionExecuted: 'unknown',
        actionStatus: 'unknown',
        retryable: false,
    });
    let inspections = 0;
    let dispatches = 0;
    await withInput(
        {
            inspectChallenge: async () => {
                if (++inspections > 1) {
                    throw failure;
                }
                return { title: 'Owned ready page', inspected: true };
            },
            keyDown: async () => {
                ++dispatches;
            },
            keyUp: async () => {
                ++dispatches;
            },
        },
        async (handler) => {
            const response = await handler({
                targetId: '801',
                timeout: 1_000,
                events: [
                    { type: 'keydown', key: 'x' },
                    { type: 'keyup', key: 'x' },
                ],
            });
            const body = JSON.parse(response.content[0].text);
            assert.equal(response.isError, true);
            assert.equal(body.error.code, failure.code);
            assert.match(body.error.message, /页面状态检查超过请求期限/);
            assert.equal(body.error.context.actionStatus, 'completed');
            assert.equal(body.error.context.verificationActionExecuted, 'unknown');
            assert.equal(body.error.context.verificationActionStatus, 'unknown');
            assert.equal(body.actionExecuted, true);
            assert.equal(body.actionStatus, 'completed');
            assert.equal(body.verificationRequested, false);
            assert.equal(body.verificationStatus, 'unavailable');
            assert.equal(body.challengeState, 'unverified');
            assert.equal(body.autoRetry, false);
            assert.equal(body.failureStage, 'challenge_inspection');
            assert.equal(body.pageContext.contextPhase, 'challenge_inspection');
            assert.equal(body.eventsExecuted, 2);
            assert.equal(body.remainingEventsNotExecuted, 0);
            assert.equal(body.retryable, false);
        }
    );
    assert.equal(dispatches, 2);
    assert.equal(inspections, 2);
    assert.equal(getErrorSource(failure), 'budget');
});

test('C15 evaluate keeps the main receipt separate from the failed observation', async (t) => {
    for (const stage of [
        'action',
        'challenge_inspection',
        'verification',
        'page_verification',
        'context_snapshot',
        'diagnostics',
    ]) {
        await t.test(stage, async () => {
            const failure = new StructuredToolError(
                'EXECUTION_RESULT_UNKNOWN',
                `Owned ${stage} timeout`,
                'Read state',
                {
                    actionExecuted: 'unknown',
                    actionStatus: 'unknown',
                    failureStage: 'rpc',
                    retryable: false,
                }
            );
            const observation = { stage, code: failure.code, ...failure.context };
            const unified = getUnifiedSession();
            const page = { targetId: '801', url: 'https://example.com/owned', revision: 'r1', title: 'Owned page' };
            const verificationRequested = ['verification', 'page_verification', 'diagnostics'].includes(stage);
            const pageError = 'Error: Request timeout in the page script';
            let mainCalls = 0;
            let postConditionCalls = 0;
            let snapshots = 0;
            let consoleReads = 0;
            await withInput(
                {
                    inspectChallenge: async () => {
                        if (stage === 'challenge_inspection' && mainCalls > 0) {
                            throw failure;
                        }
                        return { ...page, inspected: true };
                    },
                    evaluate: async (script) => {
                        if (script === '2 + 2') {
                            ++mainCalls;
                            unified.tabLockContext.getStore().userAction.dispatched = true;
                            if (stage === 'action') {
                                throw failure;
                            }
                            return 4;
                        }
                        ++postConditionCalls;
                        if (stage === 'verification') {
                            throw failure;
                        }
                        return stage === 'page_verification' ? { matched: false, error: pageError } : 1;
                    },
                    getPageSnapshot: async () => {
                        if (++snapshots === 2 && stage === 'context_snapshot') {
                            throw failure;
                        }
                        return page;
                    },
                    enableConsole: async () => {},
                    enableNetwork: async () => {},
                    getConsoleLogs: async () => {
                        if (++consoleReads === 2 && stage === 'diagnostics') {
                            throw failure;
                        }
                        return [];
                    },
                    getNetworkRequests: async () => [],
                },
                async () => {
                    let handler;
                    registerEvaluateTool({ registerTool: (_name, _config, callback) => (handler = callback) });
                    const response = await handler({
                        targetId: page.targetId,
                        script: '2 + 2',
                        timeout: 1000,
                        diagnostics: stage === 'diagnostics',
                        ...(verificationRequested
                            ? {
                                  postCondition:
                                      stage === 'page_verification' ? { script: 'false' } : { selector: '#ready' },
                              }
                            : {}),
                    });
                    const body = JSON.parse(response.content[0].text);
                    assert.equal(mainCalls, 1);
                    assert.equal(postConditionCalls, Number(verificationRequested));
                    assert.equal(body.retryable, false);
                    assert.equal(body.verificationRequested, verificationRequested);
                    if (stage === 'action' || stage === 'challenge_inspection') {
                        assert.equal(response.isError, true);
                        assert.equal(body.error.code, failure.code);
                        assert.equal(body.error.message, failure.message);
                        if (stage === 'action') {
                            assert.equal(body.actionStatus, 'unknown');
                            assert.deepEqual(body.error.context, failure.context);
                        } else {
                            assert.equal(body.actionExecuted, true);
                            assert.equal(body.actionStatus, 'completed');
                            assert.equal(body.failureStage, stage);
                            assert.equal(body.pageContext.contextPhase, stage);
                            assert.equal(body.error.context.actionStatus, undefined);
                            assert.deepEqual(body.error.context.auxiliaryAction, observation);
                            assert.equal(body.postCondition, undefined);
                        }
                        return;
                    }
                    assert.notEqual(response.isError, true, response.content[0].text);
                    assert.equal(body.actionStatus, 'completed');
                    assert.equal(body.actionExecuted, true);
                    assert.equal(body.result, 4);
                    if (stage === 'verification') {
                        assert.equal(body.success, false);
                        assert.equal(body.verificationStatus, 'unavailable');
                        assert.equal(body.postCondition.error, failure.message);
                        assert.deepEqual(body.postCondition.failure, observation);
                    } else if (stage === 'page_verification') {
                        assert.equal(body.success, false);
                        assert.equal(body.verificationStatus, 'error');
                        assert.equal(body.postCondition.error, pageError);
                        assert.equal(body.postCondition.retryable, false);
                        assert.equal(body.postCondition.failure, undefined);
                    } else if (stage === 'context_snapshot') {
                        assert.equal(body.success, true);
                        assert.equal(body.pageContext.after, null);
                        assert.equal(body.pageContext.contextError, failure.message);
                        assert.deepEqual(body.pageContext.contextFailure, observation);
                    } else {
                        assert.equal(body.success, true);
                        assert.equal(body.verificationStatus, 'matched');
                        assert.equal(body.diagnosticsStatus, 'error');
                        assert.equal(body.diagnosticsError, failure.message);
                        assert.deepEqual(body.diagnosticsFailure, observation);
                    }
                }
            );
            assert.equal(failure.context.actionStatus, 'unknown');
        });
    }
});

test('C15 a known page-access denial preserves its status after the main action', async (t) => {
    for (const tool of ['input', 'evaluate']) {
        await t.test(tool, async () => {
            let actions = 0;
            await withInput(
                {
                    inspectChallenge: async () => ({ deniedHits: actions ? ['owned-denial'] : [] }),
                    suspendBrowserEventsForChallenge: async () => ({ suspended: true }),
                    keyDown: async () => {},
                    keyUp: async () => {
                        ++actions;
                    },
                    evaluate: async () => ++actions,
                },
                async (input) => {
                    const args = { targetId: '801', timeout: 1000 };
                    let handler = input;
                    if (tool === 'evaluate') {
                        registerEvaluateTool({ registerTool: (_name, _config, callback) => (handler = callback) });
                    }
                    const response = await handler(
                        tool === 'input'
                            ? {
                                  ...args,
                                  events: [
                                      { type: 'keydown', key: 'x' },
                                      { type: 'keyup', key: 'x' },
                                  ],
                              }
                            : { ...args, script: '2 + 2' }
                    );
                    const body = JSON.parse(response.content[0].text);
                    assert.equal(response.isError, true);
                    assert.equal(actions, 1);
                    assert.equal(body.error.code, 'CHALLENGE_DENIED');
                    assert.equal(body.actionStatus, 'completed');
                    assert.equal(body.verificationRequested, false);
                    assert.equal(body.verificationStatus, 'blocked');
                    assert.equal(body.failureStage, 'challenge_inspection');
                    assert.equal(body.retryable, false);
                }
            );
        });
    }
});

test('C31F9 tagged request errors use actual user-action dispatch state', async (t) => {
    for (const source of ['budget', 'cancelled']) {
        for (const dispatched of [false, true]) {
            await t.test(`${source}/dispatched=${dispatched}`, async () => {
                const failure = setErrorSource(new TimeoutError('Owned request stopped'), source);
                await withInput({}, async (_handler, session) => {
                    await assert.rejects(
                        () =>
                            session.withUserAction('input', async () => {
                                // noinspection JSAccessibilityCheck -- 白盒用例读取本次请求的派发状态
                                session.tabLockContext.getStore().userAction.dispatched = dispatched;
                                throw failure;
                            }),
                        (error) => error === failure
                    );
                });
                assert.equal(getErrorPageContext(failure).contextPhase, dispatched ? 'action' : 'preparation');
                assert.equal(getErrorSource(failure), source);
            });
        }
    }
});

test('C31F9 budgeted frame commands retain classified transport error identity', async () => {
    const bridge = new ExtensionBridge();
    bridge.setCurrentTargetId('801');
    const failure = setErrorSource(
        new StructuredToolError(
            'EXECUTION_RESULT_UNKNOWN',
            'Request timeout for action: resolve_frame (250ms)',
            'Read the owned page',
            { actionExecuted: 'unknown', actionStatus: 'unknown', failureStage: 'rpc', retryable: false }
        ),
        'budget'
    );
    const restore = override(bridge.httpServer, {
        sendCommand: async (action) => {
            assert.equal(action, 'resolve_frame');
            throw failure;
        },
    });
    try {
        await assert.rejects(bridge.resolveFrame('#owned-child', 250), (error) => {
            assert.equal(error, failure);
            assert.equal(error.code, 'EXECUTION_RESULT_UNKNOWN');
            assert.equal(getErrorSource(error), 'budget');
            assert.equal(error.context.actionExecuted, 'unknown');
            assert.equal(error.context.failureStage, 'rpc');
            return true;
        });
    } finally {
        restore();
    }
});

test('input preserves acknowledged movement when a later dispatch is not started', async (t) => {
    const failure = new TimeoutError('Request timeout before dispatch', {
        actionExecuted: false,
        actionStatus: 'not_started',
        retryable: false,
    });
    for (const transport of ['extension', 'cdp']) {
        for (const completedMove of [false, true]) {
            await t.test(`${transport} completedMove=${completedMove}`, async () => {
                let moves = 0;
                let sendMove;
                await withInput(
                    {
                        getInputMode: () => 'stealth',
                        mouseMove: async () => {
                            ++moves;
                            if (completedMove && moves === 1) {
                                await sendMove();
                                return;
                            }
                            throw failure;
                        },
                        mouseClick: async () => assert.fail('a timed out movement must not dispatch a click'),
                    },
                    async (handler, session) => {
                        const requestContext = () => session.tabLockContext.getStore();
                        const server = new ExtensionHttpServer({ requestContext });
                        const cdp = new CDPClient(requestContext);
                        server.isConnected = () => true;
                        server.clientSocket = { readyState: 1 };
                        server.sendMessage = (_socket, message) => {
                            globalThis.queueMicrotask(() => {
                                // noinspection JSAccessibilityCheck
                                server.handleMessage(
                                    JSON.stringify({ id: message.id, success: true, data: { success: true } })
                                );
                            });
                        };
                        cdp.ws = {
                            readyState: 1,
                            send: (serialized) => {
                                const message = JSON.parse(serialized);
                                globalThis.queueMicrotask(() =>
                                    cdp.handleMessage(JSON.stringify({ id: message.id, result: {} }))
                                );
                            },
                        };
                        sendMove = () =>
                            transport === 'extension'
                                ? server.sendCommand('stealth_mouse', { type: 'mousemove' }, 1000)
                                : cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved' }, undefined, 1000);
                        const response = await handler({
                            humanize: true,
                            timeout: 1000,
                            events: [
                                { type: 'mousemove', target: { x: 80, y: 40 }, steps: 3 },
                                { type: 'click', target: { x: 80, y: 40 } },
                            ],
                        });
                        const body = JSON.parse(response.content[0].text);
                        assert.equal(response.isError, true);
                        assert.equal(body.eventsExecuted, 0);
                        assert.equal(body.actionExecuted, completedMove);
                        assert.equal(body.actionStatus, completedMove ? 'unknown' : 'not_started');
                        assert.equal(body.retryable, false);
                        assert.equal(moves, completedMove ? 2 : 1);
                        assert.equal(server.messageHandlers.size, 0);
                        assert.equal(cdp.callbacks.size, 0);
                    }
                );
            });
        }
    }
});

test('input acknowledgement follows the current request and nested input scope', async () => {
    const session = getUnifiedSession();
    session.acknowledgeInputAction();
    assert.equal(session.tabLockContext.getStore(), undefined);
    await session.withTabLock(async () => {
        const scope = session.tabLockContext.getStore();
        session.acknowledgeInputAction();
        assert.equal(scope.userAction, undefined);
        await session.withUserAction('evaluate', async () => {
            const evaluating = scope.userAction;
            session.acknowledgeInputAction();
            assert.equal(evaluating.acknowledged, false);
            await session.withUserAction('input', async () => {
                session.acknowledgeInputAction();
                assert.equal(scope.userAction.acknowledged, true);
            });
            assert.equal(scope.userAction, evaluating);
            assert.equal(evaluating.acknowledged, false);
        });
        await session.withUserAction('input', async () => {
            const parent = scope.userAction;
            assert.equal(parent.acknowledged, false);
            await session.withUserAction('input', async () => {
                assert.equal(scope.userAction.acknowledged, false);
                session.acknowledgeInputAction();
            });
            assert.equal(scope.userAction, parent);
            assert.equal(parent.acknowledged, true);
            const failure = new Error('owned nested input failure');
            await assert.rejects(
                () =>
                    session.withUserAction('input', async () => {
                        assert.equal(scope.userAction.acknowledged, false);
                        session.acknowledgeInputAction();
                        throw failure;
                    }),
                (error) => error === failure
            );
            assert.equal(scope.userAction, parent);
            assert.equal(parent.acknowledged, true);
        });
        assert.equal(scope.userAction, undefined);
        await session.withUserAction('input', async () => {
            assert.equal(scope.userAction.acknowledged, false);
        });
    });
    assert.equal(session.tabLockContext.getStore(), undefined);
    await session.withUserAction('input', async () => {
        assert.equal(session.tabLockContext.getStore().userAction.acknowledged, false);
    });
});

test('selection consumers acknowledge only confirmed input and range results', async (t) => {
    for (const transport of ['extension', 'cdp']) {
        for (const action of ['select', 'replace']) {
            for (const result of [
                { type: 'input', scopeRefId: 'owned' },
                { type: 'range', scopeRefId: 'owned' },
                { type: 'unsupported', tag: 'input', inputType: 'number', currentValue: '1' },
                { type: 'notfound' },
                { type: 'noscope' },
            ]) {
                await t.test(`${transport} ${action} ${result.type}`, async () => {
                    const selected = result.type === 'input' || result.type === 'range';
                    const session = getUnifiedSession();
                    const withUserAction = session.withUserAction.bind(session);
                    let acknowledged;
                    let sendScript;
                    const failure = new TimeoutError('Request timeout before dispatch', {
                        actionExecuted: false,
                        actionStatus: 'not_started',
                        retryable: false,
                    });
                    await withInput(
                        {
                            withUserAction: (kind, fn, ...args) =>
                                withUserAction(
                                    kind,
                                    async () => {
                                        try {
                                            return await fn();
                                        } finally {
                                            acknowledged = session.tabLockContext.getStore().userAction.acknowledged;
                                        }
                                    },
                                    ...args
                                ),
                            evaluate: async (script) => {
                                if (script.startsWith('function(findText, nth,')) {
                                    return sendScript();
                                }
                                if (script.startsWith('function(findText, occurrenceNth,')) {
                                    return { candidates: [] };
                                }
                                if (action === 'select') {
                                    return null;
                                }
                                if (script.includes('function(scopeRefId, findText)')) {
                                    throw failure;
                                }
                                return { handled: false };
                            },
                        },
                        async (handler, current) => {
                            const requestContext = () => current.tabLockContext.getStore();
                            const server = new ExtensionHttpServer({ requestContext });
                            const cdp = new CDPClient(requestContext);
                            server.isConnected = () => true;
                            server.clientSocket = { readyState: 1 };
                            server.sendMessage = (_socket, message) =>
                                globalThis.queueMicrotask(() => {
                                    // noinspection JSAccessibilityCheck -- exercise the real transport response parser
                                    server.handleMessage(
                                        JSON.stringify({ id: message.id, success: true, data: result })
                                    );
                                });
                            cdp.ws = {
                                readyState: 1,
                                send: (serialized) => {
                                    const message = JSON.parse(serialized);
                                    globalThis.queueMicrotask(() =>
                                        cdp.handleMessage(JSON.stringify({ id: message.id, result }))
                                    );
                                },
                            };
                            let sends = 0;
                            sendScript = () => {
                                ++sends;
                                return transport === 'extension'
                                    ? server.sendCommand(
                                          'debugger_send',
                                          { method: 'Runtime.callFunctionOn' },
                                          1000,
                                          'input'
                                      )
                                    : cdp.send('Runtime.callFunctionOn', {}, undefined, 1000, false, 'input');
                            };
                            const event = {
                                type: action,
                                find: 'owned',
                                ...(action === 'replace' ? { text: 'new' } : {}),
                            };
                            const response = await handler({ timeout: 1000, events: [event] });
                            const body = JSON.parse(response.content[0].text);
                            assert.equal(sends, 1);
                            assert.equal(acknowledged, selected);
                            if (selected && action === 'select') {
                                assert.equal(response.isError, undefined, JSON.stringify(body));
                                assert.equal(body.eventsExecuted, 1);
                            } else if (selected) {
                                assert.equal(response.isError, true);
                                assert.equal(body.eventsExecuted, 0);
                                assert.equal(body.actionExecuted, true);
                                assert.equal(body.actionStatus, 'unknown');
                                assert.equal(body.retryable, false);
                            } else {
                                assert.equal(response.isError, true);
                                assert.equal(
                                    body.error.code,
                                    {
                                        unsupported: 'UNSUPPORTED_SELECTION',
                                        notfound: 'TEXT_NOT_FOUND',
                                        noscope: 'TEXT_SCOPE_NOT_FOUND',
                                    }[result.type]
                                );
                                assert.equal(body.eventsExecuted, 0);
                                assert.equal(body.actionExecuted, false);
                            }
                            assert.equal(server.messageHandlers.size, 0);
                            assert.equal(cdp.callbacks.size, 0);
                        }
                    );
                });
            }
        }
    }
});

test('input CDP typing cleanup does not acknowledge a rejected action or hide its failure', async (t) => {
    for (const scenario of [
        { name: 'first character rejected', text: 'A', rejectDown: 1, acknowledged: false },
        { name: 'first Enter rejected', text: '\n', rejectDown: 1, acknowledged: false },
        { name: 'previous character acknowledged', text: 'AB', rejectDown: 2, acknowledged: true },
        { name: 'Enter acknowledged before char rejection', text: '\n', rejectChar: true, acknowledged: true },
        { name: 'primary and cleanup rejected', text: 'A', rejectDown: 1, rejectRelease: true, acknowledged: false },
        { name: 'acknowledged input and cleanup rejected', text: 'A', rejectRelease: true, acknowledged: true },
        { name: 'explicit user keyup', keyup: true, acknowledged: true },
    ]) {
        await t.test(scenario.name, async () => {
            const native = getSession();
            await withInput(
                {
                    getMode: () => 'cdp',
                    isExtensionConnected: () => false,
                    getDriver: async () => native,
                    pressedKeys: new Set(),
                    modifiers: 0,
                },
                async (handler, session) => {
                    const cdp = new CDPClient(() => session.tabLockContext.getStore());
                    const sent = [];
                    const send = cdp.send.bind(cdp);
                    cdp.send = (...args) => {
                        sent.push({ type: args[1]?.type, cleanup: args[4] === true });
                        return send(...args);
                    };
                    let downCount = 0;
                    cdp.ws = {
                        readyState: 1,
                        send: (serialized) => {
                            const message = JSON.parse(serialized);
                            const type = message.params.type;
                            assert.equal(message.sessionId, 'owned-frame-session');
                            if (type === 'keyDown') {
                                ++downCount;
                            }
                            if (type === 'char') {
                                assert.equal(message.params.text, '\r');
                            }
                            const rejected =
                                (type === 'keyDown' && downCount === scenario.rejectDown) ||
                                (type === 'char' && scenario.rejectChar) ||
                                (type === 'keyUp' && scenario.rejectRelease);
                            globalThis.queueMicrotask(() => {
                                cdp.handleMessage(
                                    JSON.stringify(
                                        rejected
                                            ? {
                                                  id: message.id,
                                                  error: {
                                                      code: type === 'keyUp' ? -32000 : -32602,
                                                      message: `${type} rejected`,
                                                  },
                                              }
                                            : { id: message.id, result: {} }
                                    )
                                );
                                if (!rejected && type === 'keyUp' && scenario.keyup) {
                                    assert.equal(session.tabLockContext.getStore().userAction.acknowledged, true);
                                }
                            });
                        },
                    };
                    const restore = override(native, {
                        cdp,
                        currentTargetId: '801',
                        sessionId: 'owned-native-session',
                        selectedFrame: 7,
                        frameScopes: new Map([[7, { targetId: '801', sessionId: 'owned-frame-session' }]]),
                        revisions: new Map(),
                        modifiers: 0,
                        evaluate: async () => true,
                        ensureEventController: () => ({ assertNativeReady() {}, race: (operation) => operation }),
                    });
                    try {
                        const response = await handler({
                            timeout: 1000,
                            events: scenario.keyup
                                ? [{ type: 'keyup', key: 'a' }]
                                : [
                                      { type: 'type', text: scenario.text },
                                      { type: 'type', text: 'not-dispatched' },
                                  ],
                        });
                        const body = JSON.parse(response.content[0].text);
                        assert.equal(response.isError, scenario.keyup ? undefined : true);
                        assert.equal(body.eventsExecuted, scenario.keyup ? 1 : 0);
                        assert.equal(body.actionExecuted, scenario.acknowledged);
                        assert.equal(
                            body.actionStatus,
                            scenario.keyup ? 'completed' : scenario.acknowledged ? 'unknown' : 'not_started'
                        );
                        assert.equal(body.retryable, false);
                        if (!scenario.keyup) {
                            assert.equal(
                                body.error.context.nativeCode,
                                scenario.rejectDown || scenario.rejectChar ? -32602 : -32000
                            );
                            assert.ok(sent.some((command) => command.type === 'keyUp' && command.cleanup));
                            assert.ok(sent.every((command) => command.cleanup === (command.type === 'keyUp')));
                        } else {
                            assert.deepEqual(sent, [{ type: 'keyUp', cleanup: false }]);
                        }
                        assert.equal(cdp.callbacks.size, 0);
                    } finally {
                        restore();
                    }
                }
            );
        });
    }
});

test('C31F6 late native release keeps the restored target and rejects a mismatched original frame', async () => {
    const session = getSession();
    const sent = [];
    const restore = override(session, {
        cdp: {
            isConnected: true,
            send: async (...args) => {
                sent.push(args);
            },
        },
        currentTargetId: 'default',
        sessionId: 'default-session',
        modifiers: 2,
        targetSessions: new Map([['input', 'input-session']]),
        frameScopes: new Map([
            [11, { targetId: 'input', sessionId: 'original-frame-session' }],
            [12, { targetId: 'other', sessionId: 'other-session' }],
        ]),
        revisions: new Map(),
    });
    try {
        await session.keyUp('Shift', 50, { targetId: 'input', frameId: 11, modifiers: 2 });
        assert.equal(sent.length, 1);
        assert.equal(sent[0][0], 'Input.dispatchKeyEvent');
        assert.equal(sent[0][1].type, 'keyUp');
        assert.equal(sent[0][1].modifiers, 2);
        assert.equal(sent[0][2], 'original-frame-session');
        assert.equal(sent[0][3], 50);
        assert.equal(session.currentTargetId, 'default');
        assert.equal(session.sessionId, 'default-session');
        assert.equal(session.modifiers, 2);
        await assert.rejects(
            () => session.keyUp('Shift', 50, { targetId: 'input', frameId: 12, modifiers: 2 }),
            /Original input session is no longer available/
        );
        assert.equal(sent.length, 1, 'A mismatched frame does not dispatch a release to another document');
    } finally {
        restore();
    }
});

test('C31F6 Extension dialog execution facts survive the production transport parser', async () => {
    const server = Object.create(ExtensionHttpServer.prototype);
    const detail = {
        error: {
            code: 'DIALOG_OPEN',
            message: 'Synthetic native prompt',
            context: {
                actionExecuted: 'unknown',
                actionStatus: 'unknown',
                retryable: false,
                ref: 'owned-dialog',
            },
        },
    };
    let failure;
    server.messageHandlers = new Map([
        [
            'owned-dialog',
            {
                resolve: () => assert.fail('Dialog failure resolved as success'),
                reject: (error) => {
                    failure = error;
                },
                cleanup() {},
            },
        ],
    ]);
    // noinspection JSAccessibilityCheck
    server.handleMessage(JSON.stringify({ id: 'owned-dialog', success: false, error: JSON.stringify(detail) }));
    assert.ok(failure instanceof StructuredToolError);
    assert.deepEqual(JSON.parse(formatErrorResponse(failure).content[0].text), detail);
    assert.equal(server.messageHandlers.size, 0);
    await withInput(
        {
            keyDown: async () => {
                getUnifiedSession().tabLockContext.getStore().userAction.dispatched = true;
                throw failure;
            },
        },
        async (handler) => {
            const body = JSON.parse((await handler({ events: [{ type: 'keydown', key: 'a' }] })).content[0].text);
            assert.equal(body.actionExecuted, 'unknown');
            assert.equal(body.actionStatus, 'unknown');
            assert.equal(body.retryable, false);
        }
    );
});

test('C31F6 trusted execution facts and page provenance override message heuristics', () => {
    for (const [error, expected] of [
        [
            new TimeoutError('CDP timeout before dispatch', {
                actionExecuted: false,
                actionStatus: 'not_started',
                retryable: false,
            }),
            { actionExecuted: false, actionStatus: 'not_started', failureStage: 'action', retryable: false },
        ],
        [
            new StructuredToolError('TIMEOUT', 'navigation timeout while waiting for an operation', 'read state', {
                actionExecuted: false,
                actionStatus: 'failed',
                failureStage: 'queue',
                retryable: false,
            }),
            { actionExecuted: false, actionStatus: 'failed', failureStage: 'queue', retryable: false },
        ],
        [
            new StructuredToolError('TIMEOUT', 'metadata timeout', 'read state', {
                actionExecuted: true,
                actionStatus: 'completed',
                failureStage: 'metadata',
                retryable: false,
            }),
            { actionExecuted: true, actionStatus: 'completed', failureStage: 'metadata', retryable: false },
        ],
        [
            setErrorSource(new Error('Request timeout in execution context'), 'page'),
            { actionExecuted: true, actionStatus: 'failed', failureStage: 'action', retryable: false },
        ],
    ]) {
        assert.deepEqual(classifyEvaluateFailure(error), expected);
    }
});

test('C31F6 postCondition keeps native protocol and page failures distinct from unavailable context', async () => {
    const message = 'Error: Request timeout in the page script';
    const acknowledged = await waitForPostCondition(
        { evaluate: async () => ({ matched: false, error: message }) },
        { script: 'false', timeout: 100 },
        'test'
    );
    assert.equal(acknowledged.verificationStatus, 'error');
    assert.equal(acknowledged.error, message);
    assert.equal(acknowledged.retryable, false);
    assert.equal(acknowledged.failure, undefined);

    for (const [error, expected] of [
        [
            new CDPError('Runtime.callFunctionOn: execution context invalid', {
                protocolError: true,
                nativeCode: -32602,
            }),
            'error',
        ],
        [
            new CDPError('Runtime.callFunctionOn: Cannot find context with specified id', {
                errorSource: 'context',
                protocolError: true,
                nativeCode: -32000,
            }),
            'unavailable',
        ],
        [new CDPError('connection closed', { errorSource: 'transport' }), 'unavailable'],
        [setErrorSource(new Error('iframe disconnected'), 'page'), 'error'],
    ]) {
        const result = await waitForPostCondition(
            {
                evaluate: async () => {
                    throw error;
                },
            },
            { script: 'true', timeout: 100 },
            'test'
        );
        assert.equal(result.verificationStatus, expected);
        assert.equal(result.retryable, expected === 'unavailable');
    }
});

test('C31F6 an early final sleep wakeup does not dispatch an extra near-deadline read', async (context) => {
    let now = 0;
    let timers = 0;
    let reads = 0;
    const nativeTimer = globalThis.setTimeout;
    context.mock.method(Date, 'now', () => now);
    context.mock.method(globalThis, 'setTimeout', (callback, ms, ...args) => {
        if (++timers === 2) {
            return nativeTimer(() => {
                now = 69;
                callback(...args);
            }, 1);
        }
        if (timers === 3) {
            assert.equal(ms, 1);
            return nativeTimer(() => {
                now = 70;
                callback(...args);
            }, 1);
        }
        return nativeTimer(callback, ms, ...args);
    });
    const result = await waitForPostCondition(
        {
            evaluate: async () => {
                if (++reads > 1) {
                    throw new Error('Unexpected extra validation dispatch');
                }
                return { matched: false };
            },
        },
        { script: 'false', timeout: 70, interval: 100 },
        'test'
    );
    assert.equal(result.verificationStatus, 'not_matched');
    assert.equal(reads, 1);
    assert.equal(now, 70);
    assert.equal(timers, 3);
});

test('C31F6 cancelling a local verification wait removes its abort listener', async () => {
    const controller = new AbortController();
    let reads = 0;
    const started = performance.now();
    const waiting = waitForPostCondition(
        {
            evaluate: async () => {
                ++reads;
                return { matched: false };
            },
        },
        { script: 'false', timeout: 5000, interval: 2000 },
        'test',
        undefined,
        undefined,
        controller.signal
    );
    const timer = setTimeout(() => controller.abort(new Error('local wait cancelled')), 20);
    try {
        await assert.rejects(waiting, /local wait cancelled/);
        assert.ok(performance.now() - started < 300);
        assert.equal(reads, 1);
        assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
    } finally {
        clearTimeout(timer);
    }
});

test('G038 completed input retains retryable=false when only verification may be retried', async () => {
    let actions = 0;
    await withInput(
        {
            keyDown: async () => {
                ++actions;
            },
            evaluate: async () => 0,
        },
        async (handler) => {
            const response = await handler({
                targetId: '801',
                expectedUrl: 'https://example.com/input',
                events: [{ type: 'keydown', key: 'a' }],
                postCondition: { selector: '#not-yet', timeout: 80, interval: 50 },
            });
            const payload = JSON.parse(response.content[0].text);
            assert.equal(payload.actionExecuted, true);
            assert.equal(payload.actionStatus, 'completed');
            assert.equal(payload.success, false);
            assert.equal(payload.failureStage, 'verification');
            assert.equal(payload.retryable, false);
            assert.equal(payload.postCondition.retryable, true);
            assert.equal(actions, 1);
        }
    );
});

test('G064 element actionability reasons do not suggest foreground activation', () => {
    for (const reason of [
        'not-connected',
        'not-visible',
        'not-enabled',
        'covered',
        'pointer-events-none',
        'not-in-viewport',
    ]) {
        const payload = JSON.parse(
            formatErrorResponse(
                new StructuredToolError(
                    'ACTIONABILITY_FAILED',
                    `Element is not actionable: ${reason}`,
                    '检查元素状态',
                    { reason, rect: {} }
                )
            ).content[0].text
        );
        assert.equal(payload.hint, undefined, reason);
        assert.equal(payload.error.context.reason, reason);
    }
    const pageHidden = JSON.parse(
        formatErrorResponse(
            new StructuredToolError('CAPTURE_FAILED', 'captureVisibleTab requires a visible page', '使用受控测试页', {
                reason: 'page-hidden',
            })
        ).content[0].text
    );
    assert.match(pageHidden.hint, /managed/);
    assert.match(pageHidden.hint, /extract/);
    assert.doesNotMatch(pageHidden.hint, /activatePage|focusWindow/);
});

test('G090 text, selector and URL reads recover native context/object loss without replaying actions', async () => {
    for (const [condition, value] of [
        [{ text: 'ready' }, { matched: true, actual: 'ready' }],
        [{ selector: '#ready' }, 1],
        [{ urlIncludes: '/ready' }, 'https://example.com/ready'],
    ]) {
        for (const message of [
            'Execution context was destroyed',
            'Cannot find context with specified id',
            'Could not find object with given id',
        ]) {
            let calls = 0;
            const budgets = [];
            const host = {
                getMode: () => 'extension',
                evaluate: async (_code, _mode, timeout, _args, options) => {
                    ++calls;
                    budgets.push(timeout);
                    assert.equal(options.staleContextRetry, 'readOnly');
                    if (calls === 1) {
                        throw new Error(message);
                    }
                    return value;
                },
            };
            const result = await waitForPostCondition(host, { ...condition, timeout: 150, interval: 10 }, 'input');
            assert.equal(result.verificationStatus, 'matched', message);
            assert.equal(calls, 2);
            assert.ok(budgets[1] <= budgets[0] && budgets[0] <= 150);
        }
    }
});

test('G090 public input recovers a stale verification read after executing its action once', async () => {
    let actions = 0;
    let reads = 0;
    await withInput(
        {
            keyDown: async () => {
                ++actions;
            },
            evaluate: async () => {
                if (++reads === 1) {
                    throw new Error('Execution context was destroyed');
                }
                return 1;
            },
        },
        async (handler) => {
            const response = await handler({
                targetId: '801',
                expectedUrl: 'https://example.com/input',
                events: [{ type: 'keydown', key: 'a' }],
                timeout: 1000,
                postCondition: { selector: '#ready', timeout: 300, interval: 50 },
            });
            const payload = JSON.parse(response.content[0].text);
            assert.equal(payload.actionStatus, 'completed', response.content[0].text);
            assert.equal(payload.verificationStatus, 'matched');
            assert.equal(payload.retryable, false);
            assert.equal(actions, 1);
            assert.equal(reads, 2);
        }
    );
});

test('G090 persistent context loss reports unavailable within the original deadline', async () => {
    let calls = 0;
    const budgets = [];
    const result = await waitForPostCondition(
        {
            getMode: () => 'extension',
            evaluate: async (_code, _mode, timeout) => {
                ++calls;
                budgets.push(timeout);
                throw new Error('Execution context was destroyed');
            },
        },
        { selector: '#ready', timeout: 1000, interval: 10 },
        'input',
        undefined,
        Date.now() + 45
    );
    assert.equal(result.verificationStatus, 'unavailable');
    assert.equal(result.retryable, true);
    assert.ok(calls >= 1);
    assert.ok(budgets.every((budget) => budget > 0 && budget <= 45));
    assert.match(result.error, /context was destroyed|timeout|budget exhausted/);
    const exhausted = await waitForPostCondition(
        {
            getMode: () => 'extension',
            evaluate: async () => {
                throw new Error('unexpected dispatch');
            },
        },
        { selector: '#ready' },
        'input',
        undefined,
        Date.now() - 1
    );
    assert.equal(exhausted.verificationStatus, 'unavailable');
});

test('G090 a stalled read stops at the original verification budget without a second dispatch', async () => {
    let reads = 0;
    const result = await waitForPostCondition(
        {
            getMode: () => 'extension',
            evaluate: () => {
                ++reads;
                return new Promise(() => {});
            },
        },
        { selector: '#ready', timeout: 30 },
        'input'
    );
    assert.equal(result.verificationStatus, 'unavailable');
    assert.equal(reads, 1);
});

test('G090 native failures during arbitrary script evaluation are not retried', async () => {
    for (const message of ['Execution context was destroyed', 'Could not find object with given id']) {
        let calls = 0;
        const result = await waitForPostCondition(
            {
                evaluate: async (_code, _mode, _timeout, _args, options) => {
                    ++calls;
                    assert.equal(options, undefined);
                    throw new Error(message);
                },
            },
            { script: '() => submitAgain()', timeout: 150, interval: 10 },
            'input'
        );
        assert.equal(result.verificationStatus, 'unavailable');
        assert.equal(calls, 1);
    }
    const scriptError = await waitForPostCondition(
        { evaluate: async () => ({ matched: false, error: 'Execution context was destroyed' }) },
        { script: '() => { throw new Error("Execution context was destroyed") }' },
        'input'
    );
    assert.equal(scriptError.verificationStatus, 'error');
    assert.equal(scriptError.retryable, false);
});

for (const elapsed of [69, 70]) {
    for (const [source, status] of [
        ['budget', 'unavailable'],
        ['rpc', 'unavailable'],
        ['script-throw', 'error'],
        ['script-reject', 'error'],
        ['untyped', 'error'],
    ]) {
        test(`C31F5-03 local ${source} at ${elapsed} ms uses error provenance`, async (context) => {
            const startedAt = Date.now();
            let now = startedAt;
            context.mock.method(Date, 'now', () => now);
            const message = 'navigation timeout: request budget exhausted';
            const host = {
                getMode: () => 'extension',
                async evaluate(code, _mode, _timeout, args) {
                    now = startedAt + elapsed;
                    if (source === 'budget') {
                        throw new TimeoutError(message);
                    }
                    if (source === 'rpc') {
                        throw new StructuredToolError(
                            'EXECUTION_RESULT_UNKNOWN',
                            message,
                            'Read the page independently',
                            {
                                actionExecuted: 'unknown',
                                actionStatus: 'unknown',
                                failureStage: 'rpc',
                                retryable: false,
                            }
                        );
                    }
                    if (source === 'untyped') {
                        throw new Error(message);
                    }
                    return vm.runInNewContext(`(${code})`)(...args);
                },
            };
            const script =
                source === 'script-reject'
                    ? `Promise.reject(new Error(${JSON.stringify(message)}))`
                    : `() => { throw new Error(${JSON.stringify(message)}) }`;
            const result = await waitForPostCondition(host, { script, timeout: 70, interval: 50 }, 'input');
            assert.equal(result.verificationStatus, source === 'untyped' && elapsed === 70 ? 'unavailable' : status);
            assert.equal(result.retryable, result.verificationStatus === 'unavailable');
            assert.equal(result.elapsedMs, elapsed);
        });
    }
}

function textHost(renderedText, controls = [], bodyVisible = true) {
    class Input {
        constructor(value, { visible = true, type = 'text' } = {}) {
            Object.assign(this, { value, type, visible });
        }

        checkVisibility() {
            return this.visible;
        }
    }
    class Textarea extends Input {}
    class Select extends Input {
        constructor(values, options) {
            super('', options);
            this.selectedOptions = values.map((value) => ({ value, textContent: value }));
        }
    }
    const instances = controls.map(({ kind = 'input', value, ...options }) =>
        kind === 'select'
            ? new Select(value, options)
            : kind === 'textarea'
              ? new Textarea(value, options)
              : new Input(value, options)
    );
    const realm = vm.createContext({
        document: {
            body: {
                innerText: renderedText,
                textContent: 'hidden script style hidden-only',
                checkVisibility: () => bodyVisible,
                querySelectorAll: () => instances,
            },
        },
        HTMLInputElement: Input,
        HTMLTextAreaElement: Textarea,
        HTMLSelectElement: Select,
    });
    return {
        getMode: () => 'extension',
        evaluate: async (code, _mode, _timeout, args) => vm.runInContext(`(${code})`, realm)(...args),
    };
}

test('G124 text checks use rendered text and visible non-password control values', async (context) => {
    context.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    const check = async (host, condition) => {
        const pending = waitForPostCondition(host, condition, 'input');
        await new Promise((resolve) => setImmediate(resolve));
        context.mock.timers.tick(condition.timeout);
        return pending;
    };
    const host = textHost('visible heading', [
        { value: 'hidden-control', visible: false },
        { value: 'password-only', type: 'password' },
        { value: 'visible-control' },
        { kind: 'textarea', value: 'textarea-value' },
        { kind: 'select', value: ['selected-value'] },
    ]);
    for (const text of ['visible heading', 'visible-control', 'textarea-value', 'selected-value']) {
        const result = await check(host, { text, exact: true, timeout: 50 });
        assert.equal(result.verificationStatus, 'matched', text);
        assert.ok(result.checks[0].actual.includes(text));
    }
    for (const text of ['hidden-only', 'hidden-control', 'password-only', 'heading']) {
        const result = await check(host, { text, exact: true, timeout: 10 });
        assert.equal(result.verificationStatus, 'not_matched', text);
    }
    const hiddenBody = await check(textHost('hidden-body', [], false), { text: 'hidden-body', timeout: 10 });
    assert.equal(hiddenBody.verificationStatus, 'not_matched');
});

test('G124 actual text is bounded around a successful match after the first 500 characters', async () => {
    for (const exact of [false, true]) {
        const rendered = `${'prefix '.repeat(200)}late-match${' suffix'.repeat(200)}`;
        const text = exact ? 'late-control-value' : 'late-match';
        const result = await waitForPostCondition(
            textHost(rendered, [{ value: 'late-control-value' }]),
            { text, exact, timeout: 50 },
            'input'
        );
        assert.equal(result.verificationStatus, 'matched');
        assert.ok(result.checks[0].actual.includes(text));
        assert.ok(result.checks[0].actual.length <= 500);
    }
});

test('C30-06 shared hit membership follows DOM parents, slots and nested Shadow hosts', () => {
    const realm = vm.createContext({});
    vm.runInContext(`(${installDomHelpers.toString()})()`, realm);
    const contains = realm.__mcpDomHelpers.containsComposed;
    const host = {};
    const shadow = { host };
    const nestedHost = { parentNode: shadow };
    const nestedShadow = { host: nestedHost };
    const leaf = { parentNode: nestedShadow };
    const slot = { parentNode: shadow };
    const slotted = { assignedSlot: slot, parentNode: {} };
    for (const node of [host, { parentNode: host }, leaf, slotted]) {
        assert.equal(contains(host, node), true);
    }
    for (const node of [null, {}, { parentNode: {} }]) {
        assert.equal(contains(host, node), false);
    }
    assert.equal(contains(leaf, host), false);
});

test(
    'C30-08 coordinate wheel bypasses find and native ' + 'mouse movement in either input mode and selected ' + 'frame',
    async () => {
        for (const mode of ['precise', 'stealth']) {
            for (const frame of [undefined, 'iframe#owned']) {
                let selected;
                const wheels = [];
                await withInput(
                    {
                        getInputMode: () => mode,
                        getFrameOffset: () => (frame ? { x: 120, y: 60 } : null),
                        withFrame: async (value, fn) => {
                            selected = value;
                            return fn();
                        },
                        find: async () => {
                            throw new Error('coordinate wheel must not find');
                        },
                        mouseMove: async () => {
                            throw new Error('wheel must not dispatch native mouse movement');
                        },
                        mouseWheel: async (...args) => {
                            wheels.push(args);
                        },
                    },
                    async (handler) => {
                        const response = await handler({
                            targetId: '801',
                            expectedUrl: 'https://example.com/input',
                            frame,
                            timeout: 1000,
                            events: [{ type: 'wheel', target: { x: 80, y: 40 }, deltaX: 15, deltaY: -35 }],
                        });
                        const payload = JSON.parse(response.content[0].text);
                        assert.equal(payload.actionStatus, 'completed', response.content[0].text);
                        assert.equal(selected, frame);
                        assert.equal(wheels.length, 1);
                        assert.deepEqual(wheels[0].slice(0, 2), [15, -35]);
                        assert.ok(wheels[0][2] > 0 && wheels[0][2] <= 1000);
                        assert.deepEqual(wheels[0][3], { x: 80, y: 40 });
                    }
                );
            }
        }
    }
);

test('C30-08 element and no-target wheel preserve ref scrolling and current-position semantics', async () => {
    const calls = [];
    await withInput(
        {
            find: async () => [{ refId: 'scroller' }],
            scroll: async (...args) => {
                calls.push(['scroll', ...args]);
            },
            mouseWheel: async (...args) => {
                calls.push(['wheel', ...args]);
            },
        },
        async (handler) => {
            const response = await handler({
                targetId: '801',
                expectedUrl: 'https://example.com/input',
                timeout: 1000,
                events: [
                    { type: 'wheel', target: { css: '#scroller' }, deltaY: 30 },
                    { type: 'wheel', deltaX: -10 },
                ],
            });
            assert.equal(JSON.parse(response.content[0].text).actionStatus, 'completed', response.content[0].text);
            assert.deepEqual(calls[0], ['scroll', 0, 30, 'scroller']);
            assert.deepEqual(calls[1].slice(0, 3), ['wheel', -10, 0]);
            assert.equal(calls[1][4], undefined);
        }
    );
});

test('C30-08 bridge sends local frame identity for mouse and wheel while preserving budget', async () => {
    const commands = [];
    const bridge = Object.assign(Object.create(ExtensionBridge.prototype), {
        currentTabId: 801,
        currentFrameId: 17,
        currentFrameDocumentId: 'owned-frame-document',
        httpServer: {
            sendCommand: async (...args) => {
                commands.push(args);
                return { success: true };
            },
        },
    });
    await bridge.inputMouse('mouseWheel', 80, 40, { deltaX: 15, deltaY: -35 }, 1000);
    await bridge.inputMouse('mouseMoved', 200, 100, {}, 1000);
    const [action, params, timeout] = commands[0];
    assert.equal(action, 'input_mouse');
    assert.equal(params.frameId, 17);
    assert.equal(params.documentId, 'owned-frame-document');
    assert.deepEqual([params.x, params.y, params.deltaX, params.deltaY], [80, 40, 15, -35]);
    assert.ok(timeout > 0 && timeout <= 1000);
    assert.equal(params.coordinateSpace, undefined);
    assert.equal(commands[1][1].frameId, 17);
    assert.equal(commands[1][1].documentId, 'owned-frame-document');
    assert.equal(commands[1][1].coordinateSpace, 'frame');
    assert.deepEqual([commands[1][1].x, commands[1][1].y], [200, 100]);
});

test('C30-03 bridge connection waiting forwards request cancellation and cleans listeners', async () => {
    const controller = new AbortController();
    const http = Object.assign(new EventEmitter(), {
        isConnected: () => false,
        waitForConnection: ExtensionHttpServer.prototype.waitForConnection,
    });
    const bridge = Object.assign(Object.create(ExtensionBridge.prototype), {
        options: { requestContext: () => ({ signal: controller.signal }) },
        httpServer: http,
    });
    const pending = bridge.waitForConnection(60_000);
    assert.equal(http.listenerCount('connected'), 1);
    const reason = new Error('owned request cancelled');
    controller.abort(reason);
    await assert.rejects(pending, (error) => error === reason);
    assert.equal(http.listenerCount('connected'), 0);
    await assert.rejects(bridge.waitForConnection(60_000), (error) => error === reason);
    assert.equal(http.listenerCount('connected'), 0);
    bridge.options = {};
    const connected = bridge.waitForConnection(60_000);
    http.emit('connected');
    assert.equal(await connected, true);
    assert.equal(http.listenerCount('connected'), 0);
    assert.equal(await bridge.waitForConnection(10), false);
    assert.equal(http.listenerCount('connected'), 0);
});

test('C30-08 cancelled input and exhausted input budget do not dispatch wheel', async () => {
    let wheels = 0;
    await withInput(
        {
            mouseWheel: async () => {
                ++wheels;
            },
        },
        async (handler) => {
            const controller = new AbortController();
            controller.abort(new Error('request cancelled'));
            const cancelled = await handler(
                { events: [{ type: 'wheel', target: { x: 1, y: 2 } }] },
                { signal: controller.signal }
            );
            assert.equal(cancelled.isError, true);
            const expired = await handler({ timeout: 0, events: [{ type: 'wheel', target: { x: 1, y: 2 } }] });
            assert.equal(expired.isError, true);
            assert.equal(wheels, 0);
        }
    );
});
