const { getConfig } = require('../config/env');
const {
    stripTokenMurahCheapPrefix,
    toCanonicalTokenMurahId,
    isUncensoredName,
    normalizeModelKey,
    buildCuratedAliasIndex,
    loadPricingOverrides
} = require('../config/model-aliases');
const {
    parseUnoRouterPricing,
    parseTokenMurahPricing,
    parseXkiroPricing,
    computeUnifiedPricing,
    hasValidModelPricing
} = require('./pricing.service');
const { buildImageHubCatalogEntries } = require('./image-hub.service');

let catalogState = {
    lastSyncedAt: null,
    syncError: null,
    models: [],
    byCanonicalId: new Map(),
    byAliasLower: new Map(),
    byNormalizedKey: new Map(),
    stats: {
        unorouterCount: 0,
        tokenmurahCount: 0,
        xkiroCount: 0,
        totalCanonical: 0,
        mappedCrossProvider: 0
    }
};

let inflightSync = null;

function safeJsonParse(raw) {
    if (!raw) return null;
    if (typeof raw === 'object') return raw;
    try {
        return JSON.parse(raw);
    } catch {
        return null;
    }
}

function isUncensoredModel(model) {
    if (!model) return false;
    if (typeof model === 'string') return isUncensoredName(model);
    if (isUncensoredName(model.id) || isUncensoredName(model.display_name) || isUncensoredName(model.name)) {
        return true;
    }
    const aliases = Array.isArray(model.aliases)
        ? model.aliases
        : model.aliases instanceof Set
            ? [...model.aliases]
            : [];
    return aliases.some(isUncensoredName);
}

function inferCategory(id, pricingMeta, unoModel, tmModel = null) {
    const lower = stripTokenMurahCheapPrefix(id).toLowerCase();
    const endpoints = unoModel?.supported_endpoint_types || pricingMeta?.supported_endpoint_types || [];
    const mode = String(pricingMeta?.metadata?.mode || '').toLowerCase();
    const tmCharge = String(tmModel?.pricing?.charge_type || '').toLowerCase();
    const tmMediaKeys = Object.keys(tmModel?.media_rates?.output_idr || {}).join(' ').toLowerCase();
    const tmModality = String(tmModel?.modality || tmModel?.category || tmModel?.type || '').toLowerCase();

    if (/embedding/i.test(lower)) return 'embedding';
    if (
        tmCharge === 'per_second' ||
        /\b(480p|720p|1080p)\b/.test(tmMediaKeys) ||
        /(^|[-_/])(video|seedance|wan-|koray|grok-video|sora)/i.test(lower)
    ) {
        return 'video';
    }
    if (
        mode === 'image' ||
        mode === 'image_generation' ||
        tmModality === 'image' ||
        endpoints.includes('aihorde') ||
        endpoints.includes('image-generation') ||
        /(^|[-_/])(image|imagen|flux|sdxl|stable-diffusion|seedream|illustrious|pony|animagine|dreamshaper|absolutereality|juggernaut|rev-animated|deliberate|albedobase|majicmix|anything|hassaku|autismmix|nano-banana|gpt-4o-image|gpt-image|agnes-image|ideogram|dall-e|recraft|midjourney|z-image|muse-image|grok-imagine-image)/i.test(lower)
    ) {
        return 'image';
    }
    if (/(whisper|tts|speech|audio)/i.test(lower)) return 'audio';
    return 'chat';
}

function inferContextLength(id, pricingMeta) {
    const meta = pricingMeta?.metadata || {};
    const explicitCtx = Number(meta.contextLength || meta.context_length || meta.maxContextTokens || 0);
    if (explicitCtx > 0) return explicitCtx;
    const lower = String(id || '').toLowerCase();
    if (lower.includes('[1m]') || /gemini-/.test(lower)) return 1000000;
    if (/claude-/.test(lower)) return 200000;
    if (/(gpt-4o|gpt-5|gpt-6|o1|o3|o4|deepseek|qwen|glm|kimi|grok)/.test(lower)) return 128000;
    if (/embedding|image|flux|sdxl|seedream|whisper|tts/.test(lower)) return 4096;
    return 32768;
}

function inferMaxCompletionTokens(category, pricingMeta) {
    const meta = pricingMeta?.metadata || {};
    const explicit = Number(meta.maxOutputTokens || meta.max_completion_tokens || 0);
    if (explicit > 0) return explicit;
    return category === 'chat' ? 16384 : 4096;
}

