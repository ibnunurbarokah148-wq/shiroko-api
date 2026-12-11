const express = require('express');
const { getConfig } = require('../config/env');
const { getToolPricingSummary } = require('../config/tool-pricing');
const { requireApiKey, requireUserOrAdmin } = require('../middlewares/auth.middleware');
const { getKeyUsageSummary, getUserUsageSummary } = require('../db/database');
const {
    getCatalogState,
    getPublicCatalogStats,
    getPricingTable,
    buildOpenCodeConfig
} = require('../services/model-catalog.service');
const { resolvePublicOrigin } = require('../services/auth.service');
const { getFreeQuotaStatus, getFreeToolsQuotaStatus } = require('../services/free-quota.service');

const router = express.Router();

function sanitizeUsageRow(row) {
    const copy = { ...row };
    copy.route = copy.fallback_used ? 'failover' : 'primary';
    delete copy.provider;
    delete copy.upstream_model;
    return copy;
}

router.get('/health', (_req, res) => {
    const catalog = getCatalogState();
    const config = getConfig();
    return res.json({
        ok: true,
        service: 'shiroko-api',
        uptimeSec: Math.round(process.uptime()),
        tool_price_idr: config.toolFlatPriceIdr !== null ? config.toolFlatPriceIdr : 0,
        tool_pricing: getToolPricingSummary(config),
        free_ai_limits: {
            daily_requests: config.freeAiDailyRequestLimit,
            daily_tokens: config.freeAiDailyTokenLimit,
            rpm: config.freeAiRpmLimit,
            reset_utc: '00:00'
        },
        free_tools_limits: {
            daily_requests: config.freeToolsDailyRequestLimit,
            rpm: config.freeToolsRpmLimit,
            reset_utc: '00:00'
        },
        catalog: {
            lastSyncedAt: catalog.lastSyncedAt,
            ...getPublicCatalogStats(catalog)
        }
    });
});

router.get('/api/pricing', requireUserOrAdmin, (req, res) => {
    const data = getPricingTable({
        q: req.query.q,
        type: req.query.type,
        ha: req.query.ha,
        capability: req.query.capability,
        free: req.query.free,
        uncensored: req.query.uncensored
    });
    return res.json(data);
});

router.get('/api/usage', requireApiKey({ checkBalance: false }), (req, res) => {
    if (!req.apiKeyRecord) {
        if (req.user) {
            const summary = getUserUsageSummary(req.user.id, req.query.limit || 50);
            return res.json({
                key: null,
                user: { id: req.user.id, name: req.user.name, balance_idr: req.user.balance_idr },
                free_quota: getFreeQuotaStatus(req.user),
                free_tools_quota: getFreeToolsQuotaStatus(req.user),
                totals: summary.totals,
                overview: summary.overview,
                recent: (summary.recent || []).map(sanitizeUsageRow)
            });
        }
        return res.json({ key: null, free_quota: null, free_tools_quota: null, totals: {}, overview: null, recent: [] });
    }
    const summary = getKeyUsageSummary(req.apiKeyRecord.id, req.query.limit || 50);
    return res.json({
        key: {
            id: req.apiKeyRecord.id,
            name: req.apiKeyRecord.name,
            key_prefix: req.apiKeyRecord.key_prefix,
            balance_idr: req.apiKeyRecord.balance_idr,
            credit_limit_idr: req.apiKeyRecord.credit_limit_idr,
            usage_idr: req.apiKeyRecord.usage_idr,
            unlimited: req.apiKeyRecord.unlimited,
            rate_limit_rpm: req.apiKeyRecord.rate_limit_rpm
        },
        free_quota: getFreeQuotaStatus(req.apiKeyRecord),
        free_tools_quota: getFreeToolsQuotaStatus(req.apiKeyRecord),
        totals: summary.totals,
        overview: summary.overview,
        recent: (summary.recent || []).map(sanitizeUsageRow)
    });
});

router.get('/api/opencode-config', requireUserOrAdmin, (req, res) => {
    const baseUrl = resolvePublicOrigin(req);
    const configJson = buildOpenCodeConfig(baseUrl, '{env:SHIROKO_API_KEY}');
    return res.json(configJson);
});

