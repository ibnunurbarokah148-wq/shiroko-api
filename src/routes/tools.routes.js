const crypto = require('crypto');
const express = require('express');
const multer = require('multer');
const { getConfig } = require('../config/env');
const { getToolPriceIdr, getToolPricingSummary } = require('../config/tool-pricing');
const { requireApiKey, sendGatewayError } = require('../middlewares/auth.middleware');
const { rateLimitByKey } = require('../middlewares/rate-limit.middleware');
const { deductBalance, logUsage } = require('../db/database');
const { acquireBudgetSlot } = require('../services/balance-guard.service');
const {
    acquireFreeToolsQuotaSlot,
    getFreeToolsQuotaStatus,
    setFreeToolsQuotaHeaders
} = require('../services/free-quota.service');
const downloader = require('../services/tools-downloader.service');
const utils = require('../services/tools-utility.service');
const maker = require('../services/tools-maker.service');
const stalker = require('../services/tools-stalker.service');
const anime = require('../services/tools-anime.service');
const extra = require('../services/tools-extra.service');
const batch4 = require('../services/tools-batch4.service');

const router = express.Router();

const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: maker.MAX_IMAGE_BYTES }
});

const mediaUploadMiddleware = upload.fields([
    { name: 'image', maxCount: 1 },
    { name: 'avatar', maxCount: 1 },
    { name: 'cover', maxCount: 1 },
    { name: 'avatar1', maxCount: 1 },
    { name: 'avatar2', maxCount: 1 }
]);

function optionalMediaUpload(req, res, next) {
    if (!req.is('multipart/form-data')) {
        return next();
    }
    mediaUploadMiddleware(req, res, (err) => {
        if (err) {
            return sendGatewayError(req, res, 400, {
                message: err.message || 'Gagal membaca file upload multipart.',
                type: 'invalid_request_error',
                code: 'invalid_multipart_upload'
            });
        }
        return next();
    });
}

function getUploadedFileBuffer(req, fieldName = 'image') {
    const file = req.files?.[fieldName]?.[0];
    return file?.buffer || null;
}

router.use(requireApiKey({ checkBalance: false }));
router.use(rateLimitByKey());

function getParam(req, name, fallback = '') {
    if (req.query?.[name] !== undefined && req.query[name] !== '') return req.query[name];
    if (req.body?.[name] !== undefined && req.body[name] !== '') return req.body[name];
    return fallback;
}

function getParamAny(req, names = [], fallback = '') {
    for (const name of names) {
        const val = getParam(req, name, undefined);
        if (val !== undefined && val !== '') return val;
    }
    return fallback;
}

function runVisualTool(req, res, toolName, renderFn, { defaultFormat = 'png' } = {}) {
    const format = String(getParam(req, 'format', defaultFormat)).toLowerCase();
    const isJson = format === 'json';
    return runTool(
        req,
        res,
        toolName,
        async () => {
            const raw = await renderFn();
            let out;
            if (Buffer.isBuffer(raw)) {
                out = await maker.formatOutputBuffer(raw, isJson ? 'png' : format);
            } else if (raw && Buffer.isBuffer(raw.buffer)) {
                if ((format === 'webp' || format === 'sticker') && raw.mime === 'image/png') {
                    out = await maker.formatOutputBuffer(raw.buffer, format);
                } else {
                    out = raw;
                }
            } else {
                throw new Error('Output gambar tidak valid.');
            }
            if (isJson) {
                return {
                    mime: out.mime || 'image/png',
                    width: out.width || null,
                    height: out.height || null,
                    data_url: `data:${out.mime || 'image/png'};base64,${out.buffer.toString('base64')}`
                };
            }
            return out;
        },
        isJson
            ? undefined
            : {
                binaryHandler: (result) => {
                    res.setHeader('Content-Type', result.mime || 'image/png');
                    if (result.width) res.setHeader('X-Image-Width', String(result.width));
                    if (result.height) res.setHeader('X-Image-Height', String(result.height));
                    return res.status(200).send(result.buffer);
                }
            }
    );
}

function assertToolBalance(req, res, costIdr) {
    const rec = req.apiKeyRecord;
    if (!rec || rec.unlimited || costIdr <= 0) return true;

    if (rec.balance_idr < costIdr) {
        sendGatewayError(req, res, 402, {
            message: 'Insufficient IDR balance to execute this tool.',
            type: 'insufficient_quota',
            code: 'insufficient_balance'
        });
        return false;
    }

    if (
        rec.credit_limit_idr !== null &&
        rec.credit_limit_idr !== undefined &&
        rec.usage_idr + costIdr > rec.credit_limit_idr
    ) {
        sendGatewayError(req, res, 402, {
            message: 'API key credit limit exceeded.',
            type: 'insufficient_quota',
            code: 'key_credit_limit_exceeded'
        });
        return false;
    }

    return true;
}

