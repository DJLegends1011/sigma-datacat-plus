// Issue #2: "Failed to initialize a DataCat session (/dc-init returned no token)" hid the cause.
// The server now names a Cloudflare block in plain words, and the client keeps /dc-init's reason
// for the browse error and the New Token toast.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';

import './setup-browser-globals.mjs';
import { formatDcError, isCloudflareChallenge } from '../server/datacat-routes.js';
const { setApiRequest, initDcSession, getDcInitFailure } = await import('../client/datacat-api.js');

const CF_PAGE = '<!DOCTYPE html><html><head><title>Just a moment...</title></head><body>cf</body></html>';

test('a Cloudflare challenge page reads as a network block, not a DataCat error', () => {
    const resp = new Response(CF_PAGE, { status: 403, headers: { 'content-type': 'text/html' } });
    const msg = formatDcError(resp, null, CF_PAGE, 'DataCat identify');
    assert.match(msg, /Cloudflare check blocked this Sigma server's connection \(HTTP 403: Just a moment\.\.\.\)/);
    assert.match(msg, /VPN/);
});

test('the cf-mitigated header alone marks a challenge; an ordinary HTML 404 does not', () => {
    assert.equal(isCloudflareChallenge(new Response('', { status: 403, headers: { 'cf-mitigated': 'challenge' } }), null), true);
    assert.equal(isCloudflareChallenge(new Response('', { status: 404 }), 'Not Found'), false);
    const notFound = '<html><head><title>Not Found</title></head></html>';
    assert.equal(formatDcError(new Response(notFound, { status: 404 }), null, notFound), 'DataCat returned HTTP 404: Not Found');
});

test('DataCat\'s own JSON reason still wins', () => {
    assert.equal(formatDcError(new Response('', { status: 403 }), { error: 'Banned device' }, ''), 'Banned device');
});

test('initDcSession keeps the server\'s reason and clears it on success', async () => {
    let reply = { ok: false, reason: 'DataCat\'s Cloudflare check blocked this Sigma server\'s connection (HTTP 403)' };
    setApiRequest(async () => new Response(JSON.stringify(reply), { status: 200, headers: { 'content-type': 'application/json' } }));
    assert.equal(await initDcSession(false), null);
    assert.match(getDcInitFailure(), /Cloudflare check blocked/);

    reply = { ok: true, token: true };
    assert.equal(await initDcSession(false), true);
    assert.equal(getDcInitFailure(), null);

    setApiRequest(async () => new Response('nope', { status: 502 }));
    assert.equal(await initDcSession(true), null);
    assert.equal(getDcInitFailure(), 'the DataCat Plus server half answered HTTP 502');

    setApiRequest(async () => { throw new Error('Failed to fetch'); });
    assert.equal(await initDcSession(false), null);
    assert.equal(getDcInitFailure(), 'Failed to fetch');
    setApiRequest(null);
});

test('the browse error and the New Token toast show the reason', async () => {
    const browse = await fs.readFile(new URL('../client/datacat-browse.js', import.meta.url), 'utf8');
    assert.match(browse, /const why = getDcInitFailure\(\);/);
    assert.match(browse, /title: why \? 'Couldn\\'t start a DataCat session' : undefined,/);
    const panel = await fs.readFile(new URL('../client/settings-panel.js', import.meta.url), 'utf8');
    assert.match(panel, /Failed to obtain new token: \$\{datacatInitFailure\(\)/);
});
