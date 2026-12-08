const TOOL_BASE_PRICES_IDR = {
    // Tier 0: Ultra-light / Local & QR (Rp0.5)
    qr: 0.5,
    'qr.scan': 0.5,
    qris: 0.5,
    cekplat: 0.5,
    'mlbb.wr': 0.5,
    math: 0.5,
    unit: 0.5,
    'dev.encode': 0.5,
    'dev.hash': 0.5,
    'dev.keygen': 0.5,
    'dev.format': 0.5,

    // Tier 1: Standard Downloader, Canvas Maker, Stalker, Anime, Utility, Network, Quran (Rp1)
    dl: 1,
    'pinterest.search': 1,
    translate: 1,
    wiki: 1,
    kbbi: 1,
    weather: 1,
    bmkg: 1,
    sholat: 1,
    currency: 1,
    crypto: 1,
    lyrics: 1,
    harilibur: 1,
    shortlink: 1,
    bypass: 1,
    phishing: 1,
    'net.dns': 1,
    'net.ip': 1,
    'net.http': 1,
    'net.email': 1,
    'net.security': 1,
    'image.exif': 1,
    'image.ascii': 1,
    news: 1,
    quran: 1,

    // Tier 2: Sharp Image Processing & TTS Audio (Rp2)
    'image.filter': 2,
    'image.convert': 2,
    tts: 2,

    // Tier 3: AI Background Removal HD Alpha PNG (Rp3)
    removebg: 3
};

const PREFIX_BASE_PRICES_IDR = {
    'dl.': 1,
    'maker.': 1,
    'stalk.': 1,
    'anime.': 1,
    'net.': 1,
    'news.': 1,
    'search.': 1,
    'dev.': 0.5
};

function resolveBaseToolPriceIdr(toolKey) {
    const clean = String(toolKey || '').trim().toLowerCase();
    if (!clean) return 1;
    if (clean in TOOL_BASE_PRICES_IDR) {
        return TOOL_BASE_PRICES_IDR[clean];
    }
    for (const [prefix, price] of Object.entries(PREFIX_BASE_PRICES_IDR)) {
        if (clean.startsWith(prefix)) {
            return price;
        }
    }
    return 1;
}

function getToolPriceIdr(toolKey, config = {}) {
    if (
        config.toolFlatPriceIdr !== null &&
        config.toolFlatPriceIdr !== undefined &&
        Number.isFinite(Number(config.toolFlatPriceIdr))
    ) {
        return Math.max(0, Number(config.toolFlatPriceIdr));
    }
    const base = resolveBaseToolPriceIdr(toolKey);
    const mult =
        config.toolPriceMultiplier !== undefined && Number.isFinite(Number(config.toolPriceMultiplier))
            ? Math.max(0, Number(config.toolPriceMultiplier))
            : 1;
    return Math.round(base * mult * 100) / 100;
}

function getToolPricingSummary(config = {}) {
    const isFlat =
        config.toolFlatPriceIdr !== null &&
        config.toolFlatPriceIdr !== undefined &&
        Number.isFinite(Number(config.toolFlatPriceIdr));
    const multiplier =
        config.toolPriceMultiplier !== undefined && Number.isFinite(Number(config.toolPriceMultiplier))
            ? Math.max(0, Number(config.toolPriceMultiplier))
            : 1;

    const prices = {};
    for (const key of Object.keys(TOOL_BASE_PRICES_IDR)) {
        prices[key] = getToolPriceIdr(key, config);
    }
    for (const prefix of Object.keys(PREFIX_BASE_PRICES_IDR)) {
        prices[`${prefix}*`] = getToolPriceIdr(`${prefix}default`, config);
    }

    return {
        mode: isFlat ? 'flat' : 'tiered',
        flat_idr: isFlat ? Math.max(0, Number(config.toolFlatPriceIdr)) : null,
        multiplier,
        prices
    };
}

module.exports = {
    TOOL_BASE_PRICES_IDR,
    PREFIX_BASE_PRICES_IDR,
    resolveBaseToolPriceIdr,
    getToolPriceIdr,
    getToolPricingSummary
};