async function runTool(req, res, toolName, fn, { binaryHandler = null } = {}) {
    const started = Date.now();
    const config = getConfig();
    const baseCostIdr = getToolPriceIdr(toolName, config);
    const generationId = req.requestId || `gen_${crypto.randomBytes(12).toString('hex')}`;
    const rec = req.apiKeyRecord;

    let useFreeToolsQuota = false;
    let freeToolsSlot = null;
    let effectiveCostIdr = baseCostIdr;

    if (rec && !rec.unlimited) {
        const freeCheck = acquireFreeToolsQuotaSlot(rec, { config });
        if (freeCheck.ok && freeCheck.usedFreeQuota) {
            useFreeToolsQuota = true;
            freeToolsSlot = freeCheck;
            effectiveCostIdr = 0;
        } else if (!freeCheck.ok && !freeCheck.disabled) {
            const canPayOverflow =
                baseCostIdr > 0 &&
                rec.balance_idr >= baseCostIdr &&
                (
                    rec.credit_limit_idr === null ||
                    rec.credit_limit_idr === undefined ||
                    rec.usage_idr + baseCostIdr <= rec.credit_limit_idr
                );

            if (!canPayOverflow) {
                if (freeCheck.retryAfterSec) res.setHeader('Retry-After', String(freeCheck.retryAfterSec));
                setFreeToolsQuotaHeaders(res, freeCheck.quotaStatus);
                return sendGatewayError(req, res, freeCheck.status || 429, {
                    message: freeCheck.message,
                    type: 'rate_limit_error',
                    code: freeCheck.code
                });
            }
        }
    }

    if (!useFreeToolsQuota && !assertToolBalance(req, res, effectiveCostIdr)) {
        return;
    }

    const slot = acquireBudgetSlot(rec, {
        estimatedCostIdr: effectiveCostIdr,
        maxConcurrent: 10,
        requirePositive: !useFreeToolsQuota && effectiveCostIdr > 0
    });
    if (!slot.ok) {
        if (freeToolsSlot) freeToolsSlot.release();
        return sendGatewayError(req, res, slot.status, {
            message: slot.message,
            type: slot.status === 429 ? 'rate_limit_error' : 'insufficient_quota',
            code: slot.code
        });
    }

    try {
        const result = await fn();
        if (rec?.id && !useFreeToolsQuota && effectiveCostIdr > 0) {
            deductBalance(rec.id, effectiveCostIdr);
        }
        if (rec) {
            logUsage({
                requestId: generationId,
                keyId: rec.id,
                userId: rec.user_id || null,
                endpoint: `/v1/tools/${toolName}`,
                requestedModel: `tool:${toolName}`,
                canonicalModel: `tool:${toolName}`,
                provider: 'tools',
                upstreamModel: toolName,
                fallbackUsed: false,
                stream: false,
                billedCostIdr: effectiveCostIdr,
                isFree: useFreeToolsQuota,
                statusCode: 200,
                latencyMs: Date.now() - started
            });
        }

        if (freeToolsSlot) {
            freeToolsSlot.release();
            freeToolsSlot = null;
        }

        const freeToolsStatus = rec ? getFreeToolsQuotaStatus(rec, config) : null;
        res.setHeader('x-shiroko-generation-id', generationId);
        res.setHeader('x-shiroko-route', 'primary');
        res.setHeader('x-shiroko-cost-idr', String(effectiveCostIdr));
        res.setHeader(
            'x-shiroko-billing-mode',
            rec?.unlimited ? 'unlimited' : useFreeToolsQuota ? 'free_tools_quota' : 'payg'
        );
        if (freeToolsStatus) {
            setFreeToolsQuotaHeaders(res, freeToolsStatus);
        }

        if (binaryHandler) {
            return binaryHandler(result);
        }

        return res.json({
            ok: true,
            tool: toolName,
            generation_id: generationId,
            cost_idr: effectiveCostIdr,
            free_quota_used: useFreeToolsQuota,
            data: result
        });
    } catch (err) {
        const status = Number(err.statusCode) || 502;
        if (rec) {
            logUsage({
                requestId: generationId,
                keyId: rec.id,
                userId: rec.user_id || null,
                endpoint: `/v1/tools/${toolName}`,
                requestedModel: `tool:${toolName}`,
                canonicalModel: `tool:${toolName}`,
                provider: 'tools',
                upstreamModel: toolName,
                fallbackUsed: false,
                stream: false,
                billedCostIdr: 0,
                isFree: useFreeToolsQuota,
                statusCode: status,
                latencyMs: Date.now() - started,
                errorMessage: err.message
            });
        }
        return sendGatewayError(req, res, status, {
            message: err.message || 'Tool execution failed.',
            type: status === 400 ? 'invalid_request_error' : status === 404 ? 'not_found_error' : 'upstream_error',
            code: status === 400 ? 'invalid_tool_input' : status === 404 ? 'tool_not_found' : 'tool_execution_error'
        });
    } finally {
        if (freeToolsSlot) freeToolsSlot.release();
        slot.release();
    }
}