function inferModelOwner(id, rawOwner) {
    const raw = String(rawOwner || '').trim();
    if (raw && !/(unorouter|tokenmurah|xkiro|new-api|one-api)/i.test(raw)) {
        return raw;
    }
    const lower = stripTokenMurahCheapPrefix(id).toLowerCase();
    if (lower.includes('/')) {
        const prefix = lower.split('/')[0].trim();
        if (prefix && !/(unorouter|tokenmurah|xkiro|c)/i.test(prefix)) return prefix;
    }
    if (/^claude-/.test(lower)) return 'anthropic';
    if (/^(gpt-|o1|o3|o4|chatgpt|dall-e|whisper|tts|sora)/.test(lower)) return 'openai';
    if (/^(gemini-|gemma-|google-imagen|imagen|nano-banana)/.test(lower)) return 'google';
    if (/^deepseek-/.test(lower)) return 'deepseek';
    if (/^qwen/.test(lower)) return 'qwen';
    if (/^(llama|meta-|muse-)/.test(lower)) return 'meta';
    if (/^grok-/.test(lower)) return 'xai';
    if (/^kimi-|^moonshot/.test(lower)) return 'moonshot';
    if (/^mistral|^codestral|^pixtral/.test(lower)) return 'mistral';
    if (/^flux/.test(lower)) return 'black-forest-labs';
    if (/^ideogram/.test(lower)) return 'ideogram';
    if (/^(z-image|wan-)/.test(lower)) return 'alibaba';
    if (/^(seedream|seedance|doubao)/.test(lower)) return 'bytedance';
    if (/^glm-/.test(lower)) return 'zhipu';
    if (/^minimax/.test(lower)) return 'minimax';
    return 'shiroko';
}

function isModelHighAvailability(model) {
    if (model?.high_availability !== undefined) return Boolean(model.high_availability);
    const p = model?.providers || {};
    const aiGatewayCount = [p.unorouter, p.tokenmurah, p.xkiro].filter(Boolean).length;
    const tmTargetCount = Array.isArray(p.tokenmurah?.targets)
        ? p.tokenmurah.targets.length
        : (p.tokenmurah ? 1 : 0);
    const hasHubAndCloud = Boolean(p.imageHub && (p.unorouter || p.tokenmurah));
    return Boolean(aiGatewayCount >= 2 || tmTargetCount >= 2 || hasHubAndCloud || (p.imageHub?.hasCivitai && p.imageHub?.hasHorde));
}

function getPublicCatalogStats(state = catalogState) {
    const models = (Array.isArray(state?.models) ? state.models : []).filter(hasValidModelPricing);
    let chatModels = 0;
    let imageModels = 0;
    let embeddingModels = 0;
    let freeModels = 0;
    let uncensoredModels = 0;
    let highAvailabilityCount = 0;

    for (const m of models) {
        if (m.category === 'chat') chatModels += 1;
        else if (m.category === 'image') imageModels += 1;
        else if (m.category === 'embedding') embeddingModels += 1;
        if (m.pricing?.isFree) freeModels += 1;
        if (isUncensoredModel(m)) uncensoredModels += 1;
        if (isModelHighAvailability(m)) highAvailabilityCount += 1;
    }

    return {
        totalModels: models.length,
        chatModels,
        imageModels,
        embeddingModels,
        freeModels,
        uncensoredModels,
        highAvailabilityCount
    };
}

function buildCapabilities(id, category, pricingMeta, unoModel, tmModel, xkModel = null) {
    const meta = pricingMeta?.metadata || {};
    const xkCaps = xkModel?.capabilities || {};
    const inputMod = Array.isArray(meta.inputModalities)
        ? meta.inputModalities.map(v => String(v).toLowerCase())
        : ['text'];
    const outputMod = Array.isArray(meta.outputModalities)
        ? meta.outputModalities.map(v => String(v).toLowerCase())
        : [category === 'image' ? 'image' : 'text'];
    const endpoints = unoModel?.supported_endpoint_types || pricingMeta?.supported_endpoint_types || (xkModel ? ['openai', 'anthropic'] : ['openai']);

    const lower = stripTokenMurahCheapPrefix(id).toLowerCase();
    const visionCapable =
        xkCaps.vision === true ||
        inputMod.includes('image') ||
        /(gpt-4o|gpt-5|gpt-6|claude-sonnet|claude-opus|claude-haiku|claude-fable|gemini-|qwen.*vl|qwen.*omni|glm-5v|minimax|aya-vision|command-a-vision)/i.test(lower);
    const toolsCapable =
        xkCaps.tools !== undefined
            ? Boolean(xkCaps.tools)
            : (category === 'chat' &&
                !endpoints.includes('aihorde') &&
                !/(embedding|tts|whisper)/i.test(lower));
    const reasoningCapable =
        xkCaps.reasoning !== undefined
            ? Boolean(xkCaps.reasoning)
            : /(thinking|reasoner|deepseek-r1|deepseek-v4|o1|o3|o4|claude-opus|claude-sonnet|gpt-5|gpt-6|gemini-3|gemini-4|grok-4|qwen3|qwen4|glm-5)/i.test(lower);

    return {
        category,
        inputModalities: [...new Set(visionCapable ? [...inputMod, 'image'] : inputMod)],
        outputModalities: outputMod,
        supportsStreaming: category === 'chat',
        supportsTools: toolsCapable,
        supportsVision: visionCapable,
        supportsReasoning: reasoningCapable,
        supportsImg2Img: category === 'image' && Boolean(meta.imageParams?.supportsSeedImage || tmModel?.media_rates?.reference_image_idr || /(gemini-.*image|gpt-image|gpt-4o-image|seedream|nano-banana|grok-imagine-image)/i.test(lower)),
        isUncensored: isUncensoredName(id) || isUncensoredName(tmModel?.display_name),
        endpoints
    };
}

