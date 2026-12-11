import assert from 'node:assert/strict';
import test from 'node:test';
import { osLeftClick } from '../dist/core/os-mouse.js';

test('native pointer recalibration samples real motion before its single press', async () => {
    const commands = [];
    let reads = 0;
    let pointer = { x: 280, y: 326 };
    await osLeftClick(280, 326, {
        platform: 'linux',
        deadline: Date.now() + 2000,
        path: [{ x: 280, y: 326 }],
        sleep: async () => {},
        execFile: async (_file, args) => {
            commands.push([...args]);
            if (args[0] === 'mousemove') {
                pointer = { x: Number(args.at(-2)), y: Number(args.at(-1)) };
            }
            if (args[0] === 'mousemove_relative') {
                pointer.x += Number(args[2]);
            }
            return { stdout: `X=${pointer.x}\nY=${pointer.y}\n`, stderr: '' };
        },
        refreshPoint: async (probe) => {
            const fresh = await probe();
            assert.deepEqual(fresh.position, pointer);
            assert.ok(fresh.since <= Date.now());
            ++reads;
            return { x: 280, y: 270 };
        },
    });
    assert.equal(reads, 2);
    assert.equal(commands.filter((args) => args[0] === 'mousedown').length, 1);
    assert.equal(commands.filter((args) => args[0] === 'mouseup').length, 1);
    assert.deepEqual(commands.filter((args) => args[0] === 'mousemove_relative').slice(-2), [
        ['mousemove_relative', '--', '-1', '0'],
        ['mousemove_relative', '--', '1', '0'],
    ]);
});

test('missing trustworthy native pointer sample dispatches no press', async () => {
    const commands = [];
    await assert.rejects(
        osLeftClick(10, 20, {
            platform: 'linux',
            deadline: Date.now() + 2000,
            path: [{ x: 10, y: 20 }],
            sleep: async () => {},
            execFile: async (_file, args) => {
                commands.push([...args]);
                return { stdout: 'X=10\nY=20\n', stderr: '' };
            },
            refreshPoint: async (probe) => {
                await probe();
                throw new Error('trusted sample unavailable');
            },
        }),
        /trusted sample unavailable/
    );
    assert.equal(commands.filter((args) => args[0] === 'mousedown').length, 0);
});

test('native pointer preserves signed path coordinates near screen edges', async (t) => {
    for (const target of [
        { x: 60, y: 383 },
        { x: 200, y: 10 },
        { x: 5, y: 6 },
    ]) {
        await t.test(`${target.x},${target.y}`, async () => {
            const commands = [];
            await osLeftClick(target.x, target.y, {
                platform: 'linux',
                from: { x: 1200, y: 900 },
                sleep: async () => {},
                execFile: async (file, args) => {
                    assert.equal(file, 'xdotool');
                    commands.push([...args]);
                    if (args[0] === 'mousemove') {
                        assert.equal(args[1], '--');
                    }
                    return { stdout: '', stderr: '' };
                },
            });
            const moves = commands.filter(([command]) => command === 'mousemove');
            assert.deepEqual(moves[0], ['mousemove', '--', String(target.x - 72), String(target.y - 36)]);
            assert.deepEqual(moves.at(-1), ['mousemove', '--', String(target.x), String(target.y)]);
            assert.deepEqual(
                commands.filter(([command]) => command === 'click'),
                [['click', '--delay', '80', '1']]
            );
        });
    }
});