const CATALOG_ENDPOINTS = [
    { tool: 'dl', path: '/v1/tools/dl', methods: ['GET', 'POST'], params: ['url', 'platform'], desc: 'Auto downloader (TikTok, IG, YT, X, FB, Pinterest, Spotify, MediaFire, CapCut, GitHub, GDrive)' },
    { tool: 'dl.platform', path: '/v1/tools/dl/:platform', methods: ['GET', 'POST'], params: ['url'], desc: 'Platform-specific media downloader' },
    { tool: 'pinterest.search', path: '/v1/tools/pinterest/search', methods: ['GET', 'POST'], params: ['q', 'limit'], desc: 'Search Pinterest images' },
    { tool: 'qr', path: '/v1/tools/qr', methods: ['GET', 'POST'], params: ['text', 'format=json|png'], desc: 'Generate QR code PNG or base64 data URL' },
    { tool: 'math', path: '/v1/tools/math', methods: ['GET', 'POST'], params: ['expr'], desc: 'Safe math expression evaluator' },
    { tool: 'unit', path: '/v1/tools/unit', methods: ['GET', 'POST'], params: ['value', 'from', 'to'], desc: 'Convert length, mass, time, data, and temperature units' },
    { tool: 'translate', path: '/v1/tools/translate', methods: ['GET', 'POST'], params: ['text', 'to', 'from'], desc: 'Multi-language text translation' },
    { tool: 'wiki', path: '/v1/tools/wiki', methods: ['GET', 'POST'], params: ['q', 'lang'], desc: 'Wikipedia summary lookup' },
    { tool: 'kbbi', path: '/v1/tools/kbbi', methods: ['GET', 'POST'], params: ['word'], desc: 'Kamus Besar Bahasa Indonesia lookup' },
    { tool: 'weather', path: '/v1/tools/weather', methods: ['GET', 'POST'], params: ['city'], desc: 'Live weather forecast by city' },
    { tool: 'bmkg', path: '/v1/tools/bmkg', methods: ['GET', 'POST'], params: [], desc: 'Latest BMKG Indonesia earthquake report' },
    { tool: 'sholat', path: '/v1/tools/sholat', methods: ['GET', 'POST'], params: ['city'], desc: 'Daily prayer schedule by city' },
    { tool: 'currency', path: '/v1/tools/currency', methods: ['GET', 'POST'], params: ['amount', 'from', 'to'], desc: 'Live currency exchange conversion' },
    { tool: 'crypto', path: '/v1/tools/crypto', methods: ['GET', 'POST'], params: ['coin'], desc: 'Live crypto price in IDR and USD' },
    { tool: 'lyrics', path: '/v1/tools/lyrics', methods: ['GET', 'POST'], params: ['q'], desc: 'Song lyrics search' },
    { tool: 'shortlink', path: '/v1/tools/shortlink', methods: ['GET', 'POST'], params: ['url'], desc: 'Shorten URL via resilient providers' },
    { tool: 'bypass', path: '/v1/tools/bypass', methods: ['GET', 'POST'], params: ['url'], desc: 'Unshorten or bypass ad-gated skip links' },
    { tool: 'phishing', path: '/v1/tools/phishing', methods: ['GET', 'POST'], params: ['url'], desc: 'Inspect URL phishing risk and redirect hops' },
    { tool: 'harilibur', path: '/v1/tools/harilibur', methods: ['GET', 'POST'], params: ['year'], desc: 'Indonesian national holidays list' },
    { tool: 'maker.brat', path: '/v1/tools/maker/brat', methods: ['GET', 'POST'], params: ['text', 'theme=white|green|pink|black', 'format=png|webp|sticker|json'], desc: 'Self-hosted Brat typography sticker/image maker' },
    { tool: 'maker.balogo', path: '/v1/tools/maker/balogo', methods: ['GET', 'POST'], params: ['left', 'right', 'text', 'transparent=false|true', 'x', 'y', 'format=png|webp|sticker|json'], desc: 'Authentic Blue Archive style logo generator (skewed text, halo & cross overlay)' },
    { tool: 'maker.carbon', path: '/v1/tools/maker/carbon', methods: ['GET', 'POST'], params: ['code', 'lang', 'theme=ocean|midnight|sunset', 'format'], desc: 'Carbon / CodeSnap macOS code screenshot' },
    { tool: 'maker.iqc', path: '/v1/tools/maker/iqc', methods: ['GET', 'POST'], params: ['text', 'time', 'format'], desc: 'iMessage quote card generator' },
    { tool: 'maker.qc', path: '/v1/tools/maker/qc', methods: ['GET', 'POST'], params: ['name', 'text', 'avatar_url', 'theme=dark|light', 'time', 'format'], desc: 'Quote chat bubble card (alias: /v1/tools/maker/fakechat)' },
    { tool: 'maker.faketweet', path: '/v1/tools/maker/faketweet', methods: ['GET', 'POST'], params: ['name', 'handle', 'text', 'avatar_url', 'verified', 'format'], desc: 'Parody X/Twitter post card' },
    { tool: 'maker.fakenotifwa', path: '/v1/tools/maker/fakenotifwa', methods: ['GET', 'POST'], params: ['name', 'message', 'time', 'avatar_url', 'format'], desc: 'Parody WhatsApp banner notification card' },
    { tool: 'maker.musiccard', path: '/v1/tools/maker/musiccard', methods: ['GET', 'POST'], params: ['title', 'artist', 'album', 'elapsed', 'duration', 'cover_url', 'format'], desc: 'Hi-Fi Now Playing music card' },
    { tool: 'maker.ship', path: '/v1/tools/maker/ship', methods: ['GET', 'POST'], params: ['name1', 'name2', 'avatar1_url', 'avatar2_url', 'percent', 'verdict', 'format'], desc: 'Compatibility meter ship card' },
    { tool: 'maker.certificate', path: '/v1/tools/maker/certificate', methods: ['GET', 'POST'], params: ['title', 'recipient', 'reason', 'date', 'format'], desc: 'Abydos Academy appreciation certificate' },
    { tool: 'maker.welcome', path: '/v1/tools/maker/welcome', methods: ['GET', 'POST'], params: ['title', 'subtitle', 'user_name', 'member_count', 'avatar_url', 'mode=welcome|goodbye', 'format'], desc: 'Group welcome/goodbye card' },
    { tool: 'maker.smeme', path: '/v1/tools/maker/smeme', methods: ['GET', 'POST'], params: ['image', 'image_url', 'image_base64', 'top', 'bottom', 'format'], desc: 'Overlay meme top/bottom text onto image' },
    { tool: 'maker.effect', path: '/v1/tools/maker/effect', methods: ['GET', 'POST'], params: ['image', 'image_url', 'image_base64', 'effect=wanted|wasted|triggered', 'format'], desc: 'Apply wanted/wasted/triggered overlay effect' },
    { tool: 'image.filter', path: '/v1/tools/image/filter', methods: ['GET', 'POST'], params: ['image', 'image_url', 'image_base64', 'effect=blur|grayscale|invert|sepia|pixelate|circle|resize|sticker', 'sigma', 'width', 'height', 'format'], desc: 'Serverless Sharp image filters & sticker converter' },
    { tool: 'removebg', path: '/v1/tools/removebg', methods: ['GET', 'POST'], params: ['image', 'image_url', 'image_base64', 'format=png|webp|sticker|json'], desc: 'AI background removal returning transparent PNG' },
    { tool: 'stalk.platform', path: '/v1/tools/stalk/:platform', methods: ['GET', 'POST'], params: ['q', 'username', 'uid', 'id', 'zone', 'host', 'pkg'], desc: 'Profile/game lookup (github, npm, roblox, genshin, hsr, steam, mlbb, ff, minecraft, instagram, tiktok, chess)' },
    { tool: 'anime.search', path: '/v1/tools/anime/search', methods: ['GET', 'POST'], params: ['q'], desc: 'Search anime metadata via AniList' },
    { tool: 'anime.schedule', path: '/v1/tools/anime/schedule', methods: ['GET', 'POST'], params: ['day'], desc: 'Weekly anime airing schedule (WIB)' },
    { tool: 'anime.season', path: '/v1/tools/anime/season', methods: ['GET', 'POST'], params: ['limit'], desc: 'Popular anime in current season' },
    { tool: 'anime.top', path: '/v1/tools/anime/top', methods: ['GET', 'POST'], params: ['limit'], desc: 'Highest rated anime list' },
    { tool: 'anime.manga', path: '/v1/tools/anime/manga', methods: ['GET', 'POST'], params: ['q', 'limit'], desc: 'Search manga via MangaDex' },
    { tool: 'anime.waifu', path: '/v1/tools/anime/waifu', methods: ['GET', 'POST'], params: ['q', 'category', 'limit', 'format=json|image'], desc: 'Random SFW anime artwork via Pixiv (supports character/tag search) with automatic fallback' },
    { tool: 'anime.trace', path: '/v1/tools/anime/trace', methods: ['GET', 'POST'], params: ['image', 'image_url', 'image_base64'], desc: 'Reverse-search anime scene and episode via Trace.moe' },
    { tool: 'net.dns', path: '/v1/tools/net/dns', methods: ['GET', 'POST'], params: ['domain', 'type=A|AAAA|MX|TXT|CNAME|NS|SOA'], desc: 'DNS lookup via Cloudflare DoH' },
    { tool: 'net.ip', path: '/v1/tools/net/ip', methods: ['GET', 'POST'], params: ['ip'], desc: 'Public IP geolocation & ASN lookup' },
    { tool: 'net.http', path: '/v1/tools/net/http', methods: ['GET', 'POST'], params: ['url'], desc: 'Inspect HTTP status, latency, and response headers' },
    { tool: 'dev.encode', path: '/v1/tools/dev/encode', methods: ['GET', 'POST'], params: ['text', 'codec=base64|hex|binary|morse|url|rot13', 'mode=encode|decode'], desc: 'Encode or decode text locally' },
    { tool: 'dev.hash', path: '/v1/tools/dev/hash', methods: ['GET', 'POST'], params: ['text', 'algo=md5|sha1|sha256|sha512'], desc: 'Compute cryptographic digest' },
    { tool: 'dev.keygen', path: '/v1/tools/dev/keygen', methods: ['GET', 'POST'], params: ['type=password|uuid|hex|base64url', 'length'], desc: 'Generate secure random password, UUID, or token' },
    { tool: 'quran', path: '/v1/tools/quran', methods: ['GET', 'POST'], params: ['surah', 'ayat', 'limit'], desc: 'Al-Quran surah & verse lookup with Indonesian translation & audio' },
    { tool: 'tts', path: '/v1/tools/tts', methods: ['GET', 'POST'], params: ['text', 'lang=id', 'slow=false', 'format=mp3|json'], desc: 'Free multi-language text-to-speech MP3' },
    { tool: 'qr.scan', path: '/v1/tools/qr/scan', methods: ['GET', 'POST'], params: ['image', 'image_url', 'image_base64'], desc: 'Decode QR code from PNG, JPEG, or WebP image' },
    // Batch 4: Local Utility, Image, Makers & Direct Free Scrapers
    { tool: 'qris', path: '/v1/tools/qris', methods: ['GET', 'POST'], params: ['qris', 'amount', 'format=json|png'], desc: 'Convert static QRIS payload to dynamic QRIS with locked amount' },
    { tool: 'cekplat', path: '/v1/tools/cekplat', methods: ['GET', 'POST'], params: ['plate'], desc: 'Indonesian license plate & Korlantas region lookup (offline)' },
    { tool: 'mlbb.wr', path: '/v1/tools/mlbb/wr', methods: ['GET', 'POST'], params: ['matches', 'winrate', 'target'], desc: 'Calculate consecutive MLBB wins needed for target winrate' },
    { tool: 'net.email', path: '/v1/tools/net/email', methods: ['GET', 'POST'], params: ['email'], desc: 'Validate email syntax, disposable domain, and DNS MX records' },
    { tool: 'net.security', path: '/v1/tools/net/security', methods: ['GET', 'POST'], params: ['url'], desc: 'Audit website HTTP security headers and TLS certificate' },
    { tool: 'image.exif', path: '/v1/tools/image/exif', methods: ['GET', 'POST'], params: ['image', 'image_url', 'image_base64', 'strip=false|true', 'format=png|jpeg|webp|json'], desc: 'Inspect image metadata or strip EXIF privacy tags locally' },
    { tool: 'image.convert', path: '/v1/tools/image/convert', methods: ['GET', 'POST'], params: ['image', 'image_url', 'image_base64', 'to=webp|jpeg|png|avif', 'quality', 'width', 'height', 'format=binary|json'], desc: 'Convert and compress images locally via Sharp' },
    { tool: 'image.ascii', path: '/v1/tools/image/ascii', methods: ['GET', 'POST'], params: ['image', 'image_url', 'image_base64', 'width', 'invert=false|true'], desc: 'Convert image into ASCII art locally' },
    { tool: 'dev.format', path: '/v1/tools/dev/format', methods: ['GET', 'POST'], params: ['code', 'mode=json_pretty|json_minify|cjs2esm|esm2cjs'], desc: 'Format/minify JSON or convert CommonJS <-> ESM locally' },
    { tool: 'maker.qrisimg', path: '/v1/tools/maker/qrisimg', methods: ['GET', 'POST'], params: ['qris', 'amount', 'merchant', 'subtitle', 'format'], desc: 'Generate printable QRIS merchant standee card' },
    { tool: 'maker.emojimix', path: '/v1/tools/maker/emojimix', methods: ['GET', 'POST'], params: ['emoji1', 'emoji2', 'text', 'format'], desc: 'Combine two emojis using Google Emoji Kitchen' },
    { tool: 'maker.nulis', path: '/v1/tools/maker/nulis', methods: ['GET', 'POST'], params: ['text', 'title', 'date', 'format'], desc: 'Render handwritten-style text on lined notebook paper' },
    { tool: 'maker.textlogo', path: '/v1/tools/maker/textlogo', methods: ['GET', 'POST'], params: ['text', 'subtitle', 'style=neon|gold|metal|3d|flaming', 'format'], desc: 'Render 3D/gold/neon/metal/flaming text logo banner locally' },
    { tool: 'maker.nokia', path: '/v1/tools/maker/nokia', methods: ['GET', 'POST'], params: ['text', 'sender', 'format'], desc: 'Retro Nokia LCD SMS screen meme generator' },
    { tool: 'maker.board', path: '/v1/tools/maker/board', methods: ['GET', 'POST'], params: ['text', 'title', 'style=whiteboard|chalkboard|presentation', 'format'], desc: 'Whiteboard / chalkboard / slide presentation meme card' },
    { tool: 'maker.fakengl', path: '/v1/tools/maker/fakengl', methods: ['GET', 'POST'], params: ['text', 'header', 'theme=pink|sunset|ocean|dark', 'format'], desc: 'Fake NGL anonymous message card' },
    { tool: 'maker.iqcpink', path: '/v1/tools/maker/iqcpink', methods: ['GET', 'POST'], params: ['text', 'time', 'battery', 'format'], desc: 'Pink aesthetic iOS quote card' },
    { tool: 'maker.gamecard', path: '/v1/tools/maker/gamecard', methods: ['GET', 'POST'], params: ['name', 'game=mlbb|ff|valorant|genshin', 'rank', 'level', 'guild', 'winrate', 'avatar', 'avatar_url', 'format'], desc: 'Stylized esports player profile banner' },
    { tool: 'news.portal', path: '/v1/tools/news/:portal', methods: ['GET', 'POST'], params: ['q', 'limit'], desc: 'Indonesian news RSS aggregator (cnn, antara, cnbc, tempo, bbc, republika, sindonews)' },
    { tool: 'anime.bluearchive', path: '/v1/tools/anime/bluearchive', methods: ['GET', 'POST'], params: ['q', 'limit'], desc: 'Blue Archive student database lookup' },
    { tool: 'anime.komiku', path: '/v1/tools/anime/komiku', methods: ['GET', 'POST'], params: ['q', 'url', 'limit'], desc: 'Search or fetch manga details from Komiku Indonesia' },
    { tool: 'search.myinstants', path: '/v1/tools/search/myinstants', methods: ['GET', 'POST'], params: ['q', 'limit'], desc: 'Search sound effects & MP3 links from MyInstants' }
];

