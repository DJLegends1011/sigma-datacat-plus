import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

import './setup-browser-globals.mjs';
import { normalizeDcBlockedCreators } from '../server/datacat-routes.js';

// dynamic: the setup file's /modules/ loader only applies to imports evaluated after it
const {
    buildDatacatRecentPublicPath,
    normalizeDatacatCreatorIdList,
    DATACAT_RECENT_SORTS,
} = await import('../client/datacat-api.js');

const query = (path) => new URL(path, 'https://datacat.run').searchParams;

describe('buildDatacatRecentPublicPath', () => {
    it('keeps the old base request unchanged when nothing is set', () => {
        assert.equal(buildDatacatRecentPublicPath({ limit: 50, offset: 100 }),
            '/api/characters/recent-public?limit=50&offset=100&summary=1&minTotalTokens=889');
    });

    it('sends the order as sort=, like datacat.run, for every sort the menu offers', () => {
        for (const sort of DATACAT_RECENT_SORTS) {
            assert.equal(query(buildDatacatRecentPublicPath({ sortBy: sort })).get('sort'), sort);
        }
        assert.equal(query(buildDatacatRecentPublicPath({ sortBy: 'nonsense' })).has('sort'), false);
        assert.equal(query(buildDatacatRecentPublicPath({ sortBy: 'score' })).has('sortBy'), false);
    });

    it('sends only the windows DataCat honors (24, 168, 720 hours)', () => {
        for (const h of [24, 168, 720]) {
            assert.equal(query(buildDatacatRecentPublicPath({ freshWithinHours: h })).get('freshWithinHours'), String(h));
        }
        for (const h of [null, 0, 48, 'week']) {
            assert.equal(query(buildDatacatRecentPublicPath({ freshWithinHours: h })).has('freshWithinHours'), false);
        }
    });

    it('sends tagMatch=any only with two or more tags', () => {
        assert.equal(query(buildDatacatRecentPublicPath({ tagIds: [9], tagMatch: 'any' })).has('tagMatch'), false);
        const q = query(buildDatacatRecentPublicPath({ tagIds: [1, 9], tagMatch: 'any' }));
        assert.equal(q.get('tagIds'), '1,9');
        assert.equal(q.get('tagMatch'), 'any');
        assert.equal(query(buildDatacatRecentPublicPath({ tagIds: [1, 9] })).has('tagMatch'), false);
    });

    it('sends the card switches as =1 only when true', () => {
        const q = query(buildDatacatRecentPublicPath({
            downloadableOnly: true, hideDegraded: true, hideUnavailableLorebooks: true, notOnJanitorOnly: true,
        }));
        for (const k of ['downloadableOnly', 'hideDegraded', 'hideUnavailableLorebooks', 'notOnJanitorOnly']) {
            assert.equal(q.get(k), '1', k);
        }
        const off = query(buildDatacatRecentPublicPath({ downloadableOnly: false, hideDegraded: 'yes' }));
        assert.equal(off.has('downloadableOnly'), false);
        assert.equal(off.has('hideDegraded'), false);
    });

    it('sends no maxTotalTokens (DataCat ignored it in the live check)', () => {
        assert.equal(query(buildDatacatRecentPublicPath({ maxTotalTokens: 1000 })).has('maxTotalTokens'), false);
    });

    it('sends blocked creators sorted, as the site does', () => {
        const q = query(buildDatacatRecentPublicPath({ blockedCreatorIds: [{ id: 'fc20007f-b' }, '31241d01-a', 'fc20007f-b'] }));
        assert.equal(q.get('blockedCreatorIds'), '31241d01-a,fc20007f-b');
    });

    it('still encodes search and blocked tags', () => {
        const q = query(buildDatacatRecentPublicPath({ search: 'iron man & co', blockedTagIds: [3, 'x', 4] }));
        assert.equal(q.get('search'), 'iron man & co');
        assert.equal(q.get('blockedTagIds'), '3,4');
    });
});

describe('blocked creator ids', () => {
    it('normalizes like datacat.run: lowercase, prefix dropped, no repeats, capped at 100', () => {
        assert.deepEqual(normalizeDatacatCreatorIdList(['Janitor:ABC-1', { id: 'saucepan:abc-1' }, 'bad id!', null, 'b-2']),
            ['abc-1', 'b-2']);
        const many = Array.from({ length: 150 }, (_, i) => `c-${String(i).padStart(3, '0')}`);
        assert.equal(normalizeDatacatCreatorIdList(many).length, 100);
        assert.deepEqual(normalizeDatacatCreatorIdList('abc'), []);
    });

    it('the server read passes the account list through as { id, name }', () => {
        assert.deepEqual(normalizeDcBlockedCreators([
            { id: 'Janitor:AB-1', name: '  Some   One ' },
            { id: 'ab-1', name: 'dup' },
            { id: 'x y' },
            'cd-2',
        ]), [{ id: 'ab-1', name: 'Some   One' }, { id: 'cd-2', name: null }]);
        assert.deepEqual(normalizeDcBlockedCreators(undefined), []);
    });
});

describe('browse wiring (static)', () => {
    const src = readFileSync(new URL('../client/datacat-browse.js', import.meta.url), 'utf8');

    it('offers This Month and All Time windows from the one sort table', () => {
        assert.match(src, /suffix: 'month', group: 'This Month'.*hours: 720/);
        assert.match(src, /suffix: 'all', group: 'All Time'.*skip: \['fresh'\]/);
    });

    it('routes every fresh-vs-recent decision through datacatUsesFreshEndpoint', () => {
        assert.equal((src.match(/datacatUsesFreshEndpoint\(/g) || []).length >= 4, true);
        assert.doesNotMatch(src, /sortBy: parsed\?\.sortBy === 'score'/);
    });

    it('declares the server rows with the recent-public option they set', () => {
        for (const p of ['notOnJanitorOnly', 'downloadableOnly', 'hideDegraded', 'hideUnavailableLorebooks', 'tagMatchAny']) {
            assert.match(src, new RegExp(`serverParam: '${p}'`));
        }
    });
});
