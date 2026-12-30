import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client';
// noinspection JSFileReferences,JSUnresolvedReference,NpmUsedModulesInstalled -- public SDK wildcard export
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
// noinspection JSFileReferences,JSUnresolvedReference,NpmUsedModulesInstalled -- public SDK wildcard export
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { getSession, getUnifiedSession } from '../dist/core/index.js';
import { resolveScopedOutputPath } from '../dist/core/utils.js';
import {
    CDPError,
    formatErrorResponse,
    setErrorPageContext,
    setErrorSource,
    StructuredToolError,
    TimeoutError,
} from '../dist/core/errors.js';
import { registerCookiesTool } from '../dist/tools/cookies.js';
import { classifyEvaluateFailure, registerEvaluateTool } from '../dist/tools/evaluate.js';
import { registerLogsTool } from '../dist/tools/logs.js';
import { sanitizeUrlRecord } from '../dist/tools/network-sanitizer.js';
import { assertScreenshotBudget } from '../dist/tools/png.js';
import { registerManageTool } from '../dist/tools/manage.js';
import { registerExtractTool } from '../dist/tools/extract.js';
import { registerWaitTool } from '../dist/tools/wait.js';
import { waitForPostCondition } from '../dist/tools/post-condition.js';
import {
    CHALLENGE_INSPECT_SCRIPT,
    ChallengeTimeoutError,
    classifyChallengeSnapshot,
    waitForChallenge,
} from '../dist/tools/challenge.js';

function deferred() {
    let resolve;
    const promise = new Promise((done) => {
        resolve = done;
    });
    return { promise, resolve };
}

async function until(check, timeout = 8000, message = 'Synthetic condition was not observed') {
    const deadline = Date.now() + timeout;
    do {
        const result = await check();
        if (result) {
            return result;
        }
        await delay(10);
    } while (Date.now() < deadline);
    throw Error(message);
}

async function feedbackArtifacts(work, requestedOutput) {
    if (requestedOutput) {
        await mkdir(requestedOutput, { recursive: true });
    }
    const artifacts = requestedOutput ? await mkdtemp(path.join(path.resolve(requestedOutput), 'feedback-')) : work;
    const textOutput = `tmp:global-feedback-${randomUUID()}/paged-text.txt`;
    const textOutputDir = path.dirname((await resolveScopedOutputPath(textOutput, 'mcp-chrome')).absolutePath);
    return { artifacts, textOutput, textOutputDir };
}

test('feedback artifacts remain isolated across concurrent runs', async () => {
    const work = await mkdtemp(path.join(tmpdir(), 'feedback-artifact-test-'));
    try {
        const base = path.join(work, 'retained');
        const [first, second] = await Promise.all([feedbackArtifacts(work, base), feedbackArtifacts(work, base)]);
        assert.notEqual(first.artifacts, second.artifacts);
        assert.notEqual(first.textOutputDir, second.textOutputDir);
        await Promise.all([
            writeFile(path.join(first.artifacts, 'result.txt'), 'first'),
            writeFile(path.join(second.artifacts, 'result.txt'), 'second'),
        ]);
        await rm(first.artifacts, { recursive: true });
        assert.equal(await readFile(path.join(second.artifacts, 'result.txt'), 'utf8'), 'second');
        assert.equal((await feedbackArtifacts(work)).artifacts, work);
    } finally {
        await rm(work, { recursive: true, force: true });
    }
});

test('CSR-20-01 default event configuration waits for temporary selection restoration', async () => {
    const unified = getUnifiedSession();
    const saved = {
        extensionBridge: unified.extensionBridge,
        activeMode: unified.activeMode,
        cdpExplicitlySelected: unified.cdpExplicitlySelected,
    };
    let selected = '101';
    const targets = [];
    unified.extensionBridge = {
        isConnected: () => true,
        getCurrentTargetId: () => selected,
        listTargets: async () => [{ targetId: '101' }, { targetId: '202' }],
        selectPage: async (id) => {
            selected = id;
        },
        browserEvents: async (_action, _command, id) => {
            targets.push(id);
            return {};
        },
    };
    unified.activeMode = 'extension';
    unified.cdpExplicitlySelected = false;
    const entered = deferred(),
        release = deferred();
    try {
        const temporary = unified.withTabId('202', async () => {
            entered.resolve();
            await release.promise;
        });
        await entered.promise;
        const defaultEvent = unified.browserEvents('dialog', { op: 'watch' });
        await delay(0);
        assert.equal(targets.length, 0);
        const abort = new AbortController();
        const cancelled = unified.browserEvents('dialog', { op: 'watch' }, undefined, 1000, abort.signal);
        const rejected = assert.rejects(cancelled, /queued configuration cancelled/);
        abort.abort(new Error('queued configuration cancelled'));
        await rejected;
        assert.equal(targets.length, 0);
        release.resolve();
        await Promise.all([temporary, defaultEvent]);
        assert.deepEqual(targets, ['101']);
    } finally {
        release.resolve();
        Object.assign(unified, saved);
    }
});

test('CSR-20-03 built-in verification selects the backend retry contract', async () => {
    for (const backend of ['cdp', 'extension']) {
        let calls = 0;
        let refreshes = 0;
        const result = await waitForPostCondition(
            {
                getMode: () => backend,
                refreshPostConditionFrame: async (timeout) => {
                    assert.equal(backend, 'cdp');
                    assert.ok(timeout > 0 && timeout <= 500);
                    ++refreshes;
                },
                evaluate: async (_code, _mode, _timeout, _args, options) => {
                    assert.equal(options.staleContextRetry, backend === 'cdp' ? 'never' : 'readOnly');
                    if (++calls === 1) {
                        throw Error('Execution context was destroyed');
                    }
                    return 1;
                },
            },
            { selector: '#ready', timeout: 500, interval: 50 },
            'evaluate'
        );
        assert.equal(result.verificationStatus, 'matched');
        assert.equal(calls, 2);
        assert.equal(refreshes, backend === 'cdp' ? 1 : 0);
    }
});

