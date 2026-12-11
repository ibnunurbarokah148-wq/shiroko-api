const { getConfig } = require('../config/env');
const { loadPricingOverrides } = require('../config/model-aliases');

function roundIdr(value, decimals = 4) {
    const n = Number(value || 0);
    if (!Number.isFinite(n) || n <= 0) return 0;
    const factor = 10 ** decimals;
    return Math.round(n * factor) / factor;
}

function roundUsd(value, decimals = 6) {
    const n = Number(value || 0);
    if (!Number.isFinite(n) || n <= 0) return 0;
    const factor = 10 ** decimals;
    return Math.round(n * factor) / factor;
}

/**
 * Parse UnoRouter `/api/pricing` item using New-API quota formula:
 * 1 USD = 500,000 quota units => model_ratio 1.0 = $2.00 / 1M input tokens.
 */
function parseUnoRouterPricing(pricingItem, groupRatioMap = {}, config = getConfig()) {
    if (!pricingItem) return null;
    const id = String(pricingItem.model_name || pricingItem.id || '');
    const usdToIdr = Number(config.usdToIdr || 18000);
    const quotaType = Number(pricingItem.quota_type || 0);
    const modelRatio = Number(pricingItem.model_ratio || 0);
    const completionRatio = Number(pricingItem.completion_ratio || 1);
    const modelPrice = Number(pricingItem.model_price || 0);

    const isFree =
        pricingItem.is_free === true ||
        id.toLowerCase().includes(':free');

    if (isFree) {
        return {
            provider: 'unorouter',
            chargeType: quotaType === 1 ? 'per_request' : 'per_token',
            isFree: true,
            groupRatio: { min: 0, avg: 0, max: 0, used: 0, mode: config.unoGroupRatioMode },
            inputUsdPer1M: 0,
            outputUsdPer1M: 0,
            inputIdrPer1M: 0,
            outputIdrPer1M: 0,
            cacheReadIdrPer1M: 0,
            cacheWriteIdrPer1M: 0,
            perRequestUsd: 0,
            perRequestIdr: 0
        };
    }

    const enableGroups = Array.isArray(pricingItem.enable_groups) ? pricingItem.enable_groups : [];
    const ratios = enableGroups
        .map(g => Number(groupRatioMap?.[g]))
        .filter(v => Number.isFinite(v) && v > 0);

    const minR = ratios.length ? Math.min(...ratios) : 1;
    const maxR = ratios.length ? Math.max(...ratios) : 1;
    const avgR = ratios.length ? ratios.reduce((a, b) => a + b, 0) / ratios.length : 1;

    const mode = config.unoGroupRatioMode || 'avg';
    const effectiveRatio = mode === 'min' ? minR : mode === 'max' ? maxR : avgR;

    if (quotaType === 1) {
        if (!Number.isFinite(modelPrice) || modelPrice <= 0) return null;
        const perRequestUsd = modelPrice * effectiveRatio;
        const perRequestIdr = perRequestUsd * usdToIdr;
        return {
            provider: 'unorouter',
            chargeType: 'per_request',
            isFree: false,
            groupRatio: {
                min: roundUsd(minR, 4),
                avg: roundUsd(avgR, 4),
                max: roundUsd(maxR, 4),
                used: roundUsd(effectiveRatio, 4),
                mode
            },
            inputUsdPer1M: 0,
            outputUsdPer1M: 0,
            inputIdrPer1M: 0,
            outputIdrPer1M: 0,
            cacheReadIdrPer1M: 0,
            cacheWriteIdrPer1M: 0,
            perRequestUsd: roundUsd(perRequestUsd),
            perRequestIdr: roundIdr(perRequestIdr)
        };
    }

    if (!Number.isFinite(modelRatio) || modelRatio <= 0) return null;
    const inputUsdPer1M = modelRatio * 2 * effectiveRatio;
    const outputUsdPer1M = modelRatio * completionRatio * 2 * effectiveRatio;
    const inputIdrPer1M = inputUsdPer1M * usdToIdr;
    const outputIdrPer1M = outputUsdPer1M * usdToIdr;
    // Standard cache-read discount fallback when upstream doesn't split cached rate
    const cacheReadIdrPer1M = inputIdrPer1M * 0.25;
    const cacheWriteIdrPer1M = inputIdrPer1M * 1.25;

    return {
        provider: 'unorouter',
        chargeType: 'per_token',
        isFree: false,
        groupRatio: {
            min: roundUsd(minR, 4),
            avg: roundUsd(avgR, 4),
            max: roundUsd(maxR, 4),
            used: roundUsd(effectiveRatio, 4),
            mode
        },
        inputUsdPer1M: roundUsd(inputUsdPer1M),
        outputUsdPer1M: roundUsd(outputUsdPer1M),
        inputIdrPer1M: roundIdr(inputIdrPer1M),
        outputIdrPer1M: roundIdr(outputIdrPer1M),
        cacheReadIdrPer1M: roundIdr(cacheReadIdrPer1M),
        cacheWriteIdrPer1M: roundIdr(cacheWriteIdrPer1M),
        perRequestUsd: 0,
        perRequestIdr: 0
    };
}

