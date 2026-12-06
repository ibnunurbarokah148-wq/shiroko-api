const fs = require('fs');
const path = require('path');

const PRICING_OVERRIDES_PATH = path.join(__dirname, 'pricing-overrides.json');

/**
 * Curated equivalence groups across UnoRouter, TokenMurah, and friendly names.
 * The first entry or matched UnoRouter ID becomes canonical when synced.
 */
const CURATED_ALIAS_GROUPS = [
    ['claude-haiku-4-5-20251001', 'claude-haiku-4.5', 'claude-haiku-4-5'],
    ['claude-haiku-5-5', 'claude-haiku-5.5'],
    ['claude-sonnet-5-5', 'claude-sonnet-5.5'],
    ['claude-opus-4-5', 'claude-opus-4.5'],
    ['deepseek-v4.1-flash-1017', 'deepseek-v4.1-flash-1017-fast'],
    ['gpt-image-2', 'gpt-image-2-performance'],
    ['gpt-6-luna', 'gpt 6 luna'],
    ['gemini-3.1-flash-image', 'gemini-nano-banana-2.1'],
    ['gemini-3-pro-image', 'gemini-3-pro-image-preview']
];

const STRICT_QUALIFIERS = ['thinking', 'uncensored', 'abliterated', 'nsfw'];
const STRIPPABLE_MODIFIERS = ['fast', 'performance', 'preview', 'latest', 'tm'];

/**
 * Normalize a model identifier into `<base>|<sortedQualifiers>` so cross-provider
 * naming differences match while distinct tiers (:free, [1m], -thinking, -abliterated,
 * -uncensored, -nsfw) stay strictly separated.
 * @param {string} rawId
 * @returns {string}
 */
function normalizeModelKey(rawId) {
    let s = String(rawId || '').trim().toLowerCase();
    if (!s) return '|';

    s = s.replace(/[\s_]+/g, '-');

    const qualifiers = new Set();

    if (s.includes(':free')) {
        qualifiers.add(':free');
        s = s.replace(/:free/g, '');
    }

    if (s.includes('[1m]')) {
        qualifiers.add('[1m]');
        s = s.replace(/\[1m\]/g, '');
    }

    for (const q of STRICT_QUALIFIERS) {
        const re = new RegExp(`(?:^|-)${q}(?=$|-)`, 'g');
        if (re.test(s)) {
            qualifiers.add(q);
            s = s.replace(re, '');
        }
    }

    // Clean up separator noise after extracting qualifiers
    s = s.replace(/-{2,}/g, '-').replace(/^-+|-+$/g, '');

    // Strip trailing/embedded 8-digit date stamps like -20251001
    s = s.replace(/-20\d{6}(?=$|-)/g, '');

    // Strip non-semantic deployment suffixes
    for (const mod of STRIPPABLE_MODIFIERS) {
        const re = new RegExp(`(?:^|-)${mod}(?=$|-)`, 'g');
        s = s.replace(re, '');
    }

    s = s.replace(/-{2,}/g, '-').replace(/^-+|-+$/g, '');

    // Normalize digit-dash-digit version separators (e.g. 5-5 -> 5.5, 4-5 -> 4.5)
    s = s.replace(/(?<=\d)-(?=\d)/g, '.');

    return `${s}|${[...qualifiers].sort().join(',')}`;
}

/**
 * Build a lookup map from normalized/lowercased alias -> all aliases in the same curated group.
 * @returns {Map<string, string[]>}
 */
function buildCuratedAliasIndex() {
    const index = new Map();
    for (const group of CURATED_ALIAS_GROUPS) {
        for (const member of group) {
            const lower = member.toLowerCase();
            index.set(lower, group);
            const spaceToDash = lower.replace(/\s+/g, '-');
            index.set(spaceToDash, group);
        }
    }
    return index;
}

function loadPricingOverrides() {
    try {
        if (!fs.existsSync(PRICING_OVERRIDES_PATH)) return {};
        const raw = fs.readFileSync(PRICING_OVERRIDES_PATH, 'utf8');
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
        return {};
    }
}

module.exports = {
    CURATED_ALIAS_GROUPS,
    normalizeModelKey,
    buildCuratedAliasIndex,
    loadPricingOverrides
};