test('F392 ordinary spinner and heading do not identify a JS challenge', () => {
    const generic = { tagName: 'DIV', getBoundingClientRect: () => ({ width: 40, height: 40 }), closest: () => null };
    const snapshot = vm.runInNewContext(CHALLENGE_INSPECT_SCRIPT, {
        document: {
            title: 'File differences',
            body: { innerText: 'File differences: checking your browser before accessing. Cloudflare test notes' },
            querySelectorAll: (selector) =>
                ['.lds-ring', 'div.vc div.text-box h2'].includes(selector) ? [generic] : [],
        },
        window: { getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }) },
        location: { href: 'https://example.com/diff' },
    });
    assert.equal(classifyChallengeSnapshot({ ...snapshot, inspected: true }, true), 'none');
});

test('F127 registered evaluate writes the complete object beyond the inline node limit without redispatch', async (t) => {
    const unified = getUnifiedSession();
    const output = `tmp:global-feedback-${randomUUID()}/evaluate.json`;
    const { absolutePath } = await resolveScopedOutputPath(output, 'mcp-chrome');
    const server = new McpServer({ name: 'file-output-fixture', version: '1.0.0' });
    const client = new Client({ name: 'file-output-client', version: '1.0.0' });
    const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
    const page = { targetId: '101', url: 'https://example.invalid/', title: 'Owned fixture' };
    const calls = [];
    const script = 'Object.fromEntries(Array.from({ length: 2500 }, (_, i) => [String(i), i]))';
    let pageValue;
    const lostOutput = new StructuredToolError(
        'EXECUTION_RESULT_UNKNOWN',
        'Owned object read timed out',
        'Read state',
        {
            actionExecuted: 'unknown',
            actionStatus: 'unknown',
            failureStage: 'rpc',
            retryable: false,
        }
    );
    let failObjectRead = false;
    t.mock.method(unified, 'getPageSnapshot', async () => page);
    t.mock.method(unified, 'listTargets', async () => [page]);
    t.mock.method(unified, 'listTopology', async () => null);
    t.mock.method(unified, 'getLiveState', async () => page);
    t.mock.method(unified, 'getChallengeState', async () => null);
    t.mock.method(unified, 'inspectChallenge', async () => ({ ...page, inspected: true }));
    const previous = {
        extensionBridge: unified.extensionBridge,
        activeMode: unified.activeMode,
        cdpExplicitlySelected: unified.cdpExplicitlySelected,
    };
    unified.activeMode = 'extension';
    unified.cdpExplicitlySelected = false;
    unified.extensionBridge = {
        isConnected: () => true,
        hasBrowserEventObservation: () => false,
        getState: () => page,
        getCurrentFrameId: () => 0,
        getCurrentTargetId: () => page.targetId,
        debuggerSend: async (method, params, _tabId, _timeout, userAction) => {
            calls.push(method);
            if (userAction === 'evaluate') {
                unified.tabLockContext.getStore().userAction.dispatched = true;
            }
            switch (method) {
                case 'Runtime.evaluate':
                    assert.equal(params.expression, script);
                    pageValue = vm.runInNewContext(params.expression);
                    return { result: { type: 'object', objectId: 'owned' } };
                case 'Runtime.getProperties':
                    assert.equal(params.objectId, 'owned');
                    if (failObjectRead) {
                        throw lostOutput;
                    }
                    return {
                        result: Object.entries(pageValue).map(([name, value]) => ({
                            name,
                            enumerable: true,
                            value: { type: 'number', value },
                        })),
                    };
                case 'Runtime.releaseObject':
                    assert.equal(params.objectId, 'owned');
                    return {};
                default:
                    assert.fail(`Unexpected native command: ${method}`);
            }
        },
    };
    let cwdOutputDir;
    try {
        registerEvaluateTool(server);
        registerExtractTool(server);
        registerCookiesTool(server);
        registerLogsTool(server);
        await server.connect(serverTransport);
        await client.connect(clientTransport);
        const { tools } = await client.listTools();
        for (const [name, fields] of [
            ['evaluate', ['scriptFile', 'output']],
            ['extract', ['compareWith', 'diffOutput', 'output']],
            ['cookies', ['output']],
            ['logs', ['output']],
        ]) {
            const schema = tools.find((tool) => tool.name === name).inputSchema;
            for (const field of fields) {
                assert.match(schema.properties[field].description, /cwd:.*MCP 服务进程的工作目录/);
            }
        }
        const evaluate = (args) => client.callTool({ name: 'evaluate', arguments: { script, timeout: 3000, ...args } });
        const inline = await evaluate({});
        assert.equal(inline.isError, true, inline.content[0].text);
        assert.equal(
            JSON.parse(inline.content[0].text).error.code,
            'EVALUATE_RESULT_TOO_LARGE',
            inline.content[0].text
        );
        const expectedCalls = ['Runtime.evaluate', 'Runtime.getProperties', 'Runtime.releaseObject'];
        assert.deepEqual(calls.splice(0), expectedCalls);
        const saved = await evaluate({ output });
        assert.notEqual(saved.isError, true, saved.content[0].text);
        const result = JSON.parse(saved.content[0].text);
        assert.equal(result.output, absolutePath);
        assert.equal(result.actionStatus, 'completed');
        assert.deepEqual(JSON.parse(await readFile(absolutePath, 'utf8')), { ...pageValue });
        assert.equal(Object.keys(pageValue).length, 2500);
        assert.deepEqual(calls.splice(0), expectedCalls);

        cwdOutputDir = await mkdtemp(path.join(process.cwd(), '.mcp-chrome-output-'));
        const prefix = `cwd:${path.basename(cwdOutputDir)}`;
        await writeFile(path.join(cwdOutputDir, 'script.js'), script);
        const cwdResult = await evaluate({
            script: undefined,
            scriptFile: `${prefix}/script.js`,
            output: `${prefix}/evaluate.json`,
        });
        assert.notEqual(cwdResult.isError, true, cwdResult.content[0].text);
        const cwdPath = JSON.parse(cwdResult.content[0].text).output;
        assert.equal(cwdPath, path.join(await realpath(cwdOutputDir), 'evaluate.json'));
        assert.deepEqual(JSON.parse(await readFile(cwdPath, 'utf8')), { ...pageValue });
        assert.deepEqual(calls.splice(0), expectedCalls);

        failObjectRead = true;
        const lost = await evaluate({});
        const body = JSON.parse(lost.content[0].text);
        assert.equal(lost.isError, true);
        assert.equal(body.actionStatus, 'completed');
        assert.equal(body.failureStage, 'output');
        assert.equal(body.retryable, false);
        assert.equal(body.error.code, lostOutput.code);
        assert.equal(body.error.message, lostOutput.message);
        assert.equal(body.error.context.actionStatus, undefined);
        assert.deepEqual(body.error.context.auxiliaryAction, {
            stage: 'output',
            code: lostOutput.code,
            ...lostOutput.context,
        });
        assert.deepEqual(calls, expectedCalls);
    } finally {
        Object.assign(unified, previous);
        await Promise.allSettled([client.close(), server.close()]);
        await rm(path.dirname(absolutePath), { recursive: true, force: true });
        if (cwdOutputDir) {
            await rm(cwdOutputDir, { recursive: true, force: true });
        }
    }
});

