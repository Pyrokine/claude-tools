import assert from 'node:assert/strict';
import test from 'node:test';
import { CookieHandler } from '../src/background/cookie-handler.ts';

for (const cancelAt of [1, 2]) {
    test(`C31F2-01 Extension clear stops after native remove ${cancelAt} when its context is cancelled`, async () => {
        const previous = Object.getOwnPropertyDescriptor(globalThis, 'chrome');
        const controller = new AbortController();
        const removed = [];
        globalThis.chrome = {
            cookies: {
                getAll: async () =>
                    ['first', 'second', 'third'].map((name) => ({
                        name,
                        domain: 'example.com',
                        path: '/',
                        storeId: '0',
                        secure: false,
                    })),
                remove: async ({ name }) => {
                    assert.equal(controller.signal.aborted, false);
                    removed.push(name);
                    if (removed.length === cancelAt) {
                        controller.abort('stop synthetic cookie batch');
                    }
                    return { name };
                },
            },
        };
        try {
            const handler = new CookieHandler();
            await assert.rejects(
                handler.cookiesClear(
                    { domain: 'example.com', storeId: '0' },
                    { signal: controller.signal, mcpTabGroupId: null, mcpWindowId: null }
                ),
                (error) => {
                    const { error: detail } = JSON.parse(error.message);
                    assert.equal(detail.code, 'COOKIE_CLEAR_PARTIAL');
                    assert.equal(detail.context.count, cancelAt);
                    assert.equal(detail.context.attempted, cancelAt);
                    assert.equal(detail.context.unprocessed, 3 - cancelAt);
                    assert.equal(detail.context.actionStatus, 'partial');
                    assert.equal(detail.context.retryable, false);
                    return true;
                }
            );
            assert.equal(removed.length, cancelAt);
        } finally {
            if (previous) {
                Object.defineProperty(globalThis, 'chrome', previous);
            } else {
                Reflect.deleteProperty(globalThis, 'chrome');
            }
        }
    });
}

test('C31F2-01 Extension Cookie actions reject cancellation before any Chrome Cookie API', async () => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'chrome');
    globalThis.chrome = {
        cookies: new Proxy(
            {},
            {
                get() {
                    assert.fail('Cancelled request reached Cookie API');
                },
            }
        ),
    };
    try {
        const controller = new AbortController();
        controller.abort('cancel before dispatch');
        const context = { signal: controller.signal, mcpTabGroupId: null, mcpWindowId: null };
        const handler = new CookieHandler();
        for (const [method, args] of [
            ['cookiesGet', { name: 'synthetic' }],
            ['cookiesSet', { name: 'synthetic', url: 'https://example.com/', value: 'value' }],
            ['cookiesDelete', { name: 'synthetic', url: 'https://example.com/' }],
            ['cookiesClear', { domain: 'example.com' }],
        ]) {
            await assert.rejects(handler[method](args, context), (error) => {
                assert.equal(JSON.parse(error.message).error.context.actionStatus, 'not_started');
                return true;
            });
        }
    } finally {
        if (previous) {
            Object.defineProperty(globalThis, 'chrome', previous);
        } else {
            Reflect.deleteProperty(globalThis, 'chrome');
        }
    }
});

const scope = { url: 'https://sub.example.test/owned/page', name: 'mcp_test_owned', storeId: '0' };
const site = { topLevelSite: 'https://example.test', hasCrossSiteAncestor: false };
const otherSite = { topLevelSite: 'https://example.test', hasCrossSiteAncestor: true };
const partitionMatches = (a, b) =>
    a?.topLevelSite === b?.topLevelSite && a?.hasCrossSiteAncestor === b?.hasCrossSiteAncestor;

function partitionStore(t, hooks = {}) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'chrome');
    t.after(() => {
        if (previous) {
            Object.defineProperty(globalThis, 'chrome', previous);
        } else {
            Reflect.deleteProperty(globalThis, 'chrome');
        }
    });
    const base = {
        name: scope.name,
        domain: '.example.test',
        path: '/owned',
        storeId: '0',
        secure: true,
        hostOnly: false,
        httpOnly: false,
        sameSite: 'no_restriction',
        session: true,
    };
    const records = [
        { ...base, value: 'selected', partitionKey: site },
        { ...base, value: 'unpartitioned' },
        { ...base, value: 'other-ancestor', partitionKey: otherSite },
        { ...base, value: 'other-store', partitionKey: site, storeId: '1' },
        { ...base, value: 'other-path', partitionKey: site, path: '/owned-other' },
        { ...base, value: 'other-host', partitionKey: site, domain: 'else.example.test', hostOnly: true },
    ];
    const values = () => records.map((cookie) => cookie.value);
    const writes = [];
    function select(filter) {
        const { hostname, pathname } = new URL(filter.url ?? scope.url);
        return records
            .filter((cookie) => {
                const domain = cookie.domain.replace(/^\./u, '');
                return (
                    cookie.storeId === (filter.storeId ?? '0') &&
                    cookie.name === filter.name &&
                    (hostname === domain || (!cookie.hostOnly && hostname.endsWith(`.${domain}`))) &&
                    (pathname === cookie.path ||
                        pathname.startsWith(cookie.path.endsWith('/') ? cookie.path : `${cookie.path}/`)) &&
                    partitionMatches(cookie.partitionKey, filter.partitionKey)
                );
            })
            .sort((a, b) => b.path.length - a.path.length);
    }
    const observe = (rows, filter) => (hooks.observe ? hooks.observe(rows, filter) : rows);
    function remove(cookie) {
        if (cookie) {
            records.splice(records.indexOf(cookie), 1);
        }
    }
    globalThis.chrome = {
        cookies: {
            get: async (filter) => observe(select(filter), filter)[0] ?? null,
            getAll: async (filter) => observe(select(filter), filter),
            remove: async (options) => {
                writes.push(options);
                hooks.beforeWrite?.();
                const [selected] = select(options);
                remove(selected);
                if (options.partitionKey) {
                    remove(select({ ...options, partitionKey: undefined })[0]);
                }
                return selected ? options : null;
            },
            set: async (options) => {
                writes.push(options);
                hooks.beforeWrite?.();
                assert.ok(options.expirationDate < Date.now() / 1000);
                const hostOnly = options.domain === undefined;
                const domain = hostOnly ? new URL(options.url).hostname : `.${options.domain.replace(/^\./u, '')}`;
                const selected = records.find(
                    (cookie) =>
                        cookie.storeId === options.storeId &&
                        cookie.name === options.name &&
                        cookie.path === options.path &&
                        cookie.hostOnly === hostOnly &&
                        cookie.domain === domain &&
                        partitionMatches(cookie.partitionKey, options.partitionKey)
                );
                remove(selected);
                return null;
            },
        },
    };
    return { values, writes, handler: new CookieHandler() };
}

