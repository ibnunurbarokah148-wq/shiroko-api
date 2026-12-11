const crypto = require('crypto');
const dns = require('dns').promises;
const net = require('net');
const { getConfig } = require('../config/env');
const { resolveModel, getCatalogState } = require('./model-catalog.service');
const { calculateRequestCost, hasValidModelPricing, roundIdr } = require('./pricing.service');
const { findImageHubModel, computeImageHubPricing, generateImageHub } = require('./image-hub.service');
const { deductBalance, logUsage } = require('../db/database');
const { sendGatewayError, assertModelBalance } = require('../middlewares/auth.middleware');
const { canAffordModel, acquireBudgetSlot } = require('./balance-guard.service');
const {
    acquireFreeQuotaSlot,
    getFreeQuotaStatus,
    setFreeQuotaHeaders
} = require('./free-quota.service');

const KEY_COOLDOWN_MS = 30_000;
const keyCursors = new Map();
const keyCooldowns = new Map();

function pickProviderKey(poolName, keys = [], excludedSet = null) {
    const valid = keys.filter(Boolean).filter(k => !(excludedSet && excludedSet.has(k)));
    if (!valid.length) return null;

    const now = Date.now();
    const startIdx = (keyCursors.get(poolName) || 0) % valid.length;

    for (let offset = 0; offset < valid.length; offset++) {
        const idx = (startIdx + offset) % valid.length;
        const candidate = valid[idx];
        const cooldownUntil = keyCooldowns.get(`${poolName}:${candidate}`) || 0;
        if (cooldownUntil <= now) {
            keyCursors.set(poolName, (idx + 1) % valid.length);
            return candidate;
        }
    }

    keyCursors.set(poolName, (startIdx + 1) % valid.length);
    return valid[startIdx];
}

function markKeyCooldown(poolName, key) {
    if (!key) return;
    keyCooldowns.set(`${poolName}:${key}`, Date.now() + KEY_COOLDOWN_MS);
}

function getKeysForAttempt(attempt, config) {
    if (attempt.provider === 'unorouter') {
        return { poolName: 'unorouter', keys: config.unoRouterKeys };
    }
    if (attempt.provider === 'xkiro') {
        return { poolName: 'xkiro', keys: config.xkiroKeys };
    }
    const tier = String(attempt.keyTier || '').toLowerCase();
    if (tier === 'cheap' && config.tokenMurahCheapKeys.length) {
        return { poolName: 'tokenmurah-cheap', keys: config.tokenMurahCheapKeys };
    }
    const combined = config.tokenMurahRegularKeys.length
        ? config.tokenMurahRegularKeys
        : config.tokenMurahCheapKeys;
    return { poolName: 'tokenmurah-regular', keys: combined };
}

function normalizeRouteAlias(raw) {
    const val = String(raw || '').trim().toLowerCase();
    if (val === 'primary' || val === 'unorouter') return 'unorouter';
    if (val === 'failover' || val === 'secondary' || val === 'tokenmurah') return 'tokenmurah';
    if (val === 'xkiro') return 'xkiro';
    return '';
}

function buildProviderAttemptOrder(resolvedModel, preferredProvider = null, config = getConfig(), providerPrefs = null) {
    const defaultOrder = ['unorouter', 'tokenmurah', 'xkiro'];
    let order = [...defaultOrder];

    const prefOrder = Array.isArray(providerPrefs?.order)
        ? providerPrefs.order.map(normalizeRouteAlias).filter(p => defaultOrder.includes(p))
        : [];

    if (prefOrder.length) {
        const remaining = providerPrefs?.allow_fallbacks === false
            ? []
            : defaultOrder.filter(p => !prefOrder.includes(p));
        order = [...new Set([...prefOrder, ...remaining])];
    }

    const pref = normalizeRouteAlias(preferredProvider);
    if (pref === 'tokenmurah') {
        order = ['tokenmurah', ...order.filter(p => p !== 'tokenmurah')];
    } else if (pref === 'unorouter') {
        order = ['unorouter', ...order.filter(p => p !== 'unorouter')];
    } else if (pref === 'xkiro') {
        order = ['xkiro', ...order.filter(p => p !== 'xkiro')];
    }

    if (Array.isArray(providerPrefs?.ignore) && providerPrefs.ignore.length) {
        const ignored = new Set(providerPrefs.ignore.map(normalizeRouteAlias).filter(Boolean));
        order = order.filter(p => !ignored.has(p));
    }

    if (providerPrefs?.allow_fallbacks === false && order.length > 1 && (pref || prefOrder.length)) {
        order = [order[0]];
    }

    const attempts = [];
    for (const provider of order) {
        if (provider === 'unorouter') {
            if (!config.unoRouterKeys.length) continue;
            const info = resolvedModel?.providers?.unorouter;
            if (!info?.id) continue;
            attempts.push({
                provider: 'unorouter',
                upstreamModelId: info.id,
                baseUrl: config.unoRouterBaseUrl,
                origin: config.unoRouterOrigin,
                keyTier: null
            });
        } else if (provider === 'tokenmurah') {
            const hasTmKeys = config.tokenMurahRegularKeys.length || config.tokenMurahCheapKeys.length;
            if (!hasTmKeys) continue;
            const info = resolvedModel?.providers?.tokenmurah;
            if (!info) continue;
            const targets = Array.isArray(info.targets) && info.targets.length
                ? info.targets
                : (info.id ? [info] : []);
            for (const target of targets) {
                if (!target?.id) continue;
                const tier = String(target.keyTier || 'performance').toLowerCase();
                if (tier === 'cheap' && /^c\//i.test(target.id) && !config.tokenMurahCheapKeys.length) {
                    continue;
                }
                attempts.push({
                    provider: 'tokenmurah',
                    upstreamModelId: target.id,
                    baseUrl: config.tokenMurahBaseUrl,
                    origin: config.tokenMurahOrigin,
                    keyTier: tier,
                    targetPricing: target.pricing || null
                });
            }
        } else if (provider === 'xkiro') {
            if (!config.xkiroKeys.length) continue;
            const info = resolvedModel?.providers?.xkiro;
            if (!info?.id) continue;
            attempts.push({
                provider: 'xkiro',
                upstreamModelId: info.id,
                baseUrl: config.xkiroBaseUrl,
                origin: config.xkiroOrigin,
                keyTier: null
            });
        }
    }

    return attempts;
}

function shouldFallback(status, bodyText = '') {
    if (!status) return true;
    if ([401, 402, 403, 404, 408, 429, 500, 502, 503, 504].includes(status)) {
        return true;
    }
    if (status === 400) {
        return /model.*not found|no available channel|not supported|unsupported model|quota|insufficient/i.test(String(bodyText || ''));
    }
    return false;
}

function normalizeUsage(rawUsage, fallbackPromptChars = 0, fallbackCompletionChars = 0) {
    if (!rawUsage && (fallbackPromptChars > 0 || fallbackCompletionChars > 0)) {
        const prompt = Math.ceil(fallbackPromptChars / 4);
        const completion = Math.ceil(fallbackCompletionChars / 4);
        return {
            prompt_tokens: prompt,
            completion_tokens: completion,
            cached_tokens: 0,
            cache_write_tokens: 0,
            total_tokens: prompt + completion
        };
    }
    if (!rawUsage) {
        return { prompt_tokens: 0, completion_tokens: 0, cached_tokens: 0, cache_write_tokens: 0, total_tokens: 0 };
    }
    const cached = Number(
        rawUsage.prompt_tokens_details?.cached_tokens ??
        rawUsage.input_tokens_details?.cached_tokens ??
        rawUsage.cache_read_input_tokens ??
        0
    );
    const cacheWrite = Number(rawUsage.cache_creation_input_tokens ?? 0);
    // In Anthropic usage, input_tokens excludes cache_read and cache_creation; normalize prompt_tokens to include them.
    const prompt = rawUsage.prompt_tokens !== undefined
        ? Number(rawUsage.prompt_tokens || 0)
        : Number(rawUsage.input_tokens || 0) + cached + cacheWrite;
    const completion = Number(rawUsage.completion_tokens ?? rawUsage.output_tokens ?? 0);
    const total = Number(rawUsage.total_tokens ?? (prompt + completion));
    return {
        prompt_tokens: prompt,
        completion_tokens: completion,
        cached_tokens: cached,
        cache_write_tokens: cacheWrite,
        total_tokens: total
    };
}

function estimatePromptChars(payload = {}) {
    let total = 0;
    try {
        if (Array.isArray(payload.messages)) total += JSON.stringify(payload.messages).length;
        else if (payload.prompt) total += typeof payload.prompt === 'string' ? payload.prompt.length : JSON.stringify(payload.prompt).length;
        else if (payload.input !== undefined && payload.input !== null) total += typeof payload.input === 'string' ? payload.input.length : JSON.stringify(payload.input).length;
        if (payload.system) total += typeof payload.system === 'string' ? payload.system.length : JSON.stringify(payload.system).length;
        if (payload.instructions) total += typeof payload.instructions === 'string' ? payload.instructions.length : JSON.stringify(payload.instructions).length;
        if (payload.tools) total += JSON.stringify(payload.tools).length;
        if (payload.functions) total += JSON.stringify(payload.functions).length;
    } catch {}
    return total;
}

function validateModelBillable(resolvedModel, requestedModel, req, config = getConfig()) {
    if (!resolvedModel || resolvedModel.passthrough) {
        if (config.allowPassthroughModels && req.apiKeyRecord?.unlimited) {
            return { ok: true };
        }
        const stats = getCatalogState()?.stats || {};
        if (
            Number(stats.unorouterCount || 0) === 0 &&
            Number(stats.tokenmurahCount || 0) === 0 &&
            Number(stats.xkiroCount || 0) === 0
        ) {
            return {
                ok: false,
                status: 503,
                type: 'service_unavailable',
                code: 'catalog_unavailable',
                message: 'Model catalog is currently unavailable. Please retry later.'
            };
        }
        return {
            ok: false,
            status: 404,
            type: 'invalid_request_error',
            code: 'model_not_found',
            message: `Model "${requestedModel}" not found in catalog.`
        };
    }

    if (!hasValidModelPricing(resolvedModel)) {
        return {
            ok: false,
            status: 503,
            type: 'service_unavailable',
            code: 'model_pricing_unavailable',
            message: `Pricing for model "${resolvedModel.id || requestedModel}" is currently unavailable.`
        };
    }

    return { ok: true };
}