router.get('/', (req, res) => {
    const config = getConfig();
    const summary = getToolPricingSummary(config);
    return res.json({
        object: 'tools_catalog',
        pricing_mode: summary.mode,
        price_multiplier: summary.multiplier,
        cost_idr_per_call: summary.flat_idr,
        free_tools_limits: {
            daily_requests: config.freeToolsDailyRequestLimit,
            rpm: config.freeToolsRpmLimit,
            reset_utc: '00:00'
        },
        free_tools_quota: getFreeToolsQuotaStatus(req.apiKeyRecord, config),
        endpoints: CATALOG_ENDPOINTS.map(ep => ({
            ...ep,
            cost_idr: getToolPriceIdr(ep.tool, config)
        }))
    });
});

router.all('/dl', (req, res) => runTool(req, res, 'dl', () => {
    const url = getParam(req, 'url');
    const platform = getParam(req, 'platform', '');
    return downloader.downloadAuto(url, platform);
}));

router.all('/dl/:platform', (req, res) => runTool(req, res, `dl.${req.params.platform}`, () => {
    const url = getParam(req, 'url');
    return downloader.downloadAuto(url, req.params.platform);
}));

router.all('/pinterest/search', (req, res) => runTool(req, res, 'pinterest.search', () => {
    const q = getParam(req, 'q');
    const limit = getParam(req, 'limit', 8);
    return downloader.searchPinterest(q, limit);
}));

router.all('/qr', (req, res) => {
    const format = String(getParam(req, 'format', 'json')).toLowerCase();
    return runTool(req, res, 'qr', () => {
        const text = getParam(req, 'text') || getParam(req, 'data');
        return utils.generateQr(text, { format });
    }, format === 'png'
        ? {
            binaryHandler: (result) => {
                res.setHeader('Content-Type', result.mime || 'image/png');
                return res.status(200).send(result.buffer);
            }
        }
        : undefined
    );
});

router.all('/math', (req, res) => runTool(req, res, 'math', () => {
    const expr = getParam(req, 'expr') || getParam(req, 'q');
    return utils.evaluateMath(expr);
}));

router.all('/unit', (req, res) => runTool(req, res, 'unit', () => {
    return utils.convertUnit(getParam(req, 'value'), getParam(req, 'from'), getParam(req, 'to'));
}));

router.all('/translate', (req, res) => runTool(req, res, 'translate', () => {
    const text = getParam(req, 'text') || getParam(req, 'q');
    const to = getParam(req, 'to', 'id');
    const from = getParam(req, 'from', 'auto');
    return utils.translateText(text, to, from);
}));

router.all('/wiki', (req, res) => runTool(req, res, 'wiki', () => {
    const q = getParam(req, 'q') || getParam(req, 'query');
    const lang = getParam(req, 'lang', 'id');
    return utils.searchWikipedia(q, lang);
}));

