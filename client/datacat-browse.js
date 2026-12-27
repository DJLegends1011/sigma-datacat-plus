// DatacatBrowseView -- DataCat browse/search UI for the Online tab
//
// Data sources:
//   - DataCat API: recent browse, creator browse, faceted tag filtering
//   - JanitorAI MeiliSearch: text search + sort (activated via janny_* sort modes)
//   - Extraction: cloud-browser extraction for JanitorAI-only characters

import {
    BrowseView, renderViewToggle, updateNsfwToggleButton, renderFeatureFilterItems, setFilterCount,
    featureFilterState, libraryFeatureRows, activeFeatureRows, featurePasses, countActiveFeatures, setFeatureRowsDisabled,
    browseCardImageWidth, cardTagsHtml, libraryBadgeHtml, libraryCardClass,
    tagStateButtonHtml, updateTagStateButton, registerCdAdapter, cdCharId,
} from '/modules/providers/browse-view.js';
import CoreAPI from '/modules/core-api.js';
import { IMG_PLACEHOLDER, formatNumber, BROWSE_PURIFY_CONFIG, skeletonLines, hideSections, deferRender, deferCall, isMobileMode, renderBrowseError, parseProviderUrl, importThroughCommand } from '/modules/providers/provider-utils.js';
import { PROVIDER_ID } from './datacat-id.js';
import {
    datacatGetSettingsFolders,
    datacatJanitoraiGetToken,
    datacatJanitoraiForceRefresh,
} from './datacat-provider.js';
import {
    DATACAT_API_BASE,
    resolveDatacatAvatarUrl,
    stripHtml,
    resolveTagNames,
    checkDcPluginAvailable,
    initDcSession,
    getDcInitFailure,
    restoreDatacatAccount,
    fetchDatacatCharacter,
    fetchDatacatDownload,
    fetchDatacatCreator,
    fetchDatacatCreatorCharacters,
    fetchDatacatYoursCharacters,
    fetchDatacatFolderCharacters,
    fetchRecentPublic,
    normalizeDatacatCreatorIdList,
    fetchFreshCharacters,
    fetchFacetedTags,
    submitExtraction,
    fetchExtractionStatus,
    searchMeiliJanny,
    fetchHampterCharacters,
    fetchDatacatYoursStatus,
    setDatacatYoursSaved,
    fetchDatacatFollowing,
    setDatacatFollow,
    mapDatacatFollowRow,
    isDatacatYoursCollectableHit,
    isDatacatYoursSavedHit,
    JANNY_TAG_MAP,
    fetchDatacatBlockedTags,
    saveDatacatBlockedTags,
    datacatSourceOf,
    datacatDetailHint,
    isDatacatDirectUpload,
    pickRecoveryVariant,
    stripDatacatMarkers,
} from './datacat-api.js';
import {
    initDatacatFolderPicker,
    openDatacatFolderPicker,
    closeDatacatFolderPicker,
    syncDatacatFolderPickerMainRow,
    hasDatacatFolderMembership,
    normalizeDatacatYoursFolderSelection,
    buildDatacatYoursFolderFetchOptions,
    preloadDatacatFolderCache,
} from './datacat-folder-picker.js';
// CL-only: saucepan/saucepan-api.js and janitor-bridge.js removed, no Sigma equivalent

let _settings = null;
let datacatAccountLoggedIn = false;

export function setDatacatBrowseSettings(settings) {
    if (!settings) { clearTimeout(datacatBlockedSaveTimer); datacatBlockedSaveTimer = null; }
    _settings = settings;
    // the local block list lives in settings: read it once they arrive
    datacatBlockedLoaded = false;
    if (settings) void syncDatacatBlockedTags();
}

export function setDatacatAccountLoggedIn(loggedIn) {
    const changed = datacatAccountLoggedIn !== !!loggedIn;
    datacatAccountLoggedIn = !!loggedIn;
    if (changed && !loggedIn) { clearTimeout(datacatBlockedSaveTimer); datacatBlockedSaveTimer = null; }
    // signing in swaps the local block list for the account's; signing out goes back to the local one
    if (changed || !datacatBlockedLoaded) void syncDatacatBlockedTags();
}

function getDcSetting(key) {
    return _settings ? _settings.get(key) : undefined;
}

function setDcSetting(key, value) {
    if (_settings) _settings.set(key, value);
}

const {
    onElement: on,
    showToast,
    escapeHtml,
    debugLog,
    getSetting,
    formatRichText,
    safePurify,
    renderCreatorNotesSecure,
    renderCardHtmlSecure,
    cleanupCreatorNotesContainer,
    renderLoadingState,
    renderSkeletonGrid,
} = CoreAPI;

// ========================================
// STATE
// ========================================

let datacatCharacters = [];
let datacatCurrentOffset = 0;
let datacatHasMore = true;
let datacatIsLoading = false;
let datacatLoadToken = 0;
// set once the open preview's full detail has landed, so the import restamp may show a possible match
let datacatPreviewDetailReady = false;
let datacatSelectedChar = null;
let datacatGridRenderedCount = 0;

// Browse mode: 'recent' (default) or 'creator'
let datacatBrowseMode = 'recent';

// Creator browsing state
let datacatCreatorId = null;
let datacatCreatorName = '';
// Source of the active creator filter:
//   'datacat'  -> uses DataCat's /api/creators/{uuid}/characters
//   'saucepan' -> lists the author's companions via the Saucepan provider's API
//                 (saucepan creators are not present in DataCat's creator DB)
let datacatCreatorSource = 'datacat';
let saucepanCreatorHandle = '';
// When browsing a saucepan creator, the API returns the entire list in one
// shot, so we cache it here and paginate client-side via `loadCharacters`.
let _saucepanCreatorFullList = [];
let datacatSortMode = 'recent';
let datacatCreatorSortMode = 'chat_count';

// "Collected" collection sub-filter: 'all' | 'main' | a custom folder id string.
// Reset to 'all' whenever the Collected filter is turned off (see the
// datacatFeatureState.onlyYours checkbox handler below).
let datacatYoursFolderSel = 'all';
// Ordered custom folders returned by the provider layer. Re-fetched each time
// the Only Yours filter is switched on so Settings order changes are reflected.
let datacatYoursFoldersCache = [];
const datacatYoursStateById = new Map();
const datacatYoursPendingIds = new Set();

// Fresh endpoint pagination
let datacatFreshLimit24 = 80;
let datacatFreshLimitWeek = 20;
const FRESH_PAGE_INCREMENT = 20;

// NSFW filter (client-side)
let datacatNsfwEnabled = false;

// Faceted tag filtering
let datacatActiveTagIds = new Set();

// Blocked tags ({ id, label, slug } by id). Signed in, this is the account's own list, the one
// DataCat's site keeps (so the site and other devices block the same tags); signed out, a local
// setting, which the first sign-in carries up when the account has none, as DataCat's site does.
// Recent and Collected feeds drop blocked characters on DataCat's side (blockedTagIds); Fresh,
// creator, Following and the JanitorAI sorts ignore that parameter, so those cards are hidden here
// by tag name (their rows carry tags and customTags).
const DATACAT_BLOCKED_MAX = 50; // DataCat's limit on blockedTagIds
let datacatBlockedTags = new Map();
let datacatBlockedKeys = new Set();
let datacatBlockedLoaded = false;
let datacatBlockedSaveTimer = null;
let datacatBlockedSyncToken = 0;
// Blocked creators: the account's own list (datacat.run's "block creator"), read with the blocked tags;
// recent-public drops them itself (blockedCreatorIds), the other Browse feeds here by the row's creator
// id. Following is left alone: those are creators you chose. Signed out there is none (the list lives
// only on the account, as on the site).
let datacatBlockedCreatorIds = new Set();

function setBlockedCreators(list) {
    const before = [...datacatBlockedCreatorIds].join(',');
    datacatBlockedCreatorIds = new Set(normalizeDatacatCreatorIdList(list));
    return before !== [...datacatBlockedCreatorIds].join(',');
}

function isDatacatRowCreatorBlocked(row) {
    if (!datacatBlockedCreatorIds.size || !row) return false;
    const id = String(row.creatorId || row.creator_id || '').trim().toLowerCase();
    return !!id && datacatBlockedCreatorIds.has(id);
}

const tagMatchKey = (s) => String(s || '')
    .replace(/[\p{Emoji_Presentation}\p{Extended_Pictographic}\uFE0F\u200D]/gu, '')
    .toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

function normalizeBlockedList(list) {
    if (!Array.isArray(list)) return [];
    const seen = new Set();
    const out = [];
    for (const t of list) {
        const id = parseInt(String(t?.id ?? t), 10);
        if (!Number.isFinite(id) || id <= 0 || seen.has(id)) continue;
        seen.add(id);
        out.push({ id, label: String(t?.label || t?.name || '').trim() || `Tag #${id}`, slug: String(t?.slug || '').trim() || null });
    }
    return out.slice(0, DATACAT_BLOCKED_MAX);
}

function setBlockedTags(list) {
    const ids = () => [...datacatBlockedTags.keys()].sort((a, b) => a - b).join(',');
    const before = ids();
    datacatBlockedTags = new Map(normalizeBlockedList(list).map(t => [t.id, t]));
    datacatBlockedKeys = new Set();
    for (const t of datacatBlockedTags.values()) {
        for (const k of [tagMatchKey(t.slug), tagMatchKey(t.label)]) if (k) datacatBlockedKeys.add(k);
    }
    return before !== ids();
}

function blockedTagIdList() {
    return [...datacatBlockedTags.keys()];
}

/** Whether a row carries any of `keys` (tagMatchKey form) among its site tags, the creator's customTags / custom_tags, or names. */
function rowHasTagKey(row, keys) {
    if (!keys.size || !row) return false;
    const names = [];
    for (const t of row.tags || []) names.push(typeof t === 'string' ? t : t?.slug, typeof t === 'string' ? '' : t?.name);
    for (const t of row.customTags || row.custom_tags || []) names.push(typeof t === 'string' ? t : t?.slug || t?.name);
    for (const t of row.tagNames || []) names.push(t);
    return names.some(n => keys.has(tagMatchKey(n)));
}

/** Whether a row carries a blocked tag (site tags, the creator's customTags / custom_tags, or names). */
export function isDatacatRowBlocked(row) {
    return rowHasTagKey(row, datacatBlockedKeys);
}

// Settings › Online › Exclude Tags for DataCat Plus (the view's persistent exclude list), matched like the
// blocked list: on the creator's custom tags too, and "Foot Fetish" = "foot_fetish" = "footfetish".
// The Recent and Yours feeds come back as summary rows with no tags at all, so there the terms
// also ride along as DataCat tag ids in blockedTagIds (the query only; the account list is untouched).
function excludeTagKeys(terms) {
    return new Set((terms || []).map(tagMatchKey).filter(Boolean));
}

/** Whether a row carries one of the reader's Exclude Tags (an array of terms). */
export function isDatacatRowExcluded(row, terms) {
    return rowHasTagKey(row, excludeTagKeys(terms));
}

let datacatTagIdIndex = null;        // tagMatchKey -> [DataCat tag id], built from datacatTags
let datacatTagIdIndexFor = null;     // the datacatTags array it was built from
const datacatExcludeIdMisses = new Set(); // terms the loaded list had no tag for (this session only)

function datacatTagIdIndexNow() {
    if (datacatTagIdIndexFor !== datacatTags) {
        const index = new Map();
        for (const t of datacatTags) {
            const id = parseInt(String(t?.id), 10);
            if (!Number.isFinite(id) || id <= 0) continue;
            for (const k of new Set([tagMatchKey(t.slug), tagMatchKey(t.name)])) {
                if (!k) continue;
                if (!index.has(k)) index.set(k, []);
                index.get(k).push(id);
            }
        }
        datacatTagIdIndex = index;
        datacatTagIdIndexFor = datacatTags;
    }
    return datacatTagIdIndex;
}

/**
 * DataCat tag ids for the Exclude Tags terms (every tag whose name or slug matches). The faceted tag
 * list behind them is ~10 MB and ~5 s, so a term's ids are remembered in the datacatExcludeTagIds
 * setting: the list is waited for only the first time a term is seen, never on an ordinary load.
 */
async function excludeTagIdList(terms) {
    const keys = excludeTagKeys(terms);
    if (!keys.size) return [];
    const stored = getDcSetting('datacatExcludeTagIds');
    const known = stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : {};
    const missing = [...keys].filter(k => !Array.isArray(known[k]) && !datacatExcludeIdMisses.has(k));
    if (missing.length) {
        if (!datacatTagsLoaded) await loadFacetedTags();
        if (datacatTags.length) {
            const index = datacatTagIdIndexNow();
            const next = {};
            for (const k of keys) if (Array.isArray(known[k])) next[k] = known[k]; // terms no longer listed drop out
            for (const k of missing) {
                const ids = index.get(k);
                // a miss isn't stored: the list may be narrowed to the active tags, or the tag not exist yet
                if (ids?.length) next[k] = ids;
                else datacatExcludeIdMisses.add(k);
            }
            setDcSetting('datacatExcludeTagIds', next);
            Object.assign(known, next);
        }
    }
    const ids = [];
    for (const k of keys) for (const id of known[k] || []) ids.push(id);
    return ids;
}

/** blockedTagIds for a feed query: the account's blocked list first, then the Exclude Tags, within DataCat's limit. */
async function queryBlockedTagIdList() {
    const ids = new Set(blockedTagIdList());
    for (const id of await excludeTagIdList(view.persistentExcludeTags())) {
        if (ids.size >= DATACAT_BLOCKED_MAX) break;
        ids.add(id);
    }
    return [...ids];
}

async function syncDatacatBlockedTags() {
    if (!_settings) return; // switched off or not started: nothing to read or redraw
    const token = ++datacatBlockedSyncToken;
    const local = normalizeBlockedList(getDcSetting('datacatBlockedTags'));
    let changed;
    if (!datacatAccountLoggedIn) {
        changed = setBlockedTags(local);
        changed = setBlockedCreators([]) || changed;
    } else {
        const res = await fetchDatacatBlockedTags().catch(() => null);
        if (token !== datacatBlockedSyncToken) return;
        // a failed read keeps the creators already known, as the tags keep the local list
        const creatorsChanged = res?.ok ? setBlockedCreators(res.creators || []) : false;
        if (!res?.ok) {
            // the account list didn't answer: keep blocking what this device knows
            changed = setBlockedTags(local);
        } else if (!res.configured && local.length) {
            changed = setBlockedTags(local);
            scheduleBlockedSave();
        } else {
            changed = setBlockedTags(res.tags || []);
            setDcSetting('datacatBlockedTags', [...datacatBlockedTags.values()]);
        }
        changed = changed || creatorsChanged;
    }
    datacatBlockedLoaded = true;
    if (!changed) return;
    updateTagsButton();
    if (datacatTagsLoaded && !isJannyTagMode()) renderTagsList(document.getElementById('datacatTagsSearchInput')?.value || '');
    if (delegatesInitialized && datacatCharacters.length) {
        // the browse grid was fetched with the old list: refetch it now if it's showing, else on return
        if (datacatViewMode === 'browse') view.reload();
        else datacatCharacters = [];
    }
}

function scheduleBlockedSave() {
    setDcSetting('datacatBlockedTags', [...datacatBlockedTags.values()]);
    if (!datacatAccountLoggedIn) return;
    clearTimeout(datacatBlockedSaveTimer);
    // a burst of clicks is one save, as DataCat's site batches it
    const forAccount = datacatBlockedSyncToken;
    datacatBlockedSaveTimer = setTimeout(async () => {
        datacatBlockedSaveTimer = null;
        // signed out, switched off or the list re-synced meanwhile: this save belongs to no one now
        if (!datacatAccountLoggedIn || !_settings || forAccount !== datacatBlockedSyncToken) return;
        const res = await saveDatacatBlockedTags([...datacatBlockedTags.values()]).catch(err => ({ ok: false, error: err.message }));
        if (!res?.ok) showToast(`Couldn't save blocked tags to your DataCat account: ${res?.error || 'unknown error'}`, 'error');
    }, 450);
}

let datacatTagGroups = [];
let datacatTags = [];
let datacatTagsLoaded = false;
let datacatTagsLoading = false;

// View mode: 'browse' or 'following'
let datacatViewMode = 'browse';

// Following state
let datacatFollowedCreators = [];
let datacatFollowingCharacters = [];
let datacatFollowingLoading = false;
let datacatFollowingSort = 'newest';
let datacatFollowingDisplayLimit = 60;
let datacatFollowingFiltered = [];
// Live per-creator follow state from the account (server truth), keyed
// `${source}:${id}`. Seeded from creator profiles and the following list; lets
// the button reflect site state without re-reading the local cache list.
const datacatFollowStateCache = new Map();
let datacatFollowSyncPending = false;

let view; // module-scoped BrowseView instance reference (set once in constructor)

const PAGE_SIZE = 80;

// MeiliSearch (JanitorAI) state
let meiliCurrentPage = 1;
let meiliTotalPages = 0;
let datacatSearchQuery = ''; // native feed text search (recent-public &search=, matches creator names too)
let meiliSearchQuery = '';

// Shared JanitorAI tag filter state (used by both MeiliSearch and Hampter modes)
let jannyActiveTagIds = new Set();

// Hampter (JanitorAI) state
let hampterCurrentPage = 1;
let hampterTotalPages = 0;
let hampterSearchQuery = '';

// Extraction state
let extractionPollTimer = null;
let extractionTargetUrl = null;
let extractionTargetId = null;
let extractionStartTime = null;

// ========================================
// FIELD HELPERS (handle camelCase/snake_case from different endpoints)
// ========================================

function getCharId(hit) {
    return hit?.characterId || hit?.character_id || hit?.id || '';
}

function getCreatorId(hit) {
    return hit?.creatorId || hit?.creator_id || '';
}

function getCreatorName(hit) {
    return hit?.creatorName || hit?.creator_name || '';
}

function getChatCount(hit) {
    return parseInt(hit?.chatCount || hit?.chat_count, 10) || 0;
}

function getMsgCount(hit) {
    return parseInt(hit?.messageCount || hit?.message_count, 10) || 0;
}

function getTotalTokens(hit) {
    return parseInt(
        hit?.totalTokens
            || hit?.total_tokens
            || hit?.token_counts?.total_tokens
            || hit?.tokenCounts?.total_tokens,
        10
    ) || 0;
}

function getCreatedDate(hit) {
    const raw = hit?.createdAt || hit?.created_at;
    return raw ? new Date(raw).toLocaleDateString() : '';
}

function isNsfw(hit) {
    return !!(hit?.isNsfw || hit?.is_nsfw);
}

// ========================================
// LOCAL LIBRARY LOOKUP
// ========================================

function isCharInLocalLibrary(dcChar) {
    return view ? view.isHitInLibrary(dcChar) : false;
}

// The Features dropdown: Sigma's feature table, so the rows, their wiring (view.wireFeatureFilters),
// the count badge and the saved Hide Owned / Hide Possible defaults (BrowseView.applyDefaults) all
// run on Sigma's own code. Collected has no predicate: its scope comes from the server (the
// collection routes), so loadCharacters and the filters below read its state directly.
// CL-only: the Hide Saucepan row, no Saucepan source in Sigma.
const DATACAT_FEATURE_FILTERS = [
    { key: 'onlyYours', id: 'datacatFilterOnlyYours', section: 'personal', icon: 'fa-heart', iconStyle: 'color: var(--cl-error-vivid);', label: 'Collected' },
    ...libraryFeatureRows('datacat', () => view, (c) => isCharPossibleMatchObj(c)),
    { key: 'hideJanitor', id: 'datacatFilterHideJanitor', section: 'source', icon: 'fa-cat', label: 'Hide JanitorAI',
      exclude: (c) => getSourceKind(c) === 'janitor' },
    // DataCat applies the rows below itself (recent-public parameters, the ones datacat.run's own
    // filters send), so they carry no predicate; serverParam names the fetchRecentPublic option.
    // Only the Recent feed takes them: elsewhere they grey (updateDatacatServerFilterRows).
    { key: 'goneFromJanitor', id: 'datacatFilterGoneFromJanitor', section: 'source', icon: 'fa-ghost', label: 'Only Gone From JanitorAI',
      serverParam: 'notOnJanitorOnly' },
    { key: 'hideUndownloadable', id: 'datacatFilterHideUndownloadable', section: 'cards', icon: 'fa-lock', label: 'Hide Undownloadable',
      serverParam: 'downloadableOnly' },
    { key: 'hideDegraded', id: 'datacatFilterHideDegraded', section: 'cards', icon: 'fa-heart-crack', label: 'Hide Damaged Cards',
      serverParam: 'hideDegraded' },
    { key: 'hideMissingLore', id: 'datacatFilterHideMissingLore', section: 'cards', icon: 'fa-book-skull', label: 'Hide Missing Lorebooks',
      serverParam: 'hideUnavailableLorebooks' },
    { key: 'matchAnyTag', id: 'datacatFilterMatchAnyTag', section: 'tags', icon: 'fa-code-branch', label: 'Match Any Chosen Tag',
      serverParam: 'tagMatchAny' },
];
const DATACAT_SERVER_FILTERS = DATACAT_FEATURE_FILTERS.filter(f => f.serverParam);
const datacatFeatureState = featureFilterState(DATACAT_FEATURE_FILTERS);
const DATACAT_FILTER_SECTIONS = [
    { key: 'personal', title: 'Personal <span style="font-size: 0.8em; opacity: 0.6;">(requires login)</span>:' },
    { key: 'library', title: 'Library:' },
    { key: 'source', title: 'Source:', wrapId: 'datacatFilterSourceSection', noHr: true },
    { key: 'cards', title: 'Cards:' },
    { key: 'tags', title: 'Tags:' },
];

/** The recent-public options the switched-on server rows ask for. */
function datacatServerFilterOptions() {
    const out = {};
    for (const f of DATACAT_SERVER_FILTERS) {
        if (!datacatFeatureState[f.key]) continue;
        if (f.serverParam === 'tagMatchAny') out.tagMatch = 'any';
        else out[f.serverParam] = true;
    }
    return out;
}

// the rows that narrow what DataCat sends (Match Any only widens, and only with two tags)
function datacatServerFiltersNarrow() {
    return DATACAT_SERVER_FILTERS.some(f => f.serverParam !== 'tagMatchAny' && datacatFeatureState[f.key]);
}

/**
 * Whether this load reads /fresh. Search, tags, Collected and the server rows all need recent-public's
 * parameters, which /fresh has none of, so they move a 24h/week sort onto recent-public with the same
 * order and window. Kept as the one test loadCharacters, its paging and advanceDatacatPage share.
 */
function datacatUsesFreshEndpoint(parsed = parseSortMode(datacatSortMode)) {
    return datacatBrowseMode !== 'creator'
        && !!parsed?.freshEndpoint
        && !datacatFeatureState.onlyYours
        && datacatActiveTagIds.size === 0
        && !datacatSearchQuery
        && !datacatServerFiltersNarrow();
}

// Sigma greys an unavailable control and says why: the server rows reach only the Recent feed
function updateDatacatServerFilterRows() {
    let why = '';
    if (datacatViewMode === 'following') why = 'Not available in Following';
    else if (datacatBrowseMode === 'creator') why = 'Not available on a creator page';
    else if (datacatFeatureState.onlyYours) why = 'Not available with Collected';
    else if (isJannySortMode(datacatSortMode) || isHampterSortMode(datacatSortMode)) why = 'Not available with JanitorAI sorts';
    setFeatureRowsDisabled(DATACAT_SERVER_FILTERS, !!why, why);
}

// scored by the view's own hitMatchName, so the badge, the Hide Possible row and the import button agree
function isCharPossibleMatchObj(c) {
    if (!view || view.isHitInLibrary(c)) return false;
    return view.isHitPossibleMatch(c);
}

/**
 * Map a hit's primary_content_source_kind to a normalized source id.
 * DataCat marks Saucepan items explicitly; everything else (including the
 * absence of the field on legacy rows) is treated as JanitorAI.
 * @returns {'janitor'|'saucepan'}
 */
function getSourceKind(hit) {
    // 'datacat' = a card published on DataCat (direct_upload), neither JanitorAI nor Saucepan
    return datacatSourceOf(hit);
}

function isDatacatYoursSyncEnabled() {
    return !!(datacatAccountLoggedIn && getDcSetting('datacatSyncYours') !== false);
}

function normalizeDatacatCollected(hit) {
    return hit?.isCollected === true || hit?.viewer_is_collected === true || hit?.is_collected === true || hit?.collected === true;
}

function getDatacatYoursState(characterId, hit = null) {
    const id = String(characterId || '').trim();
    if (!id) return false;
    if (datacatYoursStateById.has(id)) return datacatYoursStateById.get(id) === true;
    return normalizeDatacatCollected(hit);
}

function isDatacatYoursFilteredHit(hit) {
    const id = getCharId(hit);
    const state = String(id || '').trim() && datacatYoursStateById.has(String(id).trim())
        ? getDatacatYoursState(id, hit)
        : null;
    return isDatacatYoursSavedHit(hit, state);
}

function canShowDatacatYoursControl(characterId, hit = null) {
    const id = String(characterId || '').trim();
    return !!(id && isDatacatYoursSyncEnabled() && isDatacatYoursCollectableHit(hit));
}

function findDatacatHitById(characterId) {
    const id = String(characterId || '').trim();
    if (!id) return null;
    return datacatCharacters.find(c => String(getCharId(c)) === id)
        || datacatFollowingCharacters.find(c => String(getCharId(c)) === id)
        || null;
}