test('N034 distinguishes an interrupted script from a completed script whose result was lost', async () => {
    const lostEvaluation = new CDPError('Runtime.evaluate: Inspected target navigated or closed', {
        method: 'Runtime.evaluate',
        nativeSource: 'chrome.debugger',
        errorSource: 'context',
    });
    assert.deepEqual(classifyEvaluateFailure(lostEvaluation), {
        actionExecuted: 'unknown',
        actionStatus: 'unknown',
        failureStage: 'action',
        retryable: false,
    });
    setErrorPageContext(lostEvaluation, { contextPhase: 'preparation' });
    assert.equal(classifyEvaluateFailure(lostEvaluation).actionStatus, 'not_started');

    const unified = getUnifiedSession();
    const previous = unified.extensionBridge;
    const reads = [];
    const lostResult = new CDPError('Runtime.getProperties: Could not find object with given id', {
        method: 'Runtime.getProperties',
        errorSource: 'context',
    });
    unified.extensionBridge = {
        debuggerSend: async (method) => {
            reads.push(method);
            if (method === 'Runtime.getProperties') {
                throw lostResult;
            }
            return {};
        },
    };
    try {
        await assert.rejects(
            unified.materializeCdpResult({ type: 'object', objectId: 'owned' }, 1000, false, 'evaluate'),
            (error) => {
                assert.equal(error, lostResult);
                assert.deepEqual(classifyEvaluateFailure(error), {
                    actionExecuted: true,
                    actionStatus: 'completed',
                    failureStage: 'output',
                    retryable: false,
                });
                return true;
            }
        );
        assert.deepEqual(reads, ['Runtime.getProperties', 'Runtime.releaseObject']);
    } finally {
        unified.extensionBridge = previous;
    }
});