router.all('/kbbi', (req, res) => runTool(req, res, 'kbbi', () => {
    const word = getParam(req, 'word') || getParam(req, 'q');
    return utils.lookupKbbi(word);
}));

router.all('/weather', (req, res) => runTool(req, res, 'weather', () => {
    const city = getParam(req, 'city') || getParam(req, 'q');
    return utils.fetchWeather(city);
}));

router.all('/bmkg', (req, res) => runTool(req, res, 'bmkg', () => utils.fetchBmkgGempa()));

router.all('/sholat', (req, res) => runTool(req, res, 'sholat', () => {
    const city = getParam(req, 'city') || getParam(req, 'q', 'Jakarta');
    return utils.fetchPrayerTimes(city);
}));

router.all('/currency', (req, res) => runTool(req, res, 'currency', () => {
    return utils.convertCurrency(getParam(req, 'amount', 1), getParam(req, 'from', 'USD'), getParam(req, 'to', 'IDR'));
}));

router.all('/crypto', (req, res) => runTool(req, res, 'crypto', () => {
    const coin = getParam(req, 'coin') || getParam(req, 'q', 'bitcoin');
    return utils.fetchCrypto(coin);
}));

router.all('/lyrics', (req, res) => runTool(req, res, 'lyrics', () => {
    const q = getParam(req, 'q') || getParam(req, 'title');
    return utils.searchLyrics(q);
}));

router.all('/shortlink', (req, res) => runTool(req, res, 'shortlink', () => {
    return utils.createShortlink(getParam(req, 'url'));
}));

router.all('/bypass', (req, res) => runTool(req, res, 'bypass', () => {
    return utils.bypassShortlink(getParam(req, 'url'));
}));

router.all('/phishing', (req, res) => runTool(req, res, 'phishing', () => {
    return utils.checkPhishingUrl(getParam(req, 'url'));
}));

router.all('/harilibur', (req, res) => runTool(req, res, 'harilibur', () => {
    return utils.getHariLibur(getParam(req, 'year'));
}));

/* ==================== BATCH 2: CANVAS MAKER, IMAGE FILTERS & REMOVEBG ==================== */
router.all('/maker/brat', (req, res) => runVisualTool(req, res, 'maker.brat', () => {
    return maker.renderBrat({
        text: getParamAny(req, ['text', 'q']),
        theme: getParam(req, 'theme', 'white')
    });
}));

router.all('/maker/balogo', (req, res) => runVisualTool(req, res, 'maker.balogo', () => {
    const rawText = getParamAny(req, ['text', 'q'], '');
    let left = getParam(req, 'left', '');
    let right = getParam(req, 'right', '');
    if (!left && !right && rawText) {
        if (String(rawText).includes('|')) {
            const parts = String(rawText).split('|');
            left = parts[0].trim();
            right = parts.slice(1).join(' ').trim();
        } else {
            const parts = String(rawText).trim().split(/\s+/);
            left = parts[0] || 'Blue';
            right = parts.slice(1).join(' ') || 'Archive';
        }
    }
    const transRaw = getParam(req, 'transparent', false);
    const transparent = transRaw === true || String(transRaw).toLowerCase() === 'true' || String(transRaw) === '1';
    return maker.renderBlueArchiveLogo({
        left: left || 'Blue',
        right: right || 'Archive',
        transparent,
        graphX: getParamAny(req, ['x', 'graph_x'], -15),
        graphY: getParamAny(req, ['y', 'graph_y'], 0)
    });
}));

router.all('/maker/carbon', (req, res) => runVisualTool(req, res, 'maker.carbon', () => {
    return maker.renderCarbonCode({
        code: getParamAny(req, ['code', 'text', 'q']),
        lang: getParam(req, 'lang', 'code'),
        theme: getParam(req, 'theme', 'ocean')
    });
}));

router.all('/maker/iqc', (req, res) => runVisualTool(req, res, 'maker.iqc', () => {
    return maker.renderIqcCard({
        text: getParamAny(req, ['text', 'q']),
        time: getParam(req, 'time', '')
    });
}));

const handleQuoteChat = (req, res) => runVisualTool(req, res, 'maker.qc', async () => {
    const avatarBuffer = await maker.resolveImageBuffer({
        fileBuffer: getUploadedFileBuffer(req, 'avatar'),
        imageBase64: getParam(req, 'avatar_base64'),
        imageUrl: getParamAny(req, ['avatar_url', 'avatar']),
        required: false
    });
    return maker.renderQuoteChat({
        name: getParam(req, 'name', 'Sensei'),
        text: getParamAny(req, ['text', 'message', 'q']),
        avatarBuffer,
        theme: getParam(req, 'theme', 'dark'),
        time: getParam(req, 'time', '')
    });
});

router.all('/maker/qc', optionalMediaUpload, handleQuoteChat);
router.all('/maker/fakechat', optionalMediaUpload, handleQuoteChat);

router.all('/maker/faketweet', optionalMediaUpload, (req, res) => runVisualTool(req, res, 'maker.faketweet', async () => {
    const avatarBuffer = await maker.resolveImageBuffer({
        fileBuffer: getUploadedFileBuffer(req, 'avatar'),
        imageBase64: getParam(req, 'avatar_base64'),
        imageUrl: getParamAny(req, ['avatar_url', 'avatar']),
        required: false
    });
    const verifiedRaw = getParam(req, 'verified', false);
    const verified = verifiedRaw === true || String(verifiedRaw).toLowerCase() === 'true' || verifiedRaw === '1';
    return maker.renderFakeTweet({
        name: getParam(req, 'name', 'Sensei'),
        handle: getParam(req, 'handle', ''),
        text: getParamAny(req, ['text', 'q']),
        avatarBuffer,
        verified
    });
}));

router.all('/maker/fakenotifwa', optionalMediaUpload, (req, res) => runVisualTool(req, res, 'maker.fakenotifwa', async () => {
    const avatarBuffer = await maker.resolveImageBuffer({
        fileBuffer: getUploadedFileBuffer(req, 'avatar'),
        imageBase64: getParam(req, 'avatar_base64'),
        imageUrl: getParamAny(req, ['avatar_url', 'avatar']),
        required: false
    });
    return maker.renderFakeNotifWa({
        name: getParam(req, 'name', 'Shiroko'),
        message: getParamAny(req, ['message', 'text', 'q']),
        time: getParam(req, 'time', 'Sekarang'),
        avatarBuffer
    });
}));

router.all('/maker/musiccard', optionalMediaUpload, (req, res) => runVisualTool(req, res, 'maker.musiccard', async () => {
    const coverBuffer = await maker.resolveImageBuffer({
        fileBuffer: getUploadedFileBuffer(req, 'cover') || getUploadedFileBuffer(req, 'image'),
        imageBase64: getParamAny(req, ['cover_base64', 'image_base64']),
        imageUrl: getParamAny(req, ['cover_url', 'image_url']),
        required: false
    });
    return maker.renderMusicCard({
        title: getParamAny(req, ['title', 'q']),
        artist: getParam(req, 'artist', 'Unknown Artist'),
        album: getParam(req, 'album', 'Shiroko Hi-Fi'),
        elapsed: getParam(req, 'elapsed', '01:28'),
        duration: getParam(req, 'duration', '03:45'),
        coverBuffer
    });
}));