// Like findDatacatHitById, but also falls back to the currently-previewed
// character. Direct previews (opened via URL/window.openDatacatCharPreview)
// live only in datacatSelectedChar, not in either list, so callers that need
// to act on "whatever character is on screen" (e.g. the folder picker) must
// consider it too. The id check keeps this from returning a stale preview
// for an unrelated characterId.
function findDatacatHitOrSelected(characterId) {
    const id = String(characterId || '').trim();
    const selected = datacatSelectedChar && String(getCharId(datacatSelectedChar)) === id ? datacatSelectedChar : null;
    return findDatacatHitById(id) || selected;
}

function setDatacatYoursState(characterId, saved) {
    const id = String(characterId || '').trim();
    if (!id) return;
    datacatYoursStateById.set(id, saved === true);
    syncDatacatFolderPickerMainRow(id, saved === true);
}

function setDatacatFolderActionState(characterId, saved) {
    const id = String(characterId || '').trim();
    const btn = document.getElementById('datacatFolderBtn');
    if (!id || btn?.dataset?.datacatId !== id) return;

    const wasFav = btn.classList.contains('favorited');
    if (wasFav === (saved === true)) return;

    btn.classList.toggle('favorited', saved === true);
    const icon = btn.querySelector('i');
    if (icon) icon.className = saved ? 'fa-solid fa-heart' : 'fa-regular fa-heart';
    // Two states, like DataCat's own hero button, minus its stale 'Yours' wording:
    // the picker is multi-select, so the saved state names collections in the plural.
    const label = saved ? 'Saved — choose collections' : 'Add to collection';
    // The heart looks like a toggle but opens the collection picker, so say so.
    btn.setAttribute('aria-haspopup', 'dialog');
    btn.title = label;
    btn.setAttribute('aria-label', label);
}
function refreshDatacatOnlyYoursFilterIfActive() {
    if (!datacatFeatureState.onlyYours) return;
    repaintDatacatGrid();
}

// a filter repaints what is listed; with nothing listed the grid holds a message or a lookup, which stays
function repaintDatacatGrid() {
    if (datacatViewMode === 'following') renderFollowing();
    else if (datacatCharacters.length > 0) renderGrid(datacatCharacters, false);
}

function syncDatacatCollectableCharacter(characterId, character) {
    const id = String(characterId || '').trim();
    if (!id || !character || typeof character !== 'object') return;

    const apply = (entry) => {
        if (!entry || String(getCharId(entry)) !== id) return;
        entry._fullCharacter = character;
        entry.isFullyExtractedInDb = true;
        entry.is_fully_extracted_in_db = true;
        entry.hasPartialExtraction = false;
        entry.has_partial_extraction = false;
        if (character.isCollected === true || character.viewer_is_collected === true || character.is_collected === true) {
            entry.isCollected = true;
            entry.viewer_is_collected = true;
            entry.is_collected = true;
        }
    };

    datacatCharacters.forEach(apply);
    datacatFollowingCharacters.forEach(apply);
}

let _folderControlFetchId = null;
function setDatacatFolderBtnVisible(visible) {
    const btn = document.getElementById('datacatFolderBtn');
    const sep = document.getElementById('datacatFolderSep');
    if (btn && btn.hidden === visible) btn.hidden = !visible;
    if (sep && sep.hidden === visible) sep.hidden = !visible;
}
function updateDatacatModalFolderControl(characterId, hit = null, { refresh = false } = {}) {
    const id = String(characterId || '').trim();
    const btn = document.getElementById('datacatFolderBtn');
    if (!btn) return;

    btn.dataset.datacatId = id;
    btn.disabled = false;
    const eligible = canShowDatacatYoursControl(id, hit);
    setDatacatFolderBtnVisible(eligible);
    if (!eligible) return;

    setDatacatFolderActionState(id, getDatacatYoursState(id, hit));
    if (!refresh) return;

    if (_folderControlFetchId === id) return;
    _folderControlFetchId = id;
    fetchDatacatYoursStatus(id).then(result => {
        if (_folderControlFetchId !== id) return;
        _folderControlFetchId = null;
        if (!result?.ok) return;
        setDatacatYoursState(id, result.collected === true);
        setDatacatFolderActionState(id, hasDatacatFolderMembership(result));
    }).catch(() => { if (_folderControlFetchId === id) _folderControlFetchId = null; });
}
async function setDatacatMainMembership(characterId, saved, hit = null) {
    const id = String(characterId || '').trim();
    if (!id) return { ok: false, error: 'Missing DataCat character id' };
    if (!isDatacatYoursSyncEnabled()) {
        return { ok: false, error: 'Sign in to DataCat in Settings to use folders' };
    }
    if (!canShowDatacatYoursControl(id, hit)) {
        return { ok: false, error: 'Extract this character first; DataCat folders hold extracted account characters.' };
    }
    if (datacatYoursPendingIds.has(id)) {
        return { ok: false, error: 'DataCat folder update already in progress' };
    }

    const wasSaved = getDatacatYoursState(id, hit);
    datacatYoursPendingIds.add(id);
    setDatacatYoursState(id, saved === true);
    try {
        const result = await setDatacatYoursSaved(id, saved === true);
        if (!result?.ok) throw new Error(result?.error || result?.reason || 'DataCat save failed');
        const collected = result.collected === true;
        setDatacatYoursState(id, collected);
        refreshDatacatOnlyYoursFilterIfActive();
        return { ok: true, collected };
    } catch (err) {
        setDatacatYoursState(id, wasSaved);
        return { ok: false, error: err.message };
    } finally {
        datacatYoursPendingIds.delete(id);
    }
}

// ========================================
// CARD RENDERING
// ========================================

function createDatacatCard(hit) {
    const name = hit.name || 'Unknown';
    const desc = stripHtml(hit.description) || '';
    // Sigma's card-slot width, so janitorai originals don't decode full-size into a ~260px slot
    const avatarUrl = resolveDatacatAvatarUrl(hit, { width: browseCardImageWidth() }) || '/img/no-portrait.png';
    const charId = getCharId(hit);
    const creatorName = getCreatorName(hit);
    // library state from Sigma's view: In Library by the link key, possible match by hitMatchName
    const inLibrary = view.isHitInLibrary(hit);
    const possibleTier = inLibrary ? null : view.possibleMatchTierFor(hit);

    // Tags are only present on creator endpoint items, not recent-public; cardTagsHtml clamps them
    const tags = resolveTagNames(hit.tags || []);

    // Sigma's badges: an import in flight, then In Library / possible match
    const badges = [];
    const importing = view.importingBadge(hit);
    if (importing) badges.push(importing);
    const libraryBadge = libraryBadgeHtml(inLibrary, possibleTier);
    if (libraryBadge) badges.push(libraryBadge);

    const sourceBadges = [];
    const sourceKind = getSourceKind(hit);
    // Source badges are only meaningful in DataCat-native sort modes where
    // hits can mix sources (recent / freshest / etc). In single-source sort
    // modes (janny_*, hampter_*) every card is the same source
    // so the J/S badge is just visual noise. The Following timeline always
    // mixes sources, so badges are always shown there.
    const isSingleSourceMode = !hit._followedCreatorSource && (
        isJannySortMode(datacatSortMode)
        || isHampterSortMode(datacatSortMode)
    );
    // CL-only: the Saucepan "S" badge, no Saucepan source in Sigma
    if (!isSingleSourceMode && sourceKind === 'janitor') {
        sourceBadges.push('<span class="browse-feature-badge source-janitor" title="Source: JanitorAI">J</span>');
    } else if (!isSingleSourceMode && sourceKind === 'datacat') {
        sourceBadges.push('<span class="browse-feature-badge source-datacat" title="Published on DataCat">DC</span>');
    }

    const nsfwBadge = isNsfw(hit) ? '<span class="browse-nsfw-badge">NSFW</span>' : '';

    const createdDate = getCreatedDate(hit);
    const dateInfo = createdDate ? `<span class="browse-card-date"><i class="fa-solid fa-clock"></i> ${createdDate}</span>` : '';

    // Footer stats differ by source
    const chatCount = getChatCount(hit);
    const msgCount = getMsgCount(hit);
    const totalTokens = getTotalTokens(hit);

    let statsHtml;
    if (chatCount || msgCount) {
        statsHtml = `
            <span class="browse-card-stat" title="Chats"><i class="fa-solid fa-comments"></i> ${formatNumber(chatCount)}</span>
            <span class="browse-card-stat" title="Messages"><i class="fa-solid fa-envelope"></i> ${formatNumber(msgCount)}</span>
        `;
    } else if (totalTokens) {
        const scorerTotal = hit.scorerBaseTotal;
        statsHtml = `<span class="browse-card-stat" title="Total Tokens"><i class="fa-solid fa-text-width"></i> ${formatNumber(totalTokens)}</span>`;
        if (scorerTotal != null && scorerTotal > 0) {
            statsHtml += `<span class="browse-card-stat" title="Quality Score"><i class="fa-solid fa-star"></i> ${Math.round(scorerTotal)}</span>`;
        }
    } else {
        statsHtml = '';
    }

    const cardClass = libraryCardClass(inLibrary, possibleTier);
    // linkKeyAttr/matchAttr: the keys Sigma's badge heal re-reads when the library changes
    return `
        <div class="${cardClass}" data-datacat-id="${escapeHtml(String(charId))}"${view.linkKeyAttr(hit)}${view.matchAttr(hit)} ${desc ? `title="${escapeHtml(desc)}"` : ''}>
            <div class="browse-card-image">
                <img data-src="${escapeHtml(avatarUrl)}" src="${IMG_PLACEHOLDER}" alt="${escapeHtml(name)}" decoding="async" fetchpriority="low" onerror="this.dataset.failed='1';this.src='/img/no-portrait.png'">
                ${nsfwBadge}
                ${sourceBadges.length > 0 ? `<div class="browse-feature-badges browse-feature-badges-tl">${sourceBadges.join('')}</div>` : ''}
                ${badges.length > 0 ? `<div class="browse-feature-badges">${badges.join('')}</div>` : ''}
                ${view.resultActionsHtml(hit)}
            </div>
            <div class="browse-card-body">
                <div class="browse-card-name">${escapeHtml(name)}</div>
                ${creatorName ? `<span class="browse-card-creator-link" data-creator-id="${escapeHtml(getCreatorId(hit))}" data-author="${escapeHtml(creatorName)}" title="Click to see all characters by ${escapeHtml(creatorName)}">${escapeHtml(creatorName)}</span>` : ''}
                ${cardTagsHtml(tags)}
            </div>
            <div class="browse-card-footer">
                ${statsHtml}
                ${dateInfo}
            </div>
        </div>
    `;
}

// ========================================
// IMAGE OBSERVER
// ========================================

function observeNewCards() {
    const grid = document.getElementById('datacatGrid');
    if (grid) {
        datacatBrowseView.observeImages(grid);
    }
}

// ========================================
// GRID RENDERING
// ========================================

const TOP_UP_DELAY_MS = 700;
let datacatAccountedVisible = 0; // visible cards this load sequence has shown or held back
let datacatHoldingRender = false; // a top-up chain is filling the first screen; the skeleton stays
let datacatAutoTopUps = 0; // chained top-up fetches since the last user-initiated load
let datacatTopUpVisible = 0; // visible cards accumulated across those chained fetches

// Single owner of the per-mode pagination advance; the Load More button, infinite scroll,
// and the thin-page top-up chain all route through here. Offset modes (creator + the default
// recents) have no pre-increment: their offset advances at response time by the rows the server
// actually returned, because datacat clamps limit server-side (asked 80, returns 50) and a fixed
// PAGE_SIZE stride was silently skipping the 30 rows between clamp and stride on every page.
// Whether this load will be followed by a chained top-up fetch (same rule as the chain itself)
function willTopUp(visibleNew, append) {
    return Number.isFinite(visibleNew) && delegatesInitialized
        && datacatViewMode === 'browse' && datacatHasMore
        && (append || datacatCharacters.length > 0)
        && datacatTopUpVisible + visibleNew < PAGE_SIZE && datacatAutoTopUps < 3;
}

function advanceDatacatPage() {
    if (datacatBrowseMode === 'creator') {
        // response-time offset advance
    } else if (isHampterSortMode(datacatSortMode)) {
        hampterCurrentPage++;
    } else if (isJannySortMode(datacatSortMode)) {
        meiliCurrentPage++;
    } else {
        const parsed = parseSortMode(datacatSortMode);
        // Only a /fresh load grows the fresh limits; every other sort rides the offset (growing the
        // limits for a recent-public load advanced nothing, the old stall)
        if (datacatUsesFreshEndpoint(parsed)) {
            if (parsed.window === '24h') datacatFreshLimit24 += FRESH_PAGE_INCREMENT;
            else datacatFreshLimitWeek += FRESH_PAGE_INCREMENT;
        }
    }
    return loadCharacters(true);
}

function filterDatacatCharacters(characters) {
    let filtered = datacatNsfwEnabled
        ? characters
        : characters.filter(c => !isNsfw(c));
    // the feeds DataCat can't block on its side (Fresh, creator, JanitorAI sorts) carry their tags
    if (datacatBlockedKeys.size) filtered = filtered.filter(c => !isDatacatRowBlocked(c));
    if (datacatBlockedCreatorIds.size) filtered = filtered.filter(c => !isDatacatRowCreatorBlocked(c));

    const activeRows = activeFeatureRows(DATACAT_FEATURE_FILTERS, datacatFeatureState);
    if (activeRows.length) {
        filtered = filtered.filter(c => featurePasses(c, activeRows));
    }
    if (datacatFeatureState.onlyYours) {
        // isDatacatYoursFilteredHit relies on the "saved" flags (isCollected etc.)
        // that fetchDatacatYoursCharacters forcibly stamps on every hit ('all').
        // fetchDatacatFolderCharacters (the 'main'/folder routes) proxies DataCat's
        // raw /api/characters?mainOnly=1|folderId=X response and does NOT stamp
        // those flags, so re-checking them here would wrongly drop results the
        // server already scoped correctly. Skip the client-side re-check in that case.
        if (datacatYoursFolderSel === 'all') {
            filtered = filtered.filter(c => isDatacatYoursFilteredHit(c));
        }
    }

    // Client-side: persistent exclude tags from settings (site and creator tags alike)
    const dcExcludeKeys = excludeTagKeys(view.persistentExcludeTags());
    if (dcExcludeKeys.size) filtered = filtered.filter(c => !rowHasTagKey(c, dcExcludeKeys));
    return filtered;
}

// What the grid shows of `characters` after the client-side filters (NSFW, features, excludes)
function visibleDatacatCharacters(characters) {
    return filterDatacatCharacters(characters);
}

function renderGrid(characters, append = false) {
    const grid = document.getElementById('datacatGrid');
    if (!grid) return;

    // a held first page (see loadCharacters) leaves the skeleton up: clear it on the first real render
    if (!append || datacatGridRenderedCount === 0) {
        grid.innerHTML = '';
        datacatGridRenderedCount = 0;
    }

    const filtered = filterDatacatCharacters(characters);

    const startIdx = append ? datacatGridRenderedCount : 0;
    const html = filtered.slice(startIdx).map(c => createDatacatCard(c)).join('');
    grid.insertAdjacentHTML('beforeend', html);
    datacatGridRenderedCount = filtered.length;
    datacatAccountedVisible = filtered.length;

    observeNewCards();
    updateLoadMore();
}

function updateLoadMore() {
    datacatBrowseView.updateLoadMoreVisibility('datacatLoadMore', datacatHasMore, datacatCharacters.length > 0);
}

// ========================================
// LOAD CHARACTERS
// ========================================

async function loadCharacters(append = false) {
    if (append && datacatIsLoading) return;
    if (!append) { datacatAutoTopUps = 0; datacatTopUpVisible = 0; datacatGridRenderedCount = 0; datacatAccountedVisible = 0; datacatHoldingRender = false; }
    if (!append) updateDatacatServerFilterRows(); // a creator page and Collected grey the server rows
    const thisToken = ++datacatLoadToken;
    datacatIsLoading = true;
    let visibleNew = Infinity; // error paths must never trigger the top-up chain

    const grid = document.getElementById('datacatGrid');
    const loadMoreBtn = document.getElementById('datacatLoadMoreBtn');

    if (!append && grid) {
        renderSkeletonGrid(grid);
    }

    if (loadMoreBtn) {
        loadMoreBtn.disabled = true;
        loadMoreBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Loading...';
    }

    try {
        let list = [];
        let total = 0;

        if (datacatBrowseMode === 'creator' && datacatCreatorId) {
            if (datacatCreatorSource === 'saucepan') {
                // CL-only: saucepan creator listing via fetchSaucepanCompanionsOfUser removed, no Sigma equivalent
                list = [];
                total = 0;
            } else {
                const data = await fetchDatacatCreatorCharacters(datacatCreatorId, {
                    limit: PAGE_SIZE,
                    offset: datacatCurrentOffset,
                    sortBy: datacatCreatorSortMode
                });
                list = data?.list || [];
                total = data?.total || 0;
                sortCreatorResults(list, datacatCreatorSortMode);
            }
        } else if (isJannySortMode(datacatSortMode)) {
            if (!append) meiliCurrentPage = 1;
            const data = await searchMeiliJanny({
                search: meiliSearchQuery,
                page: meiliCurrentPage,
                limit: PAGE_SIZE,
                sort: datacatSortMode,
                nsfw: datacatNsfwEnabled,
                includeTags: jannyActiveTagIds,
            });
            list = data?.characters || [];
            total = data?.totalHits || 0;
            meiliTotalPages = data?.totalPages || 0;
        } else if (isHampterSortMode(datacatSortMode)) {
            if (!append) hampterCurrentPage = 1;
            const hampterSort = datacatSortMode.replace('hampter_', '');
            const fetchOpts = {
                sort: hampterSort,
                page: hampterCurrentPage,
                search: hampterSearchQuery,
                nsfw: datacatNsfwEnabled,
                authToken: (await datacatJanitoraiGetToken()) || '',
                // Browsing is an explicit user action, so a Cloudflare block here may spend a
                // clearance-refresh tab. Update checks and other background work never do.
                allowClearance: true,
            };
            let data;
            try {
                data = await fetchHampterCharacters(fetchOpts);
            } catch (err) {
                // A 401 despite a token means it was rejected mid-session; refresh once and retry before giving up.
                if (err?.code === 'HAMPTER_TOKEN_EXPIRED') {
                    const fresh = (await datacatJanitoraiForceRefresh()) || '';
                    if (!fresh) throw err;
                    data = await fetchHampterCharacters({ ...fetchOpts, authToken: fresh });
                } else {
                    throw err;
                }
            }
            list = data?.characters || [];
            total = data?.total || 0;
            hampterTotalPages = total > 0 ? Math.ceil(total / (data?.pageSize || 34)) : 0;
        } else if (datacatFeatureState.onlyYours) {
            const common = {
                limit: PAGE_SIZE,
                offset: datacatCurrentOffset,
                tagIds: [...datacatActiveTagIds],
                blockedTagIds: await queryBlockedTagIdList(),
            };
            const folderOptions = buildDatacatYoursFolderFetchOptions(datacatYoursFolderSel, common);
            const data = folderOptions
                ? await fetchDatacatFolderCharacters(folderOptions)
                : await fetchDatacatYoursCharacters(common);
            list = data?.characters || [];
            total = data?.count ?? data?.totalCount ?? list.length;
        } else {
            const tagIds = [...datacatActiveTagIds];
            const parsed = parseSortMode(datacatSortMode);
            // one test for this, isFreshMode below and advanceDatacatPage (datacatUsesFreshEndpoint)
            if (!datacatUsesFreshEndpoint(parsed)) {
                // recent-public takes every order and window the sort menu offers (sort=, as the
                // site sends it, and freshWithinHours), so a filtered 24h/week sort keeps both
                const data = await fetchRecentPublic({
                    limit: PAGE_SIZE,
                    offset: datacatCurrentOffset,
                    tagIds: tagIds.length > 0 ? tagIds : undefined,
                    blockedTagIds: await queryBlockedTagIdList(),
                    blockedCreatorIds: [...datacatBlockedCreatorIds],
                    search: datacatSearchQuery || undefined,
                    sortBy: parsed?.sortBy,
                    freshWithinHours: parsed?.hours ?? null,
                    ...datacatServerFilterOptions(),
                });
                list = data?.characters || [];
                total = data?.totalCount || 0;
            } else {
                const is24h = parsed.window === '24h';
                const data = await fetchFreshCharacters({
                    sortBy: parsed.sortBy,
                    limit24: is24h ? datacatFreshLimit24 : 0,
                    limitWeek: is24h ? 0 : datacatFreshLimitWeek,
                });
                if (data) {
                    list = is24h ? data.last24h : data.thisWeek;
                    total = list.length;
                }
            }
        }

        if (thisToken !== datacatLoadToken) return;
        if (!delegatesInitialized) return;

        const freshParsed = parseSortMode(datacatSortMode);
        const isFreshMode = datacatUsesFreshEndpoint(freshParsed);
        const isMeili = isJannySortMode(datacatSortMode);
        const isHampter = isHampterSortMode(datacatSortMode);

        // Creator mode fetches by offset regardless of any lingering browse sort, so it must route
        // here first like the fetch branch above does (sort-keyed routing used to send creator
        // appends through stale meili/hampter page math when such a sort was left selected)
        const isOffsetMode = datacatBrowseMode === 'creator' || (!isMeili && !isHampter && !isFreshMode);

        if (isOffsetMode) {
            if (append) {
                const existingIds = new Set(datacatCharacters.map(c => getCharId(c)));
                datacatCharacters = datacatCharacters.concat(list.filter(c => {
                    const id = getCharId(c);
                    return !id || !existingIds.has(id);
                }));
            } else {
                datacatCharacters = list;
            }
            // Advance by what actually arrived, not by PAGE_SIZE: the server clamps the limit
            datacatCurrentOffset = (append ? datacatCurrentOffset : 0) + list.length;
            datacatHasMore = datacatCurrentOffset < total;
        } else if (isMeili) {
            if (append) {
                const existingIds = new Set(datacatCharacters.map(c => getCharId(c)));
                datacatCharacters = datacatCharacters.concat(list.filter(c => {
                    const id = getCharId(c);
                    return !id || !existingIds.has(id);
                }));
            } else {
                datacatCharacters = list;
            }
            datacatHasMore = meiliCurrentPage < meiliTotalPages;
        } else if (isHampter) {
            if (append) {
                const existingIds = new Set(datacatCharacters.map(c => getCharId(c)));
                datacatCharacters = datacatCharacters.concat(list.filter(c => {
                    const id = getCharId(c);
                    return !id || !existingIds.has(id);
                }));
            } else {
                datacatCharacters = list;
            }
            datacatHasMore = hampterCurrentPage < hampterTotalPages;
        } else {
            // Fresh mode: the endpoint returns a cumulative top-N list, replace wholesale
            datacatCharacters = list;
            const activeLimit = freshParsed.window === '24h' ? datacatFreshLimit24 : datacatFreshLimitWeek;
            datacatHasMore = list.length >= activeLimit;
        }

        // counted against what earlier loads of this sequence already showed or held
        const renderedBefore = append ? datacatAccountedVisible : 0;
        const visibleNow = visibleDatacatCharacters(datacatCharacters).length;
        visibleNew = visibleNow - renderedBefore;
        datacatAccountedVisible = visibleNow;
        // Hold the render while a top-up chain is still filling the first screen, so a page that the
        // filters thin to a card or two doesn't paint cards one at a time; the skeleton stays up.
        datacatHoldingRender = willTopUp(visibleNew, append);
        if (!datacatHoldingRender) renderGrid(datacatCharacters, append);

        if (!append && datacatCharacters.length === 0) {
            const emptyMsg = datacatBrowseMode === 'creator'
                ? 'No characters found for this creator'
                : 'No characters found';
            grid.innerHTML = `
                <div class="browse-empty-state">
                    <i class="fa-solid fa-cat browse-empty-icon"></i>
                    <p class="u-mt-md">${emptyMsg}</p>
                </div>
            `;
        }

        debugLog('[DatacatBrowse] Loaded', list.length, 'characters, offset', datacatCurrentOffset, '/', total, 'mode:', datacatBrowseMode);

    } catch (err) {
        if (thisToken !== datacatLoadToken) return;
        // a chained top-up failed: show what the chain already gathered instead of the skeleton
        const chained = datacatAutoTopUps > 0;
        if (chained) {
            datacatHoldingRender = false;
            renderGrid(datacatCharacters, true);
        }
        if (append && err?.status === 429) {
            // DataCat rate-limits fast paging (RECENT_PUBLIC_PAGINATION_RATE_LIMITED): stop quietly,
            // keep Load More so the user can ask again once it has cooled down
            console.warn('[DatacatBrowse] DataCat rate-limited paging:', err.message);
            if (!chained) showToast('DataCat is limiting how fast pages load. Wait a few seconds, then load more.', 'info');
            updateLoadMore();
            return;
        }
        console.error('[DatacatBrowse] Load error:', err);
        const isHampterBlocked = err?.code === 'HAMPTER_BLOCKED' && isHampterSortMode(datacatSortMode);
        const isHampterLoginGated = err?.code === 'HAMPTER_LOGIN_REQUIRED' && isHampterSortMode(datacatSortMode);
        const isHampterTokenExpired = err?.code === 'HAMPTER_TOKEN_EXPIRED' && isHampterSortMode(datacatSortMode);
        const isInlineNotice = isHampterBlocked || isHampterLoginGated || isHampterTokenExpired;
        if (!isInlineNotice) {
            showToast(`DataCat load failed: ${err.message}`, 'error');
        }
        if (isHampterTokenExpired) {
            // Stale JanitorAI token: stop cleanly on load-more, prompt a re-paste on a fresh load.
            if (append) {
                hampterCurrentPage = Math.max(1, hampterCurrentPage - 1);
                hampterTotalPages = hampterCurrentPage;
                datacatHasMore = false;
                updateLoadMore();
            }
            showToast('Your JanitorAI session expired. Re-paste your token in Settings to keep browsing these sorts.', 'warning', 8000);
            if (append) return;
        }
        if (isHampterLoginGated && append) {
            // JanitorAI login-gates page 2+ anonymously; end pagination cleanly instead of erroring.
            hampterCurrentPage = Math.max(1, hampterCurrentPage - 1);
            hampterTotalPages = hampterCurrentPage;
            datacatHasMore = false;
            updateLoadMore();
            showToast('JanitorAI serves only the first page of this sort without a login. Add your JanitorAI token in Settings for more.', 'info', 7000);
            return;
        }
        if (isHampterBlocked && append) {
            // Cloudflare block; roll the page back so the next Load More refetches it.
            hampterCurrentPage = Math.max(1, hampterCurrentPage - 1);
            // CL-only: isJanitorBridgeAvailable() userscript bridge check removed, no Sigma equivalent
            showToast('Cloudflare blocked this page load. Try again later or use the MeiliSearch sort orders.', 'warning', 6000);
            datacatBrowseView.pageFailed();
            return;
        }
        if (append) {
            // a next page that failed is the one Try Again asks for: page sorts step back (creator mode pages
            // by offset, which only moves on success); a top-up never went through core's loadMore, so say it here
            if (datacatBrowseMode !== 'creator') {
                if (isJannySortMode(datacatSortMode)) meiliCurrentPage = Math.max(1, meiliCurrentPage - 1);
                else if (isHampterSortMode(datacatSortMode)) hampterCurrentPage = Math.max(1, hampterCurrentPage - 1);
            }
            datacatBrowseView.pageFailed();
            return;
        }
        if (!append && grid) {
            if (isHampterLoginGated || isHampterTokenExpired) {
                const expired = isHampterTokenExpired;
                grid.innerHTML = `
                    <div class="browse-empty-state is-narrow">
                        <i class="fa-solid fa-user-lock browse-empty-icon is-warn"></i>
                        <p class="browse-empty-lead"><strong>${expired ? 'Your JanitorAI session expired' : 'JanitorAI requires an account for this request'}</strong></p>
                        <p class="u-mt-sm">${expired
                            ? 'JanitorAI tokens last about 3 hours. Re-copy the sb-auth-auth-token cookie and paste it under Settings &rarr; Online &rarr; DataCat Plus.'
                            : 'The Hampter sorts show the first page without a login. Paste your JanitorAI token under Settings &rarr; Online &rarr; DataCat Plus to browse further, or use the MeiliSearch sort orders, which need no login.'}</p>
                        <button class="glass-btn u-mt-md" id="datacatRetryBtn">
                            <i class="fa-solid fa-redo"></i> Retry
                        </button>
                    </div>
                `;
            } else if (isHampterBlocked) {
                // CL-only: isJanitorBridgeAvailable() and openGalleryInfoModal('providers', 'helpDatacatHampter') removed, no Sigma equivalent
                grid.innerHTML = `
                    <div class="browse-empty-state is-narrow">
                        <i class="fa-solid fa-shield-halved browse-empty-icon is-warn"></i>
                        <p class="browse-empty-lead"><strong>Cloudflare blocked this request</strong></p>
                        <p class="u-mt-sm">JanitorAI's Hampter sort orders sit behind Cloudflare, which blocked this load. The other JanitorAI sort orders (MeiliSearch) always work.</p>
                        <button class="glass-btn u-mt-md" id="datacatRetryBtn">
                            <i class="fa-solid fa-redo"></i> Retry
                        </button>
                    </div>
                `;
            } else {
                renderBrowseError(grid, {
                    provider: PROVIDER_ID,
                    error: err,
                    message: `Load failed: ${err.message}`,
                    view: `browse/${datacatSortMode}`,
                    flags: { nsfw: datacatNsfwEnabled },
                    retry: () => view.reload({ force: true }),
                });
            }
            const retryBtn = document.getElementById('datacatRetryBtn');
            if (retryBtn) retryBtn.addEventListener('click', () => view.reload({ force: true }));
        }
    } finally {
        if (thisToken === datacatLoadToken) {
            datacatIsLoading = false;
            if (loadMoreBtn) {
                loadMoreBtn.disabled = false;
                loadMoreBtn.innerHTML = '<i class="fa-solid fa-plus"></i> Load More';
            }
        }
    }

    // Client-side filters (NSFW-off, hide-owned/possible/source, excludes) can shrink a raw page
    // to a sliver, which reads as the infinite scroll stalling at the bottom. Chain fetches until
    // a full page of VISIBLE cards has landed for this user action, capped like chub's loop.
    if (Number.isFinite(visibleNew) && thisToken === datacatLoadToken && delegatesInitialized
        && datacatViewMode === 'browse' && datacatHasMore
        && (append || datacatCharacters.length > 0)) {
        if (willTopUp(visibleNew, append)) {
            datacatTopUpVisible += visibleNew;
            datacatAutoTopUps++;
            // Chained fetches bypass _triggerLoadMore, so drive the loading bar ourselves
            // (the next render's updateLoadMore restores it to hidden/end)
            datacatBrowseView._setScrollIndicator('loading');
            // spaced out: DataCat now answers 429 to back-to-back recent-public pages
            const token = datacatLoadToken;
            setTimeout(() => { if (token === datacatLoadToken) advanceDatacatPage(); }, TOP_UP_DELAY_MS);
        } else {
            datacatTopUpVisible += visibleNew;
        }
    }
}