function applyAndResolveOutputLimit(endpoint, basePayload, resolvedModel, req, config = getConfig()) {
    if (endpoint === '/v1/embeddings') {
        return { ok: true, maxOutputTokens: 0, targetField: null };
    }

    const targetField = endpoint === '/v1/responses'
        ? 'max_output_tokens'
        : (endpoint === '/v1/chat/completions' && basePayload.max_completion_tokens !== undefined && basePayload.max_completion_tokens !== null)
            ? 'max_completion_tokens'
            : 'max_tokens';

    const rawCandidates = [
        basePayload.max_tokens,
        basePayload.max_completion_tokens,
        basePayload.max_output_tokens
    ];
    const providedValues = [];
    for (const raw of rawCandidates) {
        if (raw === undefined || raw === null || raw === '') continue;
        const num = Number(raw);
        if (!Number.isFinite(num) || num < 1) {
            return {
                ok: false,
                status: 400,
                code: 'invalid_max_tokens',
                message: 'max_tokens must be a positive integer >= 1.'
            };
        }
        providedValues.push(Math.floor(num));
    }

    const thinkingBudgetRaw = basePayload.thinking?.budget_tokens;
    const thinkingBudget = (thinkingBudgetRaw !== undefined && thinkingBudgetRaw !== null && Number.isFinite(Number(thinkingBudgetRaw)) && Number(thinkingBudgetRaw) >= 1)
        ? Math.floor(Number(thinkingBudgetRaw))
        : 0;

    if (providedValues.length > 0) {
        let effective = Math.max(...providedValues, thinkingBudget);
        if (!req.apiKeyRecord?.unlimited) {
            const hardCap = Math.min(Math.max(4096, Number(resolvedModel?.max_completion_tokens || 65536)), 128000);
            effective = Math.min(effective, hardCap);
            delete basePayload.max_tokens;
            delete basePayload.max_completion_tokens;
            delete basePayload.max_output_tokens;
            basePayload[targetField] = effective;
        }
        return { ok: true, maxOutputTokens: effective, targetField };
    }

    if (req.apiKeyRecord?.unlimited) {
        return { ok: true, maxOutputTokens: 0, targetField };
    }

    const defaultCap = Math.min(
        config.defaultMaxOutputTokens,
        Math.max(64, Number(resolvedModel?.max_completion_tokens || config.defaultMaxOutputTokens))
    );
    const effectiveDefault = Math.max(defaultCap, thinkingBudget);
    basePayload[targetField] = effectiveDefault;
    return { ok: true, maxOutputTokens: effectiveDefault, targetField };
}

function estimateWorstCaseCostIdr({ resolvedModel, providerUsed, promptChars = 0, maxOutputTokens = 0, count = 1, config = getConfig() }) {
    if (!resolvedModel?.pricing || resolvedModel.pricing.isFree) return 0;
    const promptTokens = promptChars > 0 ? Math.ceil(promptChars / 3) : 0;
    const completionTokens = Math.max(0, Number(maxOutputTokens || 0)) * Math.max(1, Number(count || 1));
    return Number(
        calculateRequestCost({
            modelEntry: resolvedModel,
            providerUsed,
            usage: {
                prompt_tokens: promptTokens,
                completion_tokens: completionTokens,
                cached_tokens: 0,
                cache_write_tokens: 0,
                total_tokens: promptTokens + completionTokens
            },
            count,
            config
        }).billedCostIdr || 0
    );
}

function getRequestId(req) {
    if (req?.requestId) return req.requestId;
    return `gen_${crypto.randomBytes(12).toString('hex')}`;
}

function recordBillingAndLog({
    requestId,
    apiKeyRecord,
    endpoint,
    requestedModel,
    resolvedModel,
    attempt,
    fallbackUsed,
    stream,
    usage,
    count = 1,
    overrideCost = null,
    statusCode,
    latencyMs,
    errorMessage
}) {
    const config = getConfig();
    const { upstreamCostIdr, billedCostIdr } = statusCode >= 200 && statusCode < 400
        ? (overrideCost
            ? {
                upstreamCostIdr: Number(overrideCost.upstreamCostIdr || 0),
                billedCostIdr: Number(overrideCost.billedCostIdr || 0)
            }
            : calculateRequestCost({
                modelEntry: resolvedModel,
                providerUsed: attempt?.provider,
                providerPricingOverride: attempt?.targetPricing || null,
                usage,
                count,
                config
            }))
        : { upstreamCostIdr: 0, billedCostIdr: 0 };

    if (apiKeyRecord?.id && billedCostIdr > 0) {
        deductBalance(apiKeyRecord.id, billedCostIdr);
    }

    logUsage({
        requestId: requestId || null,
        keyId: apiKeyRecord?.id || null,
        userId: apiKeyRecord?.user_id || null,
        endpoint,
        requestedModel,
        canonicalModel: resolvedModel?.id || requestedModel,
        provider: attempt?.provider || null,
        upstreamModel: attempt?.upstreamModelId || null,
        fallbackUsed,
        stream,
        promptTokens: usage.prompt_tokens,
        completionTokens: usage.completion_tokens,
        cachedTokens: usage.cached_tokens,
        cacheWriteTokens: usage.cache_write_tokens || 0,
        totalTokens: usage.total_tokens,
        upstreamCostIdr,
        billedCostIdr,
        isFree: Boolean(resolvedModel?.pricing?.isFree),
        statusCode,
        latencyMs,
        errorMessage
    });

    return { upstreamCostIdr, billedCostIdr };
}

function sanitizeErrorMessage(msg) {
    return String(msg || 'Upstream request failed')
        .replace(/https?:\/\/(?:api\.)?(?:unorouter\.com|tokenmurah\.net|xkiro\.com)[^\s]*/gi, '[upstream]')
        .replace(/\b(?:unorouter|tokenmurah|xkiro)\b/gi, 'upstream provider')
        .slice(0, 400);
}

function parseErrorPayload(bodyText, fallbackMsg) {
    try {
        const parsed = JSON.parse(bodyText);
        if (parsed?.error?.message) return sanitizeErrorMessage(parsed.error.message);
        if (parsed?.message) return sanitizeErrorMessage(parsed.message);
    } catch {}
    return sanitizeErrorMessage(fallbackMsg || bodyText?.slice(0, 300) || 'Upstream request failed');
}

function mapStatusToErrorType(status) {
    if (status === 400) return 'invalid_request_error';
    if (status === 401) return 'authentication_error';
    if (status === 402) return 'insufficient_quota';
    if (status === 403) return 'permission_error';
    if (status === 404) return 'not_found_error';
    if (status === 429) return 'rate_limit_error';
    return 'upstream_error';
}

function setGatewayHeaders(res, attempt, fallbackUsed, costIdr = null, requestId = null, canonicalModel = null) {
    res.setHeader('x-shiroko-route', fallbackUsed ? 'failover' : 'primary');
    const modelLabel = canonicalModel || attempt?.resolvedModel?.id || attempt?.requestedModel || '';
    if (modelLabel) res.setHeader('x-shiroko-model', modelLabel);
    res.setHeader('x-shiroko-fallback-used', fallbackUsed ? 'true' : 'false');
    if (requestId) res.setHeader('x-shiroko-generation-id', requestId);
    if (costIdr !== null && costIdr !== undefined) {
        res.setHeader('x-shiroko-cost-idr', String(costIdr));
    }
}

async function fetchWithTimeout(url, options, timeoutMs, externalAbortController = null) {
    const controller = externalAbortController || new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('Upstream request timeout')), timeoutMs);
    try {
        return await fetch(url, { ...options, signal: controller.signal });
    } finally {
        clearTimeout(timer);
    }
}

function stripGatewayFields(body = {}) {
    const copy = { ...body };
    delete copy.provider;
    delete copy.models;
    delete copy.route;
    delete copy.transforms;
    return copy;
}

function buildModelAttemptQueue(req, defaultModel = null) {
    const primaryModel = String(req.body?.model || defaultModel || '').trim();
    const extraModels = Array.isArray(req.body?.models)
        ? req.body.models.map(m => String(m || '').trim()).filter(Boolean)
        : [];
    const modelNames = [...new Set([primaryModel, ...extraModels].filter(Boolean))].slice(0, 5);
    return modelNames;
}

function buildCombinedAttempts(modelNames, req, config) {
    const preferredProvider = req.headers['x-shiroko-route'] || req.headers['x-shiroko-provider'];
    const normalizedPref = normalizeRouteAlias(preferredProvider);
    const strictHeader = String(req.headers['x-shiroko-strict'] || '').toLowerCase() === 'true';
    const providerPrefs = req.body?.provider && typeof req.body.provider === 'object' ? { ...req.body.provider } : {};
    if (strictHeader && normalizedPref) {
        providerPrefs.allow_fallbacks = false;
    }

    const combined = [];
    for (const modelName of modelNames) {
        const resolvedModel = resolveModel(modelName);
        let attempts = buildProviderAttemptOrder(resolvedModel, preferredProvider, config, providerPrefs);
        if (strictHeader && normalizedPref) {
            attempts = attempts.filter(a => a.provider === normalizedPref);
        }
        for (const a of attempts) {
            combined.push({ ...a, requestedModel: modelName, resolvedModel });
        }
    }
    return combined;
}

/**
 * Shared proxy handler for JSON and SSE streaming endpoints.
 */