for (const method of ['cookiesDelete', 'cookiesClear']) {
    test(`C31F2-02 ${method} preserves unselected same-name cookies`, async (t) => {
        const { handler, values } = partitionStore(t);
        const before = values();
        const reply = await handler[method]({ ...scope, partitionKey: site });
        assert.equal(reply.success, true);
        if (method === 'cookiesClear') {
            assert.equal(reply.count, 1);
        }
        assert.deepEqual(
            values(),
            before.filter((value) => value !== 'selected')
        );
    });

    test(`C31F2-02 ${method} leaves the jar untouched for an empty partition`, async (t) => {
        const { handler, values, writes } = partitionStore(t);
        const before = values();
        const reply = await handler[method]({
            ...scope,
            partitionKey: { ...site, topLevelSite: 'https://missing.test' },
        });
        assert.equal(reply.success, true);
        if (method === 'cookiesClear') {
            assert.equal(reply.count, 0);
        }
        assert.equal(writes.length, 0);
        assert.deepEqual(values(), before);
    });

    test(`C31F2-02 ${method} rejects a Cookie receipt with a different store`, async (t) => {
        const { handler, values, writes } = partitionStore(t, {
            observe: (rows) => rows.map((cookie) => ({ ...cookie, storeId: 'unexpected-store' })),
        });
        const before = values();
        await assert.rejects(handler[method]({ ...scope, partitionKey: site }), /cookie|身份|范围|store/iu);
        assert.equal(writes.length, 0);
        assert.deepEqual(values(), before);
    });

    test(`C31F2-02 ${method} propagates lookup failure without mutation`, async (t) => {
        const { handler, values, writes } = partitionStore(t, {
            observe: () => {
                throw new Error('fixture Cookie lookup failed');
            },
        });
        const before = values();
        await assert.rejects(handler[method]({ ...scope, partitionKey: site }), /fixture Cookie lookup failed/iu);
        assert.equal(writes.length, 0);
        assert.deepEqual(values(), before);
    });
}

test('C31F2-02 Extension default delete selects the unpartitioned cookie', async (t) => {
    const { handler, values } = partitionStore(t);
    const before = values();
    assert.equal((await handler.cookiesDelete(scope)).success, true);
    assert.deepEqual(
        values(),
        before.filter((value) => value !== 'unpartitioned')
    );
});

test('C31F2-02 partition delete refuses to dispatch after a cancelled lookup', async (t) => {
    const controller = new AbortController();
    const context = { signal: controller.signal, mcpTabGroupId: null, mcpWindowId: null };
    const { handler, values, writes } = partitionStore(t, {
        observe(rows) {
            controller.abort('fixture cancellation during lookup');
            return rows;
        },
    });
    const before = values();
    await assert.rejects(handler.cookiesDelete({ ...scope, partitionKey: site }, context), (error) => {
        assert.equal(JSON.parse(error.message).error.context.actionStatus, 'not_started');
        return true;
    });
    assert.equal(writes.length, 0);
    assert.deepEqual(values(), before);
});

test('C31F2-02 partition clear reports failed native mutation and preserves jar', async (t) => {
    const { handler, values, writes } = partitionStore(t, {
        beforeWrite() {
            throw new Error('fixture native Cookie write refused');
        },
    });
    const before = values();
    await assert.rejects(handler.cookiesClear({ ...scope, partitionKey: site }), (error) => {
        const detail = JSON.parse(error.message).error;
        assert.equal(detail.code, 'COOKIE_CLEAR_PARTIAL');
        assert.equal(detail.context.count, 0);
        assert.equal(detail.context.failed, 1);
        return true;
    });
    assert.equal(writes.length, 1);
    assert.deepEqual(values(), before);
});