// ========================================
// FACETED TAG SYSTEM
// ========================================

// one load at a time; callers that need the list (the Exclude Tags ids) await the same load
let datacatTagsLoadPromise = null;
function loadFacetedTags() {
    if (datacatTagsLoaded) return Promise.resolve();
    return datacatTagsLoadPromise ??= loadFacetedTagsOnce().finally(() => { datacatTagsLoadPromise = null; });
}

async function loadFacetedTagsOnce() {
    if (datacatTagsLoaded || datacatTagsLoading) return;
    datacatTagsLoading = true;
    const container = document.getElementById('datacatTagsList');
    if (container) container.innerHTML = '<div class="browse-tags-loading"><i class="fa-solid fa-spinner fa-spin"></i> Loading tags...</div>';
    try {
        const data = await fetchFacetedTags({ activeTagIds: [...datacatActiveTagIds], blockedTagIds: blockedTagIdList() });
        if (!data) {
            if (container) container.innerHTML = '<div class="browse-tags-empty">Failed to load tags</div>';
            return;
        }
        datacatTagGroups = data.groups || [];
        datacatTags = data.tags || [];
        datacatTagsLoaded = true;
        renderTagsList(document.getElementById('datacatTagsSearchInput')?.value || '');
        debugLog('[DatacatBrowse] Faceted tags loaded:', datacatTagGroups.length, 'groups,', datacatTags.length, 'tags');
    } catch (e) {
        console.error('[DatacatBrowse] Failed to load faceted tags:', e);
        if (container) container.innerHTML = '<div class="browse-tags-empty">Failed to load tags</div>';
    } finally {
        datacatTagsLoading = false;
    }
}

async function refreshTagCounts() {
    try {
        const data = await fetchFacetedTags({ activeTagIds: [...datacatActiveTagIds], blockedTagIds: blockedTagIdList() });
        if (!data) return;
        datacatTags = data.tags || [];
        renderTagsList(document.getElementById('datacatTagsSearchInput')?.value || '');
    } catch (e) {
        debugLog('[DatacatBrowse] Tag count refresh failed:', e);
    }
}

function renderTagsList(filter = '') {
    const container = document.getElementById('datacatTagsList');
    if (!container) return;

    // blocked tags stay listed even when the faceted list leaves them out (blocked, they count 0),
    // so there is always a row to unblock one from
    const listTags = datacatTagsForList();
    if (listTags.length === 0) {
        container.innerHTML = '<div class="browse-tags-empty">No tags available</div>';
        return;
    }

    const filterLower = filter.toLowerCase();
    const matchesFilter = (tag) => {
        if (!filter) return true;
        const name = (tag.name || tag.slug || '').toLowerCase();
        const slug = (tag.slug || '').toLowerCase();
        return name.includes(filterLower) || slug.includes(filterLower);
    };

    const tagState = (id) => (datacatActiveTagIds.has(id) ? 'include' : datacatBlockedTags.has(id) ? 'exclude' : 'neutral');
    const buildRow = (tag) => {
        const countStr = tag.count != null ? ` (${formatNumber(tag.count)})` : '';
        const cleanName = (tag.name || tag.slug || '').replace(/^[\p{Emoji_Presentation}\p{Emoji}\uFE0F\u200D]+\s*/u, '').trim() || tag.name;
        return `
            <div class="browse-tag-filter-item" data-tag-id="${tag.id}">
                ${tagStateButtonHtml(tagState(tag.id))}
                <span class="tag-label">${escapeHtml(cleanName)}${countStr}</span>
            </div>
        `;
    };

    const groupIds = new Set(datacatTagGroups.map(g => g.id));
    const sortedGroups = [...datacatTagGroups].sort((a, b) => (a.display_order || 0) - (b.display_order || 0));

    let html = '';
    for (const group of sortedGroups) {
        const groupTags = listTags
            .filter(t => t.groupId === group.id && matchesFilter(t))
            .sort((a, b) => (b.count || 0) - (a.count || 0));
        if (groupTags.length === 0) continue;
        html += `<div class="dropdown-section-title">${escapeHtml(group.name)}</div>`;
        html += groupTags.map(buildRow).join('');
    }

    // The catalog is ~76k tags and everything outside the curated groups is ungrouped, so the
    // tail renders through the same chunked window the library tag popup uses: only a slice
    // is in the DOM and scrolling near the bottom appends the next one. Active tags pin first.
    const ungrouped = listTags
        .filter(t => !groupIds.has(t.groupId) && matchesFilter(t))
        .sort((a, b) => {
            const aActive = datacatActiveTagIds.has(a.id) || datacatBlockedTags.has(a.id) ? 0 : 1;
            const bActive = datacatActiveTagIds.has(b.id) || datacatBlockedTags.has(b.id) ? 0 : 1;
            if (aActive !== bActive) return aActive - bActive;
            return (b.count || 0) - (a.count || 0);
        });

    if (!html && ungrouped.length === 0) {
        container.innerHTML = '<div class="browse-tags-empty">No matching tags</div>';
        return;
    }

    if (ungrouped.length > 0) {
        html += '<div class="dropdown-section-title">All Tags</div>';
    }
    container.innerHTML = html;

    const CHUNK = 250;
    let renderedCount = 0;
    const appendChunk = () => {
        const end = Math.min(renderedCount + CHUNK, ungrouped.length);
        if (end <= renderedCount) return;
        container.insertAdjacentHTML('beforeend', ungrouped.slice(renderedCount, end).map(buildRow).join(''));
        renderedCount = end;
    };
    appendChunk();
    container.onscroll = () => {
        if (renderedCount >= ungrouped.length) return;
        if (container.scrollTop + container.clientHeight >= container.scrollHeight - 200) appendChunk();
    };

    // Delegated so chunk appends dont re-bind and every row shares one handler
    container.onclick = (e) => {
        const item = e.target.closest('.browse-tag-filter-item');
        if (!item || !container.contains(item)) return;
        const tagId = Number(item.dataset.tagId);
        const tag = listTags.find(t => t.id === tagId);
        const group = tag ? datacatTagGroups.find(g => g.id === tag.groupId) : null;
        const state = datacatActiveTagIds.has(tagId) ? 'include' : datacatBlockedTags.has(tagId) ? 'exclude' : 'neutral';

        // Sigma's cycle: neutral -> include -> exclude (blocked) -> neutral
        let next = state === 'neutral' ? 'include' : state === 'include' ? 'exclude' : 'neutral';
        if (next === 'exclude' && datacatBlockedTags.size >= DATACAT_BLOCKED_MAX) {
            showToast(`DataCat blocks at most ${DATACAT_BLOCKED_MAX} tags; unblock one first`, 'info');
            next = 'neutral';
        }
        datacatActiveTagIds.delete(tagId);
        if (next === 'include') {
            if (group?.exclusive) {
                for (const otherTag of listTags.filter(t => t.groupId === group.id)) datacatActiveTagIds.delete(otherTag.id);
            }
            datacatActiveTagIds.add(tagId);
        }
        const blockedBefore = datacatBlockedTags.has(tagId);
        if (next === 'exclude' && !blockedBefore) {
            const label = (tag?.name || tag?.slug || '').replace(/^[\p{Emoji_Presentation}\p{Emoji}\uFE0F\u200D]+\s*/u, '').trim();
            setBlockedTags([...datacatBlockedTags.values(), { id: tagId, label, slug: tag?.slug || null }]);
        } else if (next !== 'exclude' && blockedBefore) {
            setBlockedTags([...datacatBlockedTags.values()].filter(t => t.id !== tagId));
        }
        if (blockedBefore !== datacatBlockedTags.has(tagId)) scheduleBlockedSave();

        // after the click finishes: swapping the icon now would detach the clicked <i>, and Sigma's
        // outside-click check (BrowseView._registerDropdownDismiss) would then close the dropdown
        const stateBtn = item.querySelector('.browse-tag-state-btn');
        setTimeout(() => updateTagStateButton(stateBtn, next), 0);
        updateTagsButton();
        view.reload();
        refreshTagCounts();
    };
}

/** The Tags list: DataCat's faceted tags plus any blocked tag the list left out. */
function datacatTagsForList() {
    const have = new Set(datacatTags.map(t => t.id));
    const missing = [...datacatBlockedTags.values()]
        .filter(b => !have.has(b.id))
        .map(b => ({ id: b.id, name: b.label, slug: b.slug, groupId: null, count: null }));
    return missing.length ? [...datacatTags, ...missing] : datacatTags;
}

function updateTagsButton() {
    const btn = document.getElementById('datacatTagsBtn');
    if (!btn) return;

    // Sigma's count badge (it also feeds the phone's overflow label); a Hampter sort sends no
    // tags, so the greyed button counts none there
    // blocked tags count too: they shape every feed, the JanitorAI sorts included (by tag name)
    // a Hampter sort sends no tags, but blocked ones still hide its cards by name, so they count
    const count = isHampterSortMode(datacatSortMode) ? datacatBlockedTags.size : isJannyTagMode()
        ? jannyActiveTagIds.size + datacatBlockedTags.size
        : datacatActiveTagIds.size + datacatBlockedTags.size;
    setFilterCount(btn, 'Tags', count);
}

// ========================================
// JANITORAI TAG SYSTEM (MeiliSearch + Hampter modes)
// ========================================

function isJannyTagMode() {
    return isJannySortMode(datacatSortMode);
}

function updateTagsVisibility() {
    const btn = document.getElementById('datacatTagsBtn');
    if (!btn) return;
    // Hampter does have tag params (the janitorai provider sends them), but datacat's hampter
    // mode never wired a picker for them, so it stays hidden here.
    // Sigma greys an unavailable control and says why, rather than hiding it
    const off = isHampterSortMode(datacatSortMode);
    btn.disabled = off;
    btn.classList.toggle('browse-option-disabled', off);
    btn.title = off ? 'Not available with JanitorAI sorts' : 'Tag filters';
    if (off) document.getElementById('datacatTagsDropdown')?.classList.add('hidden');
}

function updateSourceFilterVisibility() {
    updateDatacatServerFilterRows();
    const section = document.getElementById('datacatFilterSourceSection');
    if (!section) return;
    // Source filters only meaningful in DataCat-native sort modes (mixed sources).
    // Single-source modes (janny_*, hampter_*) make these filters useless.
    // Following view always mixes sources from followed creators, so always show.
    if (datacatViewMode === 'following') {
        section.hidden = false;
        return;
    }
    const isSingleSourceMode = isJannySortMode(datacatSortMode)
        || isHampterSortMode(datacatSortMode);
    section.hidden = isSingleSourceMode;
}

const JANNY_ALL_TAGS = Object.entries(JANNY_TAG_MAP)
    .map(([id, name]) => ({ id: Number(id), name }))
    .sort((a, b) => a.name.localeCompare(b.name));

function renderJannyTagsList(filter = '') {
    const container = document.getElementById('datacatTagsList');
    if (!container) return;

    const filtered = filter
        ? JANNY_ALL_TAGS.filter(t => t.name.toLowerCase().includes(filter.toLowerCase()))
        : JANNY_ALL_TAGS;

    if (filtered.length === 0) {
        container.innerHTML = '<div class="browse-tags-empty">No matching tags</div>';
        return;
    }

    container.innerHTML = filtered.map(tag => {
        const included = jannyActiveTagIds.has(tag.id);
        return `
            <div class="browse-tag-filter-item" data-tag-id="${tag.id}">
                ${tagStateButtonHtml(included ? 'include' : 'neutral')}
                <span class="tag-label">${escapeHtml(tag.name)}</span>
            </div>
        `;
    }).join('');

    container.querySelectorAll('.browse-tag-filter-item').forEach(item => {
        const tagId = Number(item.dataset.tagId);
        item.addEventListener('click', () => {
            if (jannyActiveTagIds.has(tagId)) {
                jannyActiveTagIds.delete(tagId);
            } else {
                jannyActiveTagIds.add(tagId);
            }
            const btn = item.querySelector('.browse-tag-state-btn');
            const jannyState = jannyActiveTagIds.has(tagId) ? 'include' : 'neutral';
            setTimeout(() => updateTagStateButton(btn, jannyState), 0); // see the DataCat list: keep the clicked icon attached
            updateTagsButton();
            view.reload();
        });
    });
}

// ========================================
// SORT OPTIONS
// ========================================

const FRESH_SORT_LABELS = [
    { value: 'fresh', label: 'Freshest', icon: 'fa-solid fa-seedling' },
    { value: 'score', label: 'Score', icon: 'fa-solid fa-star' },
    { value: 'chat_count', label: 'Chat Count', icon: 'fa-solid fa-comments' },
    { value: 'messages_per_chat', label: 'MSG/Chat', icon: 'fa-solid fa-chart-simple' },
    { value: 'first_published', label: 'First Published', icon: 'fa-solid fa-calendar-day' },
];

// The sort menu's windows. 24h and week read the /fresh endpoint (a cumulative top-N list) unless a
// filter only recent-public takes is on; month and all time always read recent-public, whose
// freshWithinHours takes only 24/168/720 and whose all-time order needs no window. Freshest over all
// time is the plain Recent feed, so that window leaves it out.
const SORT_WINDOWS = [
    { suffix: '24h', group: 'Last 24 Hours', short: '24h', hours: 24, freshEndpoint: true },
    { suffix: 'week', group: 'This Week', short: 'Week', hours: 168, freshEndpoint: true },
    { suffix: 'month', group: 'This Month', short: 'Month', hours: 720, freshEndpoint: false },
    { suffix: 'all', group: 'All Time', short: 'All Time', hours: null, freshEndpoint: false, skip: ['fresh'] },
];

function windowSortOptions(w) {
    return FRESH_SORT_LABELS.filter(o => !w.skip?.includes(o.value));
}

const CREATOR_SORT_OPTIONS = [
    { value: 'chat_count', label: 'Most Messages', icon: 'fa-solid fa-comments' },
    { value: 'newest', label: 'Newest', icon: 'fa-solid fa-calendar-plus' },
    { value: 'oldest', label: 'Oldest', icon: 'fa-solid fa-hourglass' },
];

function isJannySortMode(mode) {
    return mode?.startsWith('janny_');
}

function isHampterSortMode(mode) {
    return mode?.startsWith('hampter_');
}

function parseSortMode(mode) {
    if (mode === 'recent') return null;
    if (isJannySortMode(mode)) return null;
    if (isHampterSortMode(mode)) return null;
    for (const w of SORT_WINDOWS) {
        if (mode.endsWith(`_${w.suffix}`)) {
            return { sortBy: mode.slice(0, -(w.suffix.length + 1)), window: w.suffix, hours: w.hours, freshEndpoint: w.freshEndpoint };
        }
    }
    return { sortBy: mode, window: '24h', hours: 24, freshEndpoint: true };
}

const JANNY_SORT_OPTIONS = [
    { value: 'janny_newest', label: 'Newest', icon: 'fa-solid fa-calendar-plus' },
    { value: 'janny_oldest', label: 'Oldest', icon: 'fa-solid fa-hourglass' },
    { value: 'janny_tokens_desc', label: 'Most Tokens', icon: 'fa-solid fa-arrow-down-wide-short' },
    { value: 'janny_tokens_asc', label: 'Least Tokens', icon: 'fa-solid fa-arrow-up-short-wide' },
    { value: 'janny_relevant', label: 'Relevance', icon: 'fa-solid fa-magnifying-glass' },
];

const HAMPTER_SORT_OPTIONS = [
    { value: 'hampter_latest', label: 'Latest', icon: 'fa-solid fa-calendar-plus' },
    { value: 'hampter_trending', label: 'Trending', icon: 'fa-solid fa-fire' },
    { value: 'hampter_trending24', label: 'Trending (24h)', icon: 'fa-solid fa-fire-flame-curved' },
    { value: 'hampter_popular', label: 'Popular', icon: 'fa-solid fa-crown' },
    { value: 'hampter_relevance', label: 'Relevance', icon: 'fa-solid fa-magnifying-glass' },
];

// Derived from the same lists the dropdown is built from, so a retired sort cannot linger here.
// applyDefaults writes a persisted sort straight into datacatSortMode, and a value retired since
// the user saved it would otherwise reach parseSortMode and be sent upstream as a literal sortBy.
function isKnownSortMode(mode) {
    if (mode === 'recent') return true;
    if (SORT_WINDOWS.some(w => windowSortOptions(w).some(o => mode === `${o.value}_${w.suffix}`))) return true;
    if (HAMPTER_SORT_OPTIONS.some(o => o.value === mode)) return true;
    return JANNY_SORT_OPTIONS.some(o => o.value === mode);
}

function buildSortOptionsHtml(selected) {
    let html = `<option value="recent" data-icon="fa-solid fa-clock" ${selected === 'recent' ? 'selected' : ''}>Recent</option>`;
    for (const w of SORT_WINDOWS) {
        html += `<optgroup label="${w.group}">`;
        for (const o of windowSortOptions(w)) {
            const val = `${o.value}_${w.suffix}`;
            html += `<option value="${val}" data-icon="${o.icon}" ${val === selected ? 'selected' : ''}>${o.label}</option>`;
        }
        html += '</optgroup>';
    }
    html += '<optgroup label="JanitorAI (Hampter)">';
    for (const o of HAMPTER_SORT_OPTIONS) {
        html += `<option value="${o.value}" data-icon="${o.icon}" ${o.value === selected ? 'selected' : ''}>${o.label}</option>`;
    }
    html += '</optgroup>';
    html += '<optgroup label="JanitorAI (MeiliSearch)">';
    for (const o of JANNY_SORT_OPTIONS) {
        html += `<option value="${o.value}" data-icon="${o.icon}" ${o.value === selected ? 'selected' : ''}>${o.label}</option>`;
    }
    html += '</optgroup>';
    return html;
}

function updateSortOptions() {
    const el = document.getElementById('datacatSortSelect');
    if (!el) return;
    const isCreator = datacatBrowseMode === 'creator';
    if (isCreator) {
        const current = datacatCreatorSortMode;
        el.innerHTML = CREATOR_SORT_OPTIONS.map(o =>
            `<option value="${o.value}" data-icon="${o.icon}" ${o.value === current ? 'selected' : ''}>${o.label}</option>`
        ).join('');
    } else {
        el.innerHTML = buildSortOptionsHtml(datacatSortMode);
    }
    el._customSelect?.refresh();
}

function sortCreatorResults(list, mode) {
    if (mode === 'chat_count') {
        list.sort((a, b) => getMsgCount(b) - getMsgCount(a) || getChatCount(b) - getChatCount(a));
    } else if (mode === 'newest') {
        list.sort((a, b) => {
            const da = new Date(a.createdAt || a.created_at || 0);
            const db = new Date(b.createdAt || b.created_at || 0);
            return db - da;
        });
    } else if (mode === 'oldest') {
        list.sort((a, b) => {
            const da = new Date(a.createdAt || a.created_at || 0);
            const db = new Date(b.createdAt || b.created_at || 0);
            return da - db;
        });
    }
}

// ========================================
// CREATOR BROWSING
// ========================================

