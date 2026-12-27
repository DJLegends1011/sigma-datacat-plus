import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

import './setup-browser-globals.mjs';

const { buildDatacatLorebooksPath, DATACAT_LOREBOOK_SORTS } = await import('../client/datacat-api.js');
const { normalizeDatacatLorebook, datacatLorebookToBook, datacatLorebooks } = await import('../client/datacat-lorebooks.js');

const query = (path) => new URL(path, 'https://datacat.run').searchParams;

// the shapes DataCat answered on 2026-12-27 (list row and detail entry), values made up
const ROW = {
    id: 'b9286bbe-08b1-4e0d-9de9-6fddaaf55e76', title: 'Campus places', description: 'Places on the campus',
    coverImageUrl: null, creator: { id: 'db9561b7-6a39-4923-9452-ba34c0464844', name: 'someone' },
    entryCount: 3, tokenEstimate: 1200, previewEntryNames: ['Library', 'Dorms'], rating: 'nsfw', characterCount: 12,
    sourceUpdatedAt: '2026-12-17T13:48:03.534Z', tags: [{ id: 4, name: 'Male', slug: 'male' }, { id: 21, name: 'OC', slug: 'oc' }],
};
const ENTRY = {
    id: 21, key: ['Dorms', 'Rich Kids'], name: '', comment: 'Luxury Dorms', content: '<Dorms>\nText.', enabled: true,
    keysRaw: 'Dorms, Rich Kids', category: 'place', constant: false, priority: 2, extensions: {}, groupWeight: 100,
    keywordsRaw: 'Dorms, Rich Kids', minMessages: 0, probability: 100, keysecondary: [], activationMode: 'standard',
    case_sensitive: false, selectiveLogic: 0, insertion_order: 200, keysecondaryRaw: '', activationScript: '',
    keyMatchPriority: false, inclusionGroupRaw: '', prioritizeInclusion: false,
};

describe('buildDatacatLorebooksPath', () => {
    it('asks the public list with the site sorts, falling back to updated', () => {
        for (const sort of DATACAT_LOREBOOK_SORTS) assert.equal(query(buildDatacatLorebooksPath({ sort })).get('sort'), sort);
        assert.equal(query(buildDatacatLorebooksPath({ sort: 'added' })).get('sort'), 'updated');
        assert.equal(query(buildDatacatLorebooksPath({})).has('scope'), false);
    });
    it('pages by limit/offset and sends q only when set', () => {
        const q = query(buildDatacatLorebooksPath({ q: '  school ', limit: 48, offset: 96 }));
        assert.equal(q.get('q'), 'school');
        assert.equal(q.get('limit'), '48');
        assert.equal(q.get('offset'), '96');
        assert.equal(query(buildDatacatLorebooksPath({ q: ' ' })).has('q'), false);
    });
});

describe('normalizeDatacatLorebook', () => {
    it('maps a list row onto the hit LorebookView paints', () => {
        const hit = normalizeDatacatLorebook(ROW);
        assert.equal(hit.key, ROW.id);
        assert.equal(hit.name, 'Campus places');
        assert.equal(hit.creator, 'someone');
        assert.equal(hit.entryCount, 3);
        assert.equal(hit.tokenEstimate, 1200);
        assert.deepEqual(hit.tags, ['Male', 'OC']);
        assert.equal(hit.nsfw, true);
        assert.equal(hit.cover, '');
        assert.equal(hit.tagline, 'Entries: Library, Dorms');
        assert.equal(hit.url, `https://datacat.run/lorebooks/${ROW.id}`);
    });
});

describe('datacatLorebookToBook', () => {
    it('keeps the entry as V2 and the JanitorAI-only fields under extensions.datacat', () => {
        const book = datacatLorebookToBook({ ...ROW, entries: [ENTRY, { ...ENTRY, id: 22, constant: true, key: null, keysRaw: 'A, B', probability: 40, keysecondary: ['x'] }] });
        assert.equal(book.name, 'Campus places');
        assert.equal(book.entries.length, 2);
        const [a, b] = book.entries;
        assert.deepEqual(a.keys, ['Dorms', 'Rich Kids']);
        assert.equal(a.comment, 'Luxury Dorms');
        assert.equal(a.name, 'Luxury Dorms');
        assert.equal(a.content, '<Dorms>\nText.');
        assert.equal(a.insertion_order, 200);
        assert.equal(a.priority, 2);
        assert.equal(a.selective, false);
        assert.equal(a.extensions.datacat.category, 'place');
        assert.equal(a.extensions.useProbability, false);
        assert.deepEqual(b.keys, ['A', 'B']);
        assert.equal(b.constant, true);
        assert.equal(b.selective, true);
        assert.equal(b.extensions.probability, 40);
        assert.equal(b.extensions.useProbability, true);
    });
    it('drops the bots-using-it list', () => {
        const book = datacatLorebookToBook({ ...ROW, entries: [ENTRY], characters: [{ name: 'x' }] });
        assert.equal(JSON.stringify(book).includes('characters'), false);
    });
});

describe('the adapter and the wiring', () => {
    it('offers the site sorts and no SFW switch (DataCat rates every lorebook nsfw)', () => {
        assert.deepEqual(datacatLorebooks.sortOptions.map(o => o.value), DATACAT_LOREBOOK_SORTS);
        assert.equal('nsfw' in datacatLorebooks, false);
    });
    it('the provider hands core a LorebookView and the proxy lets only the two lorebook reads through', () => {
        const provider = readFileSync(new URL('../client/datacat-provider.js', import.meta.url), 'utf8');
        assert.match(provider, /get lorebookView\(\) \{ return datacatLorebookView; \}/);
        const routes = readFileSync(new URL('../server/datacat-routes.js', import.meta.url), 'utf8');
        assert.match(routes, /\/\^\\\/api\\\/lorebooks\$\//);
        assert.match(routes, /\/\^\\\/api\\\/lorebooks\\\/\[a-f0-9-\]\+\$\//);
    });
});