async function proxyOpenAIEndpoint({
    req,
    res,
    endpoint,
    upstreamPathBuilder,
    extraHeadersBuilder = null,
    isStream = false,
    injectStreamUsage = false,
    validatePayload = null
}) {
    const startTime = Date.now();
    const config = getConfig();
    const requestId = getRequestId(req);

    if (validatePayload) {
        const validationErr = validatePayload(req.body || {});
        if (validationErr) {
            return sendGatewayError(req, res, 400, {
                message: validationErr,
                type: 'invalid_request_error',
                code: 'invalid_payload'
            });
        }
    }

    const modelNames = buildModelAttemptQueue(req);
    if (!modelNames.length) {
        return sendGatewayError(req, res, 400, {
            message: 'Missing required field: model',
            type: 'invalid_request_error',
            code: 'missing_model'
        });
    }

    const primaryResolved = resolveModel(modelNames[0]);
    if (!assertModelBalance(req, res, primaryResolved)) {
        return;
    }

    const billableCheck = validateModelBillable(primaryResolved, modelNames[0], req, config);
    if (!billableCheck.ok) {
        return sendGatewayError(req, res, billableCheck.status, billableCheck);
    }

    const attempts = buildCombinedAttempts(modelNames, req, config)
        .filter(a => validateModelBillable(a.resolvedModel, a.requestedModel, req, config).ok);
    if (!attempts.length) {
        return sendGatewayError(req, res, 503, {
            message: `No upstream provider configured or mapped for model "${modelNames[0]}".`,
            type: 'service_unavailable',
            code: 'provider_unavailable'
        });
    }

    let lastStatus = 502;
    let lastErrorMessage = 'All upstream providers failed.';
    let lastAttempt = attempts[0];
    let balanceBlocked = null;
    let freeQuotaBlocked = null;
    const promptChars = estimatePromptChars(req.body);
    const basePayload = stripGatewayFields(req.body);
    if (!req.apiKeyRecord?.unlimited && basePayload.n !== undefined) {
        const parsedN = Math.floor(Number(basePayload.n));
        if (!Number.isFinite(parsedN) || parsedN < 1) basePayload.n = 1;
        else if (parsedN > 4) basePayload.n = 4;
    }
    if (injectStreamUsage && isStream) {
        basePayload.stream_options = { ...(basePayload.stream_options || {}), include_usage: true };
    }

    const limitRes = applyAndResolveOutputLimit(endpoint, basePayload, primaryResolved, req, config);
    if (!limitRes.ok) {
        return sendGatewayError(req, res, limitRes.status, {
            message: limitRes.message,
            type: 'invalid_request_error',
            code: limitRes.code
        });
    }

    let freeSlot = null;
    if (primaryResolved?.pricing?.isFree) {
        const slotCheck = acquireFreeQuotaSlot(req.apiKeyRecord, {
            estimatedPromptTokens: Math.ceil(promptChars / 4),
            config
        });
        if (!slotCheck.ok) {
            if (slotCheck.retryAfterSec) res.setHeader('Retry-After', String(slotCheck.retryAfterSec));
            setFreeQuotaHeaders(res, slotCheck.quotaStatus);
            return sendGatewayError(req, res, slotCheck.status || 429, {
                message: slotCheck.message,
                type: 'rate_limit_error',
                code: slotCheck.code
            });
        }
        freeSlot = slotCheck;
        if (!freeSlot.unlimited && Number.isFinite(freeSlot.remainingTokens) && limitRes.targetField) {
            const curCap = Number(basePayload[limitRes.targetField] || limitRes.maxOutputTokens || config.defaultMaxOutputTokens);
            const safeCap = Math.min(curCap, Math.max(64, freeSlot.remainingTokens));
            basePayload[limitRes.targetField] = safeCap;
        }
    }

    const estWorstCaseCost = estimateWorstCaseCostIdr({
        resolvedModel: primaryResolved,
        providerUsed: attempts[0]?.provider,
        promptChars,
        maxOutputTokens: limitRes.maxOutputTokens,
        count: Number(basePayload.n || 1),
        config
    });
    const budgetSlot = acquireBudgetSlot(req.apiKeyRecord, {
        estimatedCostIdr: estWorstCaseCost,
        maxConcurrent: 6,
        requirePositive: !primaryResolved?.pricing?.isFree
    });
    if (!budgetSlot.ok) {
        if (freeSlot) freeSlot.release();
        const msg = budgetSlot.status === 402 && limitRes.maxOutputTokens > 0
            ? `${budgetSlot.message} Reduce max_tokens or top up your account.`
            : budgetSlot.message;
        return sendGatewayError(req, res, budgetSlot.status, {
            message: msg,
            type: budgetSlot.status === 429 ? 'rate_limit_error' : 'insufficient_quota',
            code: budgetSlot.code
        });
    }
    let reservedCostIdr = estWorstCaseCost;

    try {
    for (let i = 0; i < attempts.length; i++) {
        const attempt = attempts[i];
        lastAttempt = attempt;
        const resolvedModel = attempt.resolvedModel;

        if (resolvedModel?.pricing?.isFree && !freeSlot) {
            const slotCheck = acquireFreeQuotaSlot(req.apiKeyRecord, {
                estimatedPromptTokens: Math.ceil(promptChars / 4),
                config
            });
            if (!slotCheck.ok) {
                freeQuotaBlocked = slotCheck;
                continue;
            }
            freeSlot = slotCheck;
            if (!freeSlot.unlimited && Number.isFinite(freeSlot.remainingTokens) && limitRes.targetField) {
                const curCap = Number(basePayload[limitRes.targetField] || limitRes.maxOutputTokens || config.defaultMaxOutputTokens);
                basePayload[limitRes.targetField] = Math.min(curCap, Math.max(64, freeSlot.remainingTokens));
            }
        }

        const attemptEstCost = estimateWorstCaseCostIdr({
            resolvedModel,
            providerUsed: attempt.provider,
            promptChars,
            maxOutputTokens: limitRes.maxOutputTokens,
            count: Number(basePayload.n || 1),
            config
        });
        const afford = canAffordModel(req.apiKeyRecord, resolvedModel, {
            count: Number(basePayload.n || 1),
            minEstimatedIdr: attemptEstCost,
            alreadyReservedIdr: reservedCostIdr
        });
        if (!afford.ok) {
            balanceBlocked = afford;
            continue;
        }
        if (attemptEstCost > reservedCostIdr) {
            const exp = budgetSlot.expand(attemptEstCost);
            if (!exp.ok) {
                balanceBlocked = exp;
                continue;
            }
            reservedCostIdr = attemptEstCost;
        }

        const fallbackUsed = i > 0;
        const { poolName, keys } = getKeysForAttempt(attempt, config);
        if (!keys.length) continue;
        balanceBlocked = null;

        const triedKeys = new Set();
        const maxKeyTries = keys.length;

        for (let kTry = 0; kTry < maxKeyTries; kTry++) {
            const apiKey = pickProviderKey(poolName, keys, triedKeys);
            if (!apiKey) break;
            triedKeys.add(apiKey);

            const payload = { ...basePayload, model: attempt.upstreamModelId };
            const url = upstreamPathBuilder(attempt);
            const headers = {
                'Content-Type': 'application/json',
                ...(extraHeadersBuilder ? extraHeadersBuilder(attempt, apiKey, req) : { Authorization: `Bearer ${apiKey}` })
            };

            const ac = new AbortController();
            const onClientClose = () => {
                if (!res.writableEnded) ac.abort(new Error('Client disconnected'));
            };
            if (isStream) {
                res.on('close', onClientClose);
            }

            try {
                const upstreamRes = await fetchWithTimeout(
                    url,
                    { method: 'POST', headers, body: JSON.stringify(payload) },
                    config.upstreamTimeoutMs,
                    ac
                );

                const contentType = String(upstreamRes.headers.get('content-type') || '').toLowerCase();

                if (!upstreamRes.ok || (isStream && contentType.includes('application/json') && !contentType.includes('text/event-stream'))) {
                    const errText = await upstreamRes.text().catch(() => '');
                    const status = upstreamRes.ok ? 502 : upstreamRes.status;
                    if ([401, 429].includes(status)) {
                        markKeyCooldown(poolName, apiKey);
                    }
                    lastStatus = status;
                    lastErrorMessage = parseErrorPayload(errText, `Upstream HTTP ${status}`);
                    if (isStream) res.off('close', onClientClose);

                    // Retry another key in the same provider pool on 401/429
                    if ([401, 429].includes(status) && kTry < maxKeyTries - 1) {
                        continue;
                    }

                    // Fallback to next provider/model attempt
                    if (i < attempts.length - 1 && shouldFallback(status, errText)) {
                        break;
                    }

                    recordBillingAndLog({
                        requestId,
                        apiKeyRecord: req.apiKeyRecord,
                        endpoint,
                        requestedModel: attempt.requestedModel,
                        resolvedModel,
                        attempt,
                        fallbackUsed,
                        stream: isStream,
                        usage: normalizeUsage(null),
                        statusCode: status,
                        latencyMs: Date.now() - startTime,
                        errorMessage: lastErrorMessage
                    });

                    setGatewayHeaders(res, attempt, fallbackUsed, null, requestId);
                    return sendGatewayError(req, res, status, {
                        message: lastErrorMessage,
                        type: mapStatusToErrorType(status),
                        code: `upstream_${status}`
                    });
                }

                if (isStream) {
                    res.status(200);
                    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
                    res.setHeader('Cache-Control', 'no-cache, no-transform');
                    res.setHeader('Connection', 'keep-alive');
                    res.setHeader('X-Accel-Buffering', 'no');
                    setGatewayHeaders(res, attempt, fallbackUsed, null, requestId);
                    if (resolvedModel?.pricing?.isFree && freeSlot?.status) {
                        setFreeQuotaHeaders(res, freeSlot.status);
                    }
                    if (typeof res.flushHeaders === 'function') res.flushHeaders();

                    const decoder = new TextDecoder();
                    let lineBuf = '';
                    let capturedUsage = null;
                    let anthropicUsage = null;
                    let completionChars = 0;

                    const reader = upstreamRes.body.getReader();
                    try {
                        while (true) {
                            const { done, value } = await reader.read();
                            if (done) break;
                            res.write(value);

                            lineBuf += decoder.decode(value, { stream: true });
                            const lines = lineBuf.split('\n');
                            lineBuf = lines.pop() || '';
                            for (const rawLine of lines) {
                                const line = rawLine.trim();
                                if (!line.startsWith('data:')) continue;
                                const dataStr = line.slice(5).trim();
                                if (!dataStr || dataStr === '[DONE]') continue;
                                try {
                                    const evt = JSON.parse(dataStr);
                                    if (evt.usage && evt.type !== 'message_delta') {
                                        capturedUsage = evt.usage;
                                    }
                                    if (evt.response?.usage) {
                                        capturedUsage = evt.response.usage;
                                    }
                                    if (evt.type === 'message_start' && evt.message?.usage) {
                                        anthropicUsage = {
                                            ...(anthropicUsage || {}),
                                            input_tokens: Number(evt.message.usage.input_tokens || 0),
                                            cache_read_input_tokens: Number(evt.message.usage.cache_read_input_tokens || 0),
                                            cache_creation_input_tokens: Number(evt.message.usage.cache_creation_input_tokens || 0),
                                            output_tokens: Number(evt.message.usage.output_tokens || 0)
                                        };
                                    }
                                    if (evt.type === 'message_delta' && evt.usage) {
                                        anthropicUsage = {
                                            ...(anthropicUsage || { input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }),
                                            ...(evt.usage.input_tokens !== undefined ? { input_tokens: Number(evt.usage.input_tokens) } : {}),
                                            output_tokens: Number(evt.usage.output_tokens || 0)
                                        };
                                    }
                                    const delta = evt.choices?.[0]?.delta;
                                    if (delta?.content) completionChars += String(delta.content).length;
                                    if (delta?.reasoning_content) completionChars += String(delta.reasoning_content).length;
                                    if (Array.isArray(delta?.tool_calls)) completionChars += JSON.stringify(delta.tool_calls).length;
                                    if (evt.delta) completionChars += typeof evt.delta === 'string' ? evt.delta.length : JSON.stringify(evt.delta).length;
                                } catch {}
                            }
                        }
                    } catch (streamErr) {
                        // Tetap tagih token yang sudah terkirim meskipun client memutus koneksi di tengah stream
                        if (!ac.signal.aborted) {
                            throw streamErr;
                        }
                    } finally {
                        res.off('close', onClientClose);
                        if (!res.writableEnded) res.end();
                        const finalRawUsage = anthropicUsage || capturedUsage;
                        const usage = normalizeUsage(finalRawUsage, promptChars, completionChars);
                        recordBillingAndLog({
                            requestId,
                            apiKeyRecord: req.apiKeyRecord,
                            endpoint,
                            requestedModel: attempt.requestedModel,
                            resolvedModel,
                            attempt,
                            fallbackUsed,
                            stream: true,
                            usage,
                            statusCode: 200,
                            latencyMs: Date.now() - startTime
                        });
                    }
                    return;
                }

                // Non-streaming JSON response
                const rawText = await upstreamRes.text();
                let parsed;
                try {
                    parsed = JSON.parse(rawText);
                } catch {
                    lastStatus = 502;
                    lastErrorMessage = 'Invalid JSON returned by upstream provider';
                    if (i < attempts.length - 1) break;
                    return sendGatewayError(req, res, 502, {
                        message: lastErrorMessage,
                        type: 'upstream_error',
                        code: 'invalid_json'
                    });
                }

                // Some gateways return 200 with embedded { error: ... }
                if (parsed?.error && !parsed?.choices && !parsed?.data && !parsed?.output && !parsed?.content) {
                    const msg = sanitizeErrorMessage(parsed.error?.message || JSON.stringify(parsed.error));
                    lastStatus = 502;
                    lastErrorMessage = msg;
                    if (i < attempts.length - 1 && shouldFallback(502, msg)) {
                        break;
                    }
                    recordBillingAndLog({
                        requestId,
                        apiKeyRecord: req.apiKeyRecord,
                        endpoint,
                        requestedModel: attempt.requestedModel,
                        resolvedModel,
                        attempt,
                        fallbackUsed,
                        stream: false,
                        usage: normalizeUsage(null),
                        statusCode: 502,
                        latencyMs: Date.now() - startTime,
                        errorMessage: msg
                    });
                    setGatewayHeaders(res, attempt, fallbackUsed, null, requestId);
                    return sendGatewayError(req, res, 502, {
                        message: msg,
                        type: 'upstream_error',
                        code: 'upstream_502'
                    });
                }

                const rawUsage = parsed?.usage || parsed?.response?.usage || null;
                const completionChars = parsed?.choices?.[0]?.message?.content
                    ? String(parsed.choices[0].message.content).length
                    : 0;
                const usage = normalizeUsage(rawUsage, promptChars, completionChars);

                const { billedCostIdr } = recordBillingAndLog({
                    requestId,
                    apiKeyRecord: req.apiKeyRecord,
                    endpoint,
                    requestedModel: attempt.requestedModel,
                    resolvedModel,
                    attempt,
                    fallbackUsed,
                    stream: false,
                    usage,
                    statusCode: 200,
                    latencyMs: Date.now() - startTime
                });

                setGatewayHeaders(res, attempt, fallbackUsed, billedCostIdr, requestId);
                if (freeSlot) {
                    freeSlot.release();
                    freeSlot = null;
                }
                if (resolvedModel?.pricing?.isFree) {
                    setFreeQuotaHeaders(res, getFreeQuotaStatus(req.apiKeyRecord, config));
                }
                return res.status(200).json(parsed);
            } catch (err) {
                if (isStream) res.off('close', onClientClose);
                lastStatus = 504;
                lastErrorMessage = sanitizeErrorMessage(err.message || 'Network/timeout error calling upstream provider');
                if (ac.signal.aborted && res.writableEnded) {
                    return;
                }
                if (i < attempts.length - 1) {
                    break;
                }
            }
        }
    }

    if (freeQuotaBlocked) {
        if (freeQuotaBlocked.retryAfterSec) res.setHeader('Retry-After', String(freeQuotaBlocked.retryAfterSec));
        setFreeQuotaHeaders(res, freeQuotaBlocked.quotaStatus);
        return sendGatewayError(req, res, freeQuotaBlocked.status || 429, {
            message: freeQuotaBlocked.message,
            type: 'rate_limit_error',
            code: freeQuotaBlocked.code
        });
    }

    if (balanceBlocked) {
        return sendGatewayError(req, res, balanceBlocked.status, {
            message: balanceBlocked.message,
            type: 'insufficient_quota',
            code: balanceBlocked.code
        });
    }

    recordBillingAndLog({
        requestId,
        apiKeyRecord: req.apiKeyRecord,
        endpoint,
        requestedModel: lastAttempt.requestedModel || modelNames[0],
        resolvedModel: lastAttempt.resolvedModel || primaryResolved,
        attempt: lastAttempt,
        fallbackUsed: attempts.length > 1,
        stream: isStream,
        usage: normalizeUsage(null),
        statusCode: lastStatus,
        latencyMs: Date.now() - startTime,
        errorMessage: lastErrorMessage
    });

    return sendGatewayError(req, res, lastStatus, {
        message: lastErrorMessage,
        type: mapStatusToErrorType(lastStatus),
        code: `upstream_${lastStatus}`
    });
    } finally {
        if (freeSlot) freeSlot.release();
        budgetSlot.release();
    }
}

