// DataCat's public lorebooks on Sigma's Online "Lorebooks" kind: the adapter core's LorebookView reads
// (sortOptions, fetchPage, fetchBook), the same shape CharaVault's charavault-lorebooks.js hands it.
import { fetchDatacatLorebooks, fetchDatacatLorebook, DATACAT_LOREBOOK_SORTS } from './datacat-api.js';

const SITE = 'https://datacat.run';

const SORT_LABELS = {
    updated: 'Recently updated',
    popular: 'Popular',
    entries: 'Most entries',
    tokens: 'Most tokens',
    characters: 'Most characters',
};

function finiteOrNull(v) {
    const n = Number(v);
    return v != null && v !== '' && Number.isFinite(n) ? n : null;
}

function keyList(arr, raw) {
    if (Array.isArray(arr)) return arr.map(k => String(k ?? '').trim()).filter(Boolean);
    return String(raw || '').split(',').map(k => k.trim()).filter(Boolean);
}

/** A DataCat list row as a LorebookView hit. */
export function normalizeDatacatLorebook(lb) {
    const id = String(lb?.id ?? '');
    const previews = Array.isArray(lb?.previewEntryNames) ? lb.previewEntryNames.map(n => String(n || '').trim()).filter(Boolean) : [];
    const chars = finiteOrNull(lb?.characterCount);
    return {
        id,
        key: id,
        name: String(lb?.title || '').trim() || 'Untitled lorebook',
        creator: lb?.creator?.name || 'Unknown',
        creatorId: lb?.creator?.id || null,
        description: lb?.description || '',
        tagline: previews.length ? `Entries: ${previews.join(', ')}` : '',
        cover: lb?.coverImageUrl || '',
        entryCount: finiteOrNull(lb?.entryCount),
        tokenEstimate: finiteOrNull(lb?.tokenEstimate),
        wordCount: null,
        tags: Array.isArray(lb?.tags) ? lb.tags.map(t => t?.name || t?.slug).filter(Boolean) : [],
        nsfw: lb?.rating === 'nsfw',
        createdAt: lb?.sourceCreatedAt || lb?.sourceUpdatedAt || null,
        stats: {},
        characterCount: chars,
        url: id ? `${SITE}/lorebooks/${encodeURIComponent(id)}` : null,
        path: id || null,
    };
}

/**
 * DataCat's entries as a V2 character_book. Its entries are already SillyTavern-shaped; the
 * JanitorAI-only fields ride extensions.datacat so nothing is dropped.
 */
export function datacatLorebookToBook(lb, fallbackName = '') {
    const source = Array.isArray(lb?.entries) ? lb.entries : [];
    const entries = source.filter(e => e && typeof e === 'object').map((e, i) => {
        const probability = finiteOrNull(e.probability) ?? 100;
        const secondary = keyList(e.keysecondary, e.keysecondaryRaw);
        const title = String(e.comment || e.name || '').trim();
        return {
            id: finiteOrNull(e.id) ?? i + 1,
            keys: keyList(e.key, e.keysRaw || e.keywordsRaw),
            secondary_keys: secondary,
            content: String(e.content || ''),
            enabled: e.enabled !== false,
            constant: e.constant === true,
            selective: secondary.length > 0,
            case_sensitive: e.case_sensitive === true,
            insertion_order: finiteOrNull(e.insertion_order) ?? (i + 1) * 100,
            priority: finiteOrNull(e.priority) ?? 10,
            name: title,
            comment: title,
            position: 'before_char',
            extensions: {
                position: 0,
                probability,
                useProbability: probability < 100,
                selectiveLogic: finiteOrNull(e.selectiveLogic) ?? 0,
                group_weight: finiteOrNull(e.groupWeight) ?? 100,
                datacat: {
                    category: e.category || null,
                    activationMode: e.activationMode || null,
                    activationScript: e.activationScript || '',
                    minMessages: finiteOrNull(e.minMessages) ?? 0,
                    inclusionGroup: e.inclusionGroupRaw || '',
                    keyMatchPriority: e.keyMatchPriority === true,
                    prioritizeInclusion: e.prioritizeInclusion === true,
                },
            },
        };
    });
    return {
        name: String(lb?.title || fallbackName || '').trim(),
        description: String(lb?.description || ''),
        scan_depth: 4,
        token_budget: 2048,
        recursive_scanning: false,
        extensions: { datacat: { id: lb?.id || null, creator: lb?.creator?.name || null } },
        entries,
    };
}

export const datacatLorebooks = {
    sortOptions: DATACAT_LOREBOOK_SORTS.map(value => ({ value, label: SORT_LABELS[value] })),
    defaultSort: 'popular',
    // no nsfw key: DataCat rates every JanitorAI lorebook nsfw and takes no rating filter, so a SFW switch would empty the grid
    async fetchPage({ query = '', sort = 'popular', page = 1, limit = 48 } = {}) {
        const data = await fetchDatacatLorebooks({ q: query, sort, limit, offset: (page - 1) * limit });
        const hits = data.lorebooks.map(normalizeDatacatLorebook);
        return { hits, hasMore: data.hasMore, total: data.totalCount || null };
    },
    async fetchBook(hit) {
        const lb = await fetchDatacatLorebook(hit.id);
        const book = datacatLorebookToBook(lb, hit.name);
        if (!book.entries.length) throw new Error('this lorebook carries no entries');
        return { book, name: book.name || hit.name };
    },
};