async function browseCreator(creatorId, opts = {}) {
    if (!creatorId) return;
    const source = opts.source === 'saucepan' ? 'saucepan' : 'datacat';
    const handle = source === 'saucepan' ? (opts.handle || '') : '';
    let name;
    if (source === 'saucepan') {
        // Saucepan creators aren't on DataCat - skip the creator profile lookup.
        name = opts.name || handle || creatorId;
    } else {
        const creator = await fetchDatacatCreator(creatorId);
        name = creator?.userName || creatorId;
        // Seed the button from the account's real follow state when synced.
        if (creator && isDatacatFollowSyncEnabled() && typeof creator.isFollowed === 'boolean') {
            setFollowState(creatorId, source, creator.isFollowed);
        }
    }
    // Sigma's creator scope (BrowseView.enterCreatorScope): it switches to Browse, remembers the mode
    // and the search to go back to (Following, a typed query), shows the banner and reloads
    view.enterCreatorScope(() => {
        datacatBrowseMode = 'creator';
        datacatCreatorId = creatorId;
        datacatCreatorSource = source;
        datacatCreatorName = name;
        saucepanCreatorHandle = handle;
        _saucepanCreatorFullList = [];
        datacatCharacters = [];
        datacatCurrentOffset = 0;
        datacatHasMore = true;
        datacatGridRenderedCount = 0;
        // the creator listing takes no query, so the box empties (the scope's stash puts it back)
        datacatSearchQuery = '';
        meiliSearchQuery = '';
        hampterSearchQuery = '';
        const input = document.getElementById('datacatSearchInput');
        if (input) input.value = '';
        document.getElementById('datacatClearSearchBtn')?.classList.add('hidden');
        view._cdRef = { creatorId, source, name, handle };
        const bannerName = document.getElementById('datacatCreatorBannerName');
        if (bannerName) bannerName.textContent = name;
        window.pushOverlayGuard?.();
        updateFollowButton(creatorId, source);
        datacatCreatorSortMode = 'chat_count';
        const creatorSortEl = document.getElementById('datacatCreatorSortSelect');
        if (creatorSortEl) creatorSortEl.value = 'chat_count';
    });
}

// Leave the creator scope: Sigma restores the search and goes back to the mode it came from.
function clearCreatorFilter() {
    view.clearCreatorScope();
}

// A lookup replaced the grid: leave the scope if one was up, otherwise just repaint the listing.
function leaveScopeOrReload() {
    if (datacatBrowseMode === 'creator') view.clearCreatorScope();
    else view.reload();
}

// ========================================
// SEARCH
// ========================================

function updateSearchPlaceholder() {
    const input = document.getElementById('datacatSearchInput');
    if (!input) return;
    input.placeholder = 'Search characters or paste a URL...';
}

function doSearch() {
    const input = document.getElementById('datacatSearchInput');
    const val = (input?.value || '').trim();
    if (!val) {
        // an empty search works like the clear (x) button, which a phone doesn't show
        clearSearchBox();
        return;
    }

    // UUID -> browse creator
    const uuidMatch = val.match(/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i);
    if (uuidMatch) {
        browseCreator(val);
        return;
    }

    // DataCat URL -> browse creator or look up character
    const url = parseProviderUrl(val);
    if (url) {
        if (/datacat\.run$/i.test(url.hostname)) {
            const charMatch = url.pathname.match(/\/characters?\/(?:[^/]+\/)*([a-f0-9-]{36})/i);
            if (charMatch) {
                fetchCharacterAndOpenPreview(charMatch[1]);
                return;
            }
            const creatorMatch = url.pathname.match(/\/creators?\/([a-f0-9-]{36})/i);
            if (creatorMatch) {
                browseCreator(creatorMatch[1]);
                return;
            }
        }

        // JanitorAI URL -> look up on DataCat, offer extraction if not found
        if (/^(www\.)?janitorai\.com$/i.test(url.hostname) || /^(www\.)?jannyai\.com$/i.test(url.hostname)) {
            const charMatch = url.pathname.match(/\/characters\/([a-f0-9-]{36})/i);
            if (charMatch) {
                lookupExternalCharacter(charMatch[1], val, 'janitor');
                return;
            }
        }

        // Saucepan URL -> look up on DataCat, offer extraction if not found
        if (/^(www\.)?saucepan\.ai$/i.test(url.hostname)) {
            const charMatch = url.pathname.match(/\/companion\/([a-f0-9-]{36})/i);
            if (charMatch) {
                lookupExternalCharacter(charMatch[1], val, 'saucepan');
                return;
            }
        }
    }

    // Typed words search everything, so they end a creator view first. Leaving the scope puts the
    // earlier search back in the box; the words just typed win.
    if (datacatBrowseMode === 'creator') {
        view.clearCreatorScope({ reload: false });
        if (input) input.value = val;
        document.getElementById('datacatClearSearchBtn')?.classList.remove('hidden');
    }
    if (isHampterSortMode(datacatSortMode)) hampterSearchQuery = val;
    else if (isJannySortMode(datacatSortMode)) meiliSearchQuery = val;
    else datacatSearchQuery = val; // DataCat's own feed search (names and creators)
    view.reload();
}

// Empty the search box (and leave a creator view): reload only when something was filtering.
function clearSearchBox() {
    const wasScoped = datacatBrowseMode === 'creator';
    // leave the scope first: leaving restores the pre-scope search, which this then clears
    if (wasScoped) view.clearCreatorScope({ reload: false });
    const input = document.getElementById('datacatSearchInput');
    if (input) input.value = '';
    document.getElementById('datacatClearSearchBtn')?.classList.add('hidden');
    const hadQuery = !!(datacatSearchQuery || meiliSearchQuery || hampterSearchQuery);
    datacatSearchQuery = '';
    meiliSearchQuery = '';
    hampterSearchQuery = '';
    if (wasScoped || hadQuery) view.reload();
}

// Resolve a creator name against the live feed: recent-public's search matches creator names
// too (verified 2026-07-15), so this works with no cards loaded. Exact name match preferred.
async function resolveCreatorFromFeed(name) {
    try {
        const data = await fetchRecentPublic({ limit: 50, offset: 0, search: name, minTotalTokens: 0 });
        const rows = data?.characters || [];
        const lower = name.toLowerCase();
        return rows.find(c => getCreatorName(c).toLowerCase() === lower)
            || rows.find(c => getCreatorName(c).toLowerCase().includes(lower))
            || null;
    } catch {
        return null;
    }
}

async function performDatacatCreatorSearch() {
    const input = document.getElementById('datacatCreatorSearchInput');
    const query = input?.value.trim();
    if (!query) {
        showToast('Please enter a creator name or URL', 'warning');
        return;
    }
    input.value = '';

    // URL detection
    const u = parseProviderUrl(query);
    if (u && /datacat\.run$/i.test(u.hostname)) {
        const creatorMatch = u.pathname.match(/\/creators?\/([a-f0-9-]{36})/i);
        if (creatorMatch) {
            browseCreator(creatorMatch[1]);
            return;
        }
    }

    const lowerQuery = query.toLowerCase();

    // Helper: route to saucepan creator browse if the matched hit is a
    // saucepan card (their author IDs are not in DataCat's creator DB).
    const routeFromHit = (hit) => {
        const creatorId = getCreatorId(hit);
        if (!creatorId) return false;
        if (getSourceKind(hit) === 'saucepan') {
            const handle = getCreatorName(hit);
            browseCreator(creatorId, { source: 'saucepan', handle, name: handle });
        } else {
            browseCreator(creatorId);
        }
        return true;
    };

    // Scan followed creators
    const followMatch = datacatFollowedCreators.find(c => c.name?.toLowerCase() === lowerQuery);
    if (followMatch) {
        browseCreator(followMatch.id);
        return;
    }

    // Scan currently loaded browse characters
    const browseMatch = datacatCharacters.find(c => getCreatorName(c).toLowerCase() === lowerQuery);
    if (browseMatch && routeFromHit(browseMatch)) return;

    // Scan following timeline characters
    const followingMatch = datacatFollowingCharacters.find(c => getCreatorName(c).toLowerCase() === lowerQuery);
    if (followingMatch && routeFromHit(followingMatch)) return;

    // Partial match fallback
    const partialFollow = datacatFollowedCreators.find(c => c.name?.toLowerCase().includes(lowerQuery));
    if (partialFollow) {
        browseCreator(partialFollow.id);
        return;
    }

    const partialBrowse = datacatCharacters.find(c => getCreatorName(c).toLowerCase().includes(lowerQuery));
    if (partialBrowse && routeFromHit(partialBrowse)) return;

    const partialFollowing = datacatFollowingCharacters.find(c => getCreatorName(c).toLowerCase().includes(lowerQuery));
    if (partialFollowing && routeFromHit(partialFollowing)) return;

    // Server-side: the feed search covers creator names, so unloaded creators resolve too
    const feedHit = await resolveCreatorFromFeed(query);
    if (feedHit && routeFromHit(feedHit)) return;

    showToast('Creator not found. Try pasting a DataCat creator URL instead.', 'warning');
}

async function fetchCharacterAndOpenPreview(characterId) {
    const grid = document.getElementById('datacatGrid');
    if (grid) {
        renderLoadingState(grid, 'Looking up character...', 'browse-loading');
    }

    try {
        const character = await fetchDatacatCharacter(characterId);
        if (character) {
            openPreviewModal(character);
        } else {
            showToast('Character not found on DataCat', 'error');
        }
        leaveScopeOrReload();
    } catch (e) {
        showToast(`Failed to look up character: ${e.message}`, 'error');
        leaveScopeOrReload();
    }
}

// ========================================
// EXTERNAL SOURCE LOOKUP + EXTRACTION (JanitorAI, Saucepan)
// ========================================

const EXTRACT_SOURCES = {
    janitor: {
        label: 'JanitorAI',
        icon: 'fa-solid fa-cat',
        urlBase: 'https://janitorai.com/characters/',
        notFoundCopy: 'JanitorAI character',
    },
    saucepan: {
        label: 'Saucepan',
        icon: 'fa-solid fa-bowl-food',
        urlBase: 'https://saucepan.ai/companion/',
        notFoundCopy: 'Saucepan character',
    },
};

async function lookupExternalCharacter(charId, originalUrl, source = 'janitor') {
    const grid = document.getElementById('datacatGrid');
    if (grid) {
        renderLoadingState(grid, 'Looking up character on DataCat...', 'browse-loading');
    }

    // Hide creator banner, load more, etc.
    const banner = document.getElementById('datacatCreatorBanner');
    if (banner) banner.classList.add('hidden');
    // the lookup takes the grid: the list and its load in flight go, so nothing pages or lands under it
    datacatLoadToken++;
    datacatIsLoading = false;
    datacatCharacters = [];
    datacatHasMore = false;
    datacatHoldingRender = false;
    datacatBrowseView.updateLoadMoreVisibility('datacatLoadMore', false, false);

    try {
        const character = await fetchDatacatCharacter(charId, source);
        if (character) {
            openPreviewModal(character);
            leaveScopeOrReload();
            return;
        }
    } catch { /* not found */ }

    showExtractionPanel(charId, originalUrl, source);
}

function showExtractionPanel(charId, originalUrl, source = 'janitor') {
    const grid = document.getElementById('datacatGrid');
    if (!grid) return;

    const cfg = EXTRACT_SOURCES[source] || EXTRACT_SOURCES.janitor;
    const sourceUrl = originalUrl || `${cfg.urlBase}${charId}`;
    const shortId = charId.substring(0, 8);

    grid.innerHTML = `
        <div class="datacat-extract-panel" style="grid-column: 1 / -1;">
            <div class="datacat-extract-icon">
                <i class="${cfg.icon}"></i>
            </div>
            <h3>Character Not on DataCat</h3>
            <p class="datacat-extract-desc">
                This ${cfg.notFoundCopy} (<code>${escapeHtml(shortId)}...</code>) hasn't been extracted yet.
                DataCat can retrieve its definition using a cloud browser instance.
            </p>
            <p class="datacat-extract-note">
                <i class="fa-solid fa-circle-info"></i>
                Extraction typically takes 15-60 seconds. A public account is used by default.
            </p>
            <div class="datacat-extract-actions">
                <button id="datacatExtractBtn" class="cl-btn cl-btn-primary" data-url="${escapeHtml(sourceUrl)}" data-id="${escapeHtml(charId)}" data-source="${escapeHtml(source)}">
                    <i class="fa-solid fa-cloud-arrow-down"></i> Extract Character
                </button>
                <a href="${escapeHtml(sourceUrl)}" target="_blank" class="cl-btn cl-btn-secondary">
                    <i class="fa-solid fa-external-link"></i> View on ${cfg.label}
                </a>
            </div>
            <div id="datacatExtractProgress" class="datacat-extract-progress hidden"></div>
        </div>
    `;

    const extractBtn = document.getElementById('datacatExtractBtn');
    if (extractBtn) {
        extractBtn.addEventListener('click', () => {
            startExtraction(extractBtn.dataset.url, extractBtn.dataset.id, extractBtn.dataset.source || 'janitor');
        });
    }
}

async function startExtraction(janitorUrl, janitorId, source = 'janitor') {
    const extractBtn = document.getElementById('datacatExtractBtn');
    const progressEl = document.getElementById('datacatExtractProgress');
    if (!extractBtn || !progressEl) return;

    extractBtn.disabled = true;
    extractBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Submitting...';
    progressEl.classList.remove('hidden');
    progressEl.innerHTML = `
        <div class="datacat-extract-status">
            <i class="fa-solid fa-spinner fa-spin"></i>
            <span>Submitting extraction request...</span>
        </div>
    `;

    extractionTargetUrl = janitorUrl;
    extractionTargetId = janitorId;
    extractionStartTime = Date.now();

    try {
        const result = await submitExtraction(janitorUrl, {
            publicFeed: getDcSetting('datacatPublicFeed') === true,
            useAccount: getDcSetting('datacatUseAccountForExtraction') !== false,
        });

        if (result.queued || result.started) {
            extractBtn.innerHTML = '<i class="fa-solid fa-hourglass-half"></i> Extracting...';
            const position = result.queued ? ` (queue position: ${result.queuePosition || 1})` : '';
            updateExtractionProgress('pending', result.queued ? `Queued for extraction${position}` : 'Extraction started, waiting for completion...');
            startExtractionPolling(janitorId, source);
        } else if (result.requiresLogin) {
            extractBtn.disabled = false;
            extractBtn.innerHTML = '<i class="fa-solid fa-cloud-arrow-down"></i> Extract Character';
            updateExtractionProgress('error', 'DataCat has no valid session. The extraction service may be temporarily unavailable.');
        } else if (result.error || result.errorCode) {
            extractBtn.disabled = false;
            extractBtn.innerHTML = '<i class="fa-solid fa-cloud-arrow-down"></i> Retry';
            updateExtractionProgress('error', result.message || result.error || 'Extraction failed');
        } else {
            extractBtn.disabled = false;
            extractBtn.innerHTML = '<i class="fa-solid fa-cloud-arrow-down"></i> Retry';
            updateExtractionProgress('error', 'Unexpected response from DataCat');
        }
    } catch (e) {
        extractBtn.disabled = false;
        extractBtn.innerHTML = '<i class="fa-solid fa-cloud-arrow-down"></i> Retry';
        updateExtractionProgress('error', `Failed to submit: ${e.message}`);
    }
}

function humanizeExtractionError(msg) {
    if (!msg) return 'Extraction failed';
    if (/CHARACTER_NOT_FOUND_OR_SET_TO_PRIVATE/i.test(msg)) return 'Character not found or privated';
    if (/WORKER.?ERROR/i.test(msg)) return msg.replace(/WORKER.?ERROR\s*\(?/i, '').replace(/\)$/, '').trim() || 'Extraction failed';
    return msg;
}

function updateExtractionProgress(status, message) {
    const progressEl = document.getElementById('datacatExtractProgress');
    if (!progressEl) return;

    let icon, colorClass;
    switch (status) {
        case 'pending':
            icon = 'fa-solid fa-spinner fa-spin';
            colorClass = 'datacat-extract-pending';
            break;
        case 'success':
            icon = 'fa-solid fa-check-circle';
            colorClass = 'datacat-extract-success';
            break;
        case 'error':
            icon = 'fa-solid fa-exclamation-circle';
            colorClass = 'datacat-extract-error';
            break;
        default:
            icon = 'fa-solid fa-circle-info';
            colorClass = '';
    }

    const elapsed = extractionStartTime ? Math.round((Date.now() - extractionStartTime) / 1000) : 0;
    const elapsedText = elapsed > 0 && status === 'pending' ? ` <span class="datacat-extract-elapsed">(${elapsed}s)</span>` : '';

    progressEl.innerHTML = `
        <div class="datacat-extract-status ${colorClass}">
            <i class="${icon}"></i>
            <span>${escapeHtml(message)}${elapsedText}</span>
        </div>
    `;
}

function startExtractionPolling(janitorId, source = 'janitor') {
    stopExtractionPolling();

    let elapsedTimer = setInterval(() => {
        const progressEl = document.getElementById('datacatExtractProgress');
        if (!progressEl || !extractionStartTime) { clearInterval(elapsedTimer); return; }
        const statusEl = progressEl.querySelector('.datacat-extract-elapsed');
        if (statusEl) {
            const elapsed = Math.round((Date.now() - extractionStartTime) / 1000);
            statusEl.textContent = `(${elapsed}s)`;
        }
    }, 1000);

    extractionPollTimer = setInterval(async () => {
        try {
            const status = await fetchExtractionStatus();
            if (!status) return;

            const completedEntry = status.history?.find(h => {
                const historyId = String(h.characterId || '').trim();
                return historyId === janitorId;
            });

            if (completedEntry) {
                clearInterval(elapsedTimer);
                stopExtractionPolling();

                if (completedEntry.success !== false && completedEntry.status !== 'error') {
                    updateExtractionProgress('success', 'Extraction complete! Loading character...');
                    // Fetch the now-available character
                    setTimeout(() => fetchExtractedCharacter(janitorId, source), 1000);
                } else {
                    const errMsg = humanizeExtractionError(completedEntry.error || completedEntry.message);
                    updateExtractionProgress('error', errMsg);
                    const extractBtn = document.getElementById('datacatExtractBtn');
                    if (extractBtn) {
                        extractBtn.disabled = false;
                        extractBtn.innerHTML = '<i class="fa-solid fa-cloud-arrow-down"></i> Retry';
                    }
                }
                return;
            }

            // Still in progress: update status text
            if (status.inProgress) {
                const phase = status.inProgress.status || 'processing';
                const phaseNames = {
                    opening_page: 'Opening character page',
                    preparing: 'Preparing extraction',
                    initiating: 'Initiating extraction',
                    pulling: 'Pulling character data',
                    post_extract: 'Finalizing',
                    complete: 'Completing',
                };
                const phaseName = phaseNames[phase] || phase.replace(/_/g, ' ');
                updateExtractionProgress('pending', phaseName + '...');
            } else if (status.queueLength > 0) {
                updateExtractionProgress('pending', `Waiting in queue (${status.queueLength} ahead)...`);
            }
        } catch (e) {
            debugLog('[DatacatBrowse] Extraction poll error:', e);
        }
    }, 3000);
}

function stopExtractionPolling() {
    if (extractionPollTimer) {
        clearInterval(extractionPollTimer);
        extractionPollTimer = null;
    }
}

function clearExtractionState() {
    stopExtractionPolling();
    extractionTargetUrl = null;
    extractionTargetId = null;
    extractionStartTime = null;
}

async function fetchExtractedCharacter(janitorId, source = 'janitor') {
    try {
        const character = await fetchDatacatCharacter(janitorId, source);
        if (character) {
            character._fullCharacter = character;
            openPreviewModal(character);
            return;
        }
        // Might need a brief delay for DataCat indexing
        await new Promise(r => setTimeout(r, 2000));
        const retry = await fetchDatacatCharacter(janitorId, source);
        if (retry) {
            retry._fullCharacter = retry;
            openPreviewModal(retry);
            return;
        }
        updateExtractionProgress('success', 'Extraction complete, but the character could not be loaded yet. Try searching again in a moment.');
    } catch (e) {
        updateExtractionProgress('error', `Character extracted but failed to load: ${e.message}`);
    }
}

// ========================================
// MODAL EXTRACTION (extract from preview modal)
// ========================================

function updateInlineExtractionCTA(state, detail) {
    const cta = document.querySelector('.datacat-modal-extract-cta');
    if (!cta) return;
    const iconWrap = cta.querySelector('.datacat-modal-extract-icon-wrap');
    const message = cta.querySelector('.datacat-modal-extract-message');
    const hint = cta.querySelector('.datacat-modal-extract-hint');
    const btn = cta.querySelector('.datacat-modal-extract-btn');

    cta.classList.remove('extracting', 'success', 'error');

    if (state === 'submitting') {
        cta.classList.add('extracting');
        if (iconWrap) iconWrap.innerHTML = '<i class="fa-solid fa-circle-notch fa-spin datacat-modal-extract-icon"></i>';
        if (message) message.textContent = 'Submitting extraction request...';
        if (hint) hint.textContent = '';
        if (btn) btn.hidden = true;
    } else if (state === 'extracting') {
        cta.classList.add('extracting');
        if (iconWrap) iconWrap.innerHTML = '<i class="fa-solid fa-circle-notch fa-spin datacat-modal-extract-icon"></i>';
        if (message) message.textContent = 'Extraction in progress';
        if (hint) hint.textContent = detail || '';
        if (btn) btn.hidden = true;
    } else if (state === 'progress') {
        if (message) message.textContent = detail || 'Extracting...';
    } else if (state === 'done') {
        cta.classList.add('success');
        if (iconWrap) iconWrap.innerHTML = '<i class="fa-solid fa-circle-check datacat-modal-extract-icon"></i>';
        if (message) message.textContent = 'Extraction complete!';
        if (hint) hint.textContent = 'Loading character...';
        if (btn) btn.hidden = true;
    } else if (state === 'error') {
        cta.classList.add('error');
        if (iconWrap) iconWrap.innerHTML = '<i class="fa-solid fa-triangle-exclamation datacat-modal-extract-icon"></i>';
        if (message) message.textContent = detail || 'Extraction failed';
        if (hint) hint.textContent = 'Try again or check back later.';
        if (btn) { btn.disabled = false; btn.hidden = false; btn.innerHTML = '<i class="fa-solid fa-cloud-arrow-down"></i> Retry'; }
    }
}

async function startModalExtraction(charId, source = 'janitor') {
    const importBtn = document.getElementById('datacatImportBtn');
    if (!importBtn) return;

    const cfg = EXTRACT_SOURCES[source] || EXTRACT_SOURCES.janitor;
    const sourceUrl = `${cfg.urlBase}${charId}`;

    importBtn.disabled = true;
    importBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Submitting...';
    updateInlineExtractionCTA('submitting');

    extractionTargetUrl = sourceUrl;
    extractionTargetId = charId;
    extractionStartTime = Date.now();

    try {
        const result = await submitExtraction(sourceUrl, {
            publicFeed: getDcSetting('datacatPublicFeed') === true,
            useAccount: getDcSetting('datacatUseAccountForExtraction') !== false,
        });

        if (result.queued || result.started) {
            importBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Extracting...';
            const position = result.queued ? ` (${result.queuePosition || 1})` : '';
            updateInlineExtractionCTA('extracting', position.trim() ? `Queue position${position}` : '');
            startModalExtractionPolling(charId, source);
        } else if (result.requiresLogin) {
            importBtn.disabled = false;
            importBtn.innerHTML = '<i class="fa-solid fa-cloud-arrow-down"></i> Extract';
            updateInlineExtractionCTA('error', 'Session unavailable');
            showToast('DataCat has no valid session. The extraction service may be temporarily unavailable.', 'error');
        } else {
            importBtn.disabled = false;
            importBtn.innerHTML = '<i class="fa-solid fa-cloud-arrow-down"></i> Retry';
            updateInlineExtractionCTA('error', result.message || result.error || 'Extraction failed');
            showToast(result.message || result.error || 'Extraction failed', 'error');
        }
    } catch (e) {
        importBtn.disabled = false;
        importBtn.innerHTML = '<i class="fa-solid fa-cloud-arrow-down"></i> Retry';
        updateInlineExtractionCTA('error', e.message);
        showToast(`Failed to submit extraction: ${e.message}`, 'error');
    }
}

function startModalExtractionPolling(charId, source = 'janitor') {
    stopExtractionPolling();

    const importBtn = document.getElementById('datacatImportBtn');

    let elapsedTimer = setInterval(() => {
        if (!importBtn || !extractionStartTime) { clearInterval(elapsedTimer); return; }
        const elapsed = Math.round((Date.now() - extractionStartTime) / 1000);
        if (importBtn.disabled) {
            const phase = importBtn.dataset.extractPhase || 'Extracting';
            const label = `${phase}... (${elapsed}s)`;
            updateInlineExtractionCTA('progress', label);
        }
    }, 1000);

    extractionPollTimer = setInterval(async () => {
        try {
            const status = await fetchExtractionStatus();
            if (!status) return;

            const completedEntry = status.history?.find(h => {
                const historyId = String(h.characterId || '').trim();
                return historyId === charId;
            });

            if (completedEntry) {
                clearInterval(elapsedTimer);
                clearExtractionState();

                if (completedEntry.success !== false && completedEntry.status !== 'error') {
                    if (importBtn) importBtn.innerHTML = '<i class="fa-solid fa-check-circle"></i> Done! Loading...';
                    updateInlineExtractionCTA('done');
                    showToast('Extraction complete, loading the character', 'success');
                    await new Promise(r => setTimeout(r, 1000));
                    try {
                        const character = await fetchDatacatCharacter(charId, source);
                        if (character) {
                            character._fullCharacter = character;
                            openPreviewModal(character);
                            return;
                        }
                        await new Promise(r => setTimeout(r, 2000));
                        const retry = await fetchDatacatCharacter(charId, source);
                        if (retry) {
                            retry._fullCharacter = retry;
                            openPreviewModal(retry);
                            return;
                        }
                        showToast('Character extracted but not yet available. Try searching again.', 'warning');
                    } catch (e) {
                        showToast(`Extracted but failed to load: ${e.message}`, 'error');
                    }
                    if (importBtn) {
                        importBtn.disabled = false;
                        importBtn.innerHTML = '<i class="fa-solid fa-cloud-arrow-down"></i> Retry';
                    }
                    updateInlineExtractionCTA('error', 'Extracted but failed to load');
                } else {
                    const errMsg = humanizeExtractionError(completedEntry.error || completedEntry.message);
                    showToast(errMsg, 'error');
                    if (importBtn) {
                        importBtn.disabled = false;
                        importBtn.innerHTML = '<i class="fa-solid fa-cloud-arrow-down"></i> Retry';
                    }
                    updateInlineExtractionCTA('error', errMsg);
                }
                return;
            }

            if (status.inProgress) {
                const phase = status.inProgress.status || 'processing';
                const phaseNames = {
                    opening_page: 'Opening page',
                    preparing: 'Preparing',
                    initiating: 'Initiating',
                    pulling: 'Pulling data',
                    post_extract: 'Finalizing',
                    complete: 'Completing',
                };
                if (importBtn) importBtn.dataset.extractPhase = phaseNames[phase] || phase.replace(/_/g, ' ');
            } else if (status.queueLength > 0 && importBtn) {
                importBtn.dataset.extractPhase = `Queue (${status.queueLength})`;
            }
        } catch (e) {
            debugLog('[DatacatBrowse] Modal extraction poll error:', e);
        }
    }, 3000);
}

