import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const expectedTools = `
    analyze_heapsnapshot_contexts click click_at close_heapsnapshot close_page compare_heapsnapshots
    configure_webauthn drag emulate evaluate_script execute_3p_developer_tool execute_webmcp_tool fill
    fill_form get_console_message get_css_styles get_heapsnapshot_class_nodes get_heapsnapshot_details
    get_heapsnapshot_dominators get_heapsnapshot_duplicate_strings get_heapsnapshot_edges
    get_heapsnapshot_object_details get_heapsnapshot_retainers get_heapsnapshot_retaining_paths
    get_heapsnapshot_summary get_network_request handle_dialog hover install_extension lighthouse_audit
    list_3p_developer_tools list_console_messages list_extensions list_network_requests list_pages
    list_webmcp_tools mock_network navigate_page new_page performance_analyze_custom_track
    performance_analyze_insight performance_start_trace
    performance_stop_trace press_key query_heapsnapshot_objects reload_extension remove_network_mock
    resize_page screencast_start screencast_stop select_page set_logpoints take_heapsnapshot take_screenshot
    take_snapshot trigger_extension_action type_text uninstall_extension upload_file wait_for
`
    .trim()
    .split(/\s+/)
    .sort();

const text = (result) =>
    result.content
        .filter((block) => block.type === 'text')
        .map((block) => block.text)
        .join('\n');
const json = (result) => JSON.parse(text(result));
const evaluated = (result) => JSON.parse(/```json\s*([\s\S]+?)```/.exec(text(result))[1]);

async function diagnosticClient(t, executable) {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'devtools-test-')));
    const workspace = join(root, 'authorized workspace');
    const home = join(root, 'home');
    const temp = join(
        root,
        process.platform === 'linux' ? 'private temp with a path longer than a Chrome singleton socket' : 'private temp'
    );
    await Promise.all([mkdir(workspace), mkdir(temp), mkdir(home)]);
    const bootstrap = join(root, 'upstream-debug.mjs');
    await writeFile(
        bootstrap,
        String.raw`import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { statSync } from 'node:fs';
import path from 'node:path';
const spawn = childProcess.spawn;
childProcess.spawn = (command, args, options) => {
    if (args?.some((arg) => /[\\/]chrome-devtools-mcp\.js$/.test(arg))) {
        if (process.platform === 'win32') {
            for (const [name, folder] of [['APPDATA', 'Roaming'], ['LOCALAPPDATA', 'Local']]) {
                const expected = path.join(options.env.USERPROFILE, 'AppData', folder);
                assert.equal(options.env[name], expected);
                assert.ok(statSync(expected).isDirectory());
            }
        }
        options = {
            ...options,
            env: {
                ...options.env,
                NODE_DEBUG: 'puppeteer:browsers:launcher,puppeteer:protocol:SEND*',
                NODE_OPTIONS: '--import=' + import.meta.url,
            },
        };
    }
    const child = spawn(command, args, options);
    if (args?.includes('--remote-debugging-pipe')) {
        child.stderr?.on('data', (data) => process.stderr.write(data));
        child.once('exit', (code, signal) => console.error('[owned Chrome exit]', { pid: child.pid, code, signal }));
    }
    return child;
};
`
    );
    const client = new Client({ name: 'devtools-regression', version: '1.0.0' });
    const transport = new StdioClientTransport({
        command: process.execPath,
        args: [
            `--import=${pathToFileURL(bootstrap).href}`,
            fileURLToPath(new URL('../dist/index.js', import.meta.url)),
        ],
        cwd: workspace,
        stderr: 'pipe',
        env: {
            HOME: home,
            USERPROFILE: home,
            APPDATA: home,
            LOCALAPPDATA: home,
            TMPDIR: temp,
            TEMP: temp,
            TMP: temp,
            CHROME_PATH: executable,
            MCP_CHROME_DEVTOOLS_WORKSPACE: workspace,
            MCP_CHROME_ALLOW_INSECURE_NO_TOKEN: '0',
            MCP_CHROME_PAIRING_TOKEN: 'synthetic-devtools-test-token',
        },
    });
    let stderr = '';
    transport.stderr.on('data', (data) => {
        stderr = (stderr + data).slice(-65_536);
    });
    t.after(async () => {
        await client.close();
        await rm(root, { recursive: true, force: true, maxRetries: 3 });
    });
    await client.connect(transport);
    const tools = await client.listTools();
    assert.ok(
        tools.tools.some(({ name }) => name === 'devtools'),
        stderr
    );
    const request = (args, options = {}) =>
        client.callTool({ name: 'devtools', arguments: args }, undefined, {
            timeout: 150_000,
            ...options,
        });
    const homeBeforeList = (await readdir(home)).sort();
    const listed = await request({ action: 'list', pageSize: 1 });
    const diagnostic = `${text(listed)}\n${stderr}`;
    assert.notEqual(listed.isError, true, diagnostic);
    const { artifacts, workspace: reportedWorkspace } = json(listed);
    assert.equal(reportedWorkspace, workspace, diagnostic);
    assert.equal(dirname(artifacts), join(temp, 'claude-tools', 'mcp-chrome-devtools'));
    return {
        close: () => client.close(),
        request,
        diagnostics: () => stderr,
        root,
        home,
        homeBeforeList,
        workspace,
        temp,
        artifacts,
    };
}