/**
 * Parse TokenMurah `/v1/models` pricing block (already denominated in IDR).
 */
function parseTokenMurahPricing(tmModel, config = getConfig()) {
    if (!tmModel) return null;
    const usdToIdr = Number(config.usdToIdr || 18000);
    const p = tmModel.pricing || {};
    const mediaOutputRates = tmModel.media_rates?.output_idr && typeof tmModel.media_rates.output_idr === 'object'
        ? tmModel.media_rates.output_idr
        : null;
    const defaultMediaRes = tmModel.media_rates?.default_resolution;
    const fallbackMediaRate = mediaOutputRates
        ? (mediaOutputRates[defaultMediaRes] ??
            mediaOutputRates['1K'] ??
            mediaOutputRates['standard'] ??
            mediaOutputRates['default'] ??
            Object.values(mediaOutputRates).find(v => Number.isFinite(Number(v)) && Number(v) > 0))
        : undefined;

    const rawIn = p.input_per_mtoken_idr;
    const rawOut = p.output_per_mtoken_idr;
    const rawCache = p.cache_read_per_mtoken_idr;
    const rawCacheWrite = p.cache_write_per_mtoken_idr;
    const rawPerReq = p.per_request_idr ?? p.per_image_idr ?? fallbackMediaRate;

    const hasInvalidNumber = [rawIn, rawOut, rawCache, rawCacheWrite, rawPerReq].some(
        v => v !== undefined && v !== null && (!Number.isFinite(Number(v)) || Number(v) < 0)
    );
    if (hasInvalidNumber) return null;

    const inputIdrPer1M = Math.max(0, Number(rawIn || 0));
    const outputIdrPer1M = Math.max(0, Number(rawOut || 0));
    const cacheReadIdrPer1M = Math.max(0, Number(rawCache || 0));
    const cacheWriteIdrPer1M = Math.max(0, Number(rawCacheWrite || 0));
    const perRequestIdr = Math.max(0, Number(rawPerReq || 0));
    const chargeType = String(
        p.charge_type || (perRequestIdr > 0 && inputIdrPer1M === 0 && outputIdrPer1M === 0 ? 'per_request' : 'per_token')
    ).toLowerCase();

    const isFree =
        p.is_free === true ||
        tmModel.is_free === true ||
        String(tmModel.id || '').toLowerCase().endsWith(':free');

    if (!isFree && inputIdrPer1M <= 0 && outputIdrPer1M <= 0 && perRequestIdr <= 0) {
        return null;
    }

    return {
        provider: 'tokenmurah',
        chargeType,
        isFree,
        inputUsdPer1M: roundUsd(inputIdrPer1M / usdToIdr),
        outputUsdPer1M: roundUsd(outputIdrPer1M / usdToIdr),
        inputIdrPer1M: roundIdr(inputIdrPer1M),
        outputIdrPer1M: roundIdr(outputIdrPer1M),
        cacheReadIdrPer1M: roundIdr(cacheReadIdrPer1M),
        cacheWriteIdrPer1M: roundIdr(cacheWriteIdrPer1M),
        perRequestUsd: roundUsd(perRequestIdr / usdToIdr),
        perRequestIdr: roundIdr(perRequestIdr),
        mediaRates: tmModel.media_rates || null
    };
}

