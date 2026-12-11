import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, readlink, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const chromePath = process.env.CHROME_PATH;
const skip = process.platform !== 'linux' || !chromePath ? 'Requires a dedicated Linux CHROME_PATH' : false;

for (const tempKind of ['short', '62-byte', 'long']) {
    test(`public CDP browse launch with a ${tempKind} Linux TMPDIR`, { skip }, async () => {
        assert.ok(isAbsolute(chromePath));
        const work = await mkdtemp('/tmp/mcp-l-');
        const home = join(work, 'home');
        const profile = join(work, 'profile');
        const tempNames = {
            short: 'temp',
            '62-byte': 'x'.repeat(62 - Buffer.byteLength(work) - 1),
            long: '路'.repeat(32),
        };
        const temp = join(work, tempNames[tempKind]);
        const client = new Client({ name: 'chrome-launch-test', version: '1.0.0' });
        try {
            await Promise.all([mkdir(home), mkdir(profile), mkdir(temp)]);
            await writeFile(join(profile, 'test-marker'), 'retain profile');
            await client.connect(
                new StdioClientTransport({
                    command: process.execPath,
                    args: [fileURLToPath(new URL('../dist/index.js', import.meta.url))],
                    cwd: work,
                    env: {
                        HOME: home,
                        TMPDIR: temp,
                        XDG_CONFIG_HOME: join(home, 'config'),
                        XDG_CACHE_HOME: join(home, 'cache'),
                        XDG_STATE_HOME: join(home, 'state'),
                        MCP_CHROME_PAIRING_TOKEN: 'synthetic-browser-launch-token',
                        MCP_CHROME_ALLOW_INSECURE_NO_TOKEN: '0',
                    },
                })
            );
            const call = async (name, args) => {
                const result = await client.callTool({ name, arguments: args });
                assert.notEqual(result.isError, true, JSON.stringify(result.content));
                return JSON.parse(result.content[0].text);
            };
            const launched = await call('browse', {
                action: 'launch',
                executablePath: chromePath,
                headless: true,
                userDataDir: profile,
                stealth: 'off',
            });
            assert.equal(launched.mode, 'cdp');
            const { targetId } = launched.target;
            assert.ok(targetId);
            await call('browse', {
                action: 'open',
                targetId,
                url: 'data:text/html,<h1>CDP startup fixture</h1>',
            });
            assert.match((await call('extract', { type: 'text', targetId })).content, /CDP startup fixture/);

            const socketDirectory = dirname(await readlink(join(profile, 'SingletonSocket')));
            const browserTemp = dirname(socketDirectory);
            const longTemp = tempKind === 'long';
            assert.equal((await stat(socketDirectory)).mode & 0o777, 0o700);
            if (longTemp) {
                assert.equal(dirname(browserTemp), '/tmp');
                assert.match(browserTemp, /^\/tmp\/mcp-cdp-/);
                assert.equal((await stat(browserTemp)).mode & 0o777, 0o700);
            } else {
                assert.equal(browserTemp, temp);
            }

            const lock = await readlink(join(profile, 'SingletonLock'));
            const pid = Number(lock.split('-').at(-1));
            assert.ok(Number.isInteger(pid) && pid > 0, lock);
            const processStat = `/proc/${pid}/stat`;
            await access(processStat);
            await client.close();
            const deadline = Date.now() + 5000;
            for (;;) {
                const state = await readFile(processStat, 'utf8').catch((error) => {
                    if (!['ENOENT', 'ESRCH'].includes(error.code)) {
                        throw error;
                    }
                    return '';
                });
                if (!state || /^\d+ \(.*\) Z /.test(state)) {
                    if (!longTemp) {
                        break;
                    }
                    try {
                        await access(browserTemp);
                    } catch (error) {
                        if (error.code === 'ENOENT') {
                            break;
                        }
                        throw error;
                    }
                }
                assert.ok(Date.now() < deadline, `Chrome ${pid} did not exit and release its private temp directory`);
                await delay(25);
            }
            assert.equal((await stat(temp)).isDirectory(), true);
            assert.equal(await readFile(join(profile, 'test-marker'), 'utf8'), 'retain profile');
        } finally {
            await client.close();
            await rm(work, { recursive: true, force: true, maxRetries: 3 });
        }
    });
}
