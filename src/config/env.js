const path = require('path');
const dotenv = require('dotenv');

function parseKeyList(raw) {
    return String(raw || '')
        .split(',')
        .map(v => v.trim())
        .filter(Boolean);
}

function parseBool(raw, defaultValue = true) {
    if (raw === undefined || raw === null || raw === '') return defaultValue;
    return ['1', 'true', 'yes', 'on'].includes(String(raw).trim().toLowerCase());
}

function loadConfig(overrides = {}) {
    if (!overrides.skipDotenv) {
        dotenv.config({ path: overrides.envPath || path.resolve(process.cwd(), '.env') });
    }

    const src = { ...process.env, ...overrides };

    const unoRouterBaseUrl = String(src.UNOROUTER_BASE_URL || 'https://api.unorouter.com/v1').replace(/\/+$/, '');
    const tokenMurahBaseUrl = String(src.TOKENMURAH_BASE_URL || 'https://tokenmurah.net/v1').replace(/\/+$/, '');
    const xkiroBaseUrl = String(src.XKIRO_BASE_URL || 'https://api.xkiro.com/v1').replace(/\/+$/, '');

    const ratioMode = String(src.UNOROUTER_GROUP_RATIO_MODE || 'avg').toLowerCase();
    const unoGroupRatioMode = ['min', 'avg', 'max'].includes(ratioMode) ? ratioMode : 'avg';

    const priceStrategy = String(src.UNIFIED_PRICE_STRATEGY || 'max').toLowerCase();
    const unifiedPriceStrategy = ['max', 'primary', 'actual'].includes(priceStrategy) ? priceStrategy : 'max';

    const rawToolPrice = String(src.TOOL_PRICE_IDR ?? 'auto').trim().toLowerCase();
    const isTieredToolPrice = rawToolPrice === '' || rawToolPrice === 'auto' || rawToolPrice === 'tiered';
    const parsedFlatToolPrice =
        !isTieredToolPrice && Number.isFinite(Number(rawToolPrice))
            ? Math.max(0, Number(rawToolPrice))
            : null;

    return {
        nodeEnv: String(src.NODE_ENV || 'development'),
        port: Number(src.PORT || 3100),
        host: String(src.HOST || '0.0.0.0'),
        bodyLimit: String(src.BODY_LIMIT || '25mb'),
        publicBaseUrl: String(src.PUBLIC_BASE_URL || '').replace(/\/+$/, ''),
        corsOrigins: parseKeyList(src.CORS_ORIGINS),
        cookieSecure: parseBool(src.COOKIE_SECURE, src.NODE_ENV === 'production'),

        adminSecret: String(src.ADMIN_SECRET || '').trim(),
        masterApiKey: String(src.MASTER_API_KEY || '').trim(),
        requireApiKey: parseBool(src.REQUIRE_API_KEY, true),

        sessionTtlDays: Math.max(1, Number(src.SESSION_TTL_DAYS || 14)),
        newUserBonusIdr: Math.max(0, Number(src.NEW_USER_BONUS_IDR || 0)),
        otpTtlMinutes: Math.max(1, Number(src.OTP_TTL_MINUTES || 10)),
        otpResendCooldownSec: Math.max(10, Number(src.OTP_RESEND_COOLDOWN_SEC || 60)),

        googleClientId: String(src.GOOGLE_CLIENT_ID || '').trim(),
        googleClientSecret: String(src.GOOGLE_CLIENT_SECRET || '').trim(),
        googleRedirectUri: String(src.GOOGLE_REDIRECT_URI || '').trim(),

        smtpHost: String(src.SMTP_HOST || 'smtp.gmail.com').trim(),
        smtpPort: Number(src.SMTP_PORT || 465),
        smtpSecure: parseBool(src.SMTP_SECURE, Number(src.SMTP_PORT || 465) === 465),
        smtpUser: String(src.SMTP_USER || '').trim(),
        smtpPass: String(src.SMTP_PASS || '').trim(),
        smtpFrom: String(src.SMTP_FROM || src.SMTP_USER || 'no-reply@shiroko.local').trim(),

        allowPrivateImageFetch: parseBool(src.ALLOW_PRIVATE_IMAGE_FETCH, false),

        staticQris: String(src.STATIC_QRIS || '').trim(),
        qrisUniqueCode: parseBool(src.QRIS_UNIQUE_CODE, false),
        topupMinIdr: Math.max(1000, Number(src.TOPUP_MIN_IDR || 5000)),
        topupMaxIdr: Math.max(10000, Number(src.TOPUP_MAX_IDR || 5000000)),
        topupTtlMinutes: Math.max(5, Number(src.TOPUP_TTL_MINUTES || 30)),
        botWebhookUrl: String(src.BOT_WEBHOOK_URL || '').trim().replace(/\/+$/, ''),
        botWebhookSecret: String(src.BOT_WEBHOOK_SECRET || '').trim(),
        buatqris: (() => {
            const baseUrl = String(src.BUATQRIS_BASE_URL || 'https://api.buatqris.site').trim().replace(/\/+$/, '');
            const accountId = String(src.BUATQRIS_ACCOUNT_ID || '').trim();
            const secretToken = String(src.BUATQRIS_SECRET_TOKEN || '').trim();
            const signingSecret = String(src.BUATQRIS_SIGNING_SECRET || '').trim();
            const rawFeeBy = String(src.BUATQRIS_FEE_BY || 'buyer').trim().toLowerCase();
            const feeBy = ['user', 'buyer'].includes(rawFeeBy) ? rawFeeBy : 'buyer';
            return {
                baseUrl,
                accountId,
                secretToken,
                signingSecret,
                feeBy,
                method: String(src.BUATQRIS_METHOD || '').trim(),
                qrisName: String(src.BUATQRIS_QRIS_NAME || '').trim(),
                callbackUrl: String(src.BUATQRIS_CALLBACK_URL || '').trim(),
                testMode: parseBool(src.BUATQRIS_TEST_MODE, false),
                sandboxCreditBalance: parseBool(src.BUATQRIS_SANDBOX_CREDIT_BALANCE, false),
                enabled: Boolean(accountId && secretToken)
            };
        })(),

        civitaiKeys: parseKeyList(src.CIVITAI_API_KEY),
        civitaiBaseUrl: String(src.CIVITAI_ORCHESTRATION_URL || 'https://orchestration.civitai.com/v2/consumer').replace(/\/+$/, ''),
        civitaiBuzzToUsd: Math.max(0.0001, Number(src.CIVITAI_BUZZ_TO_USD || 0.001)),
        aiHordeApiKey: String(src.AIHORDE_API_KEY || '').trim(),
        aiHordeBaseUrl: String(src.AIHORDE_BASE_URL || 'https://aihorde.net/api/v2').replace(/\/+$/, ''),
        aiHordeEnabled: parseBool(src.AIHORDE_ENABLED, true),
        toolPriceIdr: parsedFlatToolPrice !== null ? parsedFlatToolPrice : 0,
        toolFlatPriceIdr: parsedFlatToolPrice,
        toolPricingMode: parsedFlatToolPrice !== null ? 'flat' : 'tiered',
        toolPriceMultiplier: Math.max(0, Number(src.TOOL_PRICE_MULTIPLIER ?? 1)),
        pixivRefreshToken: String(src.PIXIV_REFRESH_TOKEN || '').trim(),

        unoRouterBaseUrl,
        unoRouterOrigin: unoRouterBaseUrl.replace(/\/v1$/, ''),
        unoRouterKeys: parseKeyList(src.UNOROUTER_API_KEY),
        unoRouterIncludeFreeModels: parseBool(src.UNOROUTER_INCLUDE_FREE_MODELS, false),

        tokenMurahBaseUrl,
        tokenMurahOrigin: tokenMurahBaseUrl.replace(/\/v1$/, ''),
        tokenMurahRegularKeys: parseKeyList(src.TOKENMURAH_API_KEY),
        tokenMurahCheapKeys: parseKeyList(src.TOKENMURAH_CHEAP_API_KEY),

        xkiroBaseUrl,
        xkiroOrigin: xkiroBaseUrl.replace(/\/v1$/, ''),
        xkiroKeys: parseKeyList(src.XKIRO_API_KEY),

        freeAiDailyRequestLimit: Math.max(0, Math.floor(Number(src.FREE_AI_DAILY_REQUEST_LIMIT ?? 30))),
        freeAiDailyTokenLimit: Math.max(0, Math.floor(Number(src.FREE_AI_DAILY_TOKEN_LIMIT ?? 50000))),
        freeAiRpmLimit: Math.max(0, Math.floor(Number(src.FREE_AI_RPM_LIMIT ?? 5))),

        freeToolsDailyRequestLimit: Math.max(0, Math.floor(Number(src.FREE_TOOLS_DAILY_REQUEST_LIMIT ?? 50))),
        freeToolsRpmLimit: Math.max(0, Math.floor(Number(src.FREE_TOOLS_RPM_LIMIT ?? 10))),

        modelSyncIntervalMs: Math.max(30000, Number(src.MODEL_SYNC_INTERVAL_MS || 300000)),
        upstreamTimeoutMs: Math.max(5000, Number(src.UPSTREAM_TIMEOUT_MS || 180000)),
        defaultMaxOutputTokens: Math.max(64, Number(src.DEFAULT_MAX_OUTPUT_TOKENS || 4096)),
        allowPassthroughModels: parseBool(src.ALLOW_PASSTHROUGH_MODELS, false),

        usdToIdr: Math.max(1, Number(src.USD_TO_IDR || 18000)),
        unoGroupRatioMode,
        unifiedPriceStrategy,
        priceMarkup: Math.max(1, Number(src.PRICE_MARKUP || 1.15)),

        dbPath: path.resolve(process.cwd(), String(src.DB_PATH || './data/shiroko-api.db'))
    };
}

let cachedConfig = null;

function getConfig() {
    if (!cachedConfig) cachedConfig = loadConfig();
    return cachedConfig;
}

function setConfigForTest(partial = {}) {
    cachedConfig = loadConfig({
        skipDotenv: true,
        AIHORDE_ENABLED: 'false',
        BUATQRIS_ACCOUNT_ID: '',
        BUATQRIS_SECRET_TOKEN: '',
        BUATQRIS_SIGNING_SECRET: '',
        BUATQRIS_TEST_MODE: 'false',
        BUATQRIS_SANDBOX_CREDIT_BALANCE: 'false',
        ...partial
    });
    return cachedConfig;
}

module.exports = {
    loadConfig,
    getConfig,
    setConfigForTest,
    parseKeyList
};