async function proxyChatCompletions(req, res) {
    return proxyOpenAIEndpoint({
        req,
        res,
        endpoint: '/v1/chat/completions',
        upstreamPathBuilder: attempt => `${attempt.baseUrl}/chat/completions`,
        isStream: Boolean(req.body?.stream),
        injectStreamUsage: true,
        validatePayload: body => {
            if (!Array.isArray(body.messages) || !body.messages.length) {
                return 'Missing or invalid required field: messages (must be a non-empty array).';
            }
            return null;
        }
    });
}

async function proxyCompletions(req, res) {
    return proxyOpenAIEndpoint({
        req,
        res,
        endpoint: '/v1/completions',
        upstreamPathBuilder: attempt => `${attempt.baseUrl}/completions`,
        isStream: Boolean(req.body?.stream),
        injectStreamUsage: true,
        validatePayload: body => {
            if (!body.prompt) {
                return 'Missing required field: prompt';
            }
            return null;
        }
    });
}

async function proxyResponses(req, res) {
    return proxyOpenAIEndpoint({
        req,
        res,
        endpoint: '/v1/responses',
        upstreamPathBuilder: attempt => `${attempt.baseUrl}/responses`,
        isStream: Boolean(req.body?.stream),
        validatePayload: body => {
            if (body.input === undefined || body.input === null || body.input === '') {
                return 'Missing required field: input';
            }
            return null;
        }
    });
}

async function proxyAnthropicMessages(req, res) {
    return proxyOpenAIEndpoint({
        req,
        res,
        endpoint: '/v1/messages',
        upstreamPathBuilder: attempt => `${attempt.origin}/v1/messages`,
        extraHeadersBuilder: (_attempt, apiKey, r) => ({
            'x-api-key': apiKey,
            Authorization: `Bearer ${apiKey}`,
            'anthropic-version': r.headers['anthropic-version'] || '2023-06-01',
            ...(r.headers['anthropic-beta'] ? { 'anthropic-beta': r.headers['anthropic-beta'] } : {})
        }),
        isStream: Boolean(req.body?.stream),
        validatePayload: body => {
            if (!Array.isArray(body.messages) || !body.messages.length) {
                return 'Missing or invalid required field: messages (must be a non-empty array).';
            }
            return null;
        }
    });
}

async function proxyAnthropicCountTokens(req, res) {
    const config = getConfig();
    const requestedModel = String(req.body?.model || '').trim();
    if (!requestedModel) {
        return sendGatewayError(req, res, 400, {
            message: 'Missing required field: model',
            type: 'invalid_request_error',
            code: 'missing_model'
        });
    }

    const resolvedModel = resolveModel(requestedModel);
    const billableCheck = validateModelBillable(resolvedModel, requestedModel, req, config);
    if (!billableCheck.ok) {
        return sendGatewayError(req, res, billableCheck.status, billableCheck);
    }
    const attempts = buildProviderAttemptOrder(resolvedModel, req.headers['x-shiroko-route'] || req.headers['x-shiroko-provider'], config);

    for (const attempt of attempts) {
        const { poolName, keys } = getKeysForAttempt(attempt, config);
        const apiKey = pickProviderKey(poolName, keys);
        if (!apiKey) continue;
        try {
            const upstreamRes = await fetchWithTimeout(
                `${attempt.origin}/v1/messages/count_tokens`,
                {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        'x-api-key': apiKey,
                        Authorization: `Bearer ${apiKey}`,
                        'anthropic-version': req.headers['anthropic-version'] || '2023-06-01'
                    },
                    body: JSON.stringify({ ...stripGatewayFields(req.body), model: attempt.upstreamModelId })
                },
                Math.min(config.upstreamTimeoutMs, 30_000)
            );
            if (upstreamRes.ok) {
                const json = await upstreamRes.json();
                return res.status(200).json(json);
            }
        } catch {}
    }

    const est = Math.max(1, Math.ceil((estimatePromptChars(req.body) + JSON.stringify(req.body?.system || '').length) / 4));
    return res.status(200).json({ input_tokens: est });
}

async function proxyEmbeddings(req, res) {
    return proxyOpenAIEndpoint({
        req,
        res,
        endpoint: '/v1/embeddings',
        upstreamPathBuilder: attempt => `${attempt.baseUrl}/embeddings`,
        isStream: false,
        validatePayload: body => {
            if (body.input === undefined || body.input === null || body.input === '') {
                return 'Missing required field: input';
            }
            return null;
        }
    });
}