test(
    'CSR-20-02/03/04 and E06 native CDP paths retain semantic targets frame clips and in-flight terminals',
    { skip: !process.env.CHROME_PATH },
    async () => {
        const work = await mkdtemp(path.join(tmpdir(), 'chrome-feedback-'));
        const requestedOutput = process.env.MCP_CHROME_FEEDBACK_OUTPUT_DIR;
        const { artifacts, textOutput, textOutputDir } = await feedbackArtifacts(work, requestedOutput);
        if (requestedOutput) {
            console.log(`Global feedback artifacts: ${artifacts}`);
        }
        let slowResponse;
        let probeResponse;
        const http = createServer(
            (
                /** @type {import('node:http').IncomingMessage} */ request,
                /** @type {import('node:http').ServerResponse} */ response
            ) => {
                if (request.url === '/probe-slow') {
                    probeResponse = response;
                    return;
                }
                if (request.url === '/slow') {
                    slowResponse = response;
                    return;
                }
                response.setHeader('Content-Type', 'text/html');
                if (request.url === '/frame') {
                    response.end(
                        '<body style="margin:0"><button ' +
                            'style="position:absolute;left:20px;top:30px;' +
                            'width:40px;height:30px;background:red" id="ready">' +
                            'Save<img alt="save"></button>'
                    );
                } else {
                    response.end(
                        '<body style="margin:0"><script type="application/json">{"text":"Network status"}</script>' +
                            '<p>Network status</p><button>Delete<img alt="delete"></button><button aria-label="Save">' +
                            'Save<img alt="save"></button><iframe id="owned" ' +
                            'src="/frame" style="position:absolute;left:500px;' +
                            'top:200px;width:300px;height:150px;border:0">' +
                            '</iframe>'
                    );
                }
            }
        );
        await new Promise((resolve) => http.listen(0, '127.0.0.1', () => resolve(undefined)));
        const browser = spawn(
            process.env.CHROME_PATH,
            [
                '--headless=new',
                '--no-sandbox',
                '--disable-gpu',
                '--disable-background-networking',
                '--remote-debugging-port=0',
                `--user-data-dir=${work}`,
                'about:blank',
            ],
            { stdio: 'ignore' }
        );
        let launchError;
        browser.once('error', (error) => {
            launchError = error;
        });
        const browserClosed = new Promise((resolve) => browser.once('close', () => resolve(undefined)));
        const session = getSession(),
            unified = getUnifiedSession();
        const saved = {
            extensionBridge: unified.extensionBridge,
            activeMode: unified.activeMode,
            cdpExplicitlySelected: unified.cdpExplicitlySelected,
        };
        try {
            const port = await until(
                async () => {
                    if (launchError) {
                        throw launchError;
                    }
                    if (browser.exitCode !== null || browser.signalCode !== null) {
                        throw Error(
                            `Chrome exited before publishing DevToolsActivePort: ${browser.exitCode ?? browser.signalCode}`
                        );
                    }
                    try {
                        return Number(
                            (await readFile(path.join(work, 'DevToolsActivePort'), { encoding: 'utf8' })).split('\n')[0]
                        );
                    } catch (error) {
                        if (error.code !== 'ENOENT' && error.code !== 'EBUSY') {
                            throw error;
                        }
                    }
                },
                30_000,
                'Chrome did not publish DevToolsActivePort within 30 seconds'
            );
            await session.connect({ port, stealth: 'off' });
            unified.extensionBridge = null;
            unified.activeMode = 'cdp';
            unified.cdpExplicitlySelected = true;
            const base = `http://127.0.0.1:${http.address().port}`;
            await session.navigate(base);
            const initial = session.getCurrentTargetId();
            await nativeEvaluateResult(session);
            let manage;
            registerManageTool({
                registerTool: (_name, _schema, callback) => {
                    manage = callback;
                },
            });
            const originalUserAgent = await session.evaluate('navigator.userAgent');
            assert.equal((await manage({ action: 'userAgent', userAgent: 'Owned synthetic UA' })).isError, undefined);
            assert.equal(await session.evaluate('navigator.userAgent'), 'Owned synthetic UA');
            assert.equal((await manage({ action: 'userAgent', userAgent: '' })).isError, undefined);
            assert.equal(await session.evaluate('navigator.userAgent'), originalUserAgent);
            let wait;
            registerWaitTool({
                registerTool: (_name, _schema, handler) => {
                    wait = handler;
                },
            });
            const navigationTimeout = await wait({ for: 'navigation', timeout: 100 });
            const navigationBody = JSON.parse(navigationTimeout.content[0].text);
            assert.equal(navigationTimeout.isError, true);
            assert.equal(navigationBody.error.code, 'NAVIGATION_TIMEOUT');
            assert.equal(navigationBody.pageContext.after.targetId, initial);
            assert.equal(navigationBody.pageContext.defaultTargetChanged, false);
            const visibleText = await wait({
                for: 'element',
                state: 'visible',
                target: { text: 'Network status' },
                timeout: 1500,
            });
            assert.equal(JSON.parse(visibleText.content[0].text).success, true, JSON.stringify(visibleText));
            let extract;
            registerExtractTool({
                registerTool: (_name, _schema, handler) => {
                    extract = handler;
                },
            });
            const html = await extract({
                type: 'html',
                images: 'info',
                target: { role: 'button', name: 'Save', exact: true },
            });
            assert.equal(html.isError, undefined, JSON.stringify(html));
            const body = JSON.parse(html.content.find((entry) => entry.type === 'text').text);
            assert.match(body.content, /alt="save"/);
            assert.doesNotMatch(body.content, /Delete/);
            const fullText = JSON.parse((await extract({ type: 'text' })).content[0].text);
            assert.equal(fullText.offset, undefined);
            const pageText = JSON.parse((await extract({ type: 'text', offset: 5, maxChars: 17 })).content[0].text);
            assert.equal(pageText.content, fullText.content.slice(5, 22));
            assert.equal(pageText.nextOffset, fullText.content.length > 22 ? 22 : null);
            assert.equal(pageText.totalLength, fullText.content.length);
            const filePage = JSON.parse(
                (await extract({ type: 'text', maxChars: 4, output: textOutput })).content[0].text
            );
            assert.equal(await readFile(filePage.output, { encoding: 'utf8' }), fullText.content.slice(0, 4));
            await copyFile(filePage.output, path.join(artifacts, 'paged-text.txt'));
            const endPage = JSON.parse(
                (await extract({ type: 'text', offset: fullText.content.length, maxChars: 4 })).content[0].text
            );
            assert.equal(endPage.content, '');
            assert.equal(endPage.nextOffset, null);
            await session.evaluate(`(() => {
                const text = document.createElement('p');
                text.id = 'unicode-window';
                text.textContent = 'A😃B';
                document.body.append(text);
            })()`);
            const readWindow = async (offset, maxChars, output) => {
                const result = await extract({
                    type: 'text',
                    target: { css: '#unicode-window' },
                    offset,
                    maxChars,
                    output,
                });
                return JSON.parse(result.content[0].text);
            };
            const prefix = await readWindow(0, 2);
            assert.equal(prefix.content, 'A');
            assert.equal(prefix.nextOffset, 1);
            const savedWindow = await readWindow(0, 2, textOutput);
            assert.equal(await readFile(savedWindow.output, 'utf8'), prefix.content);
            assert.equal(savedWindow.nextOffset, prefix.nextOffset);
            const emoji = await readWindow(prefix.nextOffset, 2);
            assert.equal(emoji.content, '😃');
            assert.equal(emoji.nextOffset, 3);
            assert.equal(emoji.totalLength, 4);
            const inside = await readWindow(2, 2);
            assert.equal(inside.offset, 1);
            assert.equal(inside.content, emoji.content);
            const tooSmall = await readWindow(prefix.nextOffset, 1);
            assert.equal(tooSmall.error.code, 'INVALID_ARGUMENT');
            assert.equal(tooSmall.error.context.minimumMaxChars, 2);
            const suffix = await readWindow(emoji.nextOffset, 1);
            assert.equal(suffix.nextOffset, null);
            assert.equal(prefix.content + emoji.content + suffix.content, 'A😃B');
            await session.evaluate(`document.querySelector('#unicode-window').remove()`);
            await session.evaluate(
                '(() => {\n                ' +
                    "document.body.style.height='2000px';\n         " +
                    "       const box=document.createElement('div')" +
                    ";box.id='overflow-box';\n                " +
                    "box.style.cssText='position:absolute;" +
                    'left:40px;top:80px;width:180px;height:100px;' +
                    'overflow:auto;border:4px solid black;' +
                    "scrollbar-width:none';\n                " +
                    'box.innerHTML=\'<table id="overflow-table" ' +
                    'style="width:600px;height:500px;' +
                    'background:rgb(0,120,220);' +
                    'border-collapse:collapse"><tr><td>Rendered ' +
                    "table region</td></tr></table>';\n             " +
                    '   document.body.append(box);' +
                    'box.scrollLeft=70;box.scrollTop=90;' +
                    'window.scrollTo(0,20);return true;\n           ' +
                    ' })()'
            );
            const geometryBefore = await session.evaluate(
                '({width:innerWidth,height:innerHeight,scrollX,' +
                    'scrollY,left:document.querySelector("#overflow-box' +
                    '").scrollLeft,top:document.querySelector("#overflo' +
                    'w-box").scrollTop})'
            );
            const overflow = await extract({ type: 'screenshot', target: { css: '#overflow-table' } });
            assert.equal(overflow.isError, undefined, JSON.stringify(overflow));
            const overflowMetadata = JSON.parse(overflow.content[0].text).metadata;
            assert.deepEqual(overflowMetadata.clip, { x: 44, y: 84, width: 180, height: 100 });
            assert.equal(overflowMetadata.clippedToVisibleArea, true);
            assert.deepEqual(
                await session.evaluate(
                    '({width:innerWidth,height:innerHeight,scrollX,' +
                        'scrollY,left:document.querySelector("#overflow-box' +
                        '").scrollLeft,top:document.querySelector("#overflo' +
                        'w-box").scrollTop})'
                ),
                geometryBefore
            );
            await writeFile(
                path.join(artifacts, 'global-feedback-overflow.png'),
                Buffer.from(overflow.content.find((entry) => entry.type === 'image').data, 'base64')
            );
            await unified.withTabId(undefined, () =>
                unified.withFrame('#owned', async () => {
                    const verified = await waitForPostCondition(
                        unified,
                        { selector: '#ready', timeout: 1000 },
                        'evaluate'
                    );
                    assert.equal(verified.verificationStatus, 'matched');
                })
            );
            const screenshot = await extract({
                type: 'screenshot',
                frame: '#owned',
                target: { css: '#ready' },
                timeout: 8000,
            });
            assert.equal(screenshot.isError, undefined, JSON.stringify(screenshot));
            const { metadata } = JSON.parse(screenshot.content.find((entry) => entry.type === 'text').text);
            assert.equal(metadata.clip.x, 520);
            assert.equal(metadata.clip.y, 230);
            assert.equal(metadata.clip.width, 40);
            assert.equal(metadata.clip.height, 30);
            const image = screenshot.content.find((entry) => entry.type === 'image');
            if (image) {
                await writeFile(path.join(artifacts, 'global-feedback-frame.png'), Buffer.from(image.data, 'base64'));
            }
            await session.evaluate('void fetch("/slow"); true');
            await until(
                () => slowResponse && [...session.requestMap.values()].some((entry) => entry.url.endsWith('/slow'))
            );
            const other = await session.newPage();
            await session.selectPage(initial);
            await unified.withTabId(other.targetId, async () => {
                slowResponse.end('complete');
                await until(() =>
                    session.targetLogs.get(initial)?.network.some((entry) => entry.url.endsWith('/slow'))
                );
            });
            const terminal = session.networkRequests.find((entry) => entry.url.endsWith('/slow'));
            assert.equal(terminal.status, 200);
            assert.equal(terminal.errorText, undefined);
            await session.selectPage(other.targetId);
            await session.navigate(base);
            await session.selectPage(initial);
            const navigationCases = [];
            for (const selection of [
                { name: 'default-frame', frame: '#owned' },
                { name: 'explicit-current-frame', targetId: initial, frame: '#owned' },
                { name: 'explicit-other', targetId: other.targetId },
                { name: 'explicit-other-frame', targetId: other.targetId, frame: '#owned' },
            ]) {
                for (const outcome of ['timeout', 'success', 'cancel']) {
                    const controller = new AbortController();
                    const requests = [];
                    const preparation = [];
                    const native = session.cdp;
                    const savedSend = native.send;
                    const savedWait = session.waitForNavigation;
                    if (selection.frame && (!selection.targetId || selection.targetId === initial)) {
                        const previous = await session.resolveFrame('#owned');
                        session.setCurrentFrameId(previous.frameId);
                    }
                    const previousFrame = session.getCurrentFrameId();
                    let mainScope;
                    let navigation;
                    native.send = function (method, params, ...rest) {
                        const scope = unified.tabLockContext.getStore();
                        const request = {
                            method,
                            params,
                            scopeDeadline: scope?.deadline,
                            hasOriginalSignal: scope?.signal === controller.signal,
                            phase: mainScope ? 'waiting-or-after' : 'preparation',
                            at: Date.now(),
                        };
                        requests.push(request);
                        if (!mainScope) {
                            preparation.push(request);
                        }
                        return savedSend.call(this, method, params, ...rest);
                    };
                    session.waitForNavigation = function (...args) {
                        mainScope = unified.tabLockContext.getStore();
                        assert.equal(mainScope.signal, controller.signal);
                        assert.equal(this.currentTargetId, selection.targetId ?? initial);
                        assert.ok(args[0] > 0 && args[0] <= 300);
                        if (selection.frame) {
                            assert.notEqual(this.getCurrentFrameId(), 0);
                            assert.equal(unified.currentFrameContext.backend, 'cdp');
                        }
                        const operation = savedWait.apply(this, args);
                        if (outcome === 'success') {
                            navigation = native.send(
                                'Page.navigate',
                                { url: `${base}/#${selection.name}` },
                                this.sessionId
                            );
                            navigation.catch(() => {});
                        } else if (outcome === 'cancel') {
                            globalThis.queueMicrotask(() =>
                                controller.abort(new Error('synthetic native cancellation'))
                            );
                        }
                        return operation;
                    };
                    const { name, ...args } = selection;
                    try {
                        const response = await wait(
                            { for: 'navigation', timeout: 300, ...args },
                            { signal: controller.signal }
                        );
                        const body = JSON.parse(response.content[0].text);
                        navigationCases.push({ selection: name, outcome, body, requests });
                        assert.ok(mainScope, JSON.stringify(body));
                        assert.ok(preparation.length > 0);
                        for (const request of preparation) {
                            assert.equal(request.scopeDeadline, mainScope.deadline, request.method);
                            assert.equal(request.hasOriginalSignal, true);
                        }
                        assert.equal(body.pageContext.defaultTargetChanged, false);
                        assert.equal(session.getCurrentTargetId(), initial);
                        assert.equal(session.getCurrentFrameId(), previousFrame);
                        assert.equal(unified.currentFrameOffset, null);
                        assert.equal(unified.currentFrameContext, undefined);
                        if (outcome === 'cancel') {
                            assert.equal(response.isError, true);
                            assert.match(body.error.message, /cancell/i);
                            assert.equal(body.pageContext.after, null);
                            assert.ok(
                                !requests.some(
                                    (request) =>
                                        request.method === 'Target.getTargetInfo' &&
                                        request.phase === 'waiting-or-after' &&
                                        request.hasOriginalSignal
                                ),
                                'Cancellation prevents final reads under the cancelled owner'
                            );
                        } else {
                            assert.equal(body.pageContext.after.targetId, selection.targetId ?? initial);
                            const finalRead = requests
                                .filter((request) => request.method === 'Target.getTargetInfo')
                                .at(-1);
                            assert.ok(finalRead.scopeDeadline > mainScope.deadline);
                            assert.ok(finalRead.scopeDeadline <= mainScope.deadline + 1000);
                            assert.equal(finalRead.hasOriginalSignal, true);
                            if (outcome === 'timeout') {
                                assert.equal(response.isError, true);
                                assert.equal(body.error.code, 'NAVIGATION_TIMEOUT');
                            } else {
                                assert.equal(response.isError, undefined, JSON.stringify(body));
                                assert.equal(body.success, true);
                            }
                        }
                        if (selection.targetId && selection.targetId !== initial) {
                            assert.equal(body.pageContext.targetRestoration.status, 'restored');
                        }
                        assert.equal(
                            requests.filter((request) => request.method === 'Page.navigate').length,
                            outcome === 'success' ? 1 : 0
                        );
                        if (previousFrame !== 0) {
                            assert.equal(await session.evaluate('location.pathname'), '/frame');
                        }
                    } finally {
                        session.waitForNavigation = savedWait;
                        native.send = savedSend;
                        await navigation;
                        session.setCurrentFrameId(0);
                        await writeFile(
                            path.join(artifacts, 'navigation-phase-cases.json'),
                            JSON.stringify(navigationCases, null, 2) + '\n'
                        );
                    }
                }
            }
            const native = session.cdp;
            const rawTarget = await native.send('Target.createTarget', { url: base + '/frame' });
            const { sessionId: rawSession } = await native.send('Target.attachToTarget', {
                targetId: rawTarget.targetId,
                flatten: true,
            });
            await until(
                async () =>
                    (
                        await native.send(
                            'Runtime.evaluate',
                            { expression: 'location.href', returnByValue: true },
                            rawSession
                        )
                    ).result.value ===
                    base + '/frame'
            );
            const lateStarts = [],
                lateEnds = [];
            native.onEvent('Network.requestWillBeSent', (event, sid) => {
                if (sid === rawSession) {
                    lateStarts.push(event);
                }
            });
            native.onEvent('Network.loadingFinished', (event, sid) => {
                if (sid === rawSession) {
                    lateEnds.push(event);
                }
            });
            await native.send('Runtime.evaluate', { expression: 'void fetch("/probe-slow")' }, rawSession);
            await until(() => probeResponse);
            await native.send('Network.enable', {}, rawSession);
            await delay(100);
            const replayed = lateStarts.some((event) => event.request.url.endsWith('/probe-slow'));
            probeResponse.end('native late observation');
            await until(() => lateEnds.length > 0);
            await session.evaluate(
                'window.__rootPointer=null;' +
                    'addEventListener("pointermove",e=>' +
                    'window.__rootPointer={clientX:e.clientX,' +
                    'screenX:e.screenX},{once:true});true'
            );
            await native.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 100, y: 100 }, session.sessionId);
            const rootPointer = await until(() => session.evaluate('window.__rootPointer'));
            await session.evaluate(
                'Object.assign(document.querySelector("#owned").sty' +
                    'le,{transformOrigin:"0 0",transform:"scale(2)"});' +
                    'true'
            );
            await unified.withFrame('#owned', () =>
                session.evaluate(
                    'window.__childPointer=null;' +
                        'addEventListener("pointermove",e=>' +
                        'window.__childPointer={clientX:e.clientX,' +
                        'screenX:e.screenX,trusted:e.isTrusted},' +
                        '{once:true});true'
                )
            );
            await native.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 540, y: 260 }, session.sessionId);
            const childPointer = await until(() =>
                unified.withFrame('#owned', () => session.evaluate('window.__childPointer'))
            );
            assert.equal(childPointer.trusted, true);
            const translatedOrigin = childPointer.screenX - (childPointer.clientX + 500);
            const nativeOrigin = rootPointer.screenX - rootPointer.clientX;
            assert.notEqual(translatedOrigin, nativeOrigin);
            await writeFile(
                path.join(artifacts, 'global-feedback-candidates.json'),
                JSON.stringify(
                    {
                        F1229_01: navigationBody,
                        CE_CAND01: { replayed, starts: lateStarts.length, terminals: lateEnds.length },
                        CE_CAND02: { rootPointer, childPointer, nativeOrigin, translatedOrigin },
                    },
                    null,
                    2
                )
            );
            await nativeCookieScope(session, base, other.targetId);
        } finally {
            slowResponse?.end();
            probeResponse?.end();
            try {
                await session.close();
            } finally {
                Object.assign(unified, saved);
                if (browser.pid && browser.exitCode === null && browser.signalCode === null) {
                    browser.kill();
                }
                await browserClosed;
                await new Promise((resolve) => http.close(resolve));
                await rm(textOutputDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
                await rm(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
                if (requestedOutput) {
                    await writeFile(
                        path.join(artifacts, 'native-resource-state.json'),
                        JSON.stringify(
                            {
                                browserPid: browser.pid,
                                browserClosed: true,
                                exitCode: browser.exitCode,
                                signalCode: browser.signalCode,
                                httpListening: http.listening,
                                sessionConnected: session.isConnected(),
                                profile: work,
                                profileRemoved: true,
                            },
                            null,
                            2
                        ) + '\n'
                    );
                }
            }
        }
    }
);