/**
 * Parse xKiro `/v1/models` pricing block (USD per 1M tokens or free tier).
 */
function parseXkiroPricing(xkModel, config = getConfig()) {
    if (!xkModel) return null;
    const id = String(xkModel.id || xkModel.name || '').trim();
    const usdToIdr = Number(config.usdToIdr || 18000);
    const p = xkModel.pricing || {};
    const accessTier = String(xkModel.access_tier || '').toLowerCase();
    const billing = String(xkModel.billing || '').toLowerCase();

    const rawIn = p.input;
    const rawOut = p.output;
    const hasExplicitZeroPricing =
        rawIn !== undefined && rawIn !== null &&
        rawOut !== undefined && rawOut !== null &&
        Number.isFinite(Number(rawIn)) && Number.isFinite(Number(rawOut)) &&
        Number(rawIn) === 0 && Number(rawOut) === 0;

    const isFree =
        accessTier === 'free' ||
        billing === 'free' ||
        p.is_free === true ||
        xkModel.is_free === true ||
        hasExplicitZeroPricing ||
        id.toLowerCase().includes(':free');

    if (isFree) {
        return {
            provider: 'xkiro',
            chargeType: 'per_token',
            isFree: true,
            inputUsdPer1M: 0,
            outputUsdPer1M: 0,
            inputIdrPer1M: 0,
            outputIdrPer1M: 0,
            cacheReadIdrPer1M: 0,
            cacheWriteIdrPer1M: 0,
            perRequestUsd: 0,
            perRequestIdr: 0
        };
    }

    const rawCacheRead = p.cache_read;
    const rawCacheWrite = p.cache_write;

    const hasInvalidNumber = [rawIn, rawOut, rawCacheRead, rawCacheWrite].some(
        v => v !== undefined && v !== null && (!Number.isFinite(Number(v)) || Number(v) < 0)
    );
    if (hasInvalidNumber) return null;

    const inputUsdPer1M = Math.max(0, Number(rawIn || 0));
    const outputUsdPer1M = Math.max(0, Number(rawOut || 0));
    if (inputUsdPer1M <= 0 && outputUsdPer1M <= 0) return null;

    const inputIdrPer1M = inputUsdPer1M * usdToIdr;
    const outputIdrPer1M = outputUsdPer1M * usdToIdr;
    const cacheReadIdrPer1M = rawCacheRead !== undefined && rawCacheRead !== null
        ? Math.max(0, Number(rawCacheRead)) * usdToIdr
        : inputIdrPer1M * 0.25;
    const cacheWriteIdrPer1M = rawCacheWrite !== undefined && rawCacheWrite !== null
        ? Math.max(0, Number(rawCacheWrite)) * usdToIdr
        : inputIdrPer1M * 1.25;

    return {
        provider: 'xkiro',
        chargeType: 'per_token',
        isFree: false,
        inputUsdPer1M: roundUsd(inputUsdPer1M),
        outputUsdPer1M: roundUsd(outputUsdPer1M),
        inputIdrPer1M: roundIdr(inputIdrPer1M),
        outputIdrPer1M: roundIdr(outputIdrPer1M),
        cacheReadIdrPer1M: roundIdr(cacheReadIdrPer1M),
        cacheWriteIdrPer1M: roundIdr(cacheWriteIdrPer1M),
        perRequestUsd: 0,
        perRequestIdr: 0
    };
}