function isPrivateIp(ip) {
    if (!ip) return true;
    const clean = String(ip).trim().replace(/^\[|\]$/g, '').split('%')[0].toLowerCase();
    if (!clean) return true;
    if (net.isIPv4(clean)) {
        const [a, b] = clean.split('.').map(Number);
        if (a === 10 || a === 127 || a === 0) return true;
        if (a === 169 && b === 254) return true;
        if (a === 192 && b === 168) return true;
        if (a === 172 && b >= 16 && b <= 31) return true;
        if (a === 100 && b >= 64 && b <= 127) return true;
        if (a === 192 && b === 0) return true;
        if (a === 198 && (b === 18 || b === 19)) return true;
        if (a >= 224) return true;
        return false;
    }
    if (net.isIPv6(clean)) {
        if (clean === '::1' || clean === '::') return true;
        if (clean.startsWith('fc') || clean.startsWith('fd') || clean.startsWith('fe8') || clean.startsWith('fe9') || clean.startsWith('fea') || clean.startsWith('feb') || clean.startsWith('ff')) {
            return true;
        }
        // IPv4-mapped IPv6: ::ffff:127.0.0.1 atau ::ffff:7f00:1
        if (clean.startsWith('::ffff:')) {
            const mapped = clean.slice(7);
            if (net.isIPv4(mapped)) return isPrivateIp(mapped);
            const hexMatch = mapped.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
            if (hexMatch) {
                const hi = parseInt(hexMatch[1], 16);
                const lo = parseInt(hexMatch[2], 16);
                const v4 = `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
                return isPrivateIp(v4);
            }
            return true;
        }
        return false;
    }
    return false;
}

function isSafeExternalUrl(urlStr, config = getConfig()) {
    try {
        const parsed = new URL(urlStr);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
        if (parsed.username || parsed.password) return false;
        if (config.allowPrivateImageFetch) return true;
        const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
        if (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.localhost')) {
            return false;
        }
        if (isPrivateIp(host)) return false;
        return true;
    } catch {
        return false;
    }
}

async function assertSafeExternalUrlDns(urlStr, config = getConfig()) {
    if (!isSafeExternalUrl(urlStr, config)) {
        return false;
    }
    if (config.allowPrivateImageFetch) return true;
    try {
        const parsed = new URL(urlStr);
        const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
        if (net.isIP(host)) {
            return !isPrivateIp(host);
        }
        const resolved = await dns.lookup(host, { all: true });
        if (!Array.isArray(resolved) || !resolved.length) return false;
        for (const entry of resolved) {
            if (isPrivateIp(entry.address)) return false;
        }
        return true;
    } catch {
        return false;
    }
}

async function safeFetchExternal(urlStr, options = {}, timeoutMs = 15000, { config = getConfig(), fetcher = null, maxRedirects = 5 } = {}) {
    const doFetch = fetcher || fetch;
    const isCustomTestFetcher = Boolean(fetcher && fetcher !== fetch);
    let currentUrl = String(urlStr);

    for (let hop = 0; hop <= maxRedirects; hop++) {
        const safe = isCustomTestFetcher
            ? isSafeExternalUrl(currentUrl, config)
            : await assertSafeExternalUrlDns(currentUrl, config);
        if (!safe) {
            const err = new Error('Blocked unsafe external URL.');
            err.statusCode = 400;
            throw err;
        }

        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(new Error('External fetch timeout')), timeoutMs);
        let res;
        try {
            res = await doFetch(currentUrl, {
                ...options,
                redirect: 'manual',
                signal: controller.signal
            });
        } finally {
            clearTimeout(timer);
        }

        if (res.status >= 300 && res.status < 400) {
            const loc = res.headers?.get?.('location');
            if (!loc) return res;
            if (hop === maxRedirects) {
                const err = new Error('Too many redirects.');
                err.statusCode = 400;
                throw err;
            }
            currentUrl = new URL(loc, currentUrl).toString();
            continue;
        }
        return res;
    }

    const err = new Error('Too many redirects.');
    err.statusCode = 400;
    throw err;
}

async function resolveSingleImageEntry(rawUrl, revisedPrompt, timeoutMs, config) {
    if (typeof rawUrl !== 'string') return null;
    if (rawUrl.startsWith('data:image/')) {
        const m = rawUrl.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
        if (m) return { b64_json: m[2], ...(revisedPrompt ? { revised_prompt: revisedPrompt } : {}) };
    }
    if (/^https?:\/\//i.test(rawUrl)) {
        const imgRes = await safeFetchExternal(rawUrl, {}, timeoutMs, { config });
        if (!imgRes.ok) throw new Error(`Failed to fetch image URL: HTTP ${imgRes.status}`);
        const buf = Buffer.from(await imgRes.arrayBuffer());
        return { b64_json: buf.toString('base64'), url: rawUrl, ...(revisedPrompt ? { revised_prompt: revisedPrompt } : {}) };
    }
    return null;
}

async function extractImagesFromPayload(data, timeoutMs = 30000, maxCount = 10, config = getConfig()) {
    const out = [];
    const list = Array.isArray(data?.data) ? data.data : Array.isArray(data?.images) ? data.images : [];

    for (const item of list.slice(0, maxCount)) {
        if (item?.b64_json) {
            out.push({
                b64_json: item.b64_json,
                ...(item.revised_prompt ? { revised_prompt: item.revised_prompt } : {})
            });
            continue;
        }
        const u = item?.url || (typeof item === 'string' ? item : null);
        if (u) {
            const resolved = await resolveSingleImageEntry(u, item?.revised_prompt, timeoutMs, config);
            if (resolved) out.push(resolved);
        }
    }

    if (out.length) return out;

    const directUrl = data?.url || data?.image_url || data?.image;
    if (typeof directUrl === 'string') {
        const resolved = await resolveSingleImageEntry(directUrl, undefined, timeoutMs, config);
        if (resolved) return [resolved];
    }

    const msg = data?.choices?.[0]?.message;
    if (msg) {
        if (Array.isArray(msg.images)) {
            for (const imgObj of msg.images.slice(0, maxCount)) {
                const u = imgObj?.image_url?.url || imgObj?.url;
                if (u) {
                    const resolved = await resolveSingleImageEntry(u, undefined, timeoutMs, config);
                    if (resolved) out.push(resolved);
                }
            }
            if (out.length) return out;
        }
        const contentStr = typeof msg.content === 'string'
            ? msg.content
            : Array.isArray(msg.content)
                ? msg.content.map(c => c?.image_url?.url || c?.text || '').join('\n')
                : '';

        const b64Match = contentStr.match(/data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=]+)/);
        if (b64Match) {
            return [{ b64_json: b64Match[2] }];
        }

        const mdUrl =
            contentStr.match(/!\[[^\]]*\]\((https?:\/\/[^)\s]+)\)/i) ||
            contentStr.match(/(https?:\/\/[^\s)]+\.(?:png|jpe?g|webp)(?:\?[^\s)]*)?)/i);
        if (mdUrl?.[1]) {
            const resolved = await resolveSingleImageEntry(mdUrl[1], undefined, timeoutMs, config);
            if (resolved) return [resolved];
        }
    }

    throw new Error('Upstream response did not contain a valid image.');
}

async function extractImageFromPayload(data, timeoutMs = 30000) {
    const items = await extractImagesFromPayload(data, timeoutMs, 1);
    return items[0];
}

async function generateImageAttempt(attempt, apiKey, body, timeoutMs, config = getConfig(), maxN = 4) {
    const modelId = attempt.upstreamModelId;
    const isMultimodal = /(gpt-4o-image|gemini-.*image|gemini-nano-banana|nano-banana)/i.test(modelId);
    const headers = { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' };
    const n = Math.min(maxN, Math.max(1, Math.floor(Number(body.n || 1)) || 1));

    if (!isMultimodal || attempt.provider === 'tokenmurah') {
        const genPayload = {
            model: modelId,
            prompt: body.prompt,
            n,
            size: body.size || '1024x1024'
        };
        if (body.quality) genPayload.quality = body.quality;
        if (body.style) genPayload.style = body.style;
        if (body.response_format) genPayload.response_format = body.response_format;

        const res = await fetchWithTimeout(
            `${attempt.baseUrl}/images/generations`,
            { method: 'POST', headers, body: JSON.stringify(genPayload) },
            timeoutMs
        );

        if (res.ok) {
            const data = await res.json();
            return await extractImagesFromPayload(data, timeoutMs, n, config);
        }

        const errText = await res.text().catch(() => '');
        if (![400, 404, 405, 502].includes(res.status)) {
            const err = new Error(parseErrorPayload(errText, `HTTP ${res.status}`));
            err.status = res.status;
            err.rawText = errText;
            throw err;
        }
    }

    const chatRes = await fetchWithTimeout(
        `${attempt.baseUrl}/chat/completions`,
        {
            method: 'POST',
            headers,
            body: JSON.stringify({
                model: modelId,
                messages: [{ role: 'user', content: `Generate an image: ${body.prompt}` }]
            })
        },
        timeoutMs
    );

    if (!chatRes.ok) {
        const errText = await chatRes.text().catch(() => '');
        const err = new Error(parseErrorPayload(errText, `HTTP ${chatRes.status}`));
        err.status = chatRes.status;
        err.rawText = errText;
        throw err;
    }

    const chatData = await chatRes.json();
    return await extractImagesFromPayload(chatData, timeoutMs, n, config);
}

async function editImageAttempt(attempt, apiKey, { fileBuffer, fileMime, fileName, body }, timeoutMs, config = getConfig(), maxN = 4) {
    const modelId = attempt.upstreamModelId;
    const form = new FormData();
    form.append('model', modelId);
    form.append('prompt', body.prompt || '');
    if (body.size) form.append('size', body.size);
    const n = Math.min(maxN, Math.max(1, Math.floor(Number(body.n || 1)) || 1));
    if (body.n) form.append('n', String(n));
    form.append('image', new Blob([fileBuffer], { type: fileMime || 'image/png' }), fileName || 'image.png');

    const res = await fetchWithTimeout(
        `${attempt.baseUrl}/images/edits`,
        {
            method: 'POST',
            headers: { Authorization: `Bearer ${apiKey}` },
            body: form
        },
        timeoutMs
    );

    if (res.ok) {
        const data = await res.json();
        return await extractImagesFromPayload(data, timeoutMs, n, config);
    }

    const errText = await res.text().catch(() => '');
    if (![400, 404, 405, 502].includes(res.status)) {
        const err = new Error(parseErrorPayload(errText, `HTTP ${res.status}`));
        err.status = res.status;
        err.rawText = errText;
        throw err;
    }

    const dataUri = `data:${fileMime || 'image/png'};base64,${fileBuffer.toString('base64')}`;
    const chatRes = await fetchWithTimeout(
        `${attempt.baseUrl}/chat/completions`,
        {
            method: 'POST',
            headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({
                model: modelId,
                messages: [{
                    role: 'user',
                    content: [
                        { type: 'text', text: body.prompt || 'Edit this image.' },
                        { type: 'image_url', image_url: { url: dataUri } }
                    ]
                }]
            })
        },
        timeoutMs
    );

    if (!chatRes.ok) {
        const chatErrText = await chatRes.text().catch(() => '');
        const err = new Error(parseErrorPayload(chatErrText, `HTTP ${chatRes.status}`));
        err.status = chatRes.status;
        err.rawText = chatErrText;
        throw err;
    }

    const chatData = await chatRes.json();
    return await extractImagesFromPayload(chatData, timeoutMs, n, config);
}

async function proxyImagesGenerations(req, res) {
    const startTime = Date.now();
    const config = getConfig();
    const requestId = getRequestId(req);
    const modelNames = buildModelAttemptQueue(req, 'gemini-3.1-flash-image');
    const requestedModel = modelNames[0];
    const prompt = String(req.body?.prompt || '').trim();

    if (!prompt) {
        return sendGatewayError(req, res, 400, {
            message: 'Missing required field: prompt',
            type: 'invalid_request_error',
            code: 'missing_prompt'
        });
    }

    const primaryResolved = resolveModel(requestedModel);
    if (!assertModelBalance(req, res, primaryResolved)) {
        return;
    }

    const hubMatch = findImageHubModel(requestedModel);
    const hasCloudImageProvider = Boolean(
        (primaryResolved?.providers?.unorouter?.id && config.unoRouterKeys.length) ||
        (primaryResolved?.providers?.tokenmurah?.id && (config.tokenMurahRegularKeys.length || config.tokenMurahCheapKeys.length))
    );
    if (hubMatch && !hasCloudImageProvider) {
        const hubPricing = primaryResolved?.pricing || computeImageHubPricing(hubMatch, config);
        const requestedN = Math.min(4, Math.max(1, Number(req.body?.n || 1)));

        if (!hubPricing.isFree && req.apiKeyRecord && !req.apiKeyRecord.unlimited) {
            const expectedCostIdr = Number(hubPricing.perRequestIdr || 0) * requestedN;
            if (req.apiKeyRecord.balance_idr < expectedCostIdr) {
                return sendGatewayError(req, res, 402, {
                    message: `Insufficient IDR balance for ${hubMatch.id} (requires Rp${expectedCostIdr} for ${requestedN} image(s)). Top up or use anima-turbo:free.`,
                    type: 'insufficient_quota',
                    code: 'insufficient_balance'
                });
            }
            if (
                req.apiKeyRecord.credit_limit_idr !== null &&
                req.apiKeyRecord.credit_limit_idr !== undefined &&
                req.apiKeyRecord.usage_idr + expectedCostIdr > req.apiKeyRecord.credit_limit_idr
            ) {
                return sendGatewayError(req, res, 402, {
                    message: 'API key credit limit exceeded.',
                    type: 'insufficient_quota',
                    code: 'key_credit_limit_exceeded'
                });
            }
        }

        const hubAttempt = {
            provider: 'image_hub',
            requestedModel,
            resolvedModel: primaryResolved || { id: hubMatch.id, category: 'image', pricing: hubPricing },
            upstreamModelId: hubMatch.id
        };
        const expectedHubCostIdr = hubPricing.isFree ? 0 : Number(hubPricing.perRequestIdr || 0) * requestedN;
        const hubSlot = acquireBudgetSlot(req.apiKeyRecord, {
            estimatedCostIdr: expectedHubCostIdr,
            maxConcurrent: 4,
            requirePositive: !hubPricing.isFree
        });
        if (!hubSlot.ok) {
            return sendGatewayError(req, res, hubSlot.status, {
                message: hubSlot.message,
                type: hubSlot.status === 429 ? 'rate_limit_error' : 'insufficient_quota',
                code: hubSlot.code
            });
        }
        try {
            const hubResult = await generateImageHub({
                modelId: hubMatch.id,
                prompt,
                negativePrompt: req.body?.negative_prompt || '',
                size: req.body?.size || '1024x1536',
                steps: req.body?.steps || null,
                cfgScale: req.body?.cfg_scale || null,
                n: requestedN,
                config
            });

            let upstreamCostIdr = 0;
            let billedCostIdr = 0;
            if (hubResult.provider === 'civitai' && !hubPricing.isFree) {
                const buzzToUsd = Math.max(0.0001, Number(config.civitaiBuzzToUsd || 0.001));
                const usdToIdr = Math.max(1, Number(config.usdToIdr || 18000));
                const markup = Math.max(1, Number(config.priceMarkup || 1.15));
                upstreamCostIdr = roundIdr(Number(hubResult.totalBuzzCost || 0) * buzzToUsd * usdToIdr, 2);
                billedCostIdr = Math.ceil(upstreamCostIdr * markup);
            }

            hubAttempt.provider = hubResult.provider || 'image_hub';

            recordBillingAndLog({
                requestId,
                apiKeyRecord: req.apiKeyRecord,
                endpoint: '/v1/images/generations',
                requestedModel,
                resolvedModel: hubAttempt.resolvedModel,
                attempt: hubAttempt,
                fallbackUsed: hubResult.fallbackUsed,
                stream: false,
                usage: normalizeUsage(null),
                count: hubResult.items.length,
                overrideCost: { upstreamCostIdr, billedCostIdr },
                statusCode: 200,
                latencyMs: Date.now() - startTime
            });
            setGatewayHeaders(res, hubAttempt, hubResult.fallbackUsed, billedCostIdr, requestId);
            const data = hubResult.items.map(item => (
                req.body?.response_format === 'url' && item.url
                    ? { url: item.url }
                    : { b64_json: item.b64_json }
            ));
            return res.status(200).json({
                created: Math.floor(Date.now() / 1000),
                data
            });
        } catch (err) {
            const msg = sanitizeErrorMessage(err.message);
            recordBillingAndLog({
                requestId,
                apiKeyRecord: req.apiKeyRecord,
                endpoint: '/v1/images/generations',
                requestedModel,
                resolvedModel: hubAttempt.resolvedModel,
                attempt: hubAttempt,
                fallbackUsed: true,
                stream: false,
                usage: normalizeUsage(null),
                statusCode: 502,
                latencyMs: Date.now() - startTime,
                errorMessage: msg
            });
            return sendGatewayError(req, res, 502, {
                message: msg,
                type: 'upstream_error',
                code: 'image_hub_failed'
            });
        } finally {
            hubSlot.release();
        }
    }

    const billableCheck = validateModelBillable(primaryResolved, requestedModel, req, config);
    if (!billableCheck.ok) {
        return sendGatewayError(req, res, billableCheck.status, billableCheck);
    }

    const attempts = buildCombinedAttempts(modelNames, req, config)
        .filter(a => validateModelBillable(a.resolvedModel, a.requestedModel, req, config).ok);
    if (!attempts.length) {
        return sendGatewayError(req, res, 503, {
            message: `No provider configured for image model "${requestedModel}".`,
            type: 'service_unavailable',
            code: 'provider_unavailable'
        });
    }

    const maxImageN = req.apiKeyRecord?.unlimited ? 10 : 4;
    const requestedN = Math.min(maxImageN, Math.max(1, Math.floor(Number(req.body?.n || 1)) || 1));
    const estImageCost = estimateWorstCaseCostIdr({
        resolvedModel: primaryResolved,
        providerUsed: attempts[0]?.provider,
        count: requestedN,
        config
    });
    const imgSlot = acquireBudgetSlot(req.apiKeyRecord, {
        estimatedCostIdr: estImageCost,
        maxConcurrent: 4,
        requirePositive: !primaryResolved?.pricing?.isFree
    });
    if (!imgSlot.ok) {
        return sendGatewayError(req, res, imgSlot.status, {
            message: imgSlot.message,
            type: imgSlot.status === 429 ? 'rate_limit_error' : 'insufficient_quota',
            code: imgSlot.code
        });
    }
    let reservedImgCost = estImageCost;

    let lastStatus = 502;
    let lastErrorMessage = 'Image generation failed';
    let lastAttempt = attempts[0];
    let balanceBlocked = null;

    try {
    for (let i = 0; i < attempts.length; i++) {
        const attempt = attempts[i];
        lastAttempt = attempt;
        const attemptEstCost = estimateWorstCaseCostIdr({
            resolvedModel: attempt.resolvedModel,
            providerUsed: attempt.provider,
            count: requestedN,
            config
        });
        const afford = canAffordModel(req.apiKeyRecord, attempt.resolvedModel, {
            count: requestedN,
            minEstimatedIdr: attemptEstCost,
            alreadyReservedIdr: reservedImgCost
        });
        if (!afford.ok) {
            balanceBlocked = afford;
            continue;
        }
        if (attemptEstCost > reservedImgCost) {
            const exp = imgSlot.expand(attemptEstCost);
            if (!exp.ok) {
                balanceBlocked = exp;
                continue;
            }
            reservedImgCost = attemptEstCost;
        }
        const fallbackUsed = i > 0;
        const { poolName, keys } = getKeysForAttempt(attempt, config);
        if (!keys.length) continue;
        balanceBlocked = null;

        const triedKeys = new Set();
        for (let kTry = 0; kTry < keys.length; kTry++) {
            const apiKey = pickProviderKey(poolName, keys, triedKeys);
            if (!apiKey) break;
            triedKeys.add(apiKey);

            try {
                const imgItems = await generateImageAttempt(attempt, apiKey, req.body, config.upstreamTimeoutMs, config, maxImageN);
                const count = Math.max(1, imgItems.length);
                const { billedCostIdr } = recordBillingAndLog({
                    requestId,
                    apiKeyRecord: req.apiKeyRecord,
                    endpoint: '/v1/images/generations',
                    requestedModel: attempt.requestedModel,
                    resolvedModel: attempt.resolvedModel,
                    attempt,
                    fallbackUsed,
                    stream: false,
                    usage: normalizeUsage(null),
                    count,
                    statusCode: 200,
                    latencyMs: Date.now() - startTime
                });

                setGatewayHeaders(res, attempt, fallbackUsed, billedCostIdr, requestId);
                const data = imgItems.map(imgResult => {
                    const item = req.body?.response_format === 'url' && imgResult.url
                        ? { url: imgResult.url }
                        : { b64_json: imgResult.b64_json };
                    if (imgResult.revised_prompt) item.revised_prompt = imgResult.revised_prompt;
                    return item;
                });

                return res.status(200).json({
                    created: Math.floor(Date.now() / 1000),
                    data
                });
            } catch (err) {
                const status = err.status || 502;
                if ([401, 429].includes(status)) markKeyCooldown(poolName, apiKey);
                lastStatus = status;
                lastErrorMessage = sanitizeErrorMessage(err.message);
                if ([401, 429].includes(status) && kTry < keys.length - 1) {
                    continue;
                }
                if (i < attempts.length - 1 && shouldFallback(status, err.rawText || err.message)) {
                    break;
                }
                i = attempts.length;
                break;
            }
        }
    }

    if (balanceBlocked) {
        return sendGatewayError(req, res, balanceBlocked.status, {
            message: balanceBlocked.message,
            type: 'insufficient_quota',
            code: balanceBlocked.code
        });
    }

    if (hubMatch && hasCloudImageProvider) {
        try {
            const hubResult = await generateImageHub({
                modelId: hubMatch.id,
                prompt,
                negativePrompt: req.body?.negative_prompt || '',
                size: req.body?.size || '1024x1536',
                steps: req.body?.steps || null,
                cfgScale: req.body?.cfg_scale || null,
                n: requestedN,
                config
            });
            const hubAttempt = {
                provider: hubResult.provider || 'image_hub',
                requestedModel,
                resolvedModel: primaryResolved,
                upstreamModelId: hubMatch.id
            };
            const { billedCostIdr } = recordBillingAndLog({
                requestId,
                apiKeyRecord: req.apiKeyRecord,
                endpoint: '/v1/images/generations',
                requestedModel,
                resolvedModel: primaryResolved,
                attempt: hubAttempt,
                fallbackUsed: true,
                stream: false,
                usage: normalizeUsage(null),
                count: Math.max(1, hubResult.items.length),
                statusCode: 200,
                latencyMs: Date.now() - startTime
            });
            setGatewayHeaders(res, hubAttempt, true, billedCostIdr, requestId);
            const data = hubResult.items.map(item => (
                req.body?.response_format === 'url' && item.url
                    ? { url: item.url }
                    : { b64_json: item.b64_json }
            ));
            return res.status(200).json({
                created: Math.floor(Date.now() / 1000),
                data
            });
        } catch (hubErr) {
            lastErrorMessage = sanitizeErrorMessage(hubErr.message || lastErrorMessage);
        }
    }

    recordBillingAndLog({
        requestId,
        apiKeyRecord: req.apiKeyRecord,
        endpoint: '/v1/images/generations',
        requestedModel: lastAttempt.requestedModel || requestedModel,
        resolvedModel: lastAttempt.resolvedModel || primaryResolved,
        attempt: lastAttempt,
        fallbackUsed: attempts.length > 1,
        stream: false,
        usage: normalizeUsage(null),
        statusCode: lastStatus,
        latencyMs: Date.now() - startTime,
        errorMessage: lastErrorMessage
    });

    return sendGatewayError(req, res, lastStatus, {
        message: lastErrorMessage,
        type: mapStatusToErrorType(lastStatus),
        code: `upstream_${lastStatus}`
    });
    } finally {
        imgSlot.release();
    }
}

async function proxyImagesEdits(req, res) {
    const startTime = Date.now();
    const config = getConfig();
    const requestId = getRequestId(req);
    const modelNames = buildModelAttemptQueue(req, 'gemini-3.1-flash-image');
    const requestedModel = modelNames[0];
    const file = req.file || (Array.isArray(req.files) ? req.files[0] : null);

    if (!file?.buffer) {
        return sendGatewayError(req, res, 400, {
            message: 'Missing required image file field: image',
            type: 'invalid_request_error',
            code: 'missing_image'
        });
    }

    const primaryResolved = resolveModel(requestedModel);
    if (!assertModelBalance(req, res, primaryResolved)) {
        return;
    }

    const billableCheck = validateModelBillable(primaryResolved, requestedModel, req, config);
    if (!billableCheck.ok) {
        return sendGatewayError(req, res, billableCheck.status, billableCheck);
    }

    const attempts = buildCombinedAttempts(modelNames, req, config)
        .filter(a => validateModelBillable(a.resolvedModel, a.requestedModel, req, config).ok);
    if (!attempts.length) {
        return sendGatewayError(req, res, 503, {
            message: `No provider configured for image edit model "${requestedModel}".`,
            type: 'service_unavailable',
            code: 'provider_unavailable'
        });
    }

    const maxImageN = req.apiKeyRecord?.unlimited ? 10 : 4;
    const requestedN = Math.min(maxImageN, Math.max(1, Math.floor(Number(req.body?.n || 1)) || 1));
    const estEditCost = estimateWorstCaseCostIdr({
        resolvedModel: primaryResolved,
        providerUsed: attempts[0]?.provider,
        count: requestedN,
        config
    });
    const editSlot = acquireBudgetSlot(req.apiKeyRecord, {
        estimatedCostIdr: estEditCost,
        maxConcurrent: 4,
        requirePositive: !primaryResolved?.pricing?.isFree
    });
    if (!editSlot.ok) {
        return sendGatewayError(req, res, editSlot.status, {
            message: editSlot.message,
            type: editSlot.status === 429 ? 'rate_limit_error' : 'insufficient_quota',
            code: editSlot.code
        });
    }
    let reservedEditCost = estEditCost;

    let lastStatus = 502;
    let lastErrorMessage = 'Image edit failed';
    let lastAttempt = attempts[0];
    let balanceBlocked = null;

    try {
    for (let i = 0; i < attempts.length; i++) {
        const attempt = attempts[i];
        lastAttempt = attempt;
        const attemptEstCost = estimateWorstCaseCostIdr({
            resolvedModel: attempt.resolvedModel,
            providerUsed: attempt.provider,
            count: requestedN,
            config
        });
        const afford = canAffordModel(req.apiKeyRecord, attempt.resolvedModel, {
            count: requestedN,
            minEstimatedIdr: attemptEstCost,
            alreadyReservedIdr: reservedEditCost
        });
        if (!afford.ok) {
            balanceBlocked = afford;
            continue;
        }
        if (attemptEstCost > reservedEditCost) {
            const exp = editSlot.expand(attemptEstCost);
            if (!exp.ok) {
                balanceBlocked = exp;
                continue;
            }
            reservedEditCost = attemptEstCost;
        }
        const fallbackUsed = i > 0;
        const { poolName, keys } = getKeysForAttempt(attempt, config);
        if (!keys.length) continue;
        balanceBlocked = null;

        const triedKeys = new Set();
        for (let kTry = 0; kTry < keys.length; kTry++) {
            const apiKey = pickProviderKey(poolName, keys, triedKeys);
            if (!apiKey) break;
            triedKeys.add(apiKey);

            try {
                const imgItems = await editImageAttempt(attempt, apiKey, {
                    fileBuffer: file.buffer,
                    fileMime: file.mimetype,
                    fileName: file.originalname,
                    body: req.body || {}
                }, config.upstreamTimeoutMs, config, maxImageN);

                const count = Math.max(1, imgItems.length);
                const { billedCostIdr } = recordBillingAndLog({
                    requestId,
                    apiKeyRecord: req.apiKeyRecord,
                    endpoint: '/v1/images/edits',
                    requestedModel: attempt.requestedModel,
                    resolvedModel: attempt.resolvedModel,
                    attempt,
                    fallbackUsed,
                    stream: false,
                    usage: normalizeUsage(null),
                    count,
                    statusCode: 200,
                    latencyMs: Date.now() - startTime
                });

                setGatewayHeaders(res, attempt, fallbackUsed, billedCostIdr, requestId);
                return res.status(200).json({
                    created: Math.floor(Date.now() / 1000),
                    data: imgItems.map(imgResult => ({ b64_json: imgResult.b64_json }))
                });
            } catch (err) {
                const status = err.status || 502;
                if ([401, 429].includes(status)) markKeyCooldown(poolName, apiKey);
                lastStatus = status;
                lastErrorMessage = sanitizeErrorMessage(err.message);
                if ([401, 429].includes(status) && kTry < keys.length - 1) {
                    continue;
                }
                if (i < attempts.length - 1 && shouldFallback(status, err.rawText || err.message)) {
                    break;
                }
                i = attempts.length;
                break;
            }
        }
    }

    if (balanceBlocked) {
        return sendGatewayError(req, res, balanceBlocked.status, {
            message: balanceBlocked.message,
            type: 'insufficient_quota',
            code: balanceBlocked.code
        });
    }

    recordBillingAndLog({
        requestId,
        apiKeyRecord: req.apiKeyRecord,
        endpoint: '/v1/images/edits',
        requestedModel: lastAttempt.requestedModel || requestedModel,
        resolvedModel: lastAttempt.resolvedModel || primaryResolved,
        attempt: lastAttempt,
        fallbackUsed: attempts.length > 1,
        stream: false,
        usage: normalizeUsage(null),
        statusCode: lastStatus,
        latencyMs: Date.now() - startTime,
        errorMessage: lastErrorMessage
    });

    return sendGatewayError(req, res, lastStatus, {
        message: lastErrorMessage,
        type: mapStatusToErrorType(lastStatus),
        code: `upstream_${lastStatus}`
    });
    } finally {
        editSlot.release();
    }
}

async function proxyAudioSpeech(req, res) {
    const startTime = Date.now();
    const config = getConfig();
    const requestId = getRequestId(req);
    const modelNames = buildModelAttemptQueue(req, 'tts-1');
    const requestedModel = modelNames[0];
    const input = String(req.body?.input || '').trim();

    if (!input) {
        return sendGatewayError(req, res, 400, {
            message: 'Missing required field: input',
            type: 'invalid_request_error',
            code: 'missing_input'
        });
    }

    const primaryResolved = resolveModel(requestedModel);
    if (!assertModelBalance(req, res, primaryResolved)) return;

    const billableCheck = validateModelBillable(primaryResolved, requestedModel, req, config);
    if (!billableCheck.ok) {
        return sendGatewayError(req, res, billableCheck.status, billableCheck);
    }

    const attempts = buildCombinedAttempts(modelNames, req, config)
        .filter(a => validateModelBillable(a.resolvedModel, a.requestedModel, req, config).ok);
    if (!attempts.length) {
        return sendGatewayError(req, res, 503, {
            message: `No provider configured for audio model "${requestedModel}".`,
            type: 'service_unavailable',
            code: 'provider_unavailable'
        });
    }

    const estSpeechCost = estimateWorstCaseCostIdr({
        resolvedModel: primaryResolved,
        providerUsed: attempts[0]?.provider,
        promptChars: input.length,
        maxOutputTokens: 0,
        count: 1,
        config
    });
    const speechSlot = acquireBudgetSlot(req.apiKeyRecord, {
        estimatedCostIdr: estSpeechCost,
        maxConcurrent: 4,
        requirePositive: !primaryResolved?.pricing?.isFree
    });
    if (!speechSlot.ok) {
        return sendGatewayError(req, res, speechSlot.status, {
            message: speechSlot.message,
            type: speechSlot.status === 429 ? 'rate_limit_error' : 'insufficient_quota',
            code: speechSlot.code
        });
    }
    let reservedSpeechCost = estSpeechCost;

    let lastStatus = 502;
    let lastErrorMessage = 'Audio synthesis failed';
    let lastAttempt = attempts[0];
    let balanceBlocked = null;

    try {
    for (let i = 0; i < attempts.length; i++) {
        const attempt = attempts[i];
        lastAttempt = attempt;
        const attemptEstCost = estimateWorstCaseCostIdr({
            resolvedModel: attempt.resolvedModel,
            providerUsed: attempt.provider,
            promptChars: input.length,
            maxOutputTokens: 0,
            count: 1,
            config
        });
        const afford = canAffordModel(req.apiKeyRecord, attempt.resolvedModel, {
            minEstimatedIdr: attemptEstCost,
            alreadyReservedIdr: reservedSpeechCost
        });
        if (!afford.ok) {
            balanceBlocked = afford;
            continue;
        }
        if (attemptEstCost > reservedSpeechCost) {
            const exp = speechSlot.expand(attemptEstCost);
            if (!exp.ok) {
                balanceBlocked = exp;
                continue;
            }
            reservedSpeechCost = attemptEstCost;
        }
        const fallbackUsed = i > 0;
        const { poolName, keys } = getKeysForAttempt(attempt, config);
        const apiKey = pickProviderKey(poolName, keys);
        if (!apiKey) continue;
        balanceBlocked = null;

        try {
            const payload = { ...stripGatewayFields(req.body), model: attempt.upstreamModelId };
            const upstreamRes = await fetchWithTimeout(
                `${attempt.baseUrl}/audio/speech`,
                {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
                    body: JSON.stringify(payload)
                },
                config.upstreamTimeoutMs
            );

            if (!upstreamRes.ok) {
                const errText = await upstreamRes.text().catch(() => '');
                if ([401, 429].includes(upstreamRes.status)) markKeyCooldown(poolName, apiKey);
                lastStatus = upstreamRes.status;
                lastErrorMessage = parseErrorPayload(errText, `Upstream HTTP ${upstreamRes.status}`);
                if (i < attempts.length - 1 && shouldFallback(upstreamRes.status, errText)) continue;
                break;
            }

            const buf = Buffer.from(await upstreamRes.arrayBuffer());
            const usage = normalizeUsage(null, input.length, 0);
            const { billedCostIdr } = recordBillingAndLog({
                requestId,
                apiKeyRecord: req.apiKeyRecord,
                endpoint: '/v1/audio/speech',
                requestedModel: attempt.requestedModel,
                resolvedModel: attempt.resolvedModel,
                attempt,
                fallbackUsed,
                stream: false,
                usage,
                statusCode: 200,
                latencyMs: Date.now() - startTime
            });

            setGatewayHeaders(res, attempt, fallbackUsed, billedCostIdr, requestId);
            res.setHeader('Content-Type', upstreamRes.headers.get('content-type') || 'audio/mpeg');
            return res.status(200).send(buf);
        } catch (err) {
            lastStatus = 504;
            lastErrorMessage = sanitizeErrorMessage(err.message);
            if (i < attempts.length - 1) continue;
        }
    }

    if (balanceBlocked) {
        return sendGatewayError(req, res, balanceBlocked.status, {
            message: balanceBlocked.message,
            type: 'insufficient_quota',
            code: balanceBlocked.code
        });
    }

    recordBillingAndLog({
        requestId,
        apiKeyRecord: req.apiKeyRecord,
        endpoint: '/v1/audio/speech',
        requestedModel: lastAttempt.requestedModel || requestedModel,
        resolvedModel: lastAttempt.resolvedModel || primaryResolved,
        attempt: lastAttempt,
        fallbackUsed: attempts.length > 1,
        stream: false,
        usage: normalizeUsage(null),
        statusCode: lastStatus,
        latencyMs: Date.now() - startTime,
        errorMessage: lastErrorMessage
    });

    return sendGatewayError(req, res, lastStatus, {
        message: lastErrorMessage,
        type: mapStatusToErrorType(lastStatus),
        code: `upstream_${lastStatus}`
    });
    } finally {
        speechSlot.release();
    }
}

async function proxyAudioTranscriptions(req, res) {
    const startTime = Date.now();
    const config = getConfig();
    const requestId = getRequestId(req);
    const modelNames = buildModelAttemptQueue(req, 'whisper-1');
    const requestedModel = modelNames[0];
    const file = req.file || (Array.isArray(req.files) ? req.files[0] : null);

    if (!file?.buffer) {
        return sendGatewayError(req, res, 400, {
            message: 'Missing required audio file field: file',
            type: 'invalid_request_error',
            code: 'missing_file'
        });
    }

    const primaryResolved = resolveModel(requestedModel);
    if (!assertModelBalance(req, res, primaryResolved)) return;

    const billableCheck = validateModelBillable(primaryResolved, requestedModel, req, config);
    if (!billableCheck.ok) {
        return sendGatewayError(req, res, billableCheck.status, billableCheck);
    }

    const attempts = buildCombinedAttempts(modelNames, req, config)
        .filter(a => validateModelBillable(a.resolvedModel, a.requestedModel, req, config).ok);
    if (!attempts.length) {
        return sendGatewayError(req, res, 503, {
            message: `No provider configured for transcription model "${requestedModel}".`,
            type: 'service_unavailable',
            code: 'provider_unavailable'
        });
    }

    const estSttChars = Math.max(100, Math.ceil(file.buffer.length / 64));
    const estSttCost = estimateWorstCaseCostIdr({
        resolvedModel: primaryResolved,
        providerUsed: attempts[0]?.provider,
        promptChars: estSttChars,
        maxOutputTokens: 0,
        count: 1,
        config
    });
    const sttSlot = acquireBudgetSlot(req.apiKeyRecord, {
        estimatedCostIdr: estSttCost,
        maxConcurrent: 4,
        requirePositive: !primaryResolved?.pricing?.isFree
    });
    if (!sttSlot.ok) {
        return sendGatewayError(req, res, sttSlot.status, {
            message: sttSlot.message,
            type: sttSlot.status === 429 ? 'rate_limit_error' : 'insufficient_quota',
            code: sttSlot.code
        });
    }
    let reservedSttCost = estSttCost;

    let lastStatus = 502;
    let lastErrorMessage = 'Audio transcription failed';
    let lastAttempt = attempts[0];
    let balanceBlocked = null;

    try {
    for (let i = 0; i < attempts.length; i++) {
        const attempt = attempts[i];
        lastAttempt = attempt;
        const attemptEstCost = estimateWorstCaseCostIdr({
            resolvedModel: attempt.resolvedModel,
            providerUsed: attempt.provider,
            promptChars: estSttChars,
            maxOutputTokens: 0,
            count: 1,
            config
        });
        const afford = canAffordModel(req.apiKeyRecord, attempt.resolvedModel, {
            minEstimatedIdr: attemptEstCost,
            alreadyReservedIdr: reservedSttCost
        });
        if (!afford.ok) {
            balanceBlocked = afford;
            continue;
        }
        if (attemptEstCost > reservedSttCost) {
            const exp = sttSlot.expand(attemptEstCost);
            if (!exp.ok) {
                balanceBlocked = exp;
                continue;
            }
            reservedSttCost = attemptEstCost;
        }
        const fallbackUsed = i > 0;
        const { poolName, keys } = getKeysForAttempt(attempt, config);
        const apiKey = pickProviderKey(poolName, keys);
        if (!apiKey) continue;
        balanceBlocked = null;

        try {
            const form = new FormData();
            form.append('model', attempt.upstreamModelId);
            if (req.body?.language) form.append('language', String(req.body.language));
            if (req.body?.prompt) form.append('prompt', String(req.body.prompt));
            if (req.body?.response_format) form.append('response_format', String(req.body.response_format));
            form.append('file', new Blob([file.buffer], { type: file.mimetype || 'audio/mpeg' }), file.originalname || 'audio.mp3');

            const upstreamRes = await fetchWithTimeout(
                `${attempt.baseUrl}/audio/transcriptions`,
                {
                    method: 'POST',
                    headers: { Authorization: `Bearer ${apiKey}` },
                    body: form
                },
                config.upstreamTimeoutMs
            );

            const text = await upstreamRes.text();
            if (!upstreamRes.ok) {
                if ([401, 429].includes(upstreamRes.status)) markKeyCooldown(poolName, apiKey);
                lastStatus = upstreamRes.status;
                lastErrorMessage = parseErrorPayload(text, `Upstream HTTP ${upstreamRes.status}`);
                if (i < attempts.length - 1 && shouldFallback(upstreamRes.status, text)) continue;
                break;
            }

            let parsed;
            try {
                parsed = JSON.parse(text);
            } catch {
                parsed = { text };
            }

            const usage = normalizeUsage(parsed?.usage || null, 0, String(parsed?.text || '').length);
            const { billedCostIdr } = recordBillingAndLog({
                requestId,
                apiKeyRecord: req.apiKeyRecord,
                endpoint: '/v1/audio/transcriptions',
                requestedModel: attempt.requestedModel,
                resolvedModel: attempt.resolvedModel,
                attempt,
                fallbackUsed,
                stream: false,
                usage,
                statusCode: 200,
                latencyMs: Date.now() - startTime
            });

            setGatewayHeaders(res, attempt, fallbackUsed, billedCostIdr, requestId);
            return res.status(200).json(parsed);
        } catch (err) {
            lastStatus = 504;
            lastErrorMessage = sanitizeErrorMessage(err.message);
            if (i < attempts.length - 1) continue;
        }
    }

    if (balanceBlocked) {
        return sendGatewayError(req, res, balanceBlocked.status, {
            message: balanceBlocked.message,
            type: 'insufficient_quota',
            code: balanceBlocked.code
        });
    }

    recordBillingAndLog({
        requestId,
        apiKeyRecord: req.apiKeyRecord,
        endpoint: '/v1/audio/transcriptions',
        requestedModel: lastAttempt.requestedModel || requestedModel,
        resolvedModel: lastAttempt.resolvedModel || primaryResolved,
        attempt: lastAttempt,
        fallbackUsed: attempts.length > 1,
        stream: false,
        usage: normalizeUsage(null),
        statusCode: lastStatus,
        latencyMs: Date.now() - startTime,
        errorMessage: lastErrorMessage
    });

    return sendGatewayError(req, res, lastStatus, {
        message: lastErrorMessage,
        type: mapStatusToErrorType(lastStatus),
        code: `upstream_${lastStatus}`
    });
    } finally {
        sttSlot.release();
    }
}

module.exports = {
    buildProviderAttemptOrder,
    shouldFallback,
    proxyChatCompletions,
    proxyCompletions,
    proxyResponses,
    proxyAnthropicMessages,
    proxyAnthropicCountTokens,
    proxyEmbeddings,
    proxyImagesGenerations,
    proxyImagesEdits,
    proxyAudioSpeech,
    proxyAudioTranscriptions,
    extractImageFromPayload,
    extractImagesFromPayload,
    isPrivateIp,
    isSafeExternalUrl,
    assertSafeExternalUrlDns,
    safeFetchExternal
};