async function fetchJsonWithTimeout(url, headers = {}, timeoutMs = 20000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const res = await fetch(url, { headers, signal: controller.signal });
        if (!res.ok) {
            const text = await res.text().catch(() => '');
            throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`);
        }
        return await res.json();
    } finally {
        clearTimeout(timer);
    }
}

function buildCatalogFromRaw({
    unoModels = [],
    unoPricingData = null,
    tmRegularModels = [],
    tmCheapModels = [],
    xkiroModels = [],
    config = getConfig()
}) {
    const overridesMap = loadPricingOverrides();
    const curatedIndex = buildCuratedAliasIndex();

    const unoPricingRows = Array.isArray(unoPricingData?.data) ? unoPricingData.data : [];
    const groupRatioMap = unoPricingData?.group_ratio || {};
    const unoPricingByName = new Map();
    for (const row of unoPricingRows) {
        if (!row?.model_name) continue;
        unoPricingByName.set(row.model_name, {
            ...row,
            metadata: safeJsonParse(row.metadata) || {}
        });
    }

    // Merge TokenMurah regular + cheap model lists while preserving source key tier
    const tmById = new Map();
    const tmCombinedRaw = [
        ...tmRegularModels.map(m => ({ ...m, _sourceKeyTier: m?.key_tier || 'performance' })),
        ...tmCheapModels.map(m => ({ ...m, _sourceKeyTier: m?.key_tier || 'cheap' }))
    ];
    for (const m of tmCombinedRaw) {
        const id = String(m?.id || m?.name || '').trim();
        if (!id) continue;
        if (!tmById.has(id)) {
            tmById.set(id, m);
        }
    }

    const getTmTargetSortScore = (target) => {
        const p = target?.pricing;
        if (!p) return Number.MAX_SAFE_INTEGER;
        if (p.isFree) return 0;
        if (p.chargeType === 'per_request' || p.chargeType === 'per_second') {
            return Number(p.perRequestIdr || 0) > 0 ? Number(p.perRequestIdr) : Number.MAX_SAFE_INTEGER;
        }
        const tokSum = Number(p.inputIdrPer1M || 0) + Number(p.outputIdrPer1M || 0);
        return tokSum > 0 ? tokSum : Number.MAX_SAFE_INTEGER;
    };

    const attachTokenMurahTarget = (entry, target) => {
        const existingTargets = Array.isArray(entry.providers.tokenmurah?.targets)
            ? [...entry.providers.tokenmurah.targets]
            : (entry.providers.tokenmurah?.id ? [{
                id: entry.providers.tokenmurah.id,
                keyTier: entry.providers.tokenmurah.keyTier || 'performance',
                displayName: entry.providers.tokenmurah.displayName || entry.providers.tokenmurah.id,
                pricing: entry.providers.tokenmurah.pricing || null
            }] : []);

        const sig = `${target.id}|${target.keyTier}`;
        if (!existingTargets.some(t => `${t.id}|${t.keyTier}` === sig)) {
            existingTargets.push(target);
        }

        existingTargets.sort((a, b) => {
            const diff = getTmTargetSortScore(a) - getTmTargetSortScore(b);
            if (diff !== 0) return diff;
            // On equal price, prefer performance over cheap
            const rankA = String(a.keyTier).toLowerCase() === 'performance' ? 0 : 1;
            const rankB = String(b.keyTier).toLowerCase() === 'performance' ? 0 : 1;
            return rankA - rankB;
        });

        const primary = existingTargets[0];
        entry.providers.tokenmurah = {
            id: primary.id,
            keyTier: primary.keyTier,
            displayName: primary.displayName,
            pricing: primary.pricing,
            targets: existingTargets
        };
        entry._tmPricing = primary.pricing;
    };

    const entries = [];
    const byCanonicalId = new Map();
    const byAliasLower = new Map();
    const byNormalizedKey = new Map();

    const registerAliases = (entry, aliases = []) => {
        for (const a of aliases) {
            const raw = String(a || '').trim();
            if (!raw) continue;
            const lower = raw.toLowerCase();
            if (!byAliasLower.has(lower)) byAliasLower.set(lower, entry);
            const spaceDash = lower.replace(/\s+/g, '-');
            if (!byAliasLower.has(spaceDash)) byAliasLower.set(spaceDash, entry);
            const norm = normalizeModelKey(raw);
            if (norm !== '|' && !byNormalizedKey.has(norm)) {
                byNormalizedKey.set(norm, entry);
            }
            if (raw.includes('/')) {
                const tail = raw.slice(raw.indexOf('/') + 1).trim();
                if (tail) {
                    const tailLower = tail.toLowerCase();
                    if (!byAliasLower.has(tailLower)) byAliasLower.set(tailLower, entry);
                    const tailNorm = normalizeModelKey(tail);
                    if (tailNorm !== '|' && !byNormalizedKey.has(tailNorm)) {
                        byNormalizedKey.set(tailNorm, entry);
                    }
                }
            }
        }
    };

    // 1. Ingest UnoRouter models as canonical entries (excluding UnoRouter free models unless explicitly enabled)
    let unoIngestedCount = 0;
    for (const m of unoModels) {
        const id = String(m?.id || m?.name || '').trim();
        if (!id) continue;

        const pricingRow = unoPricingByName.get(id) || null;
        const unoPricing = pricingRow
            ? parseUnoRouterPricing(pricingRow, groupRatioMap, config)
            : id.toLowerCase().includes(':free')
                ? parseUnoRouterPricing({ model_name: id, is_free: true, quota_type: 0, model_ratio: 0 }, groupRatioMap, config)
                : null;

        const isUnoFree =
            id.toLowerCase().includes(':free') ||
            m?.is_free === true ||
            pricingRow?.is_free === true ||
            unoPricing?.isFree === true;

        if (isUnoFree && !config.unoRouterIncludeFreeModels) {
            continue;
        }

        const category = inferCategory(id, pricingRow, m);
        const capabilities = buildCapabilities(id, category, pricingRow, m, null);
        const contextLength = inferContextLength(id, pricingRow);
        const maxCompletionTokens = inferMaxCompletionTokens(category, pricingRow);
        const curatedAliases = curatedIndex.get(id.toLowerCase()) || [];

        const entry = {
            id,
            object: 'model',
            created: Number(m.created || Math.floor(Date.now() / 1000)),
            owned_by: inferModelOwner(id, m.owned_by || pricingRow?.owner_by),
            display_name: id,
            description: pricingRow?.description || '',
            category,
            context_length: contextLength,
            max_completion_tokens: maxCompletionTokens,
            capabilities,
            aliases: new Set([id, ...curatedAliases]),
            providers: {
                unorouter: {
                    id,
                    pricing: unoPricing
                },
                tokenmurah: null,
                xkiro: null
            },
            _unoPricing: unoPricing,
            _tmPricing: null,
            _xkPricing: null,
            pricing: null
        };

        entries.push(entry);
        byCanonicalId.set(id, entry);
        registerAliases(entry, [id, ...curatedAliases]);
        unoIngestedCount += 1;
    }

    // 2. Match TokenMurah models to existing UnoRouter canonical entries or create TokenMurah-only entries
    let mappedCrossProvider = 0;
    for (const tmModel of tmById.values()) {
        const tmId = String(tmModel.id || tmModel.name || '').trim();
        const cleanTmId = toCanonicalTokenMurahId(tmId);
        const tmLower = tmId.toLowerCase();
        const cleanLower = cleanTmId.toLowerCase();
        const tmNorm = normalizeModelKey(tmId);
        const tmPricing = parseTokenMurahPricing(tmModel, config);
        if (!tmPricing) continue;

        const tmCategory = inferCategory(cleanTmId, null, null, tmModel);
        const tmIsUncensored = isUncensoredName(tmId) || isUncensoredName(tmModel.display_name);
        const tmKeyTier = String(tmModel.key_tier || tmModel._sourceKeyTier || 'performance').toLowerCase();
        const tmTarget = {
            id: tmId,
            keyTier: tmKeyTier,
            displayName: tmModel.display_name || cleanTmId,
            pricing: tmPricing
        };

        let matchedEntry =
            byCanonicalId.get(tmId) ||
            byCanonicalId.get(cleanTmId) ||
            byAliasLower.get(tmLower) ||
            byAliasLower.get(cleanLower) ||
            null;

        if (!matchedEntry) {
            const curatedGroup = curatedIndex.get(tmLower) || curatedIndex.get(cleanLower);
            if (curatedGroup) {
                for (const candidate of curatedGroup) {
                    matchedEntry = byAliasLower.get(candidate.toLowerCase());
                    if (matchedEntry) break;
                }
            }
        }

        if (!matchedEntry && tmNorm !== '|') {
            matchedEntry = byNormalizedKey.get(tmNorm) || null;
        }

        if (matchedEntry) {
            const entryIsUncensored = isUncensoredModel(matchedEntry);
            // Strictly prevent merging uncensored with non-uncensored or across different categories
            if (tmIsUncensored !== entryIsUncensored || matchedEntry.category !== tmCategory) {
                matchedEntry = null;
            }
            // Keep uncensored image models strictly separate (do not merge duplicate uncensored image models)
            if (matchedEntry && tmCategory === 'image' && (tmIsUncensored || entryIsUncensored)) {
                matchedEntry = null;
            }
        }

        if (matchedEntry) {
            if (!matchedEntry.providers.tokenmurah && matchedEntry.providers.unorouter) {
                mappedCrossProvider += 1;
            }
            attachTokenMurahTarget(matchedEntry, tmTarget);
            matchedEntry.aliases.add(tmId);
            if (cleanTmId !== tmId) matchedEntry.aliases.add(cleanTmId);
            if (tmModel.display_name) matchedEntry.aliases.add(tmModel.display_name);
            registerAliases(matchedEntry, [tmId, cleanTmId, tmModel.display_name]);
            // Update img2img capability if TokenMurah specifies reference_image_idr
            if (tmModel.media_rates?.reference_image_idr) {
                matchedEntry.capabilities.supportsImg2Img = true;
            }
        } else {
            const curatedAliases = curatedIndex.get(cleanLower) || curatedIndex.get(tmLower) || [];
            let canonicalId = (!tmIsUncensored && curatedAliases.length) ? curatedAliases[0] : cleanTmId;
            if (byCanonicalId.has(canonicalId)) {
                canonicalId = byCanonicalId.has(cleanTmId) ? tmId : cleanTmId;
            }

            const capabilities = buildCapabilities(canonicalId, tmCategory, null, null, tmModel);
            const contextLength = inferContextLength(canonicalId, null);
            const maxCompletionTokens = inferMaxCompletionTokens(tmCategory, null);
            const entry = {
                id: canonicalId,
                object: 'model',
                created: Number(tmModel.created || Math.floor(Date.now() / 1000)),
                owned_by: inferModelOwner(canonicalId, tmModel.owned_by),
                display_name: tmModel.display_name || canonicalId,
                description: '',
                category: tmCategory,
                context_length: contextLength,
                max_completion_tokens: maxCompletionTokens,
                capabilities,
                aliases: new Set([canonicalId, tmId, ...(cleanTmId !== canonicalId ? [cleanTmId] : []), ...curatedAliases]),
                providers: {
                    unorouter: null,
                    tokenmurah: {
                        id: tmTarget.id,
                        keyTier: tmTarget.keyTier,
                        displayName: tmTarget.displayName,
                        pricing: tmTarget.pricing,
                        targets: [tmTarget]
                    },
                    xkiro: null
                },
                _unoPricing: null,
                _tmPricing: tmPricing,
                _xkPricing: null,
                pricing: null
            };
            entries.push(entry);
            byCanonicalId.set(canonicalId, entry);
            registerAliases(entry, [canonicalId, tmId, cleanTmId, tmModel.display_name, ...curatedAliases]);
        }
    }

    // 2.5. Ingest available xKiro models (free tier models + any unlocked paid models)
    let xkiroIngestedCount = 0;
    const isEntryCurrentlyFree = (entry) => {
        const list = [entry?._unoPricing, entry?._tmPricing, entry?._xkPricing].filter(Boolean);
        return list.length > 0 && list.every(p => p.isFree);
    };

    for (const xkModel of xkiroModels) {
        const xkId = String(xkModel?.id || xkModel?.name || '').trim();
        if (!xkId) continue;
        // Skip models that this xKiro key cannot access (e.g. payment_required / plan_tier_too_low)
        if (xkModel?.access && xkModel.access.available === false) continue;

        const xkPricing = parseXkiroPricing(xkModel, config);
        if (!xkPricing) continue;

        const xkLower = xkId.toLowerCase();
        const canonicalXkId = xkPricing.isFree && !xkLower.includes(':free')
            ? `${xkId}:free`
            : xkId;
        const canonicalXkLower = canonicalXkId.toLowerCase();
        const xkNorm = normalizeModelKey(canonicalXkId);

        let matchedEntry = byCanonicalId.get(canonicalXkId) || byCanonicalId.get(xkId) || byAliasLower.get(canonicalXkLower) || byAliasLower.get(xkLower) || null;
        if (!matchedEntry && xkNorm !== '|') {
            matchedEntry = byNormalizedKey.get(xkNorm) || null;
        }
        // Strictly prevent merging a free model with a paid model (or vice versa)
        if (matchedEntry && isEntryCurrentlyFree(matchedEntry) !== Boolean(xkPricing.isFree)) {
            matchedEntry = null;
        }

        const extraAliases = canonicalXkId !== xkId ? [xkId] : [];

        if (matchedEntry) {
            if (!matchedEntry.providers.xkiro) {
                mappedCrossProvider += 1;
            }
            matchedEntry.providers.xkiro = {
                id: xkId,
                displayName: xkModel.display_name || canonicalXkId,
                pricing: xkPricing
            };
            matchedEntry._xkPricing = xkPricing;
            matchedEntry.aliases.add(canonicalXkId);
            matchedEntry.aliases.add(xkId);
            if (xkModel.display_name) matchedEntry.aliases.add(xkModel.display_name);
            registerAliases(matchedEntry, [canonicalXkId, xkId, xkModel.display_name]);
        } else {
            const modality = String(xkModel.modality || '').toLowerCase();
            const category = ['chat', 'image', 'embedding', 'audio', 'video'].includes(modality)
                ? modality
                : inferCategory(xkId, null, null);
            const capabilities = buildCapabilities(xkId, category, null, null, null, xkModel);
            const contextLength = Number(xkModel.context_length || xkModel.effective_context_length || 0) || inferContextLength(xkId, null);
            const maxCompletionTokens = Number(xkModel.max_output_tokens || 0) || inferMaxCompletionTokens(category, null);
            const curatedAliases = curatedIndex.get(canonicalXkLower) || curatedIndex.get(xkLower) || [];

            const entry = {
                id: canonicalXkId,
                object: 'model',
                created: Number(xkModel.created || Math.floor(Date.now() / 1000)),
                owned_by: inferModelOwner(canonicalXkId, xkModel.owned_by),
                display_name: xkModel.display_name || canonicalXkId,
                description: xkModel.description || (xkPricing.isFree ? 'Free AI model via Shiroko Gateway (daily per-user quota applies)' : ''),
                category,
                context_length: contextLength,
                max_completion_tokens: maxCompletionTokens,
                capabilities,
                aliases: new Set([canonicalXkId, ...extraAliases, ...(xkModel.display_name ? [xkModel.display_name] : []), ...curatedAliases]),
                providers: {
                    unorouter: null,
                    tokenmurah: null,
                    xkiro: {
                        id: xkId,
                        displayName: xkModel.display_name || canonicalXkId,
                        pricing: xkPricing
                    }
                },
                _unoPricing: null,
                _tmPricing: null,
                _xkPricing: xkPricing,
                pricing: null
            };
            entries.push(entry);
            byCanonicalId.set(canonicalXkId, entry);
            registerAliases(entry, [canonicalXkId, ...extraAliases, xkModel.display_name, ...curatedAliases]);
        }
        xkiroIngestedCount += 1;
    }

    // 3. Compute unified pricing for every canonical entry
    const finalizedModels = entries.map(entry => {
        const unified = computeUnifiedPricing(
            entry._unoPricing,
            entry._tmPricing,
            config,
            entry.id,
            overridesMap,
            entry._xkPricing
        );
        const finalized = {
            id: entry.id,
            object: 'model',
            created: entry.created,
            owned_by: entry.owned_by,
            display_name: entry.display_name,
            description: entry.description,
            category: entry.category,
            context_length: entry.context_length,
            max_completion_tokens: entry.max_completion_tokens,
            capabilities: entry.capabilities,
            aliases: [...entry.aliases].filter(Boolean),
            providers: entry.providers,
            pricing: unified
        };
        return finalized;
    });

    // Append curated AI Image Hub models (Civitai + AI Horde community fallback)
    // If an identical non-uncensored image model already exists in cloud catalog, attach Image Hub as fallback
    const finalizedById = new Map(finalizedModels.map(m => [m.id, m]));
    for (const hubEntry of buildImageHubCatalogEntries(config)) {
        const existing = finalizedById.get(hubEntry.id);
        if (!existing) {
            finalizedModels.push(hubEntry);
            finalizedById.set(hubEntry.id, hubEntry);
        } else if (existing.category === 'image' && !isUncensoredModel(existing) && !isUncensoredModel(hubEntry)) {
            existing.providers.imageHub = hubEntry.providers.imageHub;
            existing.aliases = [...new Set([...(existing.aliases || []), ...(hubEntry.aliases || [])])];
            existing.high_availability = isModelHighAvailability(existing);
        }
    }

    // Rebind lookup maps to finalized immutable-shape objects
    const finalCanonical = new Map();
    const finalAliasLower = new Map();
    const finalNormalized = new Map();
    for (const model of finalizedModels) {
        finalCanonical.set(model.id, model);
        for (const a of [model.id, ...model.aliases]) {
            const lower = String(a).toLowerCase();
            if (!finalAliasLower.has(lower)) finalAliasLower.set(lower, model);
            const dash = lower.replace(/\s+/g, '-');
            if (!finalAliasLower.has(dash)) finalAliasLower.set(dash, model);
            const norm = normalizeModelKey(a);
            if (norm !== '|' && !finalNormalized.has(norm)) {
                finalNormalized.set(norm, model);
            }
        }
    }

    return {
        models: finalizedModels,
        byCanonicalId: finalCanonical,
        byAliasLower: finalAliasLower,
        byNormalizedKey: finalNormalized,
        stats: {
            unorouterCount: unoIngestedCount,
            tokenmurahCount: tmById.size,
            xkiroCount: xkiroIngestedCount,
            totalCanonical: finalizedModels.length,
            mappedCrossProvider
        }
    };
}

async function syncCatalog({ force = false } = {}) {
    if (inflightSync && !force) return inflightSync;

    const run = async () => {
        const config = getConfig();
        const tasks = [];

        if (config.unoRouterKeys.length) {
            const unoKey = config.unoRouterKeys[0];
            tasks.push(
                fetchJsonWithTimeout(`${config.unoRouterBaseUrl}/models`, {
                    Authorization: `Bearer ${unoKey}`
                }).catch(err => ({ _err: err.message }))
            );
            tasks.push(
                fetchJsonWithTimeout(`${config.unoRouterOrigin}/api/pricing`, {
                    Authorization: `Bearer ${unoKey}`
                }).catch(() => null)
            );
        } else {
            tasks.push(Promise.resolve({ data: [] }), Promise.resolve(null));
        }

        if (config.tokenMurahRegularKeys.length) {
            tasks.push(
                fetchJsonWithTimeout(`${config.tokenMurahBaseUrl}/models`, {
                    Authorization: `Bearer ${config.tokenMurahRegularKeys[0]}`
                }).catch(err => ({ _err: err.message }))
            );
        } else {
            tasks.push(Promise.resolve({ data: [] }));
        }

        if (config.tokenMurahCheapKeys.length) {
            tasks.push(
                fetchJsonWithTimeout(`${config.tokenMurahBaseUrl}/models`, {
                    Authorization: `Bearer ${config.tokenMurahCheapKeys[0]}`
                }).catch(err => ({ _err: err.message }))
            );
        } else {
            tasks.push(Promise.resolve({ data: [] }));
        }

        if (config.xkiroKeys.length) {
            tasks.push(
                fetchJsonWithTimeout(`${config.xkiroBaseUrl}/models`, {
                    Authorization: `Bearer ${config.xkiroKeys[0]}`
                }).catch(err => ({ _err: err.message }))
            );
        } else {
            tasks.push(Promise.resolve({ data: [] }));
        }

        const [unoModelsRes, unoPricingRes, tmRegRes, tmCheapRes, xkiroRes] = await Promise.all(tasks);

        const unoModels = Array.isArray(unoModelsRes?.data) ? unoModelsRes.data : [];
        const tmRegModels = Array.isArray(tmRegRes?.data) ? tmRegRes.data : [];
        const tmCheapModels = Array.isArray(tmCheapRes?.data) ? tmCheapRes.data : [];
        const xkiroModels = Array.isArray(xkiroRes?.data) ? xkiroRes.data : [];

        if (!unoModels.length && !tmRegModels.length && !tmCheapModels.length && !xkiroModels.length && catalogState.models.length) {
            catalogState.syncError = unoModelsRes?._err || tmRegRes?._err || xkiroRes?._err || 'No models returned during sync';
            return catalogState;
        }

        const built = buildCatalogFromRaw({
            unoModels,
            unoPricingData: unoPricingRes,
            tmRegularModels: tmRegModels,
            tmCheapModels,
            xkiroModels,
            config
        });

        catalogState = {
            lastSyncedAt: new Date().toISOString(),
            syncError: unoModelsRes?._err || xkiroRes?._err || null,
            ...built
        };

        return catalogState;
    };

    inflightSync = run().finally(() => {
        inflightSync = null;
    });

    return inflightSync;
}

function setCatalogForTest(rawPayload) {
    const built = buildCatalogFromRaw(rawPayload);
    catalogState = {
        lastSyncedAt: new Date().toISOString(),
        syncError: null,
        ...built
    };
    return catalogState;
}

function getCatalogState() {
    return catalogState;
}

/**
 * Resolve any requested model name or alias to a canonical catalog model.
 * Falls back to a safe passthrough descriptor so newly added upstream models still work.
 */
function resolveModel(requestedId) {
    const raw = String(requestedId || '').trim();
    if (!raw) return null;

    const exact = catalogState.byCanonicalId.get(raw);
    if (exact) return exact;

    const lower = raw.toLowerCase();
    const byAlias = catalogState.byAliasLower.get(lower) || catalogState.byAliasLower.get(lower.replace(/\s+/g, '-'));
    if (byAlias) return byAlias;

    const norm = normalizeModelKey(raw);
    if (norm !== '|') {
        const byNorm = catalogState.byNormalizedKey.get(norm);
        if (byNorm) return byNorm;
    }

    if (raw.includes('/')) {
        const tail = raw.slice(raw.indexOf('/') + 1).trim();
        if (tail) {
            const tailLower = tail.toLowerCase();
            const byTailAlias = catalogState.byAliasLower.get(tailLower) || catalogState.byAliasLower.get(tailLower.replace(/\s+/g, '-'));
            if (byTailAlias) return byTailAlias;
            const tailNorm = normalizeModelKey(tail);
            if (tailNorm !== '|') {
                const byTailNorm = catalogState.byNormalizedKey.get(tailNorm);
                if (byTailNorm) return byTailNorm;
            }
        }
    }

    const category = inferCategory(raw, null, null);
    return {
        id: raw,
        object: 'model',
        created: Math.floor(Date.now() / 1000),
        owned_by: 'passthrough',
        display_name: raw,
        description: '',
        category,
        context_length: inferContextLength(raw, null),
        max_completion_tokens: inferMaxCompletionTokens(category, null),
        capabilities: buildCapabilities(raw, category, null, null, null),
        aliases: [raw],
        passthrough: true,
        providers: {
            unorouter: { id: raw, pricing: null },
            tokenmurah: null,
            xkiro: null
        },
        pricing: null
    };
}

function formatUsdPerTokenString(usdPer1M) {
    const val = Number(usdPer1M || 0) / 1_000_000;
    if (!Number.isFinite(val) || val <= 0) return '0';
    return val.toFixed(12).replace(/\.?0+$/, '') || '0';
}

function formatOpenAIModelItem(model) {
    const inputModalities = model.capabilities?.inputModalities || ['text'];
    const outputModalities = model.capabilities?.outputModalities || ['text'];
    const contextLength = model.context_length || inferContextLength(model.id, null);
    const maxCompletionTokens = model.max_completion_tokens || inferMaxCompletionTokens(model.category, null);
    const pricing = model.pricing || {};

    let supportedParameters = ['input'];
    if (model.category === 'chat') {
        supportedParameters = ['temperature', 'top_p', 'max_tokens', 'stream', 'stop'];
        if (model.capabilities?.supportsTools) supportedParameters.push('tools', 'tool_choice');
        if (model.capabilities?.supportsReasoning) supportedParameters.push('reasoning', 'include_reasoning');
    } else if (model.category === 'image') {
        supportedParameters = ['prompt', 'n', 'size', 'quality', 'response_format'];
    } else if (model.category === 'embedding') {
        supportedParameters = ['input', 'encoding_format', 'dimensions'];
    }

    return {
        id: model.id,
        name: model.display_name || model.id,
        object: 'model',
        created: model.created,
        owned_by: model.owned_by,
        description: model.description || '',
        category: model.category,
        context_length: contextLength,
        architecture: {
            modality: `${inputModalities.join('+')}->${outputModalities.join('+')}`,
            input_modalities: inputModalities,
            output_modalities: outputModalities
        },
        top_provider: {
            context_length: contextLength,
            max_completion_tokens: maxCompletionTokens,
            is_moderated: false
        },
        supported_parameters: supportedParameters,
        aliases: model.aliases,
        is_uncensored: isUncensoredModel(model),
        high_availability: isModelHighAvailability(model),
        capabilities: model.capabilities,
        pricing: {
            prompt: formatUsdPerTokenString(pricing.inputUsdPer1M),
            completion: formatUsdPerTokenString(pricing.outputUsdPer1M),
            request: String(pricing.perRequestUsd || 0),
            image: model.category === 'image' ? String(pricing.perRequestUsd || 0) : '0',
            currency: pricing.currency || 'IDR',
            charge_type: pricing.chargeType || 'per_token',
            is_free: Boolean(pricing.isFree),
            input_idr_per_1m: pricing.inputIdrPer1M || 0,
            output_idr_per_1m: pricing.outputIdrPer1M || 0,
            cache_read_idr_per_1m: pricing.cacheReadIdrPer1M || 0,
            cache_write_idr_per_1m: pricing.cacheWriteIdrPer1M || 0,
            per_request_idr: pricing.perRequestIdr || 0,
            input_usd_per_1m: pricing.inputUsdPer1M || 0,
            output_usd_per_1m: pricing.outputUsdPer1M || 0,
            per_request_usd: pricing.perRequestUsd || 0
        }
    };
}

function getOpenAIModelList() {
    return {
        object: 'list',
        data: catalogState.models.filter(hasValidModelPricing).map(formatOpenAIModelItem)
    };
}

function getPublicPricingBlock(pricing) {
    if (!pricing) return null;
    return {
        currency: pricing.currency || 'IDR',
        chargeType: pricing.chargeType || 'per_token',
        isFree: Boolean(pricing.isFree),
        inputIdrPer1M: pricing.inputIdrPer1M || 0,
        outputIdrPer1M: pricing.outputIdrPer1M || 0,
        cacheReadIdrPer1M: pricing.cacheReadIdrPer1M || 0,
        cacheWriteIdrPer1M: pricing.cacheWriteIdrPer1M || 0,
        perRequestIdr: pricing.perRequestIdr || 0,
        inputUsdPer1M: pricing.inputUsdPer1M || 0,
        outputUsdPer1M: pricing.outputUsdPer1M || 0,
        perRequestUsd: pricing.perRequestUsd || 0
    };
}

function getPricingTable(filters = {}) {
    const q = String(filters.q || '').trim().toLowerCase();
    const type = String(filters.type || '').trim().toLowerCase();
    const haOnly = filters.ha === 'true' || filters.ha === true || filters.provider === 'both';
    const capability = String(filters.capability || '').trim().toLowerCase();
    const onlyFree = filters.free === 'true' || filters.free === true;
    const onlyUncensored = filters.uncensored === 'true' || filters.uncensored === true || type === 'uncensored';

    const items = catalogState.models
        .filter(m => {
            if (!hasValidModelPricing(m)) return false;
            if (q && !m.id.toLowerCase().includes(q) && !String(m.display_name || '').toLowerCase().includes(q) && !m.aliases.some(a => a.toLowerCase().includes(q))) return false;
            if (type && type !== 'uncensored' && m.category !== type) return false;
            if (onlyUncensored && !isUncensoredModel(m)) return false;
            if (haOnly && !isModelHighAvailability(m)) return false;
            if (capability === 'tools' && !m.capabilities?.supportsTools) return false;
            if (capability === 'vision' && !m.capabilities?.supportsVision) return false;
            if (capability === 'reasoning' && !m.capabilities?.supportsReasoning) return false;
            if (capability === 'img2img' && !m.capabilities?.supportsImg2Img) return false;
            if (onlyFree && !m.pricing?.isFree) return false;
            return true;
        })
        .map(m => ({
            id: m.id,
            display_name: m.display_name || m.id,
            owned_by: m.owned_by,
            category: m.category,
            is_uncensored: isUncensoredModel(m),
            context_length: m.context_length,
            aliases: m.aliases,
            high_availability: isModelHighAvailability(m),
            capabilities: m.capabilities,
            pricing: getPublicPricingBlock(m.pricing)
        }));

    return {
        lastSyncedAt: catalogState.lastSyncedAt,
        stats: getPublicCatalogStats(catalogState),
        count: items.length,
        models: items
    };
}

function buildOpenCodeConfig(baseUrl, apiKey = '{env:SHIROKO_API_KEY}') {
    const chatModels = {};
    for (const m of catalogState.models) {
        if (!hasValidModelPricing(m)) continue;
        if (m.category !== 'chat') continue;
        chatModels[m.id] = {
            name: m.display_name || m.id,
            tool_call: Boolean(m.capabilities.supportsTools),
            reasoning: Boolean(m.capabilities.supportsReasoning),
            attachment: Boolean(m.capabilities.supportsVision),
            modalities: {
                input: m.capabilities.inputModalities,
                output: m.capabilities.outputModalities
            }
        };
    }

    return {
        $schema: 'https://opencode.ai/config.json',
        provider: {
            shiroko: {
                npm: '@ai-sdk/openai-compatible',
                name: 'Shiroko AI Gateway',
                options: {
                    baseURL: `${String(baseUrl || '').replace(/\/+$/, '')}/v1`,
                    apiKey
                },
                models: chatModels
            }
        }
    };
}

module.exports = {
    syncCatalog,
    setCatalogForTest,
    buildCatalogFromRaw,
    getCatalogState,
    getPublicCatalogStats,
    isUncensoredModel,
    resolveModel,
    formatOpenAIModelItem,
    getOpenAIModelList,
    getPricingTable,
    buildOpenCodeConfig
};
