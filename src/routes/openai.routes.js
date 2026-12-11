const express = require('express');
const multer = require('multer');
const { getConfig } = require('../config/env');
const { requireApiKey, sendGatewayError } = require('../middlewares/auth.middleware');
const { rateLimitByKey } = require('../middlewares/rate-limit.middleware');
const {
    getOpenAIModelList,
    resolveModel,
    formatOpenAIModelItem
} = require('../services/model-catalog.service');
const { roundUsd, roundIdr, hasValidModelPricing } = require('../services/pricing.service');
const { getFreeQuotaStatus, getFreeToolsQuotaStatus } = require('../services/free-quota.service');
const { getUsageByRequestId, getKeyUsageByDay } = require('../db/database');
const {
    proxyChatCompletions,
    proxyCompletions,
    proxyResponses,
    proxyAnthropicMessages,
    proxyAnthropicCountTokens,
    proxyEmbeddings,
    proxyImagesGenerations,
    proxyImagesEdits,
    proxyAudioSpeech,
    proxyAudioTranscriptions
} = require('../services/upstream.service');

const router = express.Router();
const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 20 * 1024 * 1024 }
});

router.get('/models', requireApiKey({ checkBalance: false }), (_req, res) => {
    const list = getOpenAIModelList();
    return res.json(list);
});

// Wildcard route supports model IDs containing '/' such as 'anthropic/claude-sonnet-4.5'
router.get('/models/*', requireApiKey({ checkBalance: false }), (req, res) => {
    const rawParam = req.params[0] || '';
    const modelId = decodeURIComponent(String(rawParam));
    const resolved = resolveModel(modelId);
    if (!resolved || resolved.passthrough || !hasValidModelPricing(resolved)) {
        return sendGatewayError(req, res, 404, {
            message: `Model '${modelId}' not found in catalog.`,
            type: 'invalid_request_error',
            code: 'model_not_found'
        });
    }
    return res.json(formatOpenAIModelItem(resolved));
});

router.post('/chat/completions', requireApiKey(), rateLimitByKey(), proxyChatCompletions);
router.post('/completions', requireApiKey(), rateLimitByKey(), proxyCompletions);
router.post('/responses', requireApiKey(), rateLimitByKey(), proxyResponses);
router.post('/messages', requireApiKey(), rateLimitByKey(), proxyAnthropicMessages);
router.post('/messages/count_tokens', requireApiKey({ checkBalance: false }), rateLimitByKey(), proxyAnthropicCountTokens);
router.post('/embeddings', requireApiKey(), rateLimitByKey(), proxyEmbeddings);
router.post('/images/generations', requireApiKey({ checkBalance: false }), rateLimitByKey(), proxyImagesGenerations);
router.post('/images/edits', requireApiKey({ checkBalance: false }), rateLimitByKey(), upload.single('image'), proxyImagesEdits);
router.post('/audio/speech', requireApiKey({ checkBalance: false }), rateLimitByKey(), proxyAudioSpeech);
router.post('/audio/transcriptions', requireApiKey({ checkBalance: false }), rateLimitByKey(), upload.single('file'), proxyAudioTranscriptions);

// OpenRouter-standard Key & Credits Inspection
function handleKeyInfo(req, res) {
    const rec = req.apiKeyRecord;
    if (!rec) {
        return res.json({
            data: {
                label: 'Anonymous',
                limit: null,
                usage: 0,
                limit_remaining: null,
                is_free_tier: true,
                rate_limit: { requests: 120, interval: '1m' }
            }
        });
    }
    const config = getConfig();
    const usdToIdr = Number(config.usdToIdr || 18000);
    const usageIdr = Number(rec.usage_idr || 0);
    const limitIdr = rec.credit_limit_idr !== null && rec.credit_limit_idr !== undefined
        ? rec.credit_limit_idr
        : (rec.unlimited ? null : roundIdr(rec.balance_idr + usageIdr, 4));
    const remainingIdr = rec.unlimited
        ? null
        : rec.credit_limit_idr !== null && rec.credit_limit_idr !== undefined
            ? Math.max(0, Math.min(rec.balance_idr, rec.credit_limit_idr - usageIdr))
            : Math.max(0, rec.balance_idr);

    return res.json({
        data: {
            label: rec.name,
            limit: limitIdr === null ? null : roundUsd(limitIdr / usdToIdr),
            usage: roundUsd(usageIdr / usdToIdr),
            limit_remaining: remainingIdr === null ? null : roundUsd(remainingIdr / usdToIdr),
            is_free_tier: Boolean(!rec.unlimited && rec.balance_idr <= 0),
            rate_limit: {
                requests: rec.rate_limit_rpm,
                interval: '1m'
            },
            currency: 'IDR',
            balance_idr: rec.balance_idr,
            usage_idr: usageIdr,
            credit_limit_idr: rec.credit_limit_idr,
            unlimited: rec.unlimited,
            free_quota: getFreeQuotaStatus(rec, config),
            free_tools_quota: getFreeToolsQuotaStatus(rec, config)
        }
    });
}

router.get('/auth/key', requireApiKey({ checkBalance: false }), handleKeyInfo);
router.get('/key', requireApiKey({ checkBalance: false }), handleKeyInfo);