test('DevTools lists the pinned upstream MCP catalog in pages without launching Chrome', async (t) => {
    const { home, homeBeforeList, request } = await diagnosticClient(t, join(tmpdir(), 'absent-chrome-for-list-test'));
    const received = [];
    let cursor;
    do {
        const page = json(await request({ action: 'list', pageSize: 7, cursor }));
        assert.equal(page.version, '1.17.0');
        assert.ok(page.tools.length <= 7);
        received.push(...page.tools.map(({ name }) => name));
        cursor = page.nextCursor;
    } while (cursor);
    assert.deepEqual(received.sort(), expectedTools);
    const {
        tools: [upload],
    } = json(await request({ action: 'list', name: 'upload_file' }));
    assert.deepEqual(upload.inputSchema.required.sort(), ['filePaths', 'pageId', 'uid']);
    for (const args of [
        { action: 'call', name: 'install_pwa' },
        { action: 'call', name: 'open_devtools' },
        { action: 'call' },
        { action: 'list', cursor: '9999' },
    ]) {
        const error = await request(args);
        assert.equal(error.isError, true);
        assert.equal(json(error).error.context.actionExecuted, false);
    }
    for (const name of ['screencast_start', 'take_heapsnapshot']) {
        const rejected = await request({
            action: 'call',
            name,
            arguments: { pageId: 1, filePath: join('missing output directory', 'capture') },
        });
        assert.equal(rejected.isError, true);
        const { error } = json(rejected);
        assert.equal(error.code, 'DEVTOOLS_INVALID_ARGUMENT');
        assert.equal(error.context.actionExecuted, false);
        assert.match(error.message, /parent directory must already exist/);
    }
    assert.deepEqual(json(await request({ action: 'close' })), { closed: true });
    assert.deepEqual((await readdir(home)).sort(), homeBeforeList);
});

const html = `<!doctype html><html lang="en"><meta charset="utf-8"><title>DevTools fixture</title>
<style>button { margin: 5px; } #styled {color: blue;} button#styled { background: rgb(10, 20, 30); }
#source, #destination { display:inline-block; width:140px; height:40px; border:1px solid black; }
@media (min-width: 1px) { #styled { color: red; } }</style>
<link rel="icon" href="data:,"><h1>DevTools fixture</h1>
<form><label>First <input id="first"></label><label>Second <input id="second"></label></form>
<button id="styled">Styled button</button><button id="dialog">Prompt dialog</button>
<button id="run">Run fixture code</button><button id="choose">Choose fixture</button>
<label>Direct upload <input id="direct" type="file"></label><input type="file" id="file" hidden>
<div id="source" draggable="true" role="button">Drag source</div><div id="destination" role="button">Drop target</div>
<script src="/fixture.js"></script>`;
const script = `function fixtureLog() {
  window.logRuns = (window.logRuns || 0) + 1;
  console.log('fixture script log');
}
window.fixtureHeap = [new class DevToolsFixtureNode { label = 'synthetic heap node' }()];
const byId = (id) => document.getElementById(id);
byId('run').onclick = fixtureLog;
byId('styled').onmouseenter = () => { window.hovered = true; };
byId('styled').onclick = () => { window.clicks = (window.clicks || 0) + 1; };
byId('dialog').onclick = () => { window.answer = prompt('fixture prompt'); };
byId('choose').onclick = () => byId('file').click();
byId('source').ondragstart = (event) => { event.dataTransfer.setData('text/plain', 'fixture drag'); };
byId('destination').ondragover = (event) => event.preventDefault();
byId('destination').ondrop = (event) => { window.dropped = event.dataTransfer.getData('text/plain'); };
window.addEventListener('devtoolstooldiscovery', (event) => event.respondWith({name:'Fixture', tools:[{
  name:'fixture_diagnosis', description:'Returns a synthetic diagnostic', inputSchema:{type:'object'},
  execute:() => 'third-party fixture result'
}]}));
(document.modelContext ?? navigator.modelContext)?.registerTool({name:'fixture_web_tool', description:'Returns fixture text',
  inputSchema:{type:'object',properties:{}}, execute:() => ({content:[{type:'text',text:'WebMCP fixture result'}]})});
//# sourceMappingURL=/fixture.js.map`;