router.get('/openapi.json', (req, res) => {
    const serverUrl = resolvePublicOrigin(req);
    return res.json({
        openapi: '3.1.0',
        info: {
            title: 'Shiroko AI Gateway API',
            version: '2.0.0',
            description: 'OpenAI, OpenRouter, and Anthropic-compatible AI Gateway with high-availability automatic failover.'
        },
        servers: [
            { url: `${serverUrl}/v1`, description: 'Primary v1 gateway' },
            { url: `${serverUrl}/api/v1`, description: 'OpenRouter-compatible alias' }
        ],
        components: {
            securitySchemes: {
                bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'API Key' },
                xApiKey: { type: 'apiKey', in: 'header', name: 'x-api-key' }
            }
        },
        security: [{ bearerAuth: [] }, { xApiKey: [] }],
        paths: {
            '/models': { get: { summary: 'List models (OpenAI + OpenRouter metadata)' } },
            '/models/{modelId}': { get: { summary: 'Get single model details' } },
            '/chat/completions': { post: { summary: 'Create chat completion (JSON & SSE)' } },
            '/completions': { post: { summary: 'Create legacy text completion' } },
            '/responses': { post: { summary: 'OpenAI Responses API' } },
            '/messages': { post: { summary: 'Anthropic Messages API' } },
            '/messages/count_tokens': { post: { summary: 'Count Anthropic message tokens' } },
            '/embeddings': { post: { summary: 'Create embeddings' } },
            '/images/generations': { post: { summary: 'Generate images' } },
            '/images/edits': { post: { summary: 'Edit images (multipart)' } },
            '/audio/speech': { post: { summary: 'Text-to-speech audio generation' } },
            '/audio/transcriptions': { post: { summary: 'Speech-to-text transcription (multipart)' } },
            '/auth/key': { get: { summary: 'Inspect API key limits and balance (OpenRouter)' } },
            '/credits': { get: { summary: 'Inspect remaining credits (OpenRouter)' } },
            '/generation': { get: { summary: 'Lookup generation cost & token usage by ID (OpenRouter)' } },
            '/dashboard/billing/subscription': { get: { summary: 'Billing subscription info' } },
            '/dashboard/billing/usage': { get: { summary: 'Daily billing usage breakdown' } },
            '/tools': { get: { summary: 'List all Shiroko Tools API endpoints' } },
            '/tools/dl': { get: { summary: 'Auto-detect media downloader (TikTok, IG, YT, X, FB, Pinterest, Spotify, MediaFire, CapCut)' }, post: { summary: 'Auto-detect media downloader' } },
            '/tools/qr': { get: { summary: 'Generate QR code (PNG or JSON data URL)' }, post: { summary: 'Generate QR code' } },
            '/tools/math': { get: { summary: 'Safe mathematical expression evaluator' }, post: { summary: 'Evaluate math expression' } },
            '/tools/unit': { get: { summary: 'Convert length, mass, time, data, and temperature units' } },
            '/tools/translate': { get: { summary: 'Translate text across languages' }, post: { summary: 'Translate text' } },
            '/tools/wiki': { get: { summary: 'Search Wikipedia summaries' } },
            '/tools/kbbi': { get: { summary: 'Lookup Indonesian dictionary (KBBI)' } },
            '/tools/weather': { get: { summary: 'Get current weather forecast by city' } },
            '/tools/bmkg': { get: { summary: 'Get latest BMKG earthquake report' } },
            '/tools/sholat': { get: { summary: 'Get daily Islamic prayer times by city' } },
            '/tools/currency': { get: { summary: 'Convert currency rates' } },
            '/tools/crypto': { get: { summary: 'Get cryptocurrency prices in IDR and USD' } },
            '/tools/lyrics': { get: { summary: 'Search song lyrics' } },
            '/tools/shortlink': { get: { summary: 'Shorten external URL' }, post: { summary: 'Shorten external URL' } },
            '/tools/bypass': { get: { summary: 'Unshorten or bypass ad-gated skip links' }, post: { summary: 'Bypass shortlink URL' } },
            '/tools/phishing': { get: { summary: 'Analyze URL phishing risk and redirect chain' }, post: { summary: 'Check URL phishing risk' } },
            '/tools/harilibur': { get: { summary: 'Get Indonesian national holidays list' } },
            '/tools/maker/brat': { get: { summary: 'Generate Brat typography image or sticker' }, post: { summary: 'Generate Brat image or sticker' } },
            '/tools/maker/balogo': { get: { summary: 'Generate Blue Archive title style logo' }, post: { summary: 'Generate Blue Archive title style logo' } },
            '/tools/maker/carbon': { get: { summary: 'Render Carbon / CodeSnap code window' }, post: { summary: 'Render Carbon code window' } },
            '/tools/maker/iqc': { get: { summary: 'Generate iMessage quote card (iQC)' }, post: { summary: 'Generate iQC card' } },
            '/tools/maker/qc': { get: { summary: 'Generate chat quote bubble card' }, post: { summary: 'Generate chat quote bubble card' } },
            '/tools/maker/faketweet': { get: { summary: 'Generate parody X/Twitter post card' }, post: { summary: 'Generate parody tweet card' } },
            '/tools/maker/fakenotifwa': { get: { summary: 'Generate parody WhatsApp notification card' }, post: { summary: 'Generate parody WhatsApp notification card' } },
            '/tools/maker/musiccard': { get: { summary: 'Generate Now Playing Hi-Fi music card' }, post: { summary: 'Generate music card' } },
            '/tools/maker/ship': { get: { summary: 'Generate compatibility meter ship card' }, post: { summary: 'Generate ship card' } },
            '/tools/maker/certificate': { get: { summary: 'Generate Abydos Academy appreciation certificate' }, post: { summary: 'Generate certificate card' } },
            '/tools/maker/welcome': { get: { summary: 'Generate group welcome or goodbye card' }, post: { summary: 'Generate welcome/goodbye card' } },
            '/tools/maker/smeme': { get: { summary: 'Overlay top/bottom meme text on image' }, post: { summary: 'Create meme image or sticker' } },
            '/tools/maker/effect': { get: { summary: 'Apply wanted, wasted, or triggered overlay effect' }, post: { summary: 'Apply overlay effect on image' } },
            '/tools/image/filter': { get: { summary: 'Apply image filters (blur, grayscale, sepia, pixelate, circle, resize, sticker)' }, post: { summary: 'Apply image filter or sticker conversion' } },
            '/tools/removebg': { get: { summary: 'Remove image background and return transparent PNG' }, post: { summary: 'Remove image background' } },
            '/tools/stalk/{platform}': { get: { summary: 'Lookup profile or game stats across github, npm, roblox, genshin, hsr, steam, mlbb, ff, minecraft, instagram, tiktok' }, post: { summary: 'Lookup profile or game stats by platform' } },
            '/tools/anime/search': { get: { summary: 'Search anime metadata via AniList' }, post: { summary: 'Search anime metadata via AniList' } },
            '/tools/anime/schedule': { get: { summary: 'Get weekly anime airing schedule (WIB)' }, post: { summary: 'Get weekly anime airing schedule (WIB)' } },
            '/tools/anime/season': { get: { summary: 'Get popular anime in current season' }, post: { summary: 'Get popular anime in current season' } },
            '/tools/anime/top': { get: { summary: 'Get top-rated anime list' }, post: { summary: 'Get top-rated anime list' } },
            '/tools/anime/manga': { get: { summary: 'Search manga via MangaDex' }, post: { summary: 'Search manga via MangaDex' } },
            '/tools/anime/waifu': { get: { summary: 'Get random SFW anime character image URL' }, post: { summary: 'Get random SFW anime character image URL' } },
            '/tools/anime/trace': { get: { summary: 'Reverse-search anime scene screenshot via Trace.moe' }, post: { summary: 'Reverse-search anime scene screenshot via Trace.moe' } },
            '/tools/net/dns': { get: { summary: 'DNS record lookup via Cloudflare DoH' }, post: { summary: 'DNS record lookup via Cloudflare DoH' } },
            '/tools/net/ip': { get: { summary: 'Public IP geolocation and ASN lookup' }, post: { summary: 'Public IP geolocation and ASN lookup' } },
            '/tools/net/http': { get: { summary: 'Inspect URL HTTP status, latency, and headers' }, post: { summary: 'Inspect URL HTTP headers' } },
            '/tools/dev/encode': { get: { summary: 'Encode or decode Base64, Hex, Binary, Morse, URL, and ROT13' }, post: { summary: 'Encode or decode text' } },
            '/tools/dev/hash': { get: { summary: 'Compute MD5, SHA1, SHA256, or SHA512 digest' }, post: { summary: 'Compute cryptographic digest' } },
            '/tools/dev/keygen': { get: { summary: 'Generate random password, UUID, hex, or base64url secret' }, post: { summary: 'Generate random secret' } },
            '/tools/quran': { get: { summary: 'Lookup Al-Quran surahs and verses with Indonesian translation' }, post: { summary: 'Lookup Al-Quran surahs and verses' } },
            '/tools/tts': { get: { summary: 'Synthesize multi-language MP3 text-to-speech' }, post: { summary: 'Synthesize multi-language MP3 text-to-speech' } },
            '/tools/qr/scan': { get: { summary: 'Decode QR code from PNG, JPEG, or WebP image' }, post: { summary: 'Decode QR code from image' } }
        }
    });
});

module.exports = router;