router.get('/credits', requireApiKey({ checkBalance: false }), (req, res) => {
    const rec = req.apiKeyRecord;
    if (!rec) {
        return res.json({
            data: { total_credits: 0, total_usage: 0, currency: 'IDR', balance_idr: 0, total_usage_idr: 0, unlimited: true }
        });
    }
    const config = getConfig();
    const usdToIdr = Number(config.usdToIdr || 18000);
    const usageIdr = Number(rec.usage_idr || 0);
    const totalCreditsIdr = rec.unlimited ? 0 : roundIdr(rec.balance_idr + usageIdr, 4);
    return res.json({
        data: {
            total_credits: roundUsd(totalCreditsIdr / usdToIdr),
            total_usage: roundUsd(usageIdr / usdToIdr),
            currency: 'IDR',
            balance_idr: rec.balance_idr,
            total_usage_idr: usageIdr,
            unlimited: rec.unlimited
        }
    });
});

// OpenRouter-standard Generation Lookup
router.get('/generation', requireApiKey({ checkBalance: false }), (req, res) => {
    const genId = String(req.query.id || '').trim();
    if (!genId) {
        return sendGatewayError(req, res, 400, {
            message: 'Missing required query parameter: id',
            type: 'invalid_request_error',
            code: 'missing_generation_id'
        });
    }

    const row = getUsageByRequestId(genId, req.apiKeyRecord?.id || null);
    if (!row) {
        return sendGatewayError(req, res, 404, {
            message: `Generation '${genId}' not found.`,
            type: 'not_found_error',
            code: 'generation_not_found'
        });
    }

    const config = getConfig();
    const usdToIdr = Number(config.usdToIdr || 18000);
    const billedIdr = Number(row.billed_cost_idr || 0);

    return res.json({
        data: {
            id: row.request_id,
            model: row.canonical_model || row.requested_model,
            provider_name: row.fallback_used ? 'shiroko-failover' : 'shiroko-primary',
            fallback_used: Boolean(row.fallback_used),
            total_cost: roundUsd(billedIdr / usdToIdr),
            billed_cost_idr: billedIdr,
            currency: 'IDR',
            tokens_prompt: Number(row.prompt_tokens || 0),
            tokens_completion: Number(row.completion_tokens || 0),
            native_tokens_cached: Number(row.cached_tokens || 0),
            native_tokens_cache_write: Number(row.cache_write_tokens || 0),
            total_tokens: Number(row.total_tokens || 0),
            latency: Number(row.latency_ms || 0),
            streamed: Boolean(row.stream),
            status_code: Number(row.status_code || 200),
            created_at: row.created_at
        }
    });
});

// Gateway Billing Endpoints (OpenAI / New-API Compatible)
router.get('/dashboard/billing/subscription', requireApiKey({ checkBalance: false }), (req, res) => {
    const rec = req.apiKeyRecord;
    const config = getConfig();
    const usdToIdr = Number(config.usdToIdr || 18000);
    const hardLimitUsd = !rec || rec.unlimited ? 999999 : roundUsd((rec.balance_idr + rec.usage_idr) / usdToIdr);
    return res.json({
        object: 'billing_subscription',
        has_payment_method: true,
        canceled: false,
        canceled_at: null,
        delinquent: null,
        access_until: 0,
        soft_limit: hardLimitUsd,
        hard_limit: hardLimitUsd,
        system_hard_limit: hardLimitUsd,
        soft_limit_usd: hardLimitUsd,
        hard_limit_usd: hardLimitUsd,
        system_hard_limit_usd: hardLimitUsd,
        plan: { title: rec?.unlimited ? 'Unlimited' : 'Pay-as-you-go (IDR)', id: rec?.unlimited ? 'unlimited' : 'payg_idr' },
        account_name: rec?.name || 'Shiroko Client',
        balance_idr: rec?.balance_idr ?? 0,
        unlimited: Boolean(rec?.unlimited)
    });
});

router.get('/dashboard/billing/usage', requireApiKey({ checkBalance: false }), (req, res) => {
    const rec = req.apiKeyRecord;
    const config = getConfig();
    const usdToIdr = Number(config.usdToIdr || 18000);
    const startDate = req.query.start_date ? `${String(req.query.start_date).slice(0, 10)}T00:00:00.000Z` : null;
    const endDate = req.query.end_date ? `${String(req.query.end_date).slice(0, 10)}T23:59:59.999Z` : null;

    const days = rec ? getKeyUsageByDay(rec.id, startDate, endDate) : [];
    const totalIdr = days.reduce((sum, d) => sum + Number(d.billed_idr || 0), 0);
    const totalUsageCents = Math.round((totalIdr / usdToIdr) * 100 * 1000) / 1000;

    return res.json({
        object: 'list',
        daily_costs: days.map(d => ({
            timestamp: Math.floor(new Date(`${d.date}T00:00:00.000Z`).getTime() / 1000),
            date: d.date,
            requests: Number(d.requests || 0),
            total_tokens: Number(d.total_tokens || 0),
            billed_idr: Number(d.billed_idr || 0),
            line_items: [
                {
                    name: 'Shiroko AI Gateway Usage',
                    cost: Math.round((Number(d.billed_idr || 0) / usdToIdr) * 100 * 1000) / 1000
                }
            ]
        })),
        total_usage: totalUsageCents,
        total_usage_idr: roundIdr(totalIdr, 4)
    });
});

module.exports = router;