async function nativeEvaluateResult(session) {
    let evaluate;
    registerEvaluateTool({
        registerTool: (_name, _schema, handler) => {
            evaluate = handler;
        },
    });
    const call = async (args) => {
        const response = await evaluate({ mode: 'precise', timeout: 3000, ...args });
        return JSON.parse(response.content[0].text);
    };
    const native = session.cdp;
    const original = native.send;
    const groups = new Map();
    native.send = async function (method, params, sessionId, ...rest) {
        const reply = await original.call(this, method, params, sessionId, ...rest);
        if (params?.objectGroup?.startsWith('mcp-evaluate-')) {
            const steps = groups.get(params.objectGroup) ?? [];
            steps.push({ method, sessionId });
            groups.set(params.objectGroup, steps);
        }
        return reply;
    };
    try {
        for (const frame of [undefined, '#owned']) {
            const dom = await call({
                frame,
                script: '(globalThis.fixtureEvaluateRuns = (globalThis.fixtureEvaluateRuns ?? 0) + 1, document.body)',
            });
            assert.equal(dom.error?.code, 'NON_SERIALIZABLE_EVALUATE_RESULT', JSON.stringify(dom));
            assert.equal(dom.failureStage, 'output');
            assert.equal(dom.actionExecuted, true);
            assert.equal(dom.actionStatus, 'completed');
            assert.equal(dom.retryable, false);
            const json = await call({
                frame,
                script: '(input) => ({ input, runs: fixtureEvaluateRuns })',
                args: [[1, null]],
            });
            assert.deepEqual(json.result, { input: [1, null], runs: 1 }, JSON.stringify(json));
        }
        const thrown = await call({ script: '(() => { throw new Error("fixture evaluation error"); })()' });
        assert.match(thrown.error?.message, /fixture evaluation error/);
        assert.equal(thrown.failureStage, 'action');
        await until(
            () =>
                groups.size === 5 &&
                [...groups.values()].every((steps) => steps.at(-1).method === 'Runtime.releaseObjectGroup')
        );
        assert.deepEqual(
            [...groups.values()].map((steps) => steps.map(({ method }) => method)),
            [
                ['Runtime.evaluate', 'Runtime.releaseObjectGroup'],
                ['Runtime.callFunctionOn', 'Runtime.callFunctionOn', 'Runtime.releaseObjectGroup'],
                ['Runtime.evaluate', 'Runtime.releaseObjectGroup'],
                ['Runtime.callFunctionOn', 'Runtime.callFunctionOn', 'Runtime.releaseObjectGroup'],
                ['Runtime.evaluate', 'Runtime.releaseObjectGroup'],
            ]
        );
        for (const steps of groups.values()) {
            assert.equal(new Set(steps.map(({ sessionId }) => sessionId)).size, 1);
        }
    } finally {
        native.send = original;
    }
}