// ========================================
// FOLLOWING (local creator follow)
// ========================================

function loadFollowedCreators() {
    const saved = getDcSetting('datacatFollowedCreators');
    // Back-compat: pre-source entries default to 'datacat'.
    datacatFollowedCreators = Array.isArray(saved)
        ? saved.map(c => ({ ...c, source: c.source || 'datacat' }))
        : [];
}

function saveFollowedCreators() {
    setDcSetting('datacatFollowedCreators', datacatFollowedCreators);
}

// Sync is active whenever a DataCat account session is active on the server. When off, the
// local list is the source of truth (logged-out / per-device behavior).
function isDatacatFollowSyncEnabled() {
    return datacatAccountLoggedIn;
}

function setFollowState(creatorId, source, followed) {
    datacatFollowStateCache.set(`${source}:${creatorId}`, followed);
}

function localHasFollow(creatorId, source) {
    return datacatFollowedCreators.some(c => c.id === creatorId && (c.source || 'datacat') === source);
}

function localAddFollow(creatorId, creatorName, source) {
    if (localHasFollow(creatorId, source)) return;
    datacatFollowedCreators.push({ id: creatorId, name: creatorName || creatorId, source });
    saveFollowedCreators();
}

function localRemoveFollow(creatorId, source) {
    const idx = datacatFollowedCreators.findIndex(c => c.id === creatorId && (c.source || 'datacat') === source);
    if (idx === -1) return null;
    const name = datacatFollowedCreators[idx].name;
    datacatFollowedCreators.splice(idx, 1);
    saveFollowedCreators();
    return name;
}

function isCreatorFollowed(creatorId, source = 'datacat') {
    const key = `${source}:${creatorId}`;
    if (datacatFollowStateCache.has(key)) return datacatFollowStateCache.get(key);
    return localHasFollow(creatorId, source);
}

async function followCreator(creatorId, creatorName, source = 'datacat') {
    if (isCreatorFollowed(creatorId, source) || datacatFollowSyncPending) return;

    // Optimistic: update local cache + button immediately, reconcile with server.
    setFollowState(creatorId, source, true);
    localAddFollow(creatorId, creatorName, source);
    updateFollowButton(creatorId, source);

    if (!isDatacatFollowSyncEnabled()) {
        showToast(`Followed ${creatorName || 'creator'}`, 'success');
        return;
    }

    datacatFollowSyncPending = true;
    try {
        const result = await setDatacatFollow(creatorId, true);
        if (!result?.ok) throw new Error(result?.error || 'DataCat sync failed');
        setFollowState(creatorId, source, result.following !== false);
        showToast(`Followed ${creatorName || 'creator'}`, 'success');
    } catch (err) {
        setFollowState(creatorId, source, false);
        localRemoveFollow(creatorId, source);
        updateFollowButton(creatorId, source);
        showToast(`Follow failed: ${err.message}`, 'error');
    } finally {
        datacatFollowSyncPending = false;
    }
}

async function unfollowCreator(creatorId, source = 'datacat') {
    if (!isCreatorFollowed(creatorId, source) || datacatFollowSyncPending) return;

    const name = localRemoveFollow(creatorId, source) || 'creator';
    setFollowState(creatorId, source, false);
    updateFollowButton(creatorId, source);

    if (!isDatacatFollowSyncEnabled()) {
        showToast(`Unfollowed ${name}`, 'info');
        return;
    }

    datacatFollowSyncPending = true;
    try {
        const result = await setDatacatFollow(creatorId, false);
        if (!result?.ok) throw new Error(result?.error || 'DataCat sync failed');
        setFollowState(creatorId, source, result.following === true);
        showToast(`Unfollowed ${name}`, 'info');
    } catch (err) {
        setFollowState(creatorId, source, true);
        localAddFollow(creatorId, name, source);
        updateFollowButton(creatorId, source);
        showToast(`Unfollow failed: ${err.message}`, 'error');
    } finally {
        datacatFollowSyncPending = false;
    }
}

function updateFollowButton(creatorId, source = datacatCreatorSource) {
    const btn = document.getElementById('datacatFollowCreatorBtn');
    if (!btn) return;

    if (datacatBrowseMode !== 'creator' || datacatCreatorId !== creatorId) return;
    if (datacatCreatorSource !== source) return;

    if (isCreatorFollowed(creatorId, source)) {
        btn.classList.add('active');
        btn.innerHTML = '<i class="fa-solid fa-heart"></i> <span>Following</span>';
        btn.title = 'Unfollow this creator';
    } else {
        btn.classList.remove('active');
        btn.innerHTML = '<i class="fa-regular fa-heart"></i> <span>Follow</span>';
        btn.title = 'Follow this creator';
    }
    btn.hidden = false;
}

// Browse / Following: Sigma's view modes (BrowseView.switchViewMode) do the switch and the load.
function switchDatacatViewMode(mode) {
    return view.switchViewMode(mode);
}

// The chrome each mode shows: its own sort select.
function setDatacatModeChrome(mode) {
    const browseSortEl = document.getElementById('datacatSortSelect');
    const followingSortEl = document.getElementById('datacatFollowingSortSelect');
    (browseSortEl?._customSelect?.container || browseSortEl)?.classList.toggle('hidden', mode !== 'browse');
    (followingSortEl?._customSelect?.container || followingSortEl)?.classList.toggle('hidden', mode === 'browse');
}

// Read the account's full followed-creator list (both sources, paginated),
// mapped to CL's {id, name, source} shape. `ok` is false only when no source
// responded, so callers can fall back to the local cache on transient failure.
async function fetchAllFollowedFromAccount() {
    const creators = [];
    let anyOk = false;
    for (const sourceKind of ['janitor', 'saucepan']) {
        let offset = 0;
        const limit = 50;
        while (true) {
            const data = await fetchDatacatFollowing({ sourceKind, limit, offset });
            if (!data?.ok) break;
            anyOk = true;
            const list = Array.isArray(data.list) ? data.list : [];
            for (const row of list) {
                const mapped = mapDatacatFollowRow(row);
                if (mapped) creators.push(mapped);
            }
            const total = Number(data.total) || 0;
            offset += limit;
            if (list.length < limit || offset >= total) break;
        }
    }
    return { ok: anyOk, creators };
}

// One-time push of any pre-sync local follows up to the account, so existing
// per-device follows survive the switch to account-backed sync.
async function migrateLocalFollowsToAccount(accountCreators) {
    if (getDcSetting('datacatFollowMigrated')) return;
    const have = new Set(accountCreators.map(c => `${c.source}:${c.id}`));
    const localOnly = datacatFollowedCreators.filter(c => !have.has(`${c.source || 'datacat'}:${c.id}`));
    for (const c of localOnly) {
        try {
            const result = await setDatacatFollow(c.id, true);
            if (result?.ok) {
                accountCreators.push({ id: c.id, name: c.name || c.id, source: c.source || 'datacat' });
            }
        } catch (e) {
            debugLog('[DatacatFollowing] migration follow failed:', c.id, e.message);
        }
    }
    setDcSetting('datacatFollowMigrated', true);
}

async function loadFollowingCharacters(forceRefresh = false) {
    if (datacatFollowingLoading) return;
    datacatFollowingLoading = true;

    const grid = document.getElementById('datacatFollowingGrid');

    if (forceRefresh) {
        datacatFollowingCharacters = [];
        datacatFollowingDisplayLimit = 60;
    }

    loadFollowedCreators();

    // When signed in, the account's follow list is the source of truth; mirror
    // it into the local cache (for logged-out fallback) and rebuild state.
    if (isDatacatFollowSyncEnabled()) {
        const { ok, creators } = await fetchAllFollowedFromAccount();
        if (ok) {
            await migrateLocalFollowsToAccount(creators);
            datacatFollowStateCache.clear();
            for (const c of creators) setFollowState(c.id, c.source, true);
            datacatFollowedCreators = creators.map(c => ({ id: c.id, name: c.name, source: c.source }));
            saveFollowedCreators();
            debugLog('[DatacatFollowing] account list:', datacatFollowedCreators.length, 'creators (synced)');
        } else {
            debugLog('[DatacatFollowing] account fetch failed; using', datacatFollowedCreators.length, 'local creators (fallback)');
        }
    }

    if (datacatFollowedCreators.length === 0) {
        renderFollowingEmpty('no_follows');
        datacatFollowingLoading = false;
        return;
    }

    if (grid) {
        renderSkeletonGrid(grid);
    }

    try {
        const existingIds = new Set(datacatFollowingCharacters.map(c => getCharId(c)));
        const BATCH_SIZE = 3;

        for (let i = 0; i < datacatFollowedCreators.length; i += BATCH_SIZE) {
            const batch = datacatFollowedCreators.slice(i, i + BATCH_SIZE);
            const promises = batch.map(async (creator) => {
                try {
                    const allChars = [];
                    const source = creator.source || 'datacat';

                    if (source === 'saucepan') {
                        // CL-only: saucepan creator following via fetchSaucepanCompanionsOfUser removed, no Sigma equivalent
                        return [];
                    }

                    let offset = 0;
                    const limit = 50;
                    while (true) {
                        // Tolerant like the CD adapter: a failed page keeps what this creator
                        // already contributed instead of discarding the partial list
                        const data = await fetchDatacatCreatorCharacters(creator.id, {
                            limit,
                            offset,
                            sortBy: 'newest'
                        }).catch(() => null);
                        if (!data) break;
                        const list = data.list || [];
                        for (const c of list) {
                            allChars.push({
                                ...c,
                                _followedCreatorName: creator.name,
                                _followedCreatorId: creator.id,
                                _followedCreatorSource: 'datacat',
                            });
                        }
                        if (list.length < limit || allChars.length >= (data?.total || 0)) break;
                        offset += limit;
                    }
                    return allChars;
                } catch (e) {
                    debugLog('[DatacatFollowing] Error fetching from creator:', creator.name, e.message);
                    return [];
                }
            });

            const results = await Promise.all(promises);
            for (const chars of results) {
                for (const c of chars) {
                    const id = getCharId(c);
                    if (id && !existingIds.has(id)) {
                        existingIds.add(id);
                        datacatFollowingCharacters.push(c);
                    }
                }
            }
        }

        debugLog('[DatacatFollowing] Total characters from followed creators:', datacatFollowingCharacters.length);

        if (datacatFollowingCharacters.length === 0) {
            renderFollowingEmpty('empty');
            datacatFollowingLoading = false;
            return;
        }

        renderFollowing();

    } catch (err) {
        console.error('[DatacatFollowing] Error loading timeline:', err);
        if (grid) {
            renderBrowseError(grid, {
                provider: 'datacat',
                error: err,
                title: 'Error loading timeline',
                view: 'timeline',
                flags: { nsfw: datacatNsfwEnabled },
                retry: () => view.reload({ force: true }),
            });
        }
    } finally {
        datacatFollowingLoading = false;
    }
}

function renderFollowingEmpty(reason) {
    const grid = document.getElementById('datacatFollowingGrid');
    if (!grid) return;

    if (reason === 'no_follows') {
        grid.innerHTML = `
            <div class="browse-timeline-empty">
                <i class="fa-solid fa-user-plus"></i>
                <h3>No Followed Creators</h3>
                <p>Browse characters and follow creators from their banner to see their characters here.</p>
            </div>
        `;
    } else {
        grid.innerHTML = `
            <div class="browse-timeline-empty">
                <i class="fa-solid fa-inbox"></i>
                <h3>No Characters Yet</h3>
                <p>Creators you follow haven't posted characters yet.</p>
            </div>
        `;
    }
}

function sortFollowingCharacters(characters) {
    const sorted = [...characters];
    switch (datacatFollowingSort) {
        case 'newest':
            return sorted.sort((a, b) => {
                const da = new Date(a.createdAt || a.created_at || 0);
                const db = new Date(b.createdAt || b.created_at || 0);
                return db - da;
            });
        case 'oldest':
            return sorted.sort((a, b) => {
                const da = new Date(a.createdAt || a.created_at || 0);
                const db = new Date(b.createdAt || b.created_at || 0);
                return da - db;
            });
        case 'name_asc':
            return sorted.sort((a, b) => (a.name || '').localeCompare(b.name || ''));
        case 'name_desc':
            return sorted.sort((a, b) => (b.name || '').localeCompare(a.name || ''));
        case 'chat_count':
            return sorted.sort((a, b) => getChatCount(b) - getChatCount(a));
        default:
            return sorted;
    }
}

function _handleFollowingCardClick(e) {
    const authorLink = e.target.closest('.browse-card-creator-link');
    if (authorLink) {
        e.stopPropagation();
        const creatorId = authorLink.dataset.creatorId;
        if (creatorId) {
            // no switch to Browse here: the creator scope does it and remembers to come back
            const card = authorLink.closest('.browse-card');
            const charId = card?.dataset?.datacatId;
            const hit = charId ? datacatFollowingCharacters.find(c => String(getCharId(c)) === charId) : null;
            if (hit && getSourceKind(hit) === 'saucepan') {
                browseCreator(creatorId, { source: 'saucepan', handle: getCreatorName(hit), name: getCreatorName(hit) });
            } else {
                browseCreator(creatorId);
            }
        }
        return;
    }
    const card = e.target.closest('.browse-card');
    if (!card) return;
    const charId = card.dataset.datacatId;
    if (!charId) return;
    const hit = datacatFollowingCharacters.find(c => String(getCharId(c)) === charId);
    if (hit) openPreviewModal(hit);
}

function renderFollowing(append = false) {
    const grid = document.getElementById('datacatFollowingGrid');
    if (!grid) return;

    let source = datacatFollowingCharacters;

    let filtered = datacatNsfwEnabled
        ? source
        : source.filter(c => !isNsfw(c));
    if (datacatBlockedKeys.size) filtered = filtered.filter(c => !isDatacatRowBlocked(c));

    const activeRows = activeFeatureRows(DATACAT_FEATURE_FILTERS, datacatFeatureState);
    if (activeRows.length) {
        filtered = filtered.filter(c => featurePasses(c, activeRows));
    }
    if (datacatFeatureState.onlyYours) {
        filtered = filtered.filter(c => isDatacatYoursFilteredHit(c));
    }

    const dcExcludeKeys = excludeTagKeys(view.persistentExcludeTags());
    if (dcExcludeKeys.size) filtered = filtered.filter(c => !rowHasTagKey(c, dcExcludeKeys));

    const sorted = sortFollowingCharacters(filtered);
    datacatFollowingFiltered = sorted;

    if (sorted.length === 0 && datacatFollowingCharacters.length > 0) {
        grid.innerHTML = `
            <div class="browse-timeline-empty">
                <i class="fa-solid fa-filter"></i>
                <h3>No Matching Characters</h3>
                <p>No characters match your current DataCat filters.</p>
            </div>
        `;
        datacatBrowseView.updateLoadMoreVisibility('datacatFollowingLoadMore', false, false);
        return;
    }

    if (append) {
        const existingCount = grid.querySelectorAll('.browse-card').length;
        const newSlice = sorted.slice(existingCount, datacatFollowingDisplayLimit);
        if (newSlice.length > 0) {
            grid.insertAdjacentHTML('beforeend', newSlice.map(c => createDatacatCard(c)).join(''));
            datacatBrowseView.observeImages(grid);
        }
    } else {
        const page = sorted.slice(0, datacatFollowingDisplayLimit);
        grid.innerHTML = page.map(c => createDatacatCard(c)).join('');
        datacatBrowseView.observeImages(grid);
    }

    const hasMore = datacatFollowingDisplayLimit < sorted.length;
    datacatBrowseView.updateLoadMoreVisibility('datacatFollowingLoadMore', hasMore, sorted.length > 0);
}

// ========================================
// PREVIEW MODAL
// ========================================

let datacatDetailFetchToken = 0;
let datacatDetailFetchPromise = null;
let datacatLastCreatorNotes = '';

function openPreviewModal(hit) {
    datacatSelectedChar = hit;

    // Ensure modal DOM exists and event listeners are wired even when called
    // from outside the Online tab (e.g. "Open on DataCat" from the link modal
    // before user has visited DataCat browse this session).
    view.injectModals();
    ensureModalEventsAttached();

    const modal = document.getElementById('datacatCharModal');
    if (!modal) return;
    CoreAPI.resetBrowseSectionCollapseState(modal);

    const charId = getCharId(hit);
    const name = hit.name || 'Unknown';
    // Modal header renders ~150px; a thumbnail avoids decoding the full janitorai original on open
    const avatarUrl = resolveDatacatAvatarUrl(hit, { width: 600 }) || '/img/no-portrait.png';
    const tags = resolveTagNames(hit.tags || []);
    const creatorName = getCreatorName(hit) || 'Unknown';
    const inLibrary = isCharInLocalLibrary(hit);
    const possibleTier = inLibrary ? null : view.possibleMatchTierFor(hit);
    const possibleMatch = !!possibleTier?.show;

    const chatCount = getChatCount(hit);
    const msgCount = getMsgCount(hit);
    const totalTokens = getTotalTokens(hit);
    const createdDate = getCreatedDate(hit) || 'Unknown';

    // Header. Clear the previous card's painted image first: an img keeps showing its old
    // content until the new src decodes, and slow hampter avatars make that stale for seconds.
    const avatarImg = document.getElementById('datacatCharAvatar');
    if (avatarImg.getAttribute('src') !== avatarUrl) avatarImg.removeAttribute('src');
    avatarImg.src = avatarUrl;
    // Full-res (no width param) for the avatar viewer; the square itself stays a thumbnail
    avatarImg.dataset.full = resolveDatacatAvatarUrl(hit, { preferOriginal: true }) || avatarUrl;
    avatarImg.onerror = () => { avatarImg.src = '/img/no-portrait.png'; };
    BrowseView.adjustPortraitPosition(avatarImg);
    document.getElementById('datacatCharName').textContent = name;
    document.getElementById('datacatCharCreator').textContent = creatorName;
    const openBtn = document.getElementById('datacatOpenInBrowserBtn');
    if (openBtn) {
        if (getSourceKind(hit) === 'saucepan') {
            openBtn.href = `https://saucepan.ai/companion/${charId}`;
            openBtn.title = 'Open on Saucepan';
        } else {
            openBtn.href = `${DATACAT_API_BASE}/characters/${charId}`;
            openBtn.title = 'Open on DataCat';
        }
    }
    updateDatacatModalFolderControl(charId, hit, { refresh: canShowDatacatYoursControl(charId, hit) });

    // Stats (adapt to available data)
    const chatsEl = document.getElementById('datacatCharChats');
    const msgsEl = document.getElementById('datacatCharMessages');
    const tokensEl = document.getElementById('datacatCharTokens');
    const dateEl = document.getElementById('datacatCharDate');

    if (chatsEl) chatsEl.textContent = formatNumber(chatCount);
    if (msgsEl) msgsEl.textContent = formatNumber(msgCount);
    if (tokensEl) tokensEl.textContent = formatNumber(totalTokens);
    if (dateEl) dateEl.textContent = createdDate;

    // Tags
    const tagsEl = document.getElementById('datacatCharTags');
    tagsEl.innerHTML = tags.map(t => `<span class="browse-tag">${escapeHtml(t)}</span>`).join('');

    // Skeleton until fetch resolves source; painting twice rebuilds the iframe and flashes.
    const creatorNotesSection = document.getElementById('datacatCharCreatorNotesSection');
    const creatorNotesEl = document.getElementById('datacatCharCreatorNotes');
    datacatLastCreatorNotes = '';
    if (creatorNotesSection && creatorNotesEl) {
        cleanupCreatorNotesContainer(creatorNotesEl);
        creatorNotesSection.hidden = false;
        creatorNotesEl.innerHTML = skeletonLines(2);
    }

    // Definition sections: all hidden, single loading indicator shown
    const defLoading = document.getElementById('datacatCharDefinitionLoading');
    if (defLoading) defLoading.hidden = false;
    const descSection = document.getElementById('datacatCharDescriptionSection');
    const descEl = document.getElementById('datacatCharDescription');
    const scenarioSection = document.getElementById('datacatCharScenarioSection');
    const scenarioEl = document.getElementById('datacatCharScenario');
    const mesExampleSection = document.getElementById('datacatCharMesExampleSection');
    const mesExampleEl = document.getElementById('datacatCharMesExample');
    const firstMsgSection = document.getElementById('datacatCharFirstMsgSection');
    const firstMsgEl = document.getElementById('datacatCharFirstMsg');
    // Body sections stay hidden until fetch resolves; defLoading covers the wait.
    hideSections(['datacatCharDescriptionSection', 'datacatCharScenarioSection', 'datacatCharMesExampleSection', 'datacatCharFirstMsgSection']);

    // Hide alt greetings + greetings stat until download data arrives
    const altGreetingsSection = document.getElementById('datacatCharAltGreetingsSection');
    if (altGreetingsSection) altGreetingsSection.hidden = true;
    const greetingsStat = document.getElementById('datacatCharGreetingsStat');
    if (greetingsStat) greetingsStat.hidden = true;
    CoreAPI.setBrowseAltGreetings([]);

    // Hide linked-lorebooks section + stat until detail fetch reveals scripts
    const lorebooksSection = document.getElementById('datacatCharLorebooksSection');
    if (lorebooksSection) lorebooksSection.hidden = true;
    const lorebookStat = document.getElementById('datacatCharLorebookStat');
    if (lorebookStat) lorebookStat.hidden = true;
    const lorebooksList = document.getElementById('datacatCharLorebooksList');
    if (lorebooksList) lorebooksList.innerHTML = '';

    // Hide gallery until detail fetch reveals saucepan portraits
    const gallerySection = document.getElementById('datacatCharGallerySection');
    if (gallerySection) gallerySection.hidden = true;
    const galleryGrid = document.getElementById('datacatCharGalleryGrid');
    if (galleryGrid) galleryGrid.innerHTML = '';
    const galleryLabel = document.getElementById('datacatCharGalleryLabel');
    if (galleryLabel) galleryLabel.textContent = '';

    // Import button - neutral loading state until definition fetch resolves
    const importBtn = document.getElementById('datacatImportBtn');
    delete importBtn.dataset.extractId;
    delete importBtn.dataset.extractPhase;
    datacatPreviewDetailReady = false;
    if (inLibrary) {
        view.stampImportButton(importBtn, { inLibrary: true });
    } else {
        importBtn.innerHTML = '<i class="fa-solid fa-circle-notch fa-spin"></i> Loading...';
        importBtn.classList.remove('cl-btn-primary', 'cl-btn-secondary', 'cl-btn-warning');
        importBtn.classList.add('cl-btn-secondary');
        importBtn.disabled = true;
    }
    // the button follows the library while the preview is open (an import elsewhere, a heal),
    // as Sigma's providers do; before the detail lands only In Library may show
    view.trackPreview(() => {
        if (datacatSelectedChar !== hit) return;
        const btn = document.getElementById('datacatImportBtn');
        if (!btn || btn.dataset.extractId) return;
        if (datacatPreviewDetailReady) view.stampPreviewImport(btn, hit);
        else if (view.isHitInLibrary(hit)) view.stampImportButton(btn, { inLibrary: true });
    }, hit);

    modal.classList.remove('hidden');
    const charBody = modal.querySelector('.browse-char-body');
    if (charBody) charBody.scrollTop = 0;

    // Fetch full details in background
    const fetchToken = ++datacatDetailFetchToken;
    datacatDetailFetchPromise = fetchAndPopulateDetails(hit, fetchToken);
}