function computeUnifiedPricing(unoPricing, tmPricing, config = getConfig(), canonicalId = '', overridesMap = null, xkPricing = null) {
    const usdToIdr = Number(config.usdToIdr || 18000);
    const markup = Math.max(1, Number(config.priceMarkup || 1.15));
    const strategy = config.unifiedPriceStrategy || 'max';
    const present = [unoPricing, tmPricing, xkPricing].filter(Boolean);
    const primary = unoPricing || tmPricing || xkPricing;

    const overrides = overridesMap || loadPricingOverrides();
    const override = canonicalId && overrides[canonicalId] && typeof overrides[canonicalId] === 'object'
        ? overrides[canonicalId]
        : null;

    if (!primary && !override) {
        return {
            strategy,
            markup,
            dynamicBilling: false,
            chargeType: 'unknown',
            isFree: false,
            currency: 'IDR',
            inputIdrPer1M: 0,
            outputIdrPer1M: 0,
            cacheReadIdrPer1M: 0,
            cacheWriteIdrPer1M: 0,
            perRequestIdr: 0,
            inputUsdPer1M: 0,
            outputUsdPer1M: 0,
            perRequestUsd: 0,
            providers: { unorouter: null, tokenmurah: null, xkiro: null }
        };
    }

    const bothFree =
        present.length > 0 &&
        present.every(item => item.isFree);

    const firstNonFree = present.find(item => !item.isFree) || null;
    const effectivePrimary = (!bothFree && primary?.isFree && firstNonFree)
        ? firstNonFree
        : primary;

    const chargeType = effectivePrimary?.chargeType || (override?.per_request_idr !== undefined ? 'per_request' : 'per_token');

    let baseIn = 0;
    let baseOut = 0;
    let baseCache = 0;
    let baseCacheWrite = 0;
    let baseReq = 0;

    if (strategy === 'max' && present.length > 1) {
        baseIn = Math.max(...present.map(item => item.inputIdrPer1M || 0));
        baseOut = Math.max(...present.map(item => item.outputIdrPer1M || 0));
        baseCache = Math.max(...present.map(item => item.cacheReadIdrPer1M || 0));
        baseCacheWrite = Math.max(...present.map(item => item.cacheWriteIdrPer1M || 0));
        baseReq = Math.max(...present.map(item => item.perRequestIdr || 0));
    } else if (effectivePrimary) {
        // Both 'primary' and 'actual' display primary upstream price * markup
        baseIn = effectivePrimary.inputIdrPer1M || 0;
        baseOut = effectivePrimary.outputIdrPer1M || 0;
        baseCache = effectivePrimary.cacheReadIdrPer1M || 0;
        baseCacheWrite = effectivePrimary.cacheWriteIdrPer1M || 0;
        baseReq = effectivePrimary.perRequestIdr || 0;
    }

    let inputIdrPer1M = bothFree ? 0 : roundIdr(baseIn * markup);
    let outputIdrPer1M = bothFree ? 0 : roundIdr(baseOut * markup);
    let cacheReadIdrPer1M = bothFree ? 0 : roundIdr(baseCache * markup);
    let cacheWriteIdrPer1M = bothFree ? 0 : roundIdr(baseCacheWrite * markup);
    let perRequestIdr = bothFree ? 0 : roundIdr(baseReq * markup);

    if (override) {
        if (override.input_idr_per_1m !== undefined) inputIdrPer1M = roundIdr(override.input_idr_per_1m);
        if (override.output_idr_per_1m !== undefined) outputIdrPer1M = roundIdr(override.output_idr_per_1m);
        if (override.cache_read_idr_per_1m !== undefined) cacheReadIdrPer1M = roundIdr(override.cache_read_idr_per_1m);
        if (override.cache_write_idr_per_1m !== undefined) cacheWriteIdrPer1M = roundIdr(override.cache_write_idr_per_1m);
        if (override.per_request_idr !== undefined) perRequestIdr = roundIdr(override.per_request_idr);
    }

    const isFree = Boolean(bothFree && !override) || Boolean(override?.is_free === true);

    return {
        strategy,
        markup,
        dynamicBilling: strategy === 'actual',
        chargeType,
        isFree,
        currency: 'IDR',
        inputIdrPer1M,
        outputIdrPer1M,
        cacheReadIdrPer1M,
        cacheWriteIdrPer1M,
        perRequestIdr,
        inputUsdPer1M: roundUsd(inputIdrPer1M / usdToIdr),
        outputUsdPer1M: roundUsd(outputIdrPer1M / usdToIdr),
        perRequestUsd: roundUsd(perRequestIdr / usdToIdr),
        providers: {
            unorouter: unoPricing || null,
            tokenmurah: tmPricing || null,
            xkiro: xkPricing || null
        }
    };
}

