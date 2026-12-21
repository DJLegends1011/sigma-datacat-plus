import test from 'node:test';
import assert from 'node:assert/strict';
import { registerDataCatRoutes } from '../server/datacat-routes.js';

// DataCat answers 403 to catgif.gif when the Referer is Sigma's page (2026-12-21), so the picker
// icon comes from the server half's /dc-icon. Registered once: the route keeps the image in memory.
const routes = {};
const router = new Proxy({}, { get: (_, method) => (path, handler) => { routes[`${method} ${path}`] = handler; } });
registerDataCatRoutes(router, { helpers: {} });

function fakeRes() {
    const res = { headers: {}, statusCode: 200, body: null };
    res.set = (k, v) => { res.headers[k.toLowerCase()] = v; return res; };
    res.status = (c) => { res.statusCode = c; return res; };
    res.send = (b) => { res.body = b; return res; };
    return res;
}

async function getIcon(fetchImpl) {
    const realFetch = globalThis.fetch;
    const calls = [];
    globalThis.fetch = async (url, init) => { calls.push({ url, init }); return fetchImpl(url, init); };
    try {
        const res = fakeRes();
        await routes['get /dc-icon']({}, res);
        return { res, calls };
    } finally {
        globalThis.fetch = realFetch;
    }
}

test('DataCat unreachable: a cat outline, not cached, and nothing sandbox-escaping', async () => {
    const { res, calls } = await getIcon(async () => new Response('Forbidden', { status: 403, headers: { 'content-type': 'text/plain' } }));
    assert.equal(calls[0].url, 'https://datacat.run/catgif.gif');
    assert.equal(calls[0].init.headers.Referer, undefined); // the Referer is what DataCat refuses
    assert.equal(res.headers['content-type'], 'image/svg+xml');
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.equal(res.headers['content-security-policy'], 'sandbox');
    assert.match(String(res.body), /^<svg /);
});

test('DataCat answers: its GIF, then kept without asking again', async () => {
    const gif = Buffer.from('GIF89a-test');
    const first = await getIcon(async () => new Response(gif, { status: 200, headers: { 'content-type': 'image/gif' } }));
    assert.equal(first.res.headers['content-type'], 'image/gif');
    assert.deepEqual(Buffer.from(first.res.body), gif);
    const second = await getIcon(async () => { throw new Error('should not fetch'); });
    assert.equal(second.calls.length, 0);
    assert.deepEqual(Buffer.from(second.res.body), gif);
});