async function fetchAndPopulateDetails(hit, token) {
    const charId = getCharId(hit);
    const name = hit.name || 'Unknown';
    const isSaucepanHit = getSourceKind(hit) === 'saucepan';

    // CL-only: saucepan companion lock check via fetchSaucepanCompanion removed, no Sigma equivalent
    const saucepanDetailPromise = Promise.resolve(null);

    function renderLockedDefBanner() {
        return `
            <div class="datacat-modal-locked-banner">
                <i class="fa-solid fa-lock"></i>
                <div>
                    <strong>Locked Definition</strong>
                    <p>This Saucepan companion's definition is not publicly available. Extraction may not retrieve the full character body.</p>
                </div>
            </div>
        `;
    }

    function showExtractionCTA(message, { locked = false } = {}) {
        const source = isSaucepanHit ? 'saucepan' : 'janitor';
        const cfg = EXTRACT_SOURCES[source];
        // Unextracted cards have no body fields, so skeletons left from modal-open never resolve.
        const hideIds = ['datacatCharScenarioSection', 'datacatCharFirstMsgSection', 'datacatCharMesExampleSection'];
        for (const id of hideIds) {
            const el = document.getElementById(id);
            if (el) el.hidden = true;
        }
        // No extraction means hit.description is all the creator-blurb we'll ever get.
        const immediateDesc = (hit.description || '').trim();
        const ctaNotesSection = document.getElementById('datacatCharCreatorNotesSection');
        const ctaNotesEl = document.getElementById('datacatCharCreatorNotes');
        if (ctaNotesSection && ctaNotesEl) {
            if (immediateDesc) {
                ctaNotesSection.hidden = false;
                datacatLastCreatorNotes = immediateDesc;
                if (!ctaNotesEl.querySelector('iframe')) ctaNotesEl.innerHTML = skeletonLines(3);
                deferCall(ctaNotesEl, () => renderCreatorNotesSecure(immediateDesc, name, ctaNotesEl));
            } else {
                ctaNotesSection.hidden = true;
                cleanupCreatorNotesContainer(ctaNotesEl);
            }
        }
        const descSection = document.getElementById('datacatCharDescriptionSection');
        const descEl = document.getElementById('datacatCharDescription');
        if (descSection) descSection.hidden = false;
        if (descEl) descEl.innerHTML = `
            ${locked ? renderLockedDefBanner() : ''}
            <div class="datacat-modal-extract-cta">
                <div class="datacat-modal-extract-icon-wrap">
                    <i class="fa-solid fa-wand-magic-sparkles datacat-modal-extract-icon"></i>
                </div>
                <p class="datacat-modal-extract-message">${escapeHtml(message)}</p>
                <p class="datacat-modal-extract-hint">Use DataCat's extraction service to retrieve this character's full definition from ${cfg.label}.</p>
                <button class="cl-btn cl-btn-primary datacat-modal-extract-btn" data-extract-id="${escapeHtml(String(charId))}" data-extract-source="${source}">
                    <i class="fa-solid fa-cloud-arrow-down"></i> Extract Character
                </button>
            </div>
        `;
        const inlineBtn = descEl?.querySelector('.datacat-modal-extract-btn');
        if (inlineBtn) inlineBtn.addEventListener('click', () => startModalExtraction(charId, source));
        const importBtn = document.getElementById('datacatImportBtn');
        if (importBtn) {
            importBtn.disabled = false;
            importBtn.innerHTML = '<i class="fa-solid fa-cloud-arrow-down"></i> Extract';
            importBtn.classList.remove('cl-btn-primary', 'cl-btn-secondary', 'cl-btn-warning');
            importBtn.classList.add('cl-btn-primary');
            importBtn.dataset.extractId = charId;
            importBtn.dataset.extractSource = source;
        }
    }

    // Start download fetch early (runs in parallel with character fetch)
    const hitSource = datacatDetailHint(hit);
    const downloadPromise = fetchDatacatDownload(charId, hitSource).catch(() => null);

    try {
        const character = hit._fullCharacter || await fetchDatacatCharacter(charId, hitSource);

        if (token !== datacatDetailFetchToken) return;

        // Hide the loading indicator
        const defLoading = document.getElementById('datacatCharDefinitionLoading');
        if (defLoading) defLoading.hidden = true;

        if (!character) {
            const saucepanDetail = await saucepanDetailPromise;
            const lockedDef = isSaucepanHit && saucepanDetail && saucepanDetail.open_definition === false;
            updateDatacatModalFolderControl(charId, {
                ...hit,
                isFullyExtractedInDb: false,
                hasPartialExtraction: true,
            });
            showExtractionCTA(isSaucepanHit
                ? 'This Saucepan character has not been extracted to DataCat yet.'
                : 'Character definition is hidden or unavailable.',
                { locked: lockedDef });
            return;
        }

        // Store full data on the selected char for import
        if (datacatSelectedChar && getCharId(datacatSelectedChar) === charId) {
            datacatSelectedChar._fullCharacter = character;
        }
        syncDatacatCollectableCharacter(charId, character);
        updateDatacatModalFolderControl(charId, character, { refresh: true });

        // The listing row only knew the 640px card variant; upgrade the avatar viewer to the
        // true original now that the detail payload is here.
        const detailAvatarImg = document.getElementById('datacatCharAvatar');
        if (detailAvatarImg) {
            const fullRes = resolveDatacatAvatarUrl(character, { preferOriginal: true });
            if (fullRes) detailAvatarImg.dataset.full = fullRes;
        }

        // Update creator name if available (MeiliSearch hits lack it)
        const charCreatorName = character.creator_name || character.creatorName || '';
        if (charCreatorName) {
            const creatorEl = document.getElementById('datacatCharCreator');
            if (creatorEl && creatorEl.textContent !== charCreatorName) creatorEl.textContent = charCreatorName;
            if (datacatSelectedChar && getCharId(datacatSelectedChar) === charId) {
                datacatSelectedChar.creator_name = charCreatorName;
            }
        }

        // Only Saucepan repair variants overload description with the body; janitor variants mirror the row blurb and must never paint as the body.
        const recoveredVariant = pickRecoveryVariant(character);
        const charIsSaucepan = getSourceKind(character) === 'saucepan' || getSourceKind(hit) === 'saucepan';
        const v2Data = character?.chara_card_v2_json?.data || null;
        const saucepanBody = charIsSaucepan
            ? (recoveredVariant?.description || v2Data?.description || character.description || '')
            : '';
        // a published card is the uploader's own V2: its description is the body, personality a summary
        const personality = isDatacatDirectUpload(character)
            ? (v2Data?.description || character.personality || '')
            : charIsSaucepan
                ? saucepanBody
                : (character.personality || recoveredVariant?.personality || stripDatacatMarkers(v2Data?.description) || '');
        const scenario = recoveredVariant?.scenario || character.scenario || v2Data?.scenario || '';
        const firstMessage = recoveredVariant?.first_message || character.first_message || v2Data?.first_mes || '';
        const canPaintBody = !!recoveredVariant || !charIsSaucepan || !!saucepanBody;

        // Resolve Saucepan lock state if we have detail data. When the
        // character is on DataCat but the definition is locked AND we have
        // no recovered variant, the body sections are empty: surface a
        // banner so the user understands why.
        const saucepanDetail = await saucepanDetailPromise;
        const saucepanLocked = isSaucepanHit && saucepanDetail && saucepanDetail.open_definition === false;
        const showLockedBanner = saucepanLocked && !recoveredVariant;

        const descSection = document.getElementById('datacatCharDescriptionSection');
        if (descSection) {
            const descEl = document.getElementById('datacatCharDescription');
            if (personality && canPaintBody) {
                descSection.hidden = false;
                if (descEl) {
                    // locked banner stays app-side; the definition body renders in the contained iframe
                    cleanupCreatorNotesContainer(descEl);
                    descEl.innerHTML = showLockedBanner ? renderLockedDefBanner() : '';
                    const descBody = document.createElement('div');
                    descEl.appendChild(descBody);
                    renderCardHtmlSecure(personality, name, descBody);
                }
            } else if (showLockedBanner) {
                descSection.hidden = false;
                if (descEl) descEl.innerHTML = renderLockedDefBanner();
            } else {
                descSection.hidden = true;
                if (descEl) descEl.innerHTML = '';
            }
        }

        const scenarioSection = document.getElementById('datacatCharScenarioSection');
        const scenarioEl = document.getElementById('datacatCharScenario');
        if (scenarioSection && scenario && canPaintBody) {
            scenarioSection.hidden = false;
            if (scenarioEl) deferRender(scenarioEl, () => safePurify(formatRichText(scenario, name, true), BROWSE_PURIFY_CONFIG));
        } else if (scenarioSection) {
            scenarioSection.hidden = true;
        }

        const firstMsgSection = document.getElementById('datacatCharFirstMsgSection');
        const firstMsgEl = document.getElementById('datacatCharFirstMsg');
        if (firstMsgSection && firstMessage && canPaintBody) {
            firstMsgSection.hidden = false;
            if (firstMsgEl) {
                deferRender(firstMsgEl, () => safePurify(formatRichText(firstMessage, name, true), BROWSE_PURIFY_CONFIG));
                firstMsgEl.dataset.fullContent = firstMessage;
            }
        } else if (firstMsgSection) {
            firstMsgSection.hidden = true;
        }

        // Silently update stats values if full character has better data
        const chatsEl = document.getElementById('datacatCharChats');
        const msgsEl = document.getElementById('datacatCharMessages');
        const tokensEl = document.getElementById('datacatCharTokens');
        const fullChatCount = getChatCount(character);
        const fullMsgCount = getMsgCount(character);
        const fullTokens = getTotalTokens(character);
        if (chatsEl && fullChatCount) chatsEl.textContent = formatNumber(fullChatCount);
        if (msgsEl && fullMsgCount) msgsEl.textContent = formatNumber(fullMsgCount);
        if (tokensEl && fullTokens) tokensEl.textContent = formatNumber(fullTokens);

        // Refresh creator notes only if content changed (avoids iframe rebuild flash).
        // Source field differs by row kind: JanitorAI puts the blurb in
        // `character.description`; Saucepan puts the body there and exposes
        // the actual blurb via `companion_snapshot.full_description` (with
        // formatting markers) or the V2 mapping in `chara_card_v2_json.data`.
        const fullCreatorNotes = (charIsSaucepan
            ? (character?.companion_snapshot?.full_description
                || character?.intercepted_chat_data?.companion_snapshot?.full_description
                || v2Data?.creator_notes
                || '')
            : (character.description || '')).trim();
        const creatorNotesSection = document.getElementById('datacatCharCreatorNotesSection');
        const creatorNotesEl = document.getElementById('datacatCharCreatorNotes');
        if (fullCreatorNotes && fullCreatorNotes !== datacatLastCreatorNotes) {
            datacatLastCreatorNotes = fullCreatorNotes;
            if (creatorNotesSection) creatorNotesSection.hidden = false;
            if (creatorNotesEl) {
                if (!creatorNotesEl.querySelector('iframe')) creatorNotesEl.innerHTML = skeletonLines(3);
                deferCall(creatorNotesEl, () => renderCreatorNotesSecure(fullCreatorNotes, name, creatorNotesEl));
            }
        } else if (!fullCreatorNotes && !datacatLastCreatorNotes) {
            if (creatorNotesSection) creatorNotesSection.hidden = true;
            if (creatorNotesEl) creatorNotesEl.innerHTML = '';
        }

        // Update tags only if they differ from what's already rendered
        // the site's tags, then the creator's own (custom_tags), as Sigma's JanitorAI preview lists them
        if (character.tags?.length || character.custom_tags?.length) {
            const tagsEl = document.getElementById('datacatCharTags');
            if (tagsEl) {
                const seen = new Set();
                const fullTags = resolveTagNames([...(character.tags || []), ...(character.custom_tags || [])])
                    .filter(t => { const k = t.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; });
                const newHtml = fullTags.map(t => `<span class="browse-tag">${escapeHtml(t)}</span>`).join('');
                if (tagsEl.innerHTML !== newHtml) tagsEl.innerHTML = newHtml;
            }
        }

        // Linked lorebooks (external, metadata-only). DataCat stores attached
        // lorebooks/scripts on `character.scripts[]`. Their entries are not
        // reachable through cl-helper, so this is a heads-up surface only
        renderDatacatLorebooks(character.scripts);

        // Saucepan portraits gallery
        const portraits = character?.companion_snapshot?.portraits;
        if (Array.isArray(portraits) && portraits.length > 0) {
            const gallerySection = document.getElementById('datacatCharGallerySection');
            const galleryGrid = document.getElementById('datacatCharGalleryGrid');
            const galleryLabel = document.getElementById('datacatCharGalleryLabel');
            if (gallerySection && galleryGrid) {
                gallerySection.hidden = false;
                if (galleryLabel) galleryLabel.textContent = `(${portraits.length})`;
                galleryGrid.innerHTML = portraits.map(p => {
                    const url = p?.image?.highres_url;
                    if (!url) return '';
                    const title = p?.description || p?.name || 'Gallery image';
                    return `<div class="browse-gallery-cell"><img class="browse-gallery-thumb" src="${escapeHtml(url)}" alt="${escapeHtml(title)}" title="${escapeHtml(title)}" loading="lazy" onload="this.parentElement.classList.add('loaded')" onerror="this.parentElement.classList.add('load-failed')"></div>`;
                }).join('');
            }
        }

        // Enable import button now that full character data is confirmed
        const importBtn = document.getElementById('datacatImportBtn');
        // Sigma's own stamp: In Library by the hit's link, a possible match by the view's hitMatchName
        if (importBtn && !importBtn.dataset.extractId) {
            datacatPreviewDetailReady = true;
            view.stampPreviewImport(importBtn, hit);
        }

        // Fetch download data for alternate greetings and example messages
        downloadPromise.then(downloadData => {
            if (token !== datacatDetailFetchToken) return;
            const d = downloadData?.data;

            // /download is authoritative for the body fields when available.
            // The character endpoint sometimes carries a short synopsis that
            // DataCat scraped from JanitorAI's listing page in the
            // `personality` slot - using that as the Description gives the
            // preview content that doesn't match what gets imported. Import
            // already prefers /download via buildV2FromDownload, so this
            // mirrors that behavior.
            //
            // Exception: Saucepan with a recovery variant. The recovered
            // variant is the only authoritative source for repaired cards;
            // /download returns empty fields in that case.
            const useRecoveryAsAuthority = charIsSaucepan && !!recoveredVariant;
            const needSaucepanFallback = charIsSaucepan && !recoveredVariant;
            if (d) {
                const dlDesc = d.personality || d.description || '';
                const shouldOverwriteDesc = !useRecoveryAsAuthority
                    && dlDesc
                    && (needSaucepanFallback || !personality || dlDesc !== personality);
                if (shouldOverwriteDesc) {
                    const ds = document.getElementById('datacatCharDescriptionSection');
                    const de = document.getElementById('datacatCharDescription');
                    if (ds) ds.hidden = false;
                    if (de) {
                        cleanupCreatorNotesContainer(de);
                        de.innerHTML = showLockedBanner ? renderLockedDefBanner() : '';
                        const deBody = document.createElement('div');
                        de.appendChild(deBody);
                        renderCardHtmlSecure(dlDesc, name, deBody);
                    }
                }
                if (d.scenario && !useRecoveryAsAuthority && (needSaucepanFallback || !scenario || d.scenario !== scenario)) {
                    const ss = document.getElementById('datacatCharScenarioSection');
                    const se = document.getElementById('datacatCharScenario');
                    if (ss) ss.hidden = false;
                    if (se) deferRender(se, () => safePurify(formatRichText(d.scenario, name, true), BROWSE_PURIFY_CONFIG));
                }
                if (d.first_mes && !useRecoveryAsAuthority && (needSaucepanFallback || !firstMessage || d.first_mes !== firstMessage)) {
                    const fs = document.getElementById('datacatCharFirstMsgSection');
                    const fe = document.getElementById('datacatCharFirstMsg');
                    if (fs) fs.hidden = false;
                    if (fe) {
                        deferRender(fe, () => safePurify(formatRichText(d.first_mes, name, true), BROWSE_PURIFY_CONFIG));
                        fe.dataset.fullContent = d.first_mes;
                    }
                }
            }

            // Example messages - only present in the download payload
            const mesExample = d?.mes_example || '';
            const mesSection = document.getElementById('datacatCharMesExampleSection');
            const mesEl = document.getElementById('datacatCharMesExample');
            if (mesExample && mesSection && mesEl) {
                mesSection.hidden = false;
                deferRender(mesEl, () => safePurify(formatRichText(mesExample, name, true), BROWSE_PURIFY_CONFIG));
                mesEl.dataset.fullContent = mesExample;
            } else if (mesSection) {
                mesSection.hidden = true;
            }

            renderAltGreetings(d?.alternate_greetings, name);
        });
    } catch (err) {
        debugLog('[DatacatBrowse] Detail fetch error:', err);
        if (token === datacatDetailFetchToken) {
            const defLoading = document.getElementById('datacatCharDefinitionLoading');
            if (defLoading) defLoading.hidden = true;
            updateDatacatModalFolderControl(charId, {
                ...hit,
                isFullyExtractedInDb: false,
                hasPartialExtraction: true,
            });
            showExtractionCTA('Could not load character definition.');
        }
    }
}

function renderDatacatLorebooks(scripts) {
    const section = document.getElementById('datacatCharLorebooksSection');
    const listEl = document.getElementById('datacatCharLorebooksList');
    const countEl = document.getElementById('datacatCharLorebooksCount');
    const stat = document.getElementById('datacatCharLorebookStat');

    if (!section || !listEl) return;

    const lorebooks = Array.isArray(scripts)
        ? scripts.filter(s => s && s.type === 'lorebook' && s.id)
        : [];

    if (lorebooks.length === 0) {
        section.hidden = true;
        listEl.innerHTML = '';
        if (countEl) countEl.textContent = '';
        if (stat) stat.hidden = true;
        return;
    }

    // Not downloadable = fully private OR listed-but-content-locked (is_code_public false).
    const lockedCount = lorebooks.filter(s => s.is_public === false || s.is_code_public === false).length;
    const allLocked = lockedCount === lorebooks.length;
    const noneDownloadable = lockedCount === 0
        ? null
        : (allLocked
            ? 'These lorebooks are private or content-locked by their creator and cannot be downloaded through Character Library.'
            : 'Some of these lorebooks are private or content-locked and cannot be downloaded through Character Library.');

    if (stat) {
        stat.hidden = false;
        const label = lorebooks.length === 1 ? 'lorebook' : 'lorebooks';
        stat.innerHTML = `<i class="fa-solid fa-book"></i> <span id="datacatCharLorebookCount">${lorebooks.length}</span> ${label}`;
        stat.title = noneDownloadable || `Public lorebooks are downloaded as embedded character_book.`;
    }
    if (countEl) countEl.textContent = `(${lorebooks.length})`;

    const note = document.getElementById('datacatCharLorebooksNote');
    const noteText = document.getElementById('datacatCharLorebooksNoteText');
    if (note && noteText) {
        if (!noneDownloadable) {
            note.hidden = true;
        } else {
            note.hidden = false;
            noteText.textContent = noneDownloadable;
        }
    }

    section.hidden = false;
    listEl.innerHTML = lorebooks.map(s => {
        const title = escapeHtml(s.title || 'Untitled lorebook');
        const author = s.user_name ? `<span class="datacat-lorebook-author">by @${escapeHtml(s.user_name)}</span>` : '';
        const desc = (s.description || '').trim();
        const descHtml = desc ? `<div class="datacat-lorebook-desc">${escapeHtml(desc)}</div>` : '';
        const visibility = s.is_public === false
            ? '<span class="datacat-lorebook-meta-item datacat-lorebook-private" title="Not publicly browsable on DataCat"><i class="fa-solid fa-lock"></i> Private</span>'
            : (s.is_code_public === false
                ? '<span class="datacat-lorebook-meta-item datacat-lorebook-private" title="Entries are hidden by the creator; the lorebook cannot be downloaded"><i class="fa-solid fa-lock"></i> Content locked</span>'
                : '');
        const meta = visibility ? `<div class="datacat-lorebook-meta">${visibility}</div>` : '';
        return `
            <div class="datacat-lorebook-row">
                <div class="datacat-lorebook-row-main">
                    <div class="datacat-lorebook-title-line">
                        <i class="fa-solid fa-book"></i>
                        <span class="datacat-lorebook-title">${title}</span>
                        ${author}
                    </div>
                    ${descHtml}
                    ${meta}
                </div>
            </div>
        `;
    }).join('');
}

function renderAltGreetings(greetings, charName) {
    const section = document.getElementById('datacatCharAltGreetingsSection');
    const listEl = document.getElementById('datacatCharAltGreetings');
    const countEl = document.getElementById('datacatCharAltGreetingsCount');

    if (!section || !listEl) return;

    const greetingsStat = document.getElementById('datacatCharGreetingsStat');
    const greetingsCountEl = document.getElementById('datacatCharGreetingsCount');

    if (!Array.isArray(greetings) || greetings.length === 0) {
        section.hidden = true;
        listEl.innerHTML = '';
        if (countEl) countEl.textContent = '';
        if (greetingsStat) greetingsStat.hidden = true;
        CoreAPI.setBrowseAltGreetings([]);
        return;
    }

    if (greetingsStat) greetingsStat.hidden = false;
    if (greetingsCountEl) greetingsCountEl.textContent = String(greetings.length + 1);

    const buildPreview = (text) => {
        const cleaned = (text || '').replace(/\s+/g, ' ').trim();
        if (!cleaned) return 'No content';
        return cleaned.length > 90 ? `${cleaned.slice(0, 87)}...` : cleaned;
    };

    section.hidden = false;
    listEl.innerHTML = greetings.map((greeting, idx) => {
        const label = `#${idx + 1}`;
        const preview = escapeHtml(buildPreview(greeting));
        return `
            <details class="browse-alt-greeting" data-greeting-idx="${idx}">
                <summary>
                    <span class="browse-alt-greeting-index">${label}</span>
                    <span class="browse-alt-greeting-preview">${preview}</span>
                    <span class="browse-alt-greeting-chevron"><i class="fa-solid fa-chevron-down"></i></span>
                </summary>
                <div class="browse-alt-greeting-body"></div>
            </details>
        `;
    }).join('');

    listEl.querySelectorAll('details.browse-alt-greeting').forEach(details => {
        details.addEventListener('toggle', function onToggle() {
            if (!details.open) return;
            const body = details.querySelector('.browse-alt-greeting-body');
            if (body && !body.dataset.rendered) {
                const idx = parseInt(details.dataset.greetingIdx, 10);
                if (greetings[idx] != null) {
                    deferRender(body, () => safePurify(formatRichText(greetings[idx], charName, true), BROWSE_PURIFY_CONFIG));
                }
                body.dataset.rendered = '1';
            }
        }, { once: true });
    });

    if (countEl) countEl.textContent = `(${greetings.length})`;
    CoreAPI.setBrowseAltGreetings(greetings);
}

function cleanupDatacatCharModal() {
    BrowseView.closeAvatarViewer();
    CoreAPI.setBrowseAltGreetings(null);
    const sectionIds = [
        'datacatCharDescription',
        'datacatCharScenario',
        'datacatCharFirstMsg',
        'datacatCharAltGreetings',
        'datacatCharTags',
        'datacatCharGalleryGrid',
    ];
    for (const id of sectionIds) {
        const el = document.getElementById(id);
        if (el) el.innerHTML = '';
    }
    const notesEl = document.getElementById('datacatCharCreatorNotes');
    if (notesEl) cleanupCreatorNotesContainer(notesEl);
}

function closePreviewModal() {
    closeDatacatFolderPicker();
    datacatDetailFetchToken++;
    datacatDetailFetchPromise = null;
    cleanupDatacatCharModal();
    clearExtractionState();
    const modal = document.getElementById('datacatCharModal');
    if (modal) modal.classList.add('hidden');
    datacatSelectedChar = null;
    // Sigma's view stops restamping a preview that is gone
    view?.trackPreview(null);
}

// ========================================
// IMPORT
// ========================================

async function importCharacter(charData) {
    const charId = getCharId(charData);
    if (!charId) return;

    await view.importFromPreview({
        button: document.getElementById('datacatImportBtn'),
        hit: charData,
        provider: PROVIDER_ID,
        id: charId,
        label: 'DatacatBrowse',
        closePreview: closePreviewModal,
        prepare: async () => {
            if (datacatDetailFetchPromise) {
                try { await datacatDetailFetchPromise; } catch { /* ignore */ }
            }

            const character = charData._fullCharacter;
            if (!character) {
                showToast('Character definition not available. Try extracting first.', 'warning');
                return { cancel: true };
            }
            const charName = character.chat_name || character.name || charData.name || '';
            const charCreator = character.creator_name || charData.creatorName || charData.creator_name || '';

            // Body resolution mirrors buildV2FromDatacat so the dupe scorer compares body-to-body, not blurb-to-body.
            const dupeRecovered = pickRecoveryVariant(character);
            const dupeV2 = character.chara_card_v2_json?.data || null;
            const dupeBody = getSourceKind(character) === 'saucepan'
                ? (dupeRecovered?.description || dupeRecovered?.personality || dupeV2?.description || character.description || '')
                : (character.personality || dupeRecovered?.personality || stripDatacatMarkers(dupeV2?.description) || '');
            const avatarUrl = resolveDatacatAvatarUrl(character) || resolveDatacatAvatarUrl(charData) || '/img/no-portrait.png';
            return {
                data: character,
                probe: {
                    name: charName,
                    creator: charCreator,
                    fullPath: String(charId),
                    providerId: PROVIDER_ID,
                    externalId: charId,
                    description: dupeBody,
                    first_mes: character.first_message || dupeV2?.first_mes || '',
                    scenario: character.scenario || dupeV2?.scenario || '',
                },
                dialog: {
                    name: charName,
                    creator: charCreator,
                    fullPath: String(charId),
                    avatarUrl,
                },
            };
        },
    });
}

