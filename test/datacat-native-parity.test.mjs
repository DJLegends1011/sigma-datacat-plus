import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

// Regressions from the 2026-11-24 native-parity audit (vault: 2026-11-24 DataCat Plus UX audit).
const browse = await readFile(new URL('../client/datacat-browse.js', import.meta.url), 'utf8');
const index = await readFile(new URL('../client/index.js', import.meta.url), 'utf8');
const manifest = JSON.parse(await readFile(new URL('../manifest.json', import.meta.url), 'utf8'));

test('preview import button uses Sigma\'s stamps (isCharPossibleMatch is gone from Sigma)', () => {
    assert.doesNotMatch(browse, /\bisCharPossibleMatch\(/);
    assert.match(browse, /view\.stampPreviewImport\(importBtn, hit\)/);
    assert.match(browse, /view\.trackPreview\(\(\) => \{/);
});

test('possible matches are scored by the view (hitMatchName), not a direct tier call', () => {
    assert.doesNotMatch(browse, /getPossibleMatchTier/);
    assert.match(browse, /return view\.isHitPossibleMatch\(c\)/);
});

test('Features rows run on Sigma\'s feature table and wiring', () => {
    assert.match(browse, /\.\.\.libraryFeatureRows\('datacat', \(\) => view/);
    assert.match(browse, /datacatBrowseView\.wireFeatureFilters\(DATACAT_FEATURE_FILTERS, datacatFeatureState,/);
    assert.match(browse, /countActiveFeatures\(DATACAT_FEATURE_FILTERS, datacatFeatureState\)/);
    assert.match(browse, /super\.applyDefaults\(defaults\);/);
    assert.doesNotMatch(browse, /datacatFilter(HideOwned|HidePossible|HideJanitor|HideSaucepan)\s*=/);
});

test('Load More containers are hidden by the attribute updateLoadMoreVisibility toggles', () => {
    // an inline display:none outranks the hidden attribute, so the button could never show
    assert.match(browse, /id="datacatLoadMore" hidden>/);
    assert.match(browse, /id="datacatFollowingLoadMore" hidden>/);
    assert.doesNotMatch(browse, /LoadMore"[^>]*style="display: none;"/);
});

test('portrait fallbacks use an image Sigma ships (/img/ai4.png 404s in Sigma 1.3.1)', () => {
    assert.doesNotMatch(browse, /\/img\/ai4\.png/);
    assert.match(browse, /\/img\/no-portrait\.png/);
});

test('provider row keeps core\'s enableWarning; JanitorAI tokens are not client settings', () => {
    assert.match(index, /enableWarning: '/);
    assert.ok(!('datacatJanitoraiToken' in manifest.settings));
    assert.ok(!('datacatJanitoraiRefreshToken' in manifest.settings));
});

test('Sigma 1.8 provider doors: other extensions\' buttons and lists, the creator door, exclude tags (api 2.12-2.13)', () => {
    assert.equal(manifest.requires.api, '2.13');
    // browse.result.action: the card template ends its picture box with the slot's buttons
    assert.match(browse, /\$\{view\.resultActionsHtml\(hit\)\}\s*<\/div>\s*<div class="browse-card-body">/);
    // browse.list: another extension's rows drawn as one page, the load in flight dropped
    assert.match(browse, /showResults\(rows\) \{\s*datacatLoadToken\+\+;[\s\S]*?datacatHasMore = false;\s*renderGrid\(datacatCharacters, false\);/);
    // the session's first load never draws over a list being shown
    assert.match(browse, /if \(grid && !view\.showsList\) renderSkeletonGrid\(grid\);/);
    assert.match(browse, /if \(!view\.showsList\) \{\s*\/\/ a first page[^\n]*\n\s*datacatCurrentOffset = 0;\s*await loadCharacters\(false\);/);
    // online.open with a creator and the Following manager's Browse
    assert.match(browse, /\n    browseCreatorFromManager\(creator\) \{/);
    // the reader's exclude tags through the documented view method, not CoreAPI directly
    assert.doesNotMatch(browse, /getProviderExcludeTags/);
    // grid filter, Following filter, and the summary feeds' blockedTagIds
    assert.equal((browse.match(/view\.persistentExcludeTags\(\)/g) || []).length, 3);
    assert.equal((browse.match(/blockedTagIds: await queryBlockedTagIdList\(\)/g) || []).length, 2);
    // the ~10 MB tag list is waited for only for a term with no remembered ids
    assert.match(browse, /if \(missing\.length\) \{\s*if \(!datacatTagsLoaded\) await loadFacetedTags\(\);/);
    assert.match(browse, /setDcSetting\('datacatExcludeTagIds', next\)/);
});