async function nativeCookieScope(session, base, survivingTarget) {
    let cookies;
    registerCookiesTool({
        registerTool: (_name, _schema, handler) => {
            cookies = handler;
        },
    });
    const call = async (action, scope, value) => {
        const response = await cookies({ action, url: base, name: 'scoped-fixture', ...scope, value });
        return JSON.parse(response.content[0].text);
    };
    const native = session.cdp;
    const { browserContextId } = await native.send('Target.createBrowserContext');
    try {
        const { targetId } = await native.send('Target.createTarget', { url: base, browserContextId });
        await session.closePage(session.getCurrentTargetId());
        assert.equal(session.getCurrentTargetId(), null);
        const outside = { targetId: survivingTarget };
        assert.equal((await call('set', outside, 'outside')).success, true);
        for (const scope of [{ targetId }, { browserContextId }]) {
            assert.equal((await call('get', {})).error.code, 'SESSION_NOT_FOUND');
            assert.equal((await call('set', scope, 'inside')).success, true);
            assert.deepEqual(
                (await call('get', scope)).cookies.map(({ value }) => value),
                ['inside']
            );
            assert.equal((await call('delete', scope)).success, true);
            assert.equal((await call('get', scope)).count, 0);
            assert.equal((await call('set', scope, 'again')).success, true);
            assert.equal((await call('clear', scope)).count, 1);
            assert.equal((await call('get', scope)).count, 0);
            assert.deepEqual(
                (await call('get', outside)).cookies.map(({ value }) => value),
                ['outside']
            );
            assert.equal(session.getCurrentTargetId(), null);
        }
    } finally {
        await native.send('Target.disposeBrowserContext', { browserContextId });
    }
}