// ========================================
// NSFW TOGGLE
// ========================================

function updateNsfwToggle() {
    updateNsfwToggleButton('datacatNsfwToggle', datacatNsfwEnabled);
}

function updateDatacatFiltersButtonState() {
    const count = countActiveFeatures(DATACAT_FEATURE_FILTERS, datacatFeatureState);
    // Sigma's count badge, like every native Features button (no relabelled button text)
    setFilterCount(document.getElementById('datacatFiltersBtn'), 'Features', count);
}

function renderDatacatYoursFolderOptions() {
    const select = document.getElementById('datacatYoursFolderSelect');
    if (!select) return;
    datacatYoursFolderSel = normalizeDatacatYoursFolderSelection(datacatYoursFolderSel, datacatYoursFoldersCache);
    select.innerHTML = '<option value="all" data-icon="fa-solid fa-layer-group">All collections</option><option value="main" data-icon="fa-solid fa-star">Main</option>'
        + datacatYoursFoldersCache.map(folder => '<option value="' + escapeHtml(String(folder.id)) + '" data-icon="fa-solid fa-folder">' + escapeHtml(folder.title || 'Untitled collection') + '</option>').join('');
    select.value = datacatYoursFolderSel;
    select._customSelect?.refresh?.();
}
function updateDatacatYoursFolderBar() {
    document.getElementById('datacatYoursFolderBar')?.classList.toggle('hidden', !datacatFeatureState.onlyYours);
}
async function loadDatacatYoursFolders() {
    try {
        const res = await datacatGetSettingsFolders();
        if (!res?.ok) throw new Error(res?.error || 'Could not load DataCat folders');
        datacatYoursFoldersCache = Array.isArray(res.folders) ? res.folders : [];
    } catch (err) {
        datacatYoursFoldersCache = [];
        debugLog('[DatacatBrowse] Folder sub-filter list unavailable:', err?.message || err);
    }
    renderDatacatYoursFolderOptions();
}
function resetDatacatYoursPagination() {
    datacatCurrentOffset = 0;
    datacatFreshLimit24 = 80;
    datacatFreshLimitWeek = 20;
}

// ========================================
// EVENT WIRING
// ========================================

let delegatesInitialized = false;
let modalEventsAttached = false;

function initDatacatView() {
    datacatNsfwEnabled = getDcSetting('datacatNsfw') === true;

    if (delegatesInitialized) return;
    delegatesInitialized = true;

    const sortEl = document.getElementById('datacatSortSelect');
    if (sortEl) CoreAPI.initCustomSelect?.(sortEl);

    const followingSortEl = document.getElementById('datacatFollowingSortSelect');
    if (followingSortEl) CoreAPI.initCustomSelect?.(followingSortEl);

    const creatorSortEl = document.getElementById('datacatCreatorSortSelect');
    if (creatorSortEl) {
        creatorSortEl.value = datacatCreatorSortMode;
        CoreAPI.initCustomSelect?.(creatorSortEl);
    }

    const yoursFolderSelect = document.getElementById('datacatYoursFolderSelect');
    if (yoursFolderSelect) {
        CoreAPI.initCustomSelect?.(yoursFolderSelect);
        renderDatacatYoursFolderOptions();
    }
    updateDatacatYoursFolderBar();

    // Grid card click --> open preview (delegation)
    const grid = document.getElementById('datacatGrid');
    if (grid) {
        grid.addEventListener('click', (e) => {
            const authorLink = e.target.closest('.browse-card-creator-link');
            if (authorLink) {
                e.stopPropagation();
                const creatorId = authorLink.dataset.creatorId;
                if (creatorId) {
                    const card = authorLink.closest('.browse-card');
                    const charId = card?.dataset?.datacatId;
                    const hit = charId ? datacatCharacters.find(c => String(getCharId(c)) === charId) : null;
                    if (hit && getSourceKind(hit) === 'saucepan') {
                        browseCreator(creatorId, { source: 'saucepan', handle: getCreatorName(hit), name: getCreatorName(hit) });
                    } else {
                        browseCreator(creatorId);
                    }
                }
                return;
            }

            const card = e.target.closest('.browse-card');
            if (!card) return;
            const charId = card.dataset.datacatId;
            if (!charId) return;
            const hit = datacatCharacters.find(c => String(getCharId(c)) === charId);
            if (!hit) return;
            // Saucepan and DataCat hits both go through the preview modal.
            // For saucepan items not yet on DataCat, fetchAndPopulateDetails
            // will surface the inline extraction CTA when the lookup fails.
            openPreviewModal(hit);
        });
    }

    // Search
    on('datacatSearchInput', 'keydown', (e) => {
        if (e.key === 'Enter') {
            e.preventDefault();
            doSearch();
        }
    });
    on('datacatSearchInput', 'input', (e) => {
        const clearBtn = document.getElementById('datacatClearSearchBtn');
        const val = (e.target.value || '').trim();
        if (clearBtn) clearBtn.classList.toggle('hidden', !val);
    });
    on('datacatSearchBtn', 'click', () => doSearch());

    // Creator search handlers
    on('datacatCreatorSearchInput', 'keypress', (e) => {
        if (e.key === 'Enter') performDatacatCreatorSearch();
    });
    on('datacatCreatorSearchBtn', 'click', () => performDatacatCreatorSearch());
    on('datacatClearSearchBtn', 'click', () => clearSearchBox());

    // Load More
    // Load More: the next page through Sigma's reload, so a creator view keeps its creator
    on('datacatLoadMoreBtn', 'click', () => view.reload({ append: true }));
    on('datacatFollowingLoadMoreBtn', 'click', () => view.reload({ append: true }));

    // NSFW toggle
    on('datacatNsfwToggle', 'click', () => {
        datacatNsfwEnabled = !datacatNsfwEnabled;
        setDcSetting('datacatNsfw', datacatNsfwEnabled);
        updateNsfwToggle();
        // like the native providers: the grid goes to the loading state and refills, rather than
        // re-filtering in place (with SFW on, most of a DataCat page is hidden and the refill tops up)
        if (datacatViewMode === 'following') {
            const g = document.getElementById('datacatFollowingGrid');
            if (g) renderSkeletonGrid(g);
            requestAnimationFrame(() => renderFollowing());
        } else {
            view.reload();
        }
    });
    updateNsfwToggle();

    updateSourceFilterVisibility();

    // Filters dropdown toggle
    on('datacatFiltersBtn', 'click', (e) => {
        e.stopPropagation();
        CoreAPI.closeAllTopbarDropdowns('datacatFiltersDropdown');
        document.getElementById('datacatTagsDropdown')?.classList.add('hidden');
        document.getElementById('datacatFiltersDropdown')?.classList.toggle('hidden');
    });

    // Feature rows: Sigma's wiring (it sets the checkbox, the state and the count badge)
    datacatBrowseView.wireFeatureFilters(DATACAT_FEATURE_FILTERS, datacatFeatureState, (f) => {
        if (f.key === 'onlyYours') {
            if (datacatFeatureState.onlyYours) void loadDatacatYoursFolders();
            else {
                datacatYoursFolderSel = 'all';
                renderDatacatYoursFolderOptions();
            }
            updateDatacatYoursFolderBar();
            updateDatacatServerFilterRows();
        }
        if (datacatViewMode === 'following') renderFollowing();
        else if (f.key === 'onlyYours') {
            resetDatacatYoursPagination();
            view.reload();
        } else if (f.serverParam) {
            // DataCat applies these, so the feed is fetched again from the first page
            // (Match Any changes nothing with fewer than two tags chosen)
            if (f.serverParam === 'tagMatchAny' && datacatActiveTagIds.size < 2) return;
            datacatCurrentOffset = 0;
            datacatFreshLimit24 = 80;
            datacatFreshLimitWeek = 20;
            view.reload();
        } else repaintDatacatGrid();
    }, { badge: updateDatacatFiltersButtonState });

    // the banner's x switches Collected off through its own Features checkbox, so the state, the count
    // badge and the reload all take the one path
    on('datacatYoursFolderClearBtn', 'click', () => {
        const box = document.getElementById('datacatFilterOnlyYours');
        if (box?.checked) box.click();
    });

    on('datacatYoursFolderSelect', 'change', () => {
        const select = document.getElementById('datacatYoursFolderSelect');
        if (!select || !datacatFeatureState.onlyYours) return;
        datacatYoursFolderSel = normalizeDatacatYoursFolderSelection(select.value, datacatYoursFoldersCache);
        resetDatacatYoursPagination();
        view.reload();
    });

    // Sort mode
    on('datacatSortSelect', 'change', () => {
        const el = document.getElementById('datacatSortSelect');
        if (!el) return;
        if (datacatBrowseMode === 'creator') {
            datacatCreatorSortMode = el.value;
            const bannerSort = document.getElementById('datacatCreatorSortSelect');
            if (bannerSort) bannerSort.value = el.value;
        } else {
            datacatSortMode = el.value;
            datacatFreshLimit24 = 80;
            datacatFreshLimitWeek = 20;
            meiliCurrentPage = 1;
            hampterCurrentPage = 1;
            hampterSearchQuery = '';
        }
        datacatCurrentOffset = 0;
        updateSearchPlaceholder();
        updateTagsVisibility();
        updateTagsButton();
        // Refresh open tag dropdown so it shows the right tag set for the new mode
        const tagDropdown = document.getElementById('datacatTagsDropdown');
        if (tagDropdown && !tagDropdown.classList.contains('hidden')) {
            if (isJannyTagMode()) renderJannyTagsList();
            else loadFacetedTags();
        }
        updateSourceFilterVisibility();
        view.reload();
    });

    // Creator banner sort
    on('datacatCreatorSortSelect', 'change', () => {
        const el = document.getElementById('datacatCreatorSortSelect');
        if (!el) return;
        datacatCreatorSortMode = el.value;
        const mainSort = document.getElementById('datacatSortSelect');
        if (mainSort) mainSort.value = el.value;
        view.reload();
    });

    // Refresh
    // Refresh: Sigma reloads whichever mode is showing, from scratch
    on('datacatRefreshBtn', 'click', () => view.reload({ force: true }));

    // Clear creator filter
    on('datacatClearCreatorBtn', 'click', () => clearCreatorFilter());
    // Tags dropdown toggle
    on('datacatTagsBtn', 'click', (e) => {
        e.stopPropagation();
        CoreAPI.closeAllTopbarDropdowns('datacatTagsDropdown');
        document.getElementById('datacatFiltersDropdown')?.classList.add('hidden');
        const dropdown = document.getElementById('datacatTagsDropdown');
        if (!dropdown) return;
        dropdown.classList.toggle('hidden');
        if (!dropdown.classList.contains('hidden')) {
            const searchInput = document.getElementById('datacatTagsSearchInput');
            if (searchInput) searchInput.value = '';
            if (isJannyTagMode()) {
                renderJannyTagsList();
            } else if (datacatTagsLoaded) {
                // Re-render on every open: the search box was just cleared, and a stale DOM
                // from the last filtered render would otherwise linger (this is also what
                // surfaces active-tag pinning after toggles)
                renderTagsList('');
            } else {
                loadFacetedTags();
            }
            // Focus search after a tick (avoid immediately blurring on open)
            setTimeout(() => searchInput?.focus(), 50);
        }
    });
    on('datacatTagsClearBtn', 'click', () => {
        const searchInput = document.getElementById('datacatTagsSearchInput');
        if (searchInput) searchInput.value = '';
        if (isJannyTagMode()) {
            jannyActiveTagIds.clear();
            renderJannyTagsList();
        } else {
            datacatActiveTagIds.clear();
            renderTagsList();
            refreshTagCounts();
        }
        updateTagsButton();
        view.reload();
    });

    // Tags search input: filter the current rendered list
    on('datacatTagsSearchInput', 'input', () => {
        const searchInput = document.getElementById('datacatTagsSearchInput');
        const filter = searchInput?.value || '';
        if (isJannyTagMode()) {
            renderJannyTagsList(filter);
        } else {
            renderTagsList(filter);
        }
    });

    // Dropdown dismiss (click outside)
    datacatBrowseView._registerDropdownDismiss([
        { dropdownId: 'datacatTagsDropdown', buttonId: 'datacatTagsBtn' },
        { dropdownId: 'datacatFiltersDropdown', buttonId: 'datacatFiltersBtn' },
    ]);

    // View mode toggle (Browse / Following)
    document.querySelectorAll('.browse-view-btn[data-datacat-view]').forEach(btn => {
        btn.addEventListener('click', () => {
            const mode = btn.dataset.datacatView;
            // Sigma's switch also drops a pending "back to Following" from a creator view
            if (mode && mode !== datacatViewMode) switchDatacatViewMode(mode);
        });
    });

    // Follow button in creator banner
    on('datacatFollowCreatorBtn', 'click', () => {
        if (!datacatCreatorId) return;
        const src = datacatCreatorSource;
        if (isCreatorFollowed(datacatCreatorId, src)) {
            unfollowCreator(datacatCreatorId, src);
        } else {
            followCreator(datacatCreatorId, datacatCreatorName, src);
        }
    });

    // Following sort
    on('datacatFollowingSortSelect', 'change', () => {
        const el = document.getElementById('datacatFollowingSortSelect');
        if (!el) return;
        datacatFollowingSort = el.value;
        datacatFollowingDisplayLimit = 60;
        renderFollowing();
    });

    // Following grid card click --> open preview (delegation)
    const followingGrid = document.getElementById('datacatFollowingGrid');
    if (followingGrid) {
        followingGrid.addEventListener('click', _handleFollowingCardClick);
    }


    // ---- Preview modal events (only attach once) ----
    ensureModalEventsAttached();
}

function ensureModalEventsAttached() {
    if (modalEventsAttached) return;
    if (!document.getElementById('datacatCharModal')) return;
    modalEventsAttached = true;

    const datacatOverlay = document.getElementById('datacatCharModal');
    BrowseView.wireTitleScroll(document.getElementById('datacatCharName'), datacatOverlay, datacatOverlay?.querySelector('.browse-char-modal'));

    on('datacatCharClose', 'click', () => closePreviewModal());

    const datacatGalleryGrid = document.getElementById('datacatCharGalleryGrid');
    if (datacatGalleryGrid) {
        datacatGalleryGrid.addEventListener('click', (e) => {
            if (e.target.classList.contains('browse-gallery-thumb')) {
                const thumbs = [...datacatGalleryGrid.querySelectorAll('.browse-gallery-thumb')];
                const urls = thumbs.map(t => t.src);
                const idx = thumbs.indexOf(e.target);
                BrowseView.openAvatarViewer(e.target.src, null, urls, idx);
            }
        });
    }

    const creatorLink = document.getElementById('datacatCharCreator');
    if (creatorLink) {
        creatorLink.addEventListener('click', (e) => {
            e.preventDefault();
            const creatorId = getCreatorId(datacatSelectedChar);
            if (creatorId) {
                closePreviewModal();
                if (datacatSelectedChar && getSourceKind(datacatSelectedChar) === 'saucepan') {
                    const handle = getCreatorName(datacatSelectedChar);
                    browseCreator(creatorId, { source: 'saucepan', handle, name: handle });
                } else {
                    browseCreator(creatorId);
                }
            }
        });
    }

    // Desktop only at event time; on mobile bail before stopPropagation so the delegated tap runs
    const avatar = document.getElementById('datacatCharAvatar');
    if (avatar) {
        avatar.addEventListener('click', (e) => {
            if (isMobileMode()) return;
            e.stopPropagation();
            if (!avatar.src || avatar.src.endsWith('/img/no-portrait.png')) return;
            BrowseView.openAvatarViewer(avatar.dataset.full || avatar.src, avatar.src);
        });
    }

    on('datacatImportBtn', 'click', () => {
        const importBtn = document.getElementById('datacatImportBtn');
        const extractId = importBtn?.dataset.extractId;
        if (extractId) {
            const extractSource = importBtn?.dataset.extractSource || 'janitor';
            startModalExtraction(extractId, extractSource);
        } else if (datacatSelectedChar) {
            importCharacter(datacatSelectedChar);
        }
    });

    initDatacatFolderPicker({
        getMainSaved: (id) => getDatacatYoursState(id, findDatacatHitOrSelected(id)),
        setMainSaved: (id, saved) => setDatacatMainMembership(id, saved, findDatacatHitOrSelected(id)),
        setAnyFolderSaved: (id, saved) => setDatacatFolderActionState(id, saved),
        // a collection add that collected the character on the same trip
        noteMainSaved: (id, saved) => {
            setDatacatYoursState(id, saved === true);
            refreshDatacatOnlyYoursFilterIfActive();
        },
    });

    on('datacatFolderBtn', 'click', () => {
        const btn = document.getElementById('datacatFolderBtn');
        const charId = btn?.dataset?.datacatId;
        if (!charId) return;
        const hit = findDatacatHitOrSelected(charId);
        if (!isDatacatYoursSyncEnabled()) {
            showToast('Log in to DataCat in Settings to use collections', 'info');
            return;
        }
        if (!canShowDatacatYoursControl(charId, hit)) {
            showToast('Extract this character first; DataCat folders hold extracted account characters.', 'info');
            return;
        }
        openDatacatFolderPicker({
            anchor: btn,
            characterId: charId,
            characterName: hit?.name || 'character',
        });
    });

    const modalOverlay = document.getElementById('datacatCharModal');
    if (modalOverlay) {
        modalOverlay.addEventListener('click', (e) => {
            if (e.target === modalOverlay) closePreviewModal();
        });
    }

    // CL-only: window.registerOverlay replaced by ctx.ui.addOverlay in client/index.js
}

// ========================================
// EXPORTED PREVIEW & OVERLAY HELPERS
// ========================================

export function openDatacatCharPreview(char) {
    openPreviewModal(char);
}

export function isPreviewOpen() {
    const m = document.getElementById('datacatCharModal');
    return !!(m && !m.classList.contains('hidden'));
}

export function isCreatorBannerOpen() {
    const b = document.getElementById('datacatCreatorBanner');
    return !!(b && !b.classList.contains('hidden'));
}

export { closePreviewModal, clearCreatorFilter };

// ========================================
// DATACAT SESSION START (the first load of either mode waits for it)
// ========================================

let dcPluginCheck = null;      // the server-module check init() starts
let dcAccountRestore = null;   // the signed-in check init() starts
let dcSessionStarted = false;  // an anonymous DataCat session is up

function renderPluginMissing(grid) {
    if (!grid) return;
    grid.innerHTML = `
        <div class="browse-empty-state is-narrow">
            <i class="fa-solid fa-plug-circle-xmark browse-empty-icon is-warn"></i>
            <p class="browse-empty-lead">The <strong>DataCat Plus</strong> server module is not responding.</p>
            <p class="u-mt-sm">Verify that DataCat Plus is enabled and the Sigma server is running.</p>
        </div>
    `;
}

// Start the session if it isn't up; true when it is.
async function ensureDcSession() {
    if (dcSessionStarted) return true;
    if (!(await (dcPluginCheck || checkDcPluginAvailable()))) return false;
    dcSessionStarted = !!(await initDcSession(false));
    return dcSessionStarted;
}

// Browse's first load: start the session, then the page; a failure shows Sigma's retryable error.
async function startDcSession() {
    const grid = document.getElementById('datacatGrid');
    // an extension's list (browse.list) shown meanwhile owns the grid: the session is set up under it, nothing loads over it
    if (grid && !view.showsList) renderSkeletonGrid(grid);
    if (!(await (dcPluginCheck || checkDcPluginAvailable()))) {
        renderPluginMissing(document.getElementById('datacatGrid'));
        return;
    }
    if (!(await ensureDcSession())) {
        // the server's reason (DataCat's error, a Cloudflare block, an unreachable site), issue #2
        const why = getDcInitFailure();
        renderBrowseError(document.getElementById('datacatGrid'), {
            provider: PROVIDER_ID,
            error: new Error(`Failed to initialize a DataCat session: ${why || '/dc-init returned no token'}`),
            title: why ? 'Couldn\'t start a DataCat session' : undefined,
            message: why
                || 'Failed to initialize a DataCat session. DataCat may be temporarily unavailable.',
            retry: () => view.reload({ force: true }),
        });
        return;
    }
    if (!view.showsList) {
        // a first page: an earlier load's top-ups may have moved the offset
        datacatCurrentOffset = 0;
        await loadCharacters(false);
    }
    // the collection cache waits for the signed-in check
    await dcAccountRestore;
    if (isDatacatYoursSyncEnabled()) preloadDatacatFolderCache();
}

// ========================================
// BROWSE VIEW CLASS
// ========================================