router.all('/maker/ship', optionalMediaUpload, (req, res) => runVisualTool(req, res, 'maker.ship', async () => {
    const [avatar1Buffer, avatar2Buffer] = await Promise.all([
        maker.resolveImageBuffer({
            fileBuffer: getUploadedFileBuffer(req, 'avatar1'),
            imageBase64: getParam(req, 'avatar1_base64'),
            imageUrl: getParam(req, 'avatar1_url'),
            required: false
        }),
        maker.resolveImageBuffer({
            fileBuffer: getUploadedFileBuffer(req, 'avatar2'),
            imageBase64: getParam(req, 'avatar2_base64'),
            imageUrl: getParam(req, 'avatar2_url'),
            required: false
        })
    ]);
    return maker.renderShipCard({
        name1: getParam(req, 'name1'),
        name2: getParam(req, 'name2'),
        avatar1Buffer,
        avatar2Buffer,
        percent: getParam(req, 'percent', undefined),
        verdict: getParam(req, 'verdict', '')
    });
}));

router.all('/maker/certificate', (req, res) => runVisualTool(req, res, 'maker.certificate', () => {
    return maker.renderCertificate({
        title: getParam(req, 'title', 'SERTIFIKAT PENGHARGAAN'),
        recipient: getParamAny(req, ['recipient', 'name', 'q']),
        reason: getParam(req, 'reason', 'Atas dedikasi dan kontribusi luar biasa.'),
        date: getParam(req, 'date', '')
    });
}));

router.all('/maker/welcome', optionalMediaUpload, (req, res) => runVisualTool(req, res, 'maker.welcome', async () => {
    const avatarBuffer = await maker.resolveImageBuffer({
        fileBuffer: getUploadedFileBuffer(req, 'avatar') || getUploadedFileBuffer(req, 'image'),
        imageBase64: getParam(req, 'avatar_base64'),
        imageUrl: getParamAny(req, ['avatar_url', 'avatar']),
        required: false
    });
    return maker.renderWelcomeCard({
        title: getParam(req, 'title', 'Grup Komunitas'),
        subtitle: getParam(req, 'subtitle', 'Selamat datang!'),
        userName: getParamAny(req, ['user_name', 'name'], 'Member Baru'),
        memberCount: getParam(req, 'member_count', 1),
        avatarBuffer,
        mode: getParam(req, 'mode', 'welcome')
    });
}));

router.all('/maker/smeme', optionalMediaUpload, (req, res) => runVisualTool(req, res, 'maker.smeme', async () => {
    const imageBuffer = await maker.resolveImageBuffer({
        fileBuffer: getUploadedFileBuffer(req, 'image'),
        imageBase64: getParam(req, 'image_base64'),
        imageUrl: getParamAny(req, ['image_url', 'url']),
        required: true
    });
    return maker.renderStickerMeme({
        imageBuffer,
        top: getParam(req, 'top', ''),
        bottom: getParam(req, 'bottom', '')
    });
}));

router.all('/maker/effect', optionalMediaUpload, (req, res) => runVisualTool(req, res, 'maker.effect', async () => {
    const imageBuffer = await maker.resolveImageBuffer({
        fileBuffer: getUploadedFileBuffer(req, 'image'),
        imageBase64: getParam(req, 'image_base64'),
        imageUrl: getParamAny(req, ['image_url', 'url']),
        required: true
    });
    return maker.renderOverlayEffect({
        imageBuffer,
        effect: getParam(req, 'effect', 'wanted')
    });
}));

router.all('/image/filter', optionalMediaUpload, (req, res) => runVisualTool(req, res, 'image.filter', async () => {
    const imageBuffer = await maker.resolveImageBuffer({
        fileBuffer: getUploadedFileBuffer(req, 'image'),
        imageBase64: getParam(req, 'image_base64'),
        imageUrl: getParamAny(req, ['image_url', 'url']),
        required: true
    });
    return maker.processImageFilter({
        imageBuffer,
        effect: getParam(req, 'effect', 'blur'),
        width: getParam(req, 'width', undefined),
        height: getParam(req, 'height', undefined),
        sigma: getParam(req, 'sigma', 6)
    });
}));

router.all('/removebg', optionalMediaUpload, (req, res) => runVisualTool(req, res, 'removebg', async () => {
    const imageBuffer = await maker.resolveImageBuffer({
        fileBuffer: getUploadedFileBuffer(req, 'image'),
        imageBase64: getParam(req, 'image_base64'),
        imageUrl: getParamAny(req, ['image_url', 'url']),
        required: true
    });
    return maker.removeBackground({ imageBuffer });
}));

/* ==================== BATCH 2: STALKER API ==================== */
router.all('/stalk/:platform', (req, res) => runTool(req, res, `stalk.${req.params.platform}`, () => {
    return stalker.stalkByPlatform(req.params.platform, {
        q: getParam(req, 'q'),
        username: getParam(req, 'username'),
        uid: getParam(req, 'uid'),
        id: getParam(req, 'id'),
        zone: getParam(req, 'zone'),
        server: getParam(req, 'server'),
        host: getParam(req, 'host'),
        pkg: getParam(req, 'pkg')
    });
}));

/* ==================== BATCH 3: ANIME, NETWORK, DEV, QURAN, TTS & QR SCAN ==================== */
router.all('/anime/search', (req, res) => runTool(req, res, 'anime.search', () => {
    return anime.searchAnime(getParamAny(req, ['q', 'query', 'title']));
}));

router.all('/anime/schedule', (req, res) => runTool(req, res, 'anime.schedule', () => {
    return anime.getAnimeSchedule(getParamAny(req, ['day', 'hari'], ''));
}));

router.all('/anime/season', (req, res) => runTool(req, res, 'anime.season', () => {
    return anime.getAnimeSeasonNow(getParam(req, 'limit', 12));
}));

router.all('/anime/top', (req, res) => runTool(req, res, 'anime.top', () => {
    return anime.getTopAnime(getParam(req, 'limit', 12));
}));

router.all('/anime/manga', (req, res) => runTool(req, res, 'anime.manga', () => {
    return anime.searchManga(getParamAny(req, ['q', 'query', 'title']), getParam(req, 'limit', 8));
}));

router.all('/anime/waifu', (req, res) => {
    const format = String(getParam(req, 'format', 'json')).toLowerCase();
    const isImage = format === 'image';
    return runTool(
        req,
        res,
        'anime.waifu',
        () => anime.getRandomWaifu({
            category: getParamAny(req, ['category', 'type'], 'waifu'),
            q: getParamAny(req, ['q', 'tag', 'query'], ''),
            limit: getParam(req, 'limit', 1),
            includeBuffer: isImage
        }),
        isImage
            ? {
                binaryHandler: (result) => {
                    res.setHeader('Content-Type', result.mime || 'image/jpeg');
                    if (result.id) res.setHeader('X-Pixiv-Id', String(result.id));
                    if (result.source) res.setHeader('X-Pixiv-Source', String(result.source));
                    return res.status(200).send(result.buffer);
                }
            }
            : undefined
    );
});