test('F257/258 and I-01 redact sensitive URL parameters in logs and formatted errors', () => {
    const url = 'https://example.invalid/api?token=sample-marker&%4aWT=sample-jwt-marker&safe=1';
    const text = `Failed at ${url}`;
    const log = sanitizeUrlRecord({ url, text, level: 'error' });
    const expected = 'https://example.invalid/api?token=[REDACTED]&%4aWT=[REDACTED]&safe=1';
    assert.equal(log.url, expected);
    assert.equal(log.text, `Failed at ${expected}`);
    assert.deepEqual(log.redactedQueryParameters, ['token', 'JWT']);
    assert.doesNotMatch(formatErrorResponse(new Error(text)).content[0].text, /sample-(?:jwt-)?marker/);
});

test('F371 screenshot budget reports its typed limits', () => {
    assert.throws(
        () => assertScreenshotBudget(20000, 1),
        (error) => {
            assert.equal(error.code, 'SCREENSHOT_BUDGET_EXCEEDED');
            assert.equal(error.context.maxDimension, 16384);
            return true;
        }
    );
});

test('F090/F187/F397 unobserved inspection timeouts preserve main and unknown read states', async () => {
    for (const actionStatus of ['not_started', 'completed']) {
        for (const nativeState of ['not_started', 'unknown']) {
            const host = {
                getMode: () => 'cdp',
                getState: () => ({ title: 'Ordinary page' }),
                getChallengeState: async () => {
                    throw setErrorSource(
                        new TimeoutError('Native inspection acknowledgement unavailable', {
                            actionExecuted: nativeState === 'unknown' ? 'unknown' : false,
                            actionStatus: nativeState,
                        }),
                        'protocol'
                    );
                },
            };
            await assert.rejects(waitForChallenge(host, { action: 'evaluate', actionStatus, timeout: 50 }), (error) => {
                assert.equal(error.code, 'TIMEOUT');
                assert.ok(!(error instanceof ChallengeTimeoutError));
                assert.equal(error.context.actionStatus, actionStatus);
                assert.equal(error.context.actionExecuted, actionStatus === 'completed');
                assert.equal(error.context.verificationActionStatus, nativeState);
                assert.equal(error.context.verificationActionExecuted, nativeState === 'unknown' ? 'unknown' : false);
                assert.equal(error.context.verificationStatus, 'unavailable');
                const publicResult = error.toJSON();
                assert.equal(publicResult.actionStatus, actionStatus);
                assert.equal(publicResult.actionExecuted, actionStatus === 'completed');
                assert.equal(publicResult.verificationActionStatus, nativeState);
                assert.equal(publicResult.autoRetry, false);
                assert.equal(error.context.challengeState, 'unverified');
                return true;
            });
        }
    }
    const headerHost = {
        getMode: () => 'cdp',
        getState: () => ({ title: 'Ordinary page' }),
        getChallengeState: async () => ({ state: 'pending' }),
        getLiveState: () => new Promise(() => {}),
    };
    await assert.rejects(
        waitForChallenge(headerHost, { action: 'input', actionStatus: 'completed', timeout: 20 }),
        (error) => {
            assert.ok(error instanceof ChallengeTimeoutError);
            assert.equal(error.challengeKind, 'js');
            assert.equal(error.actionStatus, 'completed');
            return true;
        }
    );
});