async function fixtureServer(t) {
    const deferred = new Map();
    const pulls = new Map();
    const server = createServer((request, response) => {
        if (request.url.startsWith('/deferred/')) {
            const entry = deferred.get(request.url);
            pulls.set(request.url, (pulls.get(request.url) ?? 0) + 1);
            entry?.resolve(response);
        } else if (request.url === '/fixture.js') {
            response.writeHead(200, { 'Content-Type': 'application/javascript' }).end(script);
        } else if (request.url === '/fixture.js.map') {
            const lines = script.split('\n');
            lines.pop();
            response.writeHead(200, { 'Content-Type': 'application/json' }).end(
                JSON.stringify({
                    version: 3,
                    file: 'fixture.js',
                    sources: ['fixture-source.js'],
                    sourcesContent: [lines.join('\n')],
                    names: [],
                    mappings: ['AAAA', ...lines.slice(1).map(() => 'AACA')].join(';'),
                })
            );
        } else if (request.url.startsWith('/data')) {
            response.writeHead(200, { 'Content-Type': 'text/plain' }).end('native network fixture');
        } else {
            response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(html);
        }
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => {
        server.closeAllConnections();
        server.close();
    });
    return {
        url: `http://localhost:${server.address().port}`,
        pulls,
        waitFor(path) {
            return new Promise((resolve) => deferred.set(path, { resolve }));
        },
    };
}

function uid(snapshot, label) {
    const line = text(snapshot)
        .split('\n')
        .find((entry) => entry.includes(label) && entry.includes('uid='));
    assert.ok(line, `${label} missing from snapshot: ${text(snapshot)}`);
    return /uid=(\S+)/.exec(line)[1];
}

async function findWorker(call, request, id, revision) {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
        const { structuredContent } = await call('list_pages');
        for (const worker of structuredContent.extensionServiceWorkers) {
            if (!worker.url.startsWith(`chrome-extension://${id}/`)) {
                continue;
            }
            const result = await request({
                action: 'call',
                name: 'evaluate_script',
                arguments: { serviceWorkerId: worker.id, function: '() => globalThis.fixtureRevision ?? null' },
            });
            if (!result.isError && evaluated(result) === revision) {
                return worker.id;
            }
        }
        await sleep(100);
    }
    assert.fail(`extension service worker did not register revision ${revision}`);
}

async function testExtensions(call, request, pageId, workspace) {
    const extension = join(workspace, 'synthetic extension');
    await mkdir(extension);
    await writeFile(
        join(extension, 'manifest.json'),
        JSON.stringify({
            manifest_version: 3,
            name: 'DevTools fixture extension',
            version: '1.0.0',
            action: {},
            background: { service_worker: 'worker.js' },
        })
    );
    const writeWorker = (revision) =>
        writeFile(
            join(extension, 'worker.js'),
            `globalThis.fixtureClicks = 0;
chrome.runtime.onInstalled.addListener(() => console.log('worker installed'));
chrome.action.onClicked.addListener(() => { globalThis.fixtureClicks++; console.log('worker clicked'); });
globalThis.fixtureRevision = ${revision};`
        );
    await writeWorker(1);
    const installed = await call('install_extension', { path: extension });
    const id = /\b[a-p]{32}\b/.exec(text(installed))?.[0];
    assert.ok(id, text(installed));
    assert.match(text(await call('list_extensions')), /DevTools fixture extension/);
    await findWorker(call, request, id, 1);
    await writeWorker(2);
    await call('reload_extension', { id });
    const serviceWorkerId = await findWorker(call, request, id, 2);
    await call('trigger_extension_action', { id });
    for (let i = 0; i < 30; i++) {
        const result = await call('evaluate_script', { serviceWorkerId, function: '() => globalThis.fixtureClicks' });
        if (evaluated(result) === 1) {
            break;
        }
        assert.notEqual(i, 29, text(result));
        await sleep(100);
    }
    assert.match(text(await call('list_console_messages', { pageId, serviceWorkerId })), /worker clicked/);
    await call('uninstall_extension', { id });
    assert.doesNotMatch(text(await call('list_extensions')), /DevTools fixture extension/);
}