router.all('/anime/trace', optionalMediaUpload, (req, res) => runTool(req, res, 'anime.trace', async () => {
    const fileBuf = getUploadedFileBuffer(req, 'image');
    const b64 = getParam(req, 'image_base64', '');
    const imageUrl = getParamAny(req, ['image_url', 'url'], '');
    let imageBuffer = null;
    if (fileBuf || b64) {
        imageBuffer = await maker.resolveImageBuffer({
            fileBuffer: fileBuf,
            imageBase64: b64,
            required: false
        });
    }
    return anime.traceAnimeScene({ imageBuffer, imageUrl });
}));

router.all('/net/dns', (req, res) => runTool(req, res, 'net.dns', () => {
    return extra.dnsLookup(getParamAny(req, ['domain', 'host', 'q']), getParam(req, 'type', 'A'));
}));

router.all('/net/ip', (req, res) => runTool(req, res, 'net.ip', () => {
    return extra.ipLookup(getParamAny(req, ['ip', 'q']));
}));

router.all('/net/http', (req, res) => runTool(req, res, 'net.http', () => {
    return extra.inspectHttp(getParamAny(req, ['url', 'q']));
}));

router.all('/dev/encode', (req, res) => runTool(req, res, 'dev.encode', () => {
    return extra.transformEncoding({
        text: getParamAny(req, ['text', 'q']),
        codec: getParamAny(req, ['codec', 'format'], 'base64'),
        mode: getParam(req, 'mode', 'encode')
    });
}));

router.all('/dev/hash', (req, res) => runTool(req, res, 'dev.hash', () => {
    return extra.computeHash({
        text: getParamAny(req, ['text', 'q']),
        algo: getParamAny(req, ['algo', 'algorithm'], 'sha256')
    });
}));

router.all('/dev/keygen', (req, res) => runTool(req, res, 'dev.keygen', () => {
    return extra.generateSecret({
        type: getParam(req, 'type', 'password'),
        length: getParam(req, 'length', 20)
    });
}));

router.all('/quran', (req, res) => runTool(req, res, 'quran', () => {
    return extra.getQuran({
        surah: getParamAny(req, ['surah', 'q'], ''),
        ayat: getParam(req, 'ayat', null),
        limit: getParam(req, 'limit', 20)
    });
}));

router.all('/tts', (req, res) => {
    const format = String(getParam(req, 'format', 'mp3')).toLowerCase();
    const isJson = format === 'json';
    return runTool(
        req,
        res,
        'tts',
        async () => {
            const out = await extra.synthesizeTts({
                text: getParamAny(req, ['text', 'q']),
                lang: getParam(req, 'lang', 'id'),
                slow: getParam(req, 'slow', false)
            });
            if (isJson) {
                return {
                    mime: out.mime,
                    lang: out.lang,
                    text: out.text,
                    data_url: `data:${out.mime};base64,${out.buffer.toString('base64')}`
                };
            }
            return out;
        },
        isJson
            ? undefined
            : {
                binaryHandler: (result) => {
                    res.setHeader('Content-Type', result.mime || 'audio/mpeg');
                    return res.status(200).send(result.buffer);
                }
            }
    );
});

router.all('/qr/scan', optionalMediaUpload, (req, res) => runTool(req, res, 'qr.scan', async () => {
    const imageBuffer = await maker.resolveImageBuffer({
        fileBuffer: getUploadedFileBuffer(req, 'image'),
        imageBase64: getParam(req, 'image_base64'),
        imageUrl: getParamAny(req, ['image_url', 'url']),
        required: true
    });
    return extra.scanQrCode(imageBuffer);
}));

/* ==================== BATCH 4: LOCAL TOOLS, MAKERS & DIRECT SCRAPERS ==================== */
router.all('/qris', (req, res) => {
    const format = String(getParam(req, 'format', 'json')).toLowerCase();
    return runTool(
        req,
        res,
        'qris',
        () => batch4.generateDynamicQrisTool({
            qris: getParamAny(req, ['qris', 'payload', 'code']),
            amount: getParamAny(req, ['amount', 'nominal']),
            format
        }),
        format === 'png'
            ? {
                binaryHandler: (result) => {
                    res.setHeader('Content-Type', result.mime || 'image/png');
                    return res.status(200).send(result.buffer);
                }
            }
            : undefined
    );
});

router.all('/cekplat', (req, res) => runTool(req, res, 'cekplat', () => {
    return batch4.lookupPlateIndonesia(getParamAny(req, ['plate', 'plat', 'q']));
}));

router.all('/mlbb/wr', (req, res) => runTool(req, res, 'mlbb.wr', () => {
    return batch4.calculateMlbbWinrate({
        matches: getParamAny(req, ['matches', 'match', 'total']),
        winrate: getParamAny(req, ['winrate', 'wr']),
        target: getParamAny(req, ['target', 'target_wr'])
    });
}));

router.all('/net/email', (req, res) => runTool(req, res, 'net.email', () => {
    return batch4.validateEmailAddress(getParamAny(req, ['email', 'q']));
}));

router.all('/net/security', (req, res) => runTool(req, res, 'net.security', () => {
    return batch4.inspectSecurityHeaders(getParamAny(req, ['url', 'domain', 'q']));
}));

router.all('/image/exif', optionalMediaUpload, (req, res) => {
    const stripRaw = getParam(req, 'strip', false);
    const strip = stripRaw === true || String(stripRaw).toLowerCase() === 'true' || String(stripRaw) === '1';
    const format = String(getParam(req, 'format', strip ? 'png' : 'json')).toLowerCase();
    const isBinary = strip && format !== 'json';

    return runTool(
        req,
        res,
        'image.exif',
        async () => {
            const imageBuffer = await maker.resolveImageBuffer({
                fileBuffer: getUploadedFileBuffer(req, 'image'),
                imageBase64: getParam(req, 'image_base64'),
                imageUrl: getParamAny(req, ['image_url', 'url']),
                required: true
            });
            const result = await batch4.inspectOrStripExif({ imageBuffer, strip, format });
            if (strip && format === 'json') {
                return {
                    mime: result.mime,
                    width: result.width,
                    height: result.height,
                    original_bytes: result.original_bytes,
                    output_bytes: result.output_bytes,
                    exif_stripped: true,
                    data_url: `data:${result.mime};base64,${result.buffer.toString('base64')}`
                };
            }
            return result;
        },
        isBinary
            ? {
                binaryHandler: (result) => {
                    res.setHeader('Content-Type', result.mime || 'image/png');
                    if (result.width) res.setHeader('X-Image-Width', String(result.width));
                    if (result.height) res.setHeader('X-Image-Height', String(result.height));
                    return res.status(200).send(result.buffer);
                }
            }
            : undefined
    );
});

router.all('/image/convert', optionalMediaUpload, (req, res) => {
    const format = String(getParam(req, 'format', 'binary')).toLowerCase();
    const isJson = format === 'json';
    return runTool(
        req,
        res,
        'image.convert',
        async () => {
            const imageBuffer = await maker.resolveImageBuffer({
                fileBuffer: getUploadedFileBuffer(req, 'image'),
                imageBase64: getParam(req, 'image_base64'),
                imageUrl: getParamAny(req, ['image_url', 'url']),
                required: true
            });
            const out = await batch4.convertImage({
                imageBuffer,
                to: getParamAny(req, ['to', 'target'], 'webp'),
                quality: getParam(req, 'quality', 82),
                width: getParam(req, 'width', null),
                height: getParam(req, 'height', null)
            });
            if (isJson) {
                return {
                    mime: out.mime,
                    width: out.width,
                    height: out.height,
                    original_bytes: out.original_bytes,
                    output_bytes: out.output_bytes,
                    saved_percent: out.saved_percent,
                    data_url: `data:${out.mime};base64,${out.buffer.toString('base64')}`
                };
            }
            return out;
        },
        isJson
            ? undefined
            : {
                binaryHandler: (result) => {
                    res.setHeader('Content-Type', result.mime || 'image/webp');
                    if (result.width) res.setHeader('X-Image-Width', String(result.width));
                    if (result.height) res.setHeader('X-Image-Height', String(result.height));
                    return res.status(200).send(result.buffer);
                }
            }
    );
});