const datacatBrowseView = new (class DatacatBrowseView extends BrowseView {

    constructor(provider) {
        super(provider);
        view = this;
    }

    hitLinkKey(hit) {
        const id = getCharId(hit);
        return id ? String(id) : null;
    }

    hitMatchName(hit) {
        return {
            name: hit?.name || '',
            creator: getCreatorName(hit) || '',
            text: hit?.description || hit?.personality || '',
        };
    }

    // -- Following Manager --

    get supportsFollowingManager() { return true; }

    async getFollowedCreators() {
        return datacatFollowedCreators.map((c, i) => ({
            id: c.id,
            name: c.name,
            source: c.source || 'datacat',
            handle: (c.source === 'saucepan') ? c.name : undefined,
            followedAt: i,
        }));
    }

    _renderManagerCreatorCard(creator, index) {
        const html = super._renderManagerCreatorCard(creator, index);
        const source = creator.source || 'datacat';
        // DataCat-tracked creators are JanitorAI creators (DataCat indexes JanitorAI),
        // so display them with the Janitor badge for consistency with the timeline.
        const badge = source === 'saucepan'
            ? '<span class="browse-feature-badge source-saucepan" title="Source: Saucepan">S</span>'
            : '<span class="browse-feature-badge source-janitor" title="Source: JanitorAI">J</span>';
        // Inject the source badge inside the meta line, before the existing meta children.
        return html.replace(
            '<div class="follow-mgr-card-meta">',
            `<div class="follow-mgr-card-meta"><span class="follow-mgr-source-badge">${badge}</span>`
        );
    }

    async followCreator(query) {
        if (!query) return null;
        const raw = query.trim();

        // CL-only: saucepan @handle follow via fetchSaucepanCompanionsOfUser removed, no Sigma equivalent

        let creatorId = raw;

        // Extract UUID from DataCat creator URL
        const urlMatch = creatorId.match(/creators?\/([0-9a-f-]{36})/i);
        if (urlMatch) creatorId = urlMatch[1];

        if (isCreatorFollowed(creatorId, 'datacat')) {
            showToast('Already following this creator', 'info');
            return null;
        }

        // UUID format: try API lookup
        if (/^[0-9a-f-]{36}$/i.test(creatorId)) {
            const creator = await fetchDatacatCreator(creatorId);
            if (creator) {
                const name = creator.userName || creatorId;
                followCreator(creatorId, name, 'datacat');
                return { id: creatorId, name };
            }
        }

        // Client-side name search across known data
        const lowerQ = raw.toLowerCase();
        const sources = [
            ...datacatFollowedCreators.map(c => ({ id: c.id, name: c.name, source: c.source || 'datacat' })),
            ...datacatCharacters.map(c => ({ id: getCreatorId(c), name: getCreatorName(c), source: getSourceKind(c) === 'saucepan' ? 'saucepan' : 'datacat' })),
            ...datacatFollowingCharacters.map(c => ({ id: getCreatorId(c), name: getCreatorName(c), source: getSourceKind(c) === 'saucepan' ? 'saucepan' : 'datacat' })),
        ];
        const exact = sources.find(c => c.name?.toLowerCase() === lowerQ);
        const match = exact || sources.find(c => c.name?.toLowerCase().includes(lowerQ));

        if (match && match.id && !isCreatorFollowed(match.id, match.source)) {
            followCreator(match.id, match.name, match.source);
            return { id: match.id, name: match.name };
        }

        // Server-side: the feed search covers creator names, so unloaded creators resolve too
        const feedHit = await resolveCreatorFromFeed(raw);
        if (feedHit) {
            const id = getCreatorId(feedHit);
            if (id) {
                const name = getCreatorName(feedHit);
                const source = getSourceKind(feedHit) === 'saucepan' ? 'saucepan' : 'datacat';
                if (isCreatorFollowed(id, source)) {
                    showToast('Already following this creator', 'info');
                    return null;
                }
                followCreator(id, name, source);
                return { id, name };
            }
        }

        showToast('Creator not found. Try pasting a DataCat or Saucepan creator URL.', 'warning');
        return null;
    }

    async unfollowCreator(id) {
        const entry = datacatFollowedCreators.find(c => c.id === id);
        unfollowCreator(id, entry?.source || 'datacat');
        return true;
    }

    // the creator scope switches to Browse and brings you back to Following when you leave it
    browseCreatorFromManager(creator) {
        const source = creator.source || 'datacat';
        if (source === 'saucepan') {
            browseCreator(creator.id, { source: 'saucepan', handle: creator.handle || creator.name, name: creator.name });
        } else {
            browseCreator(creator.id);
        }
    }

    getFollowingManagerSortOptions() {
        return [
            { value: 'name_asc', label: 'Name A-Z' },
            { value: 'name_desc', label: 'Name Z-A' },
            { value: 'recent', label: 'Recently Added' },
        ];
    }

    get previewModalId() { return 'datacatCharModal'; }

    getSettingsConfig() {
        return {
            // the same tables the sort menu is built from, so a saved default always names a live sort
            browseSortOptions: [
                { value: 'recent', label: 'Recent' },
                ...SORT_WINDOWS.flatMap(w => windowSortOptions(w).map(o => ({ value: `${o.value}_${w.suffix}`, label: `${o.label} (${w.short})` }))),
            ],
            followingSortOptions: [
                { value: 'newest', label: 'Newest Created' },
                { value: 'oldest', label: 'Oldest First' },
                { value: 'name_asc', label: 'Name A-Z' },
                { value: 'name_desc', label: 'Name Z-A' },
                { value: 'chat_count', label: 'Most Messages' },
            ],
            viewModes: [
                { value: 'browse', label: 'Browse' },
                { value: 'following', label: 'Following' },
            ],
        };
    }

    closePreview() {
        closePreviewModal();
    }

    get hasModeToggle() { return true; }

    get mobileFilterIds() {
        return {
            sort: 'datacatSortSelect',
            timelineSort: 'datacatFollowingSortSelect',
            tags: 'datacatTagsBtn',
            filters: 'datacatFiltersBtn',
            nsfw: 'datacatNsfwToggle',
            refresh: 'datacatRefreshBtn',
            modeBrowseSelector: '.browse-view-btn[data-datacat-view="browse"]',
            modeFollowSelector: '.browse-view-btn[data-datacat-view="following"]',
        };
    }

    // -- Filter Bar --

    renderFilterBar() {
        return `
            <!-- Mode Toggle -->
            ${renderViewToggle('datacat-view', [
                { value: 'browse', icon: 'fa-compass', label: 'Browse', title: 'Browse all characters', active: datacatViewMode !== 'following' },
                { value: 'following', icon: 'fa-users', label: 'Following', title: 'Characters from creators you follow' },
            ])}

            <!-- Sort -->
            <div id="datacatSortContainer" class="browse-sort-container">
                <select id="datacatSortSelect" class="glass-select" title="Sort order">
                    ${buildSortOptionsHtml(datacatSortMode)}
                </select>
                <select id="datacatFollowingSortSelect" class="glass-select hidden" title="Sort following timeline">
                    <option value="newest" data-icon="fa-solid fa-calendar-plus" selected>Newest Created</option>
                    <option value="oldest" data-icon="fa-solid fa-hourglass">Oldest First</option>
                    <option value="name_asc" data-icon="fa-solid fa-arrow-down-a-z">Name A-Z</option>
                    <option value="name_desc" data-icon="fa-solid fa-arrow-up-z-a">Name Z-A</option>
                    <option value="chat_count" data-icon="fa-solid fa-comments">Most Messages</option>
                </select>
            </div>

            <!-- Tags -->
            <div class="browse-tags-dropdown-container u-relative">
                <button id="datacatTagsBtn" class="glass-btn" title="Tag filters">
                    <i class="fa-solid fa-tags"></i> <span id="datacatTagsBtnLabel">Tags</span>
                </button>
                <div id="datacatTagsDropdown" class="dropdown-menu browse-tags-dropdown hidden">
                    <div class="browse-tags-search-row">
                        <input type="search" id="datacatTagsSearchInput" placeholder="Search tags..." autocomplete="one-time-code">
                        <button id="datacatTagsClearBtn" class="glass-btn icon-only" title="Clear all tag filters">
                            <i class="fa-solid fa-rotate-left"></i>
                        </button>
                    </div>
                    <div class="browse-tags-list" id="datacatTagsList"></div>
                </div>
            </div>

            <!-- Filters -->
            <div class="browse-more-filters u-relative">
                <button id="datacatFiltersBtn" class="glass-btn" title="Filter by character features">
                    <i class="fa-solid fa-sliders"></i> <span>Features</span>
                </button>
                <div id="datacatFiltersDropdown" class="dropdown-menu browse-features-dropdown hidden">
                    ${renderFeatureFilterItems(DATACAT_FILTER_SECTIONS, DATACAT_FEATURE_FILTERS)}
                </div>
            </div>

            <!-- NSFW toggle -->
            <button id="datacatNsfwToggle" class="glass-btn nsfw-toggle" title="Toggle NSFW content">
                <i class="fa-solid fa-shield-halved"></i> <span>SFW Only</span>
            </button>

            <!-- Refresh -->
            <button id="datacatRefreshBtn" class="glass-btn icon-only" title="Refresh">
                <i class="fa-solid fa-sync"></i>
            </button>
        `;
    }

    // -- Main View --

    renderView() {
        return `
            <!-- Browse Section -->
            <div id="datacatBrowseSection" class="browse-section">
                <div class="browse-search-bar">
                    <div class="browse-search-input-wrapper">
                        <i class="fa-solid fa-search"></i>
                        <input type="search" id="datacatSearchInput" placeholder="Paste a DataCat or JanitorAI character URL..." autocomplete="one-time-code">
                        <button id="datacatClearSearchBtn" class="browse-search-clear hidden" title="Clear search">
                            <i class="fa-solid fa-xmark"></i>
                        </button>
                        <button id="datacatSearchBtn" class="browse-search-submit" aria-label="Search">
                            <i class="fa-solid fa-arrow-right"></i>
                        </button>
                    </div>
                    <div class="browse-creator-search">
                        <div class="browse-creator-search-wrapper">
                            <i class="fa-solid fa-user"></i>
                            <input type="search" id="datacatCreatorSearchInput" placeholder="Creator name or URL..." autocomplete="one-time-code">
                            <button id="datacatCreatorSearchBtn" class="browse-search-submit" title="Search by creator">
                                <i class="fa-solid fa-arrow-right"></i>
                            </button>
                        </div>
                    </div>
                </div>

                <!-- Creator Banner -->
                <div id="datacatCreatorBanner" class="browse-author-banner hidden">
                    <div class="browse-author-banner-content">
                        <i class="fa-solid fa-cat"></i>
                        <span>Browsing characters by <strong id="datacatCreatorBannerName">Creator</strong></span>
                    </div>
                    <div class="browse-author-banner-actions">
                        <select id="datacatCreatorSortSelect" class="glass-select datacat-creator-sort-select" title="Sort creator's characters">
                            ${CREATOR_SORT_OPTIONS.map(o => `<option value="${o.value}" data-icon="${o.icon}">${o.label}</option>`).join('')}
                        </select>
                        <button id="datacatFollowCreatorBtn" class="glass-btn" title="Follow this creator" hidden>
                            <i class="fa-regular fa-heart"></i> <span>Follow</span>
                        </button>
                        <button id="datacatClearCreatorBtn" class="glass-btn icon-only" title="Clear creator filter">
                            <i class="fa-solid fa-times"></i>
                        </button>
                    </div>
                </div>

                <!-- Collected banner: Sigma's filter banner, the same shape as the creator banner above -->
                <div id="datacatYoursFolderBar" class="browse-author-banner hidden">
                    <div class="browse-author-banner-content">
                        <i class="fa-solid fa-heart"></i>
                        <span>Browsing your <strong>Collected</strong> characters</span>
                    </div>
                    <div class="browse-author-banner-actions">
                        <select id="datacatYoursFolderSelect" class="glass-select" title="Show one collection">
                            <option value="all" data-icon="fa-solid fa-layer-group">All collections</option>
                            <option value="main" data-icon="fa-solid fa-star">Main</option>
                        </select>
                        <button id="datacatYoursFolderClearBtn" class="glass-btn icon-only" title="Stop showing collected characters">
                            <i class="fa-solid fa-times"></i>
                        </button>
                    </div>
                </div>

                <!-- Results Grid -->
                <div id="datacatGrid" class="browse-grid"></div>

                <!-- Load More -->
                <div class="browse-load-more" id="datacatLoadMore" hidden>
                    <button id="datacatLoadMoreBtn" class="glass-btn">
                        <i class="fa-solid fa-plus"></i> Load More
                    </button>
                </div>
            </div>

            <!-- Following Section -->
            <div id="datacatFollowingSection" class="browse-section hidden">
                <div class="browse-timeline-header">
                    <div class="browse-timeline-header-left">
                        <h3><i class="fa-solid fa-clock"></i> Timeline</h3>
                        <p>New characters from creators you follow</p>
                    </div>
                    <div class="browse-timeline-header-right">
                        <button class="follow-mgr-toggle-btn glass-btn" id="${this.provider.id}FollowMgrToggle"
                                title="Manage followed creators">
                            <i class="fa-solid fa-users-gear"></i> Manage
                        </button>
                    </div>
                </div>
                ${this.renderFollowingManagerPanel()}
                <div id="datacatFollowingGrid" class="browse-grid"></div>
                <div class="browse-load-more" id="datacatFollowingLoadMore" hidden>
                    <button id="datacatFollowingLoadMoreBtn" class="glass-btn">
                        <i class="fa-solid fa-plus"></i> Load More
                    </button>
                </div>
            </div>
        `;
    }

    // -- Modals --

    renderModals() {
        return `
    <div id="datacatCharModal" class="modal-overlay hidden">
        <div class="modal-glass browse-char-modal">
            <div class="modal-header">
                <div class="browse-char-header-info">
                    <img id="datacatCharAvatar" src="/img/no-portrait.png" alt="" class="browse-char-avatar" decoding="async">
                    <div>
                        <h2 id="datacatCharName">Character Name</h2>
                        <p class="browse-char-meta">
                            by <a id="datacatCharCreator" href="#" class="creator-link browse-meta-identity" title="Click to browse this creator's characters">Creator</a>
                            <span id="datacatFolderSep" hidden> • </span><button
                                type="button"
                                id="datacatFolderBtn"
                                class="datacat-favorite-btn-inline browse-fav-toggle"
                                title="Add to collection"
                                aria-label="Add to collection"
                                aria-haspopup="dialog"
                                hidden
                            ><i class="fa-regular fa-heart"></i></button>
                        </p>
                    </div>
                </div>
                <div class="modal-controls">
                    <a id="datacatOpenInBrowserBtn" href="#" target="_blank" class="cl-btn cl-btn-secondary" title="Open on DataCat">
                        <i class="fa-solid fa-external-link"></i> Open
                    </a>
                    <button id="datacatImportBtn" class="cl-btn cl-btn-primary" title="Import to your library">
                        <i class="fa-solid fa-download"></i> Import
                    </button>
                    <button class="close-btn" id="datacatCharClose">&times;</button>
                </div>
            </div>
            <div class="browse-char-body">
                <div class="browse-char-meta-grid">
                    <div class="browse-char-stats">
                        <div class="browse-stat">
                            <i class="fa-solid fa-comments"></i>
                            <span id="datacatCharChats">0</span> chats
                        </div>
                        <div class="browse-stat">
                            <i class="fa-solid fa-envelope"></i>
                            <span id="datacatCharMessages">0</span> messages
                        </div>
                        <div class="browse-stat">
                            <i class="fa-solid fa-text-width"></i>
                            <span id="datacatCharTokens">0</span> tokens
                        </div>
                        <div class="browse-stat" id="datacatCharGreetingsStat" hidden>
                            <i class="fa-solid fa-comment-dots"></i>
                            <span id="datacatCharGreetingsCount">0</span> greetings
                        </div>
                        <div class="browse-stat" id="datacatCharLorebookStat" hidden>
                            <i class="fa-solid fa-book"></i>
                            <span id="datacatCharLorebookCount">0</span> lorebook
                        </div>
                        <div class="browse-stat">
                            <i class="fa-solid fa-calendar"></i>
                            <span id="datacatCharDate">Unknown</span>
                        </div>
                    </div>
                    <div class="browse-char-tags" id="datacatCharTags"></div>
                </div>

                <!-- Creator's Notes -->
                <div class="browse-char-section" id="datacatCharCreatorNotesSection" hidden>
                    <h3 class="browse-section-title" data-section="datacatCharCreatorNotes" data-label="Creator's Notes" data-icon="fa-solid fa-feather-pointed" title="Click to expand">
                        <i class="fa-solid fa-feather-pointed"></i> Creator's Notes
                    </h3>
                    <div id="datacatCharCreatorNotes" class="scrolling-text"></div>
                </div>

                <!-- Definition loading indicator -->
                <div id="datacatCharDefinitionLoading" class="browse-char-section" hidden>
                    <div style="color: var(--text-secondary, #888); padding: 8px 0;"><i class="fa-solid fa-spinner fa-spin"></i> Loading character definition...</div>
                </div>

                <!-- Description (personality field) -->
                <div class="browse-char-section" id="datacatCharDescriptionSection" hidden>
                    <h3 class="browse-section-title" data-section="datacatCharDescription" data-label="Description" data-icon="fa-solid fa-scroll" title="Click to expand">
                        <i class="fa-solid fa-scroll"></i> Description
                    </h3>
                    <div id="datacatCharDescription" class="scrolling-text"></div>
                </div>

                <!-- Scenario -->
                <div class="browse-char-section" id="datacatCharScenarioSection" hidden>
                    <h3 class="browse-section-title" data-section="datacatCharScenario" data-label="Scenario" data-icon="fa-solid fa-theater-masks" title="Click to expand">
                        <i class="fa-solid fa-theater-masks"></i> Scenario
                    </h3>
                    <div id="datacatCharScenario" class="scrolling-text"></div>
                </div>

                <!-- Example Messages -->
                <div class="browse-char-section browse-section-collapsed" id="datacatCharMesExampleSection" hidden>
                    <h3 class="browse-section-title" data-section="datacatCharMesExample" data-label="Example Messages" data-icon="fa-solid fa-comments" title="Click to expand">
                        <i class="fa-solid fa-comments"></i> Example Messages
                        <span class="browse-section-inline-toggle" title="Toggle inline"><i class="fa-solid fa-chevron-down"></i></span>
                    </h3>
                    <div id="datacatCharMesExample" class="scrolling-text"></div>
                </div>

                <!-- First Message -->
                <div class="browse-char-section" id="datacatCharFirstMsgSection" hidden>
                    <h3 class="browse-section-title" data-section="datacatCharFirstMsg" data-label="First Message" data-icon="fa-solid fa-message" title="Click to expand">
                        <i class="fa-solid fa-message"></i> First Message
                    </h3>
                    <div id="datacatCharFirstMsg" class="scrolling-text first-message-preview"></div>
                </div>

                <!-- Alternate Greetings -->
                <div class="browse-char-section" id="datacatCharAltGreetingsSection" hidden>
                    <h3 class="browse-section-title" data-section="browseAltGreetings" data-label="Alternate Greetings" data-icon="fa-solid fa-comments" title="Click to expand">
                        <i class="fa-solid fa-comments"></i> Alternate Greetings <span class="browse-section-count" id="datacatCharAltGreetingsCount"></span>
                    </h3>
                    <div id="datacatCharAltGreetings" class="browse-alt-greetings-list"></div>
                </div>

                <!-- Linked Lorebooks (public lorebooks are imported as character_book; private ones are metadata only) -->
                <div class="browse-char-section" id="datacatCharLorebooksSection" hidden>
                    <h3 class="browse-section-title" data-section="datacatCharLorebooks" data-label="Linked Lorebooks" data-icon="fa-solid fa-book" title="Click to expand">
                        <i class="fa-solid fa-book"></i> Linked Lorebooks <span class="browse-section-count" id="datacatCharLorebooksCount"></span>
                    </h3>
                    <div id="datacatCharLorebooks">
                        <p class="datacat-lorebooks-note" id="datacatCharLorebooksNote" hidden>
                            <i class="fa-solid fa-circle-info"></i>
                            <span id="datacatCharLorebooksNoteText"></span>
                        </p>
                        <div id="datacatCharLorebooksList" class="datacat-lorebooks-list"></div>
                    </div>
                </div>

                <!-- Gallery (Saucepan portraits) -->
                <div class="browse-char-section" id="datacatCharGallerySection" hidden>
                    <h3 class="browse-section-title" data-section="datacatCharGalleryGrid" data-label="Gallery" data-icon="fa-solid fa-images" title="Click to expand">
                        <i class="fa-solid fa-images"></i> Gallery <span class="browse-section-count" id="datacatCharGalleryLabel"></span>
                    </h3>
                    <div id="datacatCharGalleryGrid" class="browse-gallery-grid"></div>
                </div>
            </div>
        </div>
    </div>`;
    }

    // -- Lifecycle --

    _getImageGridIds() { return ['datacatGrid', 'datacatFollowingGrid']; }

    canLoadMore() {
        if (datacatViewMode === 'following') {
            return datacatFollowingDisplayLimit < datacatFollowingFiltered.length;
        }
        return datacatHasMore && !datacatIsLoading && datacatViewMode === 'browse';
    }

    /** Another extension's list as the browse grid's results (browse.list, api 2.12): one page, no more, the load in flight dropped. */
    showResults(rows) {
        datacatLoadToken++;
        datacatIsLoading = false;
        datacatHoldingRender = false;
        datacatCharacters = rows;
        datacatHasMore = false;
        renderGrid(datacatCharacters, false);
    }

    init() {
        super.init();
        loadFollowedCreators();
        initDatacatView();
        const grid = document.getElementById('datacatGrid');
        if (grid) {
            this.observeImages(grid);
            // a spinner at once, while the server-module check and the session start run
            renderSkeletonGrid(grid);
        }
        // no first load here: Sigma's activation dispatches the current mode's load, which
        // starts the DataCat session first (startDcSession)
        dcPluginCheck = checkDcPluginAvailable().catch(() => false);
        dcAccountRestore = dcPluginCheck.then(ok => (ok ? restoreDatacatAccount() : null)).then(res => {
            // best-effort: browsing runs on the anonymous session meanwhile
            setDatacatAccountLoggedIn(!!(res?.ok || res?.valid || res?.loggedIn));
            return res;
        }).catch(() => {
            setDatacatAccountLoggedIn(false);
            return null;
        });
    }

    getSearchModes() { return ['character', 'creator']; }
    getSearchInputId(mode) {
        return mode === 'creator' ? 'datacatCreatorSearchInput' : 'datacatSearchInput';
    }

    applyDefaults(defaults) {
        // Sigma applies the view (Browse / Following) and ticks the Library rows
        super.applyDefaults(defaults);
        if (defaults.sort) {
            if (datacatViewMode === 'browse') {
                // A default saved before a sort was retired would otherwise be written back here
                // unchecked and then sent upstream verbatim as sortBy.
                if (isKnownSortMode(defaults.sort)) {
                    datacatSortMode = defaults.sort;
                    const el = document.getElementById('datacatSortSelect');
                    if (el) el.value = defaults.sort;
                }
            } else {
                datacatFollowingSort = defaults.sort;
                const el = document.getElementById('datacatFollowingSortSelect');
                if (el) el.value = defaults.sort;
            }
        }
    }

    // -- Sigma's view lifecycle: session reset, activation, the two modes and the creator scope --

    resetSessionState() {
        datacatBrowseMode = 'recent';
        datacatSelectedChar = null;
        datacatCharacters = [];
        datacatCurrentOffset = 0;
        datacatSearchQuery = '';
        datacatFreshLimit24 = 80;
        datacatFreshLimitWeek = 20;
        datacatHasMore = true;
        datacatIsLoading = false;
        datacatFollowingLoading = false;
        datacatGridRenderedCount = 0;
        datacatCreatorId = null;
        datacatCreatorName = '';
        datacatActiveTagIds.clear();
        datacatTagsLoaded = false;
        datacatViewMode = 'browse';
        datacatFollowingCharacters = [];
        datacatFollowingDisplayLimit = 60;
        dcSessionStarted = false;
    }

    onActivated() {
        delegatesInitialized = true;
        // the tag list loads in the background so the Tags dropdown is ready (it loads once)
        loadFacetedTags();
        updateSearchPlaceholder();
        updateTagsVisibility();
    }

    get viewModes() {
        return {
            modeAttr: 'data-datacat-view',
            current: () => datacatViewMode,
            set: (mode) => { datacatViewMode = mode; },
            onSwitch: () => updateSourceFilterVisibility(),
            modes: {
                browse: {
                    sectionId: 'datacatBrowseSection',
                    gridId: 'datacatGrid',
                    hasData: () => datacatCharacters.length > 0,
                    load: (o = {}) => {
                        if (o.append) {
                            datacatAutoTopUps = 0;
                            datacatTopUpVisible = 0;
                            return advanceDatacatPage();
                        }
                        // a fresh first page: every paging cursor back to the start
                        datacatCurrentOffset = 0;
                        hampterCurrentPage = 1;
                        meiliCurrentPage = 1;
                        if (o.force) {
                            datacatFreshLimit24 = 80;
                            datacatFreshLimitWeek = 20;
                        }
                        return dcSessionStarted ? loadCharacters(false) : startDcSession();
                    },
                    render: () => renderGrid(datacatCharacters, false),
                    chrome: () => setDatacatModeChrome('browse'),
                },
                following: {
                    sectionId: 'datacatFollowingSection',
                    gridId: 'datacatFollowingGrid',
                    hasData: () => datacatFollowingCharacters.length > 0,
                    load: (o = {}) => {
                        if (o.append) {
                            datacatFollowingDisplayLimit += 60;
                            renderFollowing(true);
                            return;
                        }
                        if (o.force) {
                            datacatFollowingCharacters = [];
                            datacatFollowingDisplayLimit = 60;
                        }
                        return ensureDcSession().then(() => loadFollowingCharacters(!!o.force));
                    },
                    render: () => renderFollowing(),
                    chrome: () => setDatacatModeChrome('following'),
                },
            },
        };
    }

    // A creator's cards are a filter inside Browse; Sigma routes every load through it while it's on.
    get creatorScope() {
        return {
            bannerId: 'datacatCreatorBanner',
            isActive: () => datacatBrowseMode === 'creator',
            load: (o) => this.viewModes.modes.browse.load(o),
            clear: () => {
                datacatBrowseMode = 'recent';
                datacatCreatorId = null;
                datacatCreatorName = '';
                datacatCreatorSource = 'datacat';
                saucepanCreatorHandle = '';
                _saucepanCreatorFullList = [];
                datacatCharacters = [];
                datacatCurrentOffset = 0;
                datacatFreshLimit24 = 80;
                datacatFreshLimitWeek = 20;
                datacatHasMore = true;
                datacatGridRenderedCount = 0;
                const followBtn = document.getElementById('datacatFollowCreatorBtn');
                if (followBtn) followBtn.hidden = true;
            },
            // the main sort select switches between the feed's sorts and the creator's
            chrome: () => updateSortOptions(),
            stash: () => ({
                feed: datacatSearchQuery,
                meili: meiliSearchQuery,
                hampter: hampterSearchQuery,
                box: document.getElementById('datacatSearchInput')?.value || '',
            }),
            restore: (saved) => {
                datacatSearchQuery = saved.feed;
                meiliSearchQuery = saved.meili;
                hampterSearchQuery = saved.hampter;
                const input = document.getElementById('datacatSearchInput');
                if (input) input.value = saved.box;
                document.getElementById('datacatClearSearchBtn')?.classList.toggle('hidden', !saved.box.trim());
            },
        };
    }

    // -- Library Lookup (BrowseView contract: inherited refreshInLibraryBadges uses hitLinkKey + _getImageGridIds) --

    deactivate() {
        datacatDetailFetchToken++;
        delegatesInitialized = false;
        clearExtractionState();
        super.deactivate(); // Sigma's also disconnects the image observer
    }
})();

export default datacatBrowseView;


// ========================================
// CREATOR DOWNLOAD (Sigma's "download all cards by this creator" button on the creator banner)
// ========================================
// Sigma draws the button and runs the batch once a provider registers an adapter under its id
// (browse-view.js registerCdAdapter); browseCreator stamps view._cdRef with the creator.

registerCdAdapter(PROVIDER_ID, {
    async fetchAll(cdView) {
        const ref = cdView._cdRef;
        // DataCat lists only its own creators' cards; a Saucepan creator has no listing to walk
        if (!ref?.creatorId || ref.source === 'saucepan') return [];
        const cards = [];
        const seen = new Set();
        const PAGE = 80;
        for (let offset = 0; ; offset += PAGE) {
            const data = await fetchDatacatCreatorCharacters(ref.creatorId, { limit: PAGE, offset, sortBy: 'chat_count' });
            if (!data) {
                if (offset === 0) throw new Error('Could not read this creator\'s cards from DataCat');
                break; // keep what the earlier pages gave
            }
            const rows = data.list || [];
            const countBefore = cards.length;
            for (const row of rows) {
                const key = String(cdCharId(row) || '');
                if (!key || seen.has(key)) continue;
                seen.add(key);
                cards.push({ key, name: row.name || '', creator: getCreatorName(row) || ref.name || '', raw: row });
            }
            if (cards.length === countBefore || rows.length < PAGE || (data.total && cards.length >= data.total)) break;
        }
        return cards;
    },
    async importOne(cdView, card) {
        const provider = CoreAPI.getProvider(PROVIDER_ID);
        if (!provider) return { ok: false, error: 'DataCat Plus is not available' };
        const row = card.raw;
        const id = cdCharId(row);
        // a batch never starts cloud extractions (they queue on the user's DataCat account);
        // a card whose definition DataCat hasn't got is reported, to be extracted from its preview
        const character = row._fullCharacter || await fetchDatacatCharacter(id, datacatDetailHint(row)).catch(() => null);
        if (!character) return { ok: false, error: 'Definition hidden: open it and use Extract' };
        const result = await importThroughCommand(provider, id, character, {});
        if (!result.success) return { ok: false, error: result.error || 'Import failed' };
        return cdView.creatorImportAnswer(result, provider);
    },
});