async function testMemory(call, pageId, workspace) {
    const output = join(workspace, 'snapshots');
    await mkdir(output);
    let requestedDirectory = 'snapshots';
    if (process.platform !== 'win32') {
        requestedDirectory = 'snapshot alias';
        await symlink(output, join(workspace, requestedDirectory), 'dir');
    }
    const filePath = join(output, 'first.heapsnapshot');
    const second = join(output, 'second.heapsnapshot');
    const capture = await call('take_heapsnapshot', { pageId, filePath: join(requestedDirectory, 'first.capture') });
    assert.ok(text(capture).includes(filePath));
    assert.ok((await stat(filePath)).size > 0);
    await call('get_heapsnapshot_summary', { filePath });
    const details = await call('get_heapsnapshot_details', { filePath, pageSize: 3 });
    assert.equal(details.structuredContent.heapSnapshotAggregates.length, 3);
    const objects = await call('query_heapsnapshot_objects', {
        filePath,
        className: 'DevToolsFixtureNode',
        nodeType: 'object',
    });
    const nodeId = objects.structuredContent.heapSnapshotNodes[0].id;
    assert.ok(nodeId > 0, text(objects));
    for (const name of [
        'get_heapsnapshot_object_details',
        'get_heapsnapshot_dominators',
        'get_heapsnapshot_retaining_paths',
        'get_heapsnapshot_edges',
        'get_heapsnapshot_retainers',
    ]) {
        await call(name, { filePath, nodeId });
    }
    await call('get_heapsnapshot_class_nodes', {
        filePath,
        id: details.structuredContent.heapSnapshotAggregates[0].id,
        pageSize: 2,
    });
    await call('analyze_heapsnapshot_contexts', { filePath, pageSize: 2 });
    await call('get_heapsnapshot_duplicate_strings', { filePath, pageSize: 2 });
    await call('take_heapsnapshot', { pageId, filePath: second });
    await call('compare_heapsnapshots', { baseFilePath: filePath, currentFilePath: second, pageSize: 2 });
    await call('close_heapsnapshot', { filePath });
    await call('close_heapsnapshot', { filePath: second });
}