router.all('/image/ascii', optionalMediaUpload, (req, res) => runTool(req, res, 'image.ascii', async () => {
    const imageBuffer = await maker.resolveImageBuffer({
        fileBuffer: getUploadedFileBuffer(req, 'image'),
        imageBase64: getParam(req, 'image_base64'),
        imageUrl: getParamAny(req, ['image_url', 'url']),
        required: true
    });
    const invRaw = getParam(req, 'invert', false);
    const invert = invRaw === true || String(invRaw).toLowerCase() === 'true' || String(invRaw) === '1';
    return batch4.imageToAscii({
        imageBuffer,
        width: getParam(req, 'width', 64),
        invert
    });
}));

router.all('/dev/format', (req, res) => runTool(req, res, 'dev.format', () => {
    return batch4.formatOrConvertCode({
        code: getParamAny(req, ['code', 'text', 'q']),
        mode: getParam(req, 'mode', 'json_pretty')
    });
}));

router.all('/maker/qrisimg', (req, res) => runVisualTool(req, res, 'maker.qrisimg', () => {
    return batch4.renderQrisStandee({
        qris: getParamAny(req, ['qris', 'payload', 'code']),
        amount: getParamAny(req, ['amount', 'nominal'], null),
        merchant: getParamAny(req, ['merchant', 'name'], ''),
        subtitle: getParam(req, 'subtitle', 'Scan untuk pembayaran QRIS')
    });
}));

router.all('/maker/emojimix', (req, res) => runVisualTool(req, res, 'maker.emojimix', () => {
    return batch4.renderEmojiMix({
        emoji1: getParam(req, 'emoji1', ''),
        emoji2: getParam(req, 'emoji2', ''),
        text: getParamAny(req, ['text', 'q'], '')
    });
}));

router.all('/maker/nulis', (req, res) => runVisualTool(req, res, 'maker.nulis', () => {
    return batch4.renderNulisBook({
        text: getParamAny(req, ['text', 'q']),
        title: getParam(req, 'title', ''),
        date: getParam(req, 'date', '')
    });
}));

router.all('/maker/textlogo', (req, res) => runVisualTool(req, res, 'maker.textlogo', () => {
    return batch4.renderTextLogo({
        text: getParamAny(req, ['text', 'q']),
        subtitle: getParam(req, 'subtitle', ''),
        style: getParam(req, 'style', 'neon')
    });
}));

router.all('/maker/nokia', (req, res) => runVisualTool(req, res, 'maker.nokia', () => {
    return batch4.renderNokiaCard({
        text: getParamAny(req, ['text', 'q']),
        sender: getParam(req, 'sender', 'Shiroko')
    });
}));

router.all('/maker/board', (req, res) => runVisualTool(req, res, 'maker.board', () => {
    return batch4.renderBoardMeme({
        text: getParamAny(req, ['text', 'q']),
        title: getParam(req, 'title', ''),
        style: getParam(req, 'style', 'whiteboard')
    });
}));

router.all('/maker/spongebob', (req, res) => runVisualTool(req, res, 'maker.board', () => {
    return batch4.renderBoardMeme({
        text: getParamAny(req, ['text', 'q']),
        title: getParam(req, 'title', ''),
        style: getParam(req, 'style', 'whiteboard')
    });
}));

router.all('/maker/ustadz', (req, res) => runVisualTool(req, res, 'maker.board', () => {
    return batch4.renderBoardMeme({
        text: getParamAny(req, ['text', 'q']),
        title: getParam(req, 'title', 'NASEHAT HARI INI'),
        style: getParam(req, 'style', 'chalkboard')
    });
}));

router.all('/maker/fakengl', (req, res) => runVisualTool(req, res, 'maker.fakengl', () => {
    return batch4.renderFakeNgl({
        text: getParamAny(req, ['text', 'q']),
        header: getParam(req, 'header', 'send me anonymous messages!'),
        theme: getParam(req, 'theme', 'pink')
    });
}));

router.all('/maker/iqcpink', (req, res) => runVisualTool(req, res, 'maker.iqcpink', () => {
    return batch4.renderIqcPink({
        text: getParamAny(req, ['text', 'q']),
        time: getParam(req, 'time', ''),
        battery: getParam(req, 'battery', 89)
    });
}));

router.all('/maker/gamecard', optionalMediaUpload, (req, res) => runVisualTool(req, res, 'maker.gamecard', async () => {
    const avatarBuffer = await maker.resolveImageBuffer({
        fileBuffer: getUploadedFileBuffer(req, 'avatar') || getUploadedFileBuffer(req, 'image'),
        imageBase64: getParamAny(req, ['avatar_base64', 'image_base64']),
        imageUrl: getParamAny(req, ['avatar_url', 'avatar']),
        required: false
    });
    return batch4.renderGameCard({
        name: getParamAny(req, ['name', 'username', 'q']),
        game: getParam(req, 'game', 'mlbb'),
        rank: getParam(req, 'rank', 'Mythic'),
        level: getParam(req, 'level', 60),
        guild: getParam(req, 'guild', ''),
        winrate: getParam(req, 'winrate', ''),
        avatarBuffer
    });
}));

router.all('/news', (req, res) => runTool(req, res, 'news', () => {
    return batch4.fetchIndonesiaNews({
        portal: getParam(req, 'portal', 'cnn'),
        q: getParam(req, 'q', ''),
        limit: getParam(req, 'limit', 10)
    });
}));

router.all('/news/:portal', (req, res) => runTool(req, res, `news.${req.params.portal}`, () => {
    return batch4.fetchIndonesiaNews({
        portal: req.params.portal,
        q: getParam(req, 'q', ''),
        limit: getParam(req, 'limit', 10)
    });
}));

router.all('/anime/bluearchive', (req, res) => runTool(req, res, 'anime.bluearchive', () => {
    return batch4.lookupBlueArchive({
        q: getParamAny(req, ['q', 'name', 'character'], ''),
        limit: getParam(req, 'limit', 20)
    });
}));

router.all('/anime/komiku', (req, res) => runTool(req, res, 'anime.komiku', () => {
    return batch4.lookupKomiku({
        q: getParamAny(req, ['q', 'query', 'title'], ''),
        url: getParam(req, 'url', ''),
        limit: getParam(req, 'limit', 12)
    });
}));

router.all('/search/myinstants', (req, res) => runTool(req, res, 'search.myinstants', () => {
    return batch4.searchMyInstants({
        q: getParamAny(req, ['q', 'query']),
        limit: getParam(req, 'limit', 10)
    });
}));

module.exports = router;