function computeProviderCost(providerPricing, usage = {}, count = 1) {
    if (!providerPricing || providerPricing.isFree) return 0;
    if (providerPricing.chargeType === 'per_request' || providerPricing.chargeType === 'per_second') {
        return roundIdr((providerPricing.perRequestIdr || 0) * Math.max(1, Number(count || 1)), 6);
    }

    const promptTokens = Math.max(0, Number(usage.prompt_tokens || 0));
    const cachedTokens = Math.max(0, Number(usage.cached_tokens || 0));
    const cacheWriteTokens = Math.max(0, Number(usage.cache_write_tokens || 0));
    const uncachedPromptTokens = Math.max(0, promptTokens - cachedTokens - cacheWriteTokens);
    const completionTokens = Math.max(0, Number(usage.completion_tokens || 0));

    if (promptTokens === 0 && completionTokens === 0 && Number(providerPricing.perRequestIdr || 0) > 0) {
        return roundIdr((providerPricing.perRequestIdr || 0) * Math.max(1, Number(count || 1)), 6);
    }

    const cacheRate = providerPricing.cacheReadIdrPer1M > 0
        ? providerPricing.cacheReadIdrPer1M
        : providerPricing.inputIdrPer1M;
    const cacheWriteRate = providerPricing.cacheWriteIdrPer1M > 0
        ? providerPricing.cacheWriteIdrPer1M
        : providerPricing.inputIdrPer1M;

    const cost =
        (uncachedPromptTokens / 1_000_000) * (providerPricing.inputIdrPer1M || 0) +
        (cachedTokens / 1_000_000) * cacheRate +
        (cacheWriteTokens / 1_000_000) * cacheWriteRate +
        (completionTokens / 1_000_000) * (providerPricing.outputIdrPer1M || 0);

    return roundIdr(cost, 6);
}

/**
 * Calculate actual upstream cost and unified billed cost in IDR.
 */
function calculateRequestCost({ modelEntry, providerUsed, providerPricingOverride = null, usage = {}, count = 1, config = getConfig() }) {
    const pricing = modelEntry?.pricing;
    if (!pricing) {
        return { upstreamCostIdr: 0, billedCostIdr: 0 };
    }

    const providerPricing =
        providerPricingOverride ||
        (providerUsed === 'tokenmurah'
            ? pricing.providers?.tokenmurah || pricing.providers?.unorouter || pricing.providers?.xkiro
            : providerUsed === 'xkiro'
                ? pricing.providers?.xkiro || pricing.providers?.unorouter || pricing.providers?.tokenmurah
                : (providerUsed === 'civitai' || providerUsed === 'image_hub')
                    ? pricing.providers?.civitai || pricing.providers?.aihorde
                    : providerUsed === 'aihorde'
                        ? pricing.providers?.aihorde
                        : pricing.providers?.unorouter || pricing.providers?.tokenmurah || pricing.providers?.xkiro);

    const upstreamCostIdr = computeProviderCost(providerPricing, usage, count);

    if (pricing.isFree || (providerPricing && providerPricing.isFree && providerUsed === 'aihorde')) {
        return { upstreamCostIdr: 0, billedCostIdr: 0 };
    }

    if (config.unifiedPriceStrategy === 'actual') {
        const markup = Math.max(1, Number(config.priceMarkup || 1.15));
        return {
            upstreamCostIdr,
            billedCostIdr: roundIdr(upstreamCostIdr * markup, 6)
        };
    }

    const billedCostIdr = computeProviderCost(pricing, usage, count);
    return { upstreamCostIdr, billedCostIdr };
}

function hasValidModelPricing(resolvedModel) {
    const pricing = resolvedModel?.pricing;
    if (!pricing || typeof pricing !== 'object') return false;
    if (pricing.isFree === true) return true;
    if (pricing.chargeType === 'unknown') return false;
    if (pricing.chargeType === 'per_request' || pricing.chargeType === 'per_second') {
        return Number(pricing.perRequestIdr || 0) > 0;
    }
    return Number(pricing.inputIdrPer1M || 0) > 0 || Number(pricing.outputIdrPer1M || 0) > 0;
}

module.exports = {
    roundIdr,
    roundUsd,
    parseUnoRouterPricing,
    parseTokenMurahPricing,
    parseXkiroPricing,
    computeUnifiedPricing,
    calculateRequestCost,
    hasValidModelPricing
};