test(
    'DevTools uses a private Chrome for navigation, input, diagnostics, artifacts and extensions',
    {
        skip: !process.env.CHROME_PATH && 'Set CHROME_PATH to a Chrome executable for an isolated native test',
        timeout: 180_000,
    },
    async (t) => {
        const { request, close, diagnostics, root, workspace, temp, artifacts } = await diagnosticClient(
            t,
            process.env.CHROME_PATH
        );
        const fixture = await fixtureServer(t);
        const called = new Set();
        const call = async (name, args = {}) => {
            const result = await request({
                action: 'call',
                name,
                arguments: args,
                timeoutMs: name === 'lighthouse_audit' ? 60_000 : 30_000,
            });
            assert.ok(
                !result.isError && !result.structuredContent?.error && !result.structuredContent?.errorMessage,
                `${name}: ${text(result)}\n${diagnostics()}`
            );
            called.add(name);
            return result;
        };
        const blank = await call('list_pages');
        assert.match(diagnostics(), /puppeteer:protocol:SEND/i);
        assert.deepEqual(
            blank.structuredContent.pages.map(({ url }) => url),
            ['about:blank']
        );
        const created = await call('new_page', { url: fixture.url });
        const { id: pageId } = created.structuredContent.pages.find(({ url }) => url.startsWith(fixture.url));
        const onPage = (name, args) => call(name, { pageId, ...args });
        const evaluate = (fn) => onPage('evaluate_script', { function: fn });
        await onPage('select_page', { bringToFront: false });
        await onPage('navigate_page', { type: 'url', url: `${fixture.url}/landing` });
        await onPage('wait_for', { text: ['DevTools fixture'] });
        await onPage('resize_page', { width: 880, height: 680 });
        await onPage('emulate', { colorScheme: 'dark', viewport: '850x650x1' });
        const snapshot = await onPage('take_snapshot');
        const first = uid(snapshot, 'textbox "First"');
        const second = uid(snapshot, 'textbox "Second"');
        const styled = uid(snapshot, 'button "Styled button"');
        await onPage('fill_form', {
            elements: [
                { uid: first, value: 'one' },
                { uid: second, value: 'two' },
            ],
        });
        await onPage('fill', { uid: first, value: 'text' });
        await onPage('press_key', { key: 'End' });
        await onPage('type_text', { text: '-input' });
        assert.match(text(await evaluate('() => document.querySelector("#first").value')), /text-input/);
        await onPage('hover', { uid: styled });
        assert.match(text(await evaluate('() => window.hovered')), /true/);
        await onPage('click', { uid: styled });
        const coordinates = await evaluate(
            `() => { const r = document.querySelector('#styled').getBoundingClientRect(); return {x:r.x + 2,y:r.y + 2}; }`
        );
        const { x, y } = evaluated(coordinates);
        await onPage('click_at', { x, y });
        assert.match(text(await evaluate('() => window.clicks')), /\b2\b/);
        await onPage('drag', { from_uid: uid(snapshot, 'Drag source'), to_uid: uid(snapshot, 'Drop target') });
        assert.match(text(await evaluate('() => window.dropped')), /fixture drag/);
        await onPage('click', { uid: uid(snapshot, 'button "Prompt dialog"') });
        await onPage('handle_dialog', { action: 'accept', promptText: 'dialog fixture response' });
        assert.match(text(await evaluate('() => window.answer')), /dialog fixture response/);

        const css = await onPage('get_css_styles', { uid: styled, pageSize: 1, pageIdx: 0 });
        assert.ok(css.structuredContent.pagination.totalPages > 1);
        assert.notDeepEqual(
            (await onPage('get_css_styles', { uid: styled, pageSize: 1, pageIdx: 1 })).structuredContent.matchedStyles,
            css.structuredContent.matchedStyles
        );
        const image = (await onPage('take_screenshot')).content.find((block) => block.type === 'image');
        assert.equal(image.mimeType, 'image/png');
        assert.equal(Buffer.from(image.data, 'base64').subarray(1, 4).toString(), 'PNG');

        const sample = 'fixture sample.txt';
        const sampleBytes = 'authorized fixture file contents';
        await writeFile(join(workspace, sample), sampleBytes);
        await onPage('upload_file', { uid: uid(snapshot, 'Direct upload'), filePaths: [sample] });
        await onPage('upload_file', {
            uid: uid(snapshot, 'button "Choose fixture"'),
            filePaths: [join(workspace, sample)],
        });
        assert.match(
            text(
                await evaluate(
                    `async () => (await document.querySelector('#direct').files[0].text()) + '|' + (await document.querySelector('#file').files[0].text())`
                )
            ),
            /authorized fixture file contents\|authorized fixture file contents/
        );
        const outside = join(root, 'outside.txt');
        await writeFile(outside, 'outside the configured workspace');
        const deniedUpload = await request({
            action: 'call',
            name: 'upload_file',
            arguments: { pageId, uid: uid(snapshot, 'Direct upload'), filePaths: [outside] },
        });
        assert.equal(deniedUpload.isError, true);
        assert.match(text(deniedUpload), /Access denied/i);
        const deniedNavigation = await request({
            action: 'call',
            name: 'navigate_page',
            arguments: { pageId, type: 'url', url: pathToFileURL(outside).href },
        });
        assert.equal(deniedNavigation.isError, true);
        if (process.platform !== 'win32') {
            for (const [name, suffix] of [
                ['screencast_start', 'mp4'],
                ['take_heapsnapshot', 'heapsnapshot'],
            ]) {
                await symlink(join(workspace, sample), join(workspace, `linked.${suffix}`));
                const rejected = await request({
                    action: 'call',
                    name,
                    arguments: { pageId, filePath: 'linked.capture' },
                });
                assert.equal(rejected.isError, true);
                assert.match(text(rejected), /symbolic link/);
                assert.equal(json(rejected).error.context.actionExecuted, false);
            }
            assert.equal(await readFile(join(workspace, sample), 'utf8'), sampleBytes);
        }

        await onPage('set_logpoints', { logpoints: ['fixture-source.js:2 "source map fixture log"'] });
        await onPage('click', { uid: uid(snapshot, 'button "Run fixture code"') });
        const logs = await onPage('list_console_messages', { pageSize: 20 });
        assert.match(text(logs), /source map fixture log/);
        assert.match(text(logs), /fixture script log/);
        const msgid = logs.structuredContent.consoleMessages.find(({ text: message }) =>
            message?.includes('source map fixture log')
        )?.id;
        assert.ok(Number.isInteger(msgid), JSON.stringify(logs.structuredContent.consoleMessages));
        assert.match(text(await onPage('get_console_message', { msgid })), /source map fixture log/);
        await onPage('set_logpoints', { logpoints: [] });

        await evaluate('async () => await (await fetch("/data")).text()');
        const network = await onPage('list_network_requests');
        const requestId = network.structuredContent.networkRequests.find(({ url }) => url.endsWith('/data'))?.requestId;
        assert.ok(Number.isInteger(requestId), JSON.stringify(network.structuredContent.networkRequests));
        assert.match(text(await onPage('get_network_request', { reqid: requestId })), /native network fixture/);
        await onPage('mock_network', { route: `${fixture.url}/data`, body: sample });
        assert.match(
            text(await evaluate('async () => await (await fetch("/data")).text()')),
            /authorized fixture file contents/
        );
        await onPage('remove_network_mock', { route: `${fixture.url}/data` });
        assert.match(text(await evaluate('async () => await (await fetch("/data")).text()')), /native network fixture/);

        await onPage('configure_webauthn', { enabled: true, hasResidentKey: true });
        const credential = await evaluate(`async () => (await navigator.credentials.create({publicKey: {
        challenge: new Uint8Array(16), rp:{ name:'Local fixture' }, user:{ id:new Uint8Array([1]), name:'fixture', displayName:'Fixture' },
        pubKeyCredParams:[{ type:'public-key', alg:-7 }], authenticatorSelection:{residentKey:'required'}, timeout:5000,
    }})).type`);
        assert.match(text(credential), /public-key/);
        await onPage('configure_webauthn', { enabled: false });
        assert.match(text(await onPage('list_3p_developer_tools')), /fixture_diagnosis/);
        assert.match(
            text(await onPage('execute_3p_developer_tool', { toolName: 'fixture_diagnosis' })),
            /third-party fixture result/
        );
        const webTools = await onPage('list_webmcp_tools');
        if (!text(webTools).includes('fixture_web_tool')) {
            const browserInfo = await evaluate(
                `() => ({platform:navigator.userAgent, navigatorContext:typeof navigator.modelContext, documentContext:typeof document.modelContext, register:typeof document.modelContext?.registerTool})`
            );
            assert.fail(`${text(webTools)}\n${text(browserInfo)}\n${text(await onPage('list_console_messages'))}`);
        }
        assert.match(
            text(await onPage('execute_webmcp_tool', { toolName: 'fixture_web_tool', input: '{}' })),
            /WebMCP fixture result/
        );

        const cast = await onPage('screencast_start');
        const video = /recording will be saved to (.+?\.mp4)\./i.exec(text(cast))?.[1];
        assert.ok(video, text(cast));
        await evaluate('() => { document.body.style.backgroundColor = "orange"; }');
        assert.match(text(await onPage('screencast_stop')), /saved/i);
        assert.ok((await stat(video)).size > 0);
        const audit = await onPage('lighthouse_audit', { mode: 'navigation' });
        assert.match(text(audit), /Category scores/);
        assert.equal(audit.structuredContent.lighthouseResult.summary.url, `${fixture.url}/landing`);
        assert.equal(audit.structuredContent.lighthouseResult.reports.length, 2);
        for (const path of audit.structuredContent.lighthouseResult.reports) {
            assert.ok((await stat(path)).size > 0);
        }
        await onPage('performance_start_trace', { reload: true, autoStop: false });
        await evaluate(`() => performance.measure('Render fixture', {
            start: performance.now() - 1, duration: 1,
            detail: { devtools: { dataType: 'track-entry', track: 'Fixture rendering' } }
        }).duration`);
        const tracePath = join(workspace, 'trace.json.gz');
        const trace = await onPage('performance_stop_trace', { filePath: tracePath });
        assert.ok((await stat(tracePath)).size > 0);
        const insightSetId = /id: (\S+)/i.exec(trace.structuredContent.traceSummary)?.[1];
        assert.ok(insightSetId, text(trace));
        const insight = await onPage('performance_analyze_insight', { insightSetId, insightName: 'DocumentLatency' });
        assert.match(insight.structuredContent.traceInsight, /Document request latency|DocumentLatency/i);
        const trackName = 'Fixture rendering';
        assert.ok(trace.structuredContent.traceSummary.includes(trackName), text(trace));
        const track = await onPage('performance_analyze_custom_track', { trackName });
        assert.match(track.structuredContent.traceCustomTrack, /Render fixture/);

        await testMemory(call, pageId, workspace);
        await testExtensions(call, request, pageId, workspace);
        await onPage('close_page');
        assert.deepEqual([...called].sort(), expectedTools);

        const { id: checkId } = (await call('new_page', { url: fixture.url })).structuredContent.pages.find(({ url }) =>
            url.startsWith(fixture.url)
        );
        async function heldRequest(pathname, timeoutMs, signal) {
            const observed = fixture.waitFor(pathname);
            const pending = request(
                {
                    action: 'call',
                    name: 'evaluate_script',
                    timeoutMs,
                    arguments: {
                        pageId: checkId,
                        function: `async () => { window.testDispatches = (window.testDispatches || 0) + 1; return await (await fetch('${pathname}')).text(); }`,
                    },
                },
                { signal }
            );
            const response = await Promise.race([
                observed,
                pending.then((result) => assert.fail(`No request reached ${pathname}: ${text(result)}`)),
            ]);
            return { pending, response };
        }

        const timed = await heldRequest('/deferred/timeout', 5000);
        const timeout = await timed.pending;
        assert.equal(timeout.isError, true);
        assert.equal(json(timeout).error.code, 'DEVTOOLS_RESULT_UNKNOWN');
        assert.deepEqual(json(timeout).error.context, {
            actionExecuted: 'unknown',
            actionStatus: 'unknown',
            retryable: false,
        });
        timed.response.end('allow the upstream action to finish');

        const controller = new AbortController();
        const cancelled = await heldRequest('/deferred/cancel', 15_000, controller.signal);
        controller.abort(new Error('cancel synthetic client request'));
        await assert.rejects(cancelled.pending, /cancel synthetic client request/);
        cancelled.response.end('allow the upstream action to finish');
        assert.equal(
            evaluated(await call('evaluate_script', { pageId: checkId, function: '() => window.testDispatches' })),
            2
        );
        assert.equal(fixture.pulls.get('/deferred/timeout'), 1);
        assert.equal(fixture.pulls.get('/deferred/cancel'), 1);

        const runtime = join(temp, 'claude-tools', 'mcp-chrome-devtools-runtime');
        const [session] = (await readdir(runtime)).filter((entry) => entry.startsWith('session-'));
        const runtimeSession = join(runtime, session);
        const profiles = async () => (await readdir(runtimeSession)).filter((entry) => entry.startsWith('chrome-'));
        const active = await profiles();
        assert.equal(active.length, 1);
        let socketTemp;
        if (process.platform === 'linux') {
            const socket = await readlink(join(runtimeSession, active[0], 'profile', 'SingletonSocket'));
            socketTemp = dirname(dirname(socket));
            assert.match(basename(socketTemp), /^mcp-dt-/);
            assert.notEqual(socketTemp, artifacts);
        }
        assert.deepEqual(json(await request({ action: 'close' })), { closed: true });
        assert.deepEqual(await profiles(), []);
        if (socketTemp) {
            await assert.rejects(stat(socketTemp), { code: 'ENOENT' });
        }
        assert.ok((await readFile(video)).length > 0);
        assert.ok(video.startsWith(artifacts));
        assert.deepEqual(
            (await call('list_pages')).structuredContent.pages.map(({ url }) => url),
            ['about:blank']
        );
        assert.equal((await profiles()).length, 1);
        await close();
        assert.deepEqual(await profiles(), []);
        assert.ok((await readFile(video)).length > 0);
    }
);
