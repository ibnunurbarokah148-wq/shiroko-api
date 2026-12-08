const crypto = require('crypto');
const { isSafeExternalUrl } = require('./upstream.service');
const { getConfig } = require('../config/env');
const { detectImageKind } = require('./tools-maker.service');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const WIB_OFFSET_MS = 7 * 3600 * 1000;

const DAY_ALIAS = {
    senin: 'monday', monday: 'monday',
    selasa: 'tuesday', tuesday: 'tuesday',
    rabu: 'wednesday', wednesday: 'wednesday',
    kamis: 'thursday', thursday: 'thursday',
    jumat: 'friday', friday: 'friday',
    sabtu: 'saturday', saturday: 'saturday',
    minggu: 'sunday', ahad: 'sunday', sunday: 'sunday'
};

const DAY_INDEX = {
    sunday: 0,
    monday: 1,
    tuesday: 2,
    wednesday: 3,
    thursday: 4,
    friday: 5,
    saturday: 6
};

const DAY_LABEL_ID = {
    sunday: 'Minggu',
    monday: 'Senin',
    tuesday: 'Selasa',
    wednesday: 'Rabu',
    thursday: 'Kamis',
    friday: 'Jumat',
    saturday: 'Sabtu'
};

const INDEX_TO_DAY = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

const ALLOWED_WAIFU_CATEGORIES = [
    'waifu', 'neko', 'shinobu', 'megumin', 'hug',
    'pat', 'wink', 'smile', 'cuddle', 'kiss', 'kitsune'
];

let customAnimeFetcher = null;

function setAnimeFetcherForTest(fn) {
    customAnimeFetcher = typeof fn === 'function' ? fn : null;
}

function getFetcher() {
    return customAnimeFetcher || fetch;
}

function makeError(message, statusCode = 400) {
    const err = new Error(message);
    err.statusCode = statusCode;
    return err;
}

async function fetchHttp(url, options = {}, timeoutMs = 15000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const res = await getFetcher()(url, {
            ...options,
            headers: { 'User-Agent': UA, ...(options.headers || {}) },
            signal: controller.signal
        });
        const text = await res.text();
        let json = null;
        try { json = JSON.parse(text); } catch {}
        return { ok: res.ok, status: res.status, url: res.url || url, text, json };
    } finally {
        clearTimeout(timer);
    }
}

async function queryAniList(query, variables = {}) {
    const res = await fetchHttp('https://graphql.anilist.co', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json'
        },
        body: JSON.stringify({ query, variables })
    });
    if (!res.ok && res.status !== 404) {
        throw new Error(res.json?.errors?.[0]?.message || `AniList HTTP ${res.status}`);
    }
    return res;
}

function getCurrentAnimeSeason(date = new Date()) {
    const wib = new Date(date.getTime() + WIB_OFFSET_MS);
    const m = wib.getUTCMonth() + 1;
    const year = wib.getUTCFullYear();
    let season = 'FALL';
    if (m >= 1 && m <= 3) season = 'WINTER';
    else if (m >= 4 && m <= 6) season = 'SPRING';
    else if (m >= 7 && m <= 9) season = 'SUMMER';
    return { season, year };
}

/* ==================== 1. SEARCH ANIME (ANILIST) ==================== */
async function searchAnime(query) {
    const clean = String(query || '').trim();
    if (!clean) throw makeError('Parameter q judul anime wajib diisi.', 400);

    const gql = `
        query ($search: String) {
            Media(search: $search, type: ANIME) {
                id
                siteUrl
                title { romaji english native }
                format
                status
                episodes
                averageScore
                season
                seasonYear
                genres
                description(asHtml: false)
                coverImage { large }
            }
        }
    `;
    const res = await queryAniList(gql, { search: clean });
    const m = res.json?.data?.Media;
    if (!m) throw makeError(`Anime "${clean}" tidak ditemukan di AniList.`, 404);

    return {
        id: m.id,
        title_romaji: m.title?.romaji || null,
        title_english: m.title?.english || null,
        title_native: m.title?.native || null,
        format: m.format || null,
        status: m.status || null,
        episodes: m.episodes ?? null,
        score: m.averageScore ? Number((m.averageScore / 10).toFixed(1)) : null,
        season: m.season || null,
        season_year: m.seasonYear ?? null,
        genres: Array.isArray(m.genres) ? m.genres : [],
        description: m.description ? String(m.description).replace(/\s+/g, ' ').trim() : '',
        cover_url: m.coverImage?.large || null,
        site_url: m.siteUrl || `https://anilist.co/anime/${m.id}`
    };
}

/* ==================== 2. ANIME SCHEDULE (WIB) ==================== */
async function getAnimeSchedule(dayInput = '') {
    const clean = String(dayInput || '').trim().toLowerCase();
    const nowWib = new Date(Date.now() + WIB_OFFSET_MS);
    const currentDow = nowWib.getUTCDay();

    let dayKey;
    if (!clean) {
        dayKey = INDEX_TO_DAY[currentDow];
    } else if (DAY_ALIAS[clean]) {
        dayKey = DAY_ALIAS[clean];
    } else {
        throw makeError('Hari tidak dikenali (gunakan: senin..minggu atau monday..sunday).', 400);
    }

    const targetDow = DAY_INDEX[dayKey];
    const diffDays = (targetDow - currentDow + 7) % 7;
    const startUtcMs = Date.UTC(nowWib.getUTCFullYear(), nowWib.getUTCMonth(), nowWib.getUTCDate() + diffDays) - WIB_OFFSET_MS;
    const startSec = Math.floor(startUtcMs / 1000);
    const endSec = startSec + 86400 - 1;

    const gql = `
        query ($start: Int, $end: Int) {
            Page(page: 1, perPage: 40) {
                airingSchedules(airingAt_greater: $start, airingAt_lesser: $end, sort: TIME) {
                    airingAt
                    episode
                    media {
                        id
                        title { romaji english }
                        isAdult
                        format
                    }
                }
            }
        }
    `;
    const res = await queryAniList(gql, { start: startSec, end: endSec });
    const schedules = Array.isArray(res.json?.data?.Page?.airingSchedules)
        ? res.json.data.Page.airingSchedules
        : [];

    const seenIds = new Set();
    const items = [];
    for (const s of schedules) {
        if (!s?.media || s.media.isAdult) continue;
        if (seenIds.has(s.media.id)) continue;
        seenIds.add(s.media.id);

        const d = new Date(Number(s.airingAt) * 1000 + WIB_OFFSET_MS);
        const hh = String(d.getUTCHours()).padStart(2, '0');
        const mm = String(d.getUTCMinutes()).padStart(2, '0');
        items.push({
            id: s.media.id,
            title: s.media.title?.romaji || s.media.title?.english || 'Untitled',
            episode: s.episode ?? null,
            airing_time_wib: `${hh}:${mm} WIB`,
            format: s.media.format || null
        });
        if (items.length >= 15) break;
    }

    return {
        day: DAY_LABEL_ID[dayKey],
        items
    };
}

/* ==================== 3. ANIME SEASON NOW ==================== */
async function getAnimeSeasonNow(limitRaw = 12) {
    const limit = Math.max(1, Math.min(25, Number(limitRaw) || 12));
    const { season, year } = getCurrentAnimeSeason();
    const gql = `
        query ($season: MediaSeason, $year: Int, $perPage: Int) {
            Page(page: 1, perPage: $perPage) {
                media(type: ANIME, season: $season, seasonYear: $year, isAdult: false, sort: POPULARITY_DESC) {
                    id
                    title { romaji english }
                    averageScore
                    episodes
                    format
                }
            }
        }
    `;
    const res = await queryAniList(gql, { season, year, perPage: limit });
    const list = Array.isArray(res.json?.data?.Page?.media) ? res.json.data.Page.media : [];
    return {
        season,
        year,
        items: list.slice(0, limit).map(m => ({
            id: m.id,
            title: m.title?.romaji || m.title?.english || 'Untitled',
            score: m.averageScore ? Number((m.averageScore / 10).toFixed(1)) : null,
            episodes: m.episodes ?? null,
            format: m.format || null
        }))
    };
}

/* ==================== 4. TOP ANIME ==================== */
async function getTopAnime(limitRaw = 12) {
    const limit = Math.max(1, Math.min(25, Number(limitRaw) || 12));
    const gql = `
        query ($perPage: Int) {
            Page(page: 1, perPage: $perPage) {
                media(type: ANIME, isAdult: false, sort: SCORE_DESC) {
                    id
                    title { romaji english }
                    averageScore
                    episodes
                    format
                }
            }
        }
    `;
    const res = await queryAniList(gql, { perPage: limit });
    const list = Array.isArray(res.json?.data?.Page?.media) ? res.json.data.Page.media : [];
    return {
        items: list.slice(0, limit).map(m => ({
            id: m.id,
            title: m.title?.romaji || m.title?.english || 'Untitled',
            score: m.averageScore ? Number((m.averageScore / 10).toFixed(1)) : null,
            episodes: m.episodes ?? null,
            format: m.format || null
        }))
    };
}

/* ==================== 5. SEARCH MANGA (MANGADEX) ==================== */
async function searchManga(query, limitRaw = 8) {
    const clean = String(query || '').trim();
    if (!clean) throw makeError('Parameter q judul manga wajib diisi.', 400);
    const limit = Math.max(1, Math.min(20, Number(limitRaw) || 8));

    const url =
        `https://api.mangadex.org/manga?title=${encodeURIComponent(clean)}` +
        `&limit=${limit}&includes[]=cover_art&order[followedCount]=desc`;
    const res = await fetchHttp(url, {
        headers: { 'User-Agent': 'Shiroko-Gateway/2.0', Accept: 'application/json' }
    });
    const list = res.json?.data;
    if (!res.ok || !Array.isArray(list)) {
        throw new Error('Layanan MangaDex mengembalikan respons tidak valid.');
    }
    if (!list.length) {
        throw makeError(`Manga "${clean}" tidak ditemukan di MangaDex.`, 404);
    }

    return {
        query: clean,
        items: list.map(m => {
            const attr = m.attributes || {};
            const title =
                attr.title?.en ||
                attr.title?.id ||
                attr.title?.ja ||
                Object.values(attr.title || {})[0] ||
                'Untitled';
            const desc = attr.description?.en || attr.description?.id || '';
            const tags = (attr.tags || [])
                .slice(0, 5)
                .map(t => t.attributes?.name?.en)
                .filter(Boolean);
            return {
                id: m.id,
                title,
                status: attr.status || '-',
                year: attr.year ?? null,
                tags,
                description: String(desc).replace(/\r?\n/g, ' ').slice(0, 220),
                url: `https://mangadex.org/title/${m.id}`
            };
        })
    };
}

/* ==================== 6. RANDOM SFW WAIFU (PIXIV + FALLBACK) ==================== */
const PIXIV_OAUTH_URL = 'https://oauth.secure.pixiv.net/auth/token';
const PIXIV_API_BASE = 'https://app-api.pixiv.net';
const PIXIV_CLIENT_ID = 'MOBrBDS8blbauoSck0ZfDbtuzpyT';
const PIXIV_CLIENT_SECRET = 'lsACyCD94FhDUtGTXi3QzcFE2uU1hqtDaKeqrdwj';
const PIXIV_HASH_SECRET = '28c1fdd170a5204386cb1313c7077b34f83e4aaf4aa829ce78c231e05b0bae2c';
const PIXIV_IMAGE_HEADERS = {
    Referer: 'https://app-api.pixiv.net/',
    'User-Agent': 'PixivIOSApp/7.13.3 (iOS 14.6; iPhone13,2)'
};

const WAIFU_CATEGORY_TO_PIXIV_TAG = {
    waifu: 'オリジナル',
    neko: '猫耳',
    kitsune: '狐耳',
    megumin: 'めぐみん',
    shinobu: '胡蝶しのぶ',
    hug: 'ハグ',
    pat: 'なでなで',
    wink: 'ウインク',
    smile: '笑顔',
    cuddle: '抱きつき',
    kiss: 'キス'
};

let pixivTokenCache = {
    accessToken: null,
    refreshTokenUsed: null,
    expiresAt: 0
};
let activePixivAuthPromise = null;

function resetPixivAuthForTest() {
    pixivTokenCache = { accessToken: null, refreshTokenUsed: null, expiresAt: 0 };
    activePixivAuthPromise = null;
}

function getPixivSignedHeaders() {
    const clientTime = new Date().toISOString().replace(/\.\d{3}Z$/, '+00:00');
    const clientHash = crypto.createHash('md5').update(`${clientTime}${PIXIV_HASH_SECRET}`).digest('hex');
    return {
        'App-OS': 'android',
        'Accept-Language': 'en-us',
        'App-OS-Version': '9.0',
        'App-Version': '5.0.234',
        'User-Agent': 'PixivAndroidApp/5.0.234  (Android 9.0; Pixel 3)',
        'X-Client-Time': clientTime,
        'X-Client-Hash': clientHash
    };
}

async function ensurePixivAccessToken(config = getConfig(), forceRefresh = false) {
    const refreshToken = String(config.pixivRefreshToken || '').trim();
    if (!refreshToken) return null;

    const now = Date.now();
    if (
        !forceRefresh &&
        pixivTokenCache.accessToken &&
        pixivTokenCache.refreshTokenUsed === refreshToken &&
        pixivTokenCache.expiresAt - 5 * 60_000 > now
    ) {
        return pixivTokenCache.accessToken;
    }

    if (activePixivAuthPromise) return activePixivAuthPromise;

    activePixivAuthPromise = (async () => {
        const body = new URLSearchParams({
            client_id: PIXIV_CLIENT_ID,
            client_secret: PIXIV_CLIENT_SECRET,
            get_secure_url: 'true',
            include_policy: 'true',
            grant_type: 'refresh_token',
            refresh_token: refreshToken
        });
        const res = await fetchHttp(PIXIV_OAUTH_URL, {
            method: 'POST',
            headers: {
                ...getPixivSignedHeaders(),
                'Content-Type': 'application/x-www-form-urlencoded'
            },
            body: body.toString()
        }, 15000);

        const accessToken = res.json?.response?.access_token || res.json?.access_token || null;
        const expiresInSec = Number(res.json?.response?.expires_in || res.json?.expires_in || 3600);
        if (!res.ok || !accessToken) {
            throw new Error(res.json?.errors?.system?.message || res.json?.error_description || `Pixiv OAuth HTTP ${res.status}`);
        }

        pixivTokenCache = {
            accessToken,
            refreshTokenUsed: refreshToken,
            expiresAt: Date.now() + Math.max(300, expiresInSec) * 1000
        };
        return accessToken;
    })().finally(() => {
        activePixivAuthPromise = null;
    });

    return activePixivAuthPromise;
}

function shuffleList(list) {
    const copy = [...list];
    for (let i = copy.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    return copy;
}

function filterPixivSfw(illusts) {
    return (illusts || []).filter(img => {
        if (!img) return false;
        const imgUrl = img.image_urls?.large || img.image_urls?.medium;
        if (!imgUrl) return false;
        if (Number(img.x_restrict || 0) > 0) return false;
        if (img.sanity_level !== undefined && Number(img.sanity_level) > 4) return false;
        const hasNsfwTag = Array.isArray(img.tags) && img.tags.some(t => /r-?18|nsfw|ero|hentai/i.test(String(t?.name || '')));
        return !hasNsfwTag;
    });
}

function mapPixivIllust(illust) {
    const primaryUrl = illust.image_urls?.large || illust.image_urls?.medium;
    const fallbackUrl = illust.image_urls?.medium || primaryUrl;
    return {
        id: String(illust.id),
        title: illust.title || 'Pixiv Artwork',
        author: illust.user?.name || 'Unknown Artist',
        likes: Number(illust.total_bookmarks || 0),
        tags: (illust.tags || []).slice(0, 8).map(t => t.translated_name || t.name).filter(Boolean),
        source_url: `https://www.pixiv.net/artworks/${illust.id}`,
        url: String(primaryUrl).replace('https://i.pximg.net/', 'https://i.pixiv.re/'),
        pximg_url: primaryUrl,
        fallback_url: String(fallbackUrl).replace('https://i.pximg.net/', 'https://i.pixiv.re/'),
        referer: 'https://app-api.pixiv.net/',
        source: 'pixiv'
    };
}

async function resolvePixivTag(query, accessToken) {
    const clean = String(query || '').trim().replace(/\s+/g, ' ');
    if (!clean) return 'オリジナル';
    try {
        const res = await fetchHttp(
            `${PIXIV_API_BASE}/v2/search/autocomplete?word=${encodeURIComponent(clean)}&merge_plain_keyword_results=true`,
            {
                headers: {
                    ...getPixivSignedHeaders(),
                    Authorization: `Bearer ${accessToken}`
                }
            },
            10000
        );
        const firstTag = res.json?.tags?.[0]?.name;
        if (res.ok && firstTag) return String(firstTag).trim();
    } catch {}
    return clean;
}

async function fetchPixivSfwIllusts(tagName, config = getConfig()) {
    let accessToken = await ensurePixivAccessToken(config);
    if (!accessToken) return [];

    const cleanTag = String(tagName || '').trim();
    const candidates = cleanTag.includes('users')
        ? [cleanTag]
        : [
            `${cleanTag} 1000users入り`,
            `${cleanTag} 500users入り`,
            `${cleanTag} 100users入り`,
            cleanTag
        ];

    let bestItems = [];
    let retriedAuth = false;

    for (const q of candidates) {
        const params = new URLSearchParams({
            word: q,
            search_target: 'partial_match_for_tags',
            sort: 'date_desc'
        });
        let res = await fetchHttp(`${PIXIV_API_BASE}/v1/search/illust?${params.toString()}`, {
            headers: {
                ...getPixivSignedHeaders(),
                Authorization: `Bearer ${accessToken}`
            }
        }, 15000);

        if ((res.status === 401 || res.status === 403) && !retriedAuth) {
            retriedAuth = true;
            accessToken = await ensurePixivAccessToken(config, true);
            res = await fetchHttp(`${PIXIV_API_BASE}/v1/search/illust?${params.toString()}`, {
                headers: {
                    ...getPixivSignedHeaders(),
                    Authorization: `Bearer ${accessToken}`
                }
            }, 15000);
        }

        if (!res.ok) continue;

        let filtered = filterPixivSfw(res.json?.illusts || []);
        if (q === cleanTag && !cleanTag.includes('users')) {
            const popular = filtered.filter(item => Number(item.total_bookmarks || 0) >= 100);
            if (popular.length >= 3) filtered = popular;
        }

        if (filtered.length > bestItems.length) {
            bestItems = filtered;
        }
        if (bestItems.length >= 3) break;
    }

    return shuffleList(bestItems).map(mapPixivIllust);
}

async function downloadPixivImageBuffer(item) {
    const urls = [...new Set([item?.pximg_url, item?.url, item?.fallback_url].filter(Boolean))];
    let lastErr = null;
    for (const targetUrl of urls) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 18000);
        try {
            const isPximg = /pximg\.net|pixiv\.re/i.test(targetUrl);
            const res = await getFetcher()(targetUrl, {
                headers: isPximg ? PIXIV_IMAGE_HEADERS : { 'User-Agent': UA },
                signal: controller.signal
            });
            if (!res.ok) {
                lastErr = new Error(`Gagal mengunduh gambar waifu (HTTP ${res.status}).`);
                continue;
            }
            const buffer = Buffer.from(await res.arrayBuffer());
            if (!buffer.length) continue;
            const kind = detectImageKind(buffer);
            const mime = kind === 'png' ? 'image/png' : kind === 'webp' ? 'image/webp' : 'image/jpeg';
            return { buffer, mime };
        } catch (err) {
            lastErr = err;
        } finally {
            clearTimeout(timer);
        }
    }
    throw lastErr || new Error('Gagal mengunduh gambar Pixiv.');
}

async function fetchFallbackWaifu(cat) {
    if (cat !== 'kitsune') {
        try {
            const res = await fetchHttp(`https://api.waifu.pics/sfw/${encodeURIComponent(cat)}`, {}, 10000);
            if (res.ok && res.json?.url) {
                return { category: cat, url: res.json.url, source: 'waifu.pics' };
            }
        } catch {}
    }

    const res2 = await fetchHttp(`https://nekos.best/api/v2/${encodeURIComponent(cat)}`, {}, 10000);
    const hit = res2.json?.results?.[0]?.url;
    if (res2.ok && hit) {
        return { category: cat, url: hit, source: 'nekos.best' };
    }
    throw new Error('Gagal mengambil gambar waifu SFW saat ini.');
}

async function getRandomWaifu(categoryOrOpts = 'waifu') {
    const opts = (categoryOrOpts && typeof categoryOrOpts === 'object')
        ? categoryOrOpts
        : { category: categoryOrOpts };
    const rawQ = String(opts.q || opts.tag || opts.query || '').trim();
    const rawCat = String(opts.category || 'waifu').trim().toLowerCase();
    const limit = Math.max(1, Math.min(10, Math.round(Number(opts.limit || 1))));
    const includeBuffer = Boolean(opts.includeBuffer);
    const config = getConfig();
    const hasPixivToken = Boolean(config.pixivRefreshToken);
    const isKnownCategory = ALLOWED_WAIFU_CATEGORIES.includes(rawCat);

    if (!rawQ && !isKnownCategory) {
        if (!hasPixivToken || !rawCat) {
            throw makeError(
                `Kategori "${rawCat}" tidak didukung (gunakan: ${ALLOWED_WAIFU_CATEGORIES.join(', ')}).`,
                400
            );
        }
    }

    if (hasPixivToken) {
        const customQuery = rawQ || (!isKnownCategory ? rawCat : '');
        try {
            const accessToken = await ensurePixivAccessToken(config);
            const searchTag = customQuery
                ? await resolvePixivTag(customQuery, accessToken)
                : (WAIFU_CATEGORY_TO_PIXIV_TAG[rawCat] || 'オリジナル');

            const items = await fetchPixivSfwIllusts(searchTag, config);
            if (items.length > 0) {
                const picked = items[0];
                const out = {
                    category: isKnownCategory ? rawCat : 'custom',
                    query: searchTag,
                    ...picked,
                    ...(limit > 1 ? { items: items.slice(0, limit) } : {})
                };
                if (includeBuffer) {
                    const img = await downloadPixivImageBuffer(picked);
                    return { ...out, buffer: img.buffer, mime: img.mime };
                }
                return out;
            }
        } catch (err) {
            if (customQuery) {
                throw new Error(`Gagal mencari artwork Pixiv untuk "${customQuery}": ${err.message}`);
            }
        }

        if (customQuery) {
            throw makeError(`Artwork SFW Pixiv untuk "${customQuery}" tidak ditemukan.`, 404);
        }
    } else if (rawQ) {
        throw makeError('PIXIV_REFRESH_TOKEN belum dikonfigurasi untuk pencarian tag Pixiv.', 503);
    }

    const fallback = await fetchFallbackWaifu(isKnownCategory ? rawCat : 'waifu');
    if (includeBuffer) {
        const img = await downloadPixivImageBuffer(fallback);
        return { ...fallback, buffer: img.buffer, mime: img.mime };
    }
    return fallback;
}

/* ==================== 7. ANIME SCENE SEARCH (TRACE.MOE) ==================== */
async function traceAnimeScene({ imageBuffer = null, imageUrl = '' } = {}) {
    let res;
    if (Buffer.isBuffer(imageBuffer) && imageBuffer.length > 0) {
        const kind = detectImageKind(imageBuffer);
        if (!kind) {
            throw makeError('File gambar harus berformat PNG, JPEG, atau WebP yang valid.', 400);
        }
        const mime = kind === 'jpeg' ? 'image/jpeg' : kind === 'png' ? 'image/png' : 'image/webp';
        res = await fetchHttp('https://api.trace.moe/search?anilistInfo', {
            method: 'POST',
            headers: { 'Content-Type': mime },
            body: imageBuffer
        }, 20000);
    } else {
        const raw = String(imageUrl || '').trim();
        if (!raw) {
            throw makeError('Gambar sumber (file upload, image_base64, atau image_url) wajib diisi.', 400);
        }
        const normalized = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
        if (!isSafeExternalUrl(normalized, getConfig())) {
            throw makeError('URL gambar tidak valid atau mengarah ke jaringan privat.', 400);
        }
        res = await fetchHttp(`https://api.trace.moe/search?anilistInfo&url=${encodeURIComponent(normalized)}`, {}, 20000);
    }

    if (!res.ok) {
        throw new Error(res.json?.error || `Trace.moe mengembalikan HTTP ${res.status}.`);
    }

    const rows = Array.isArray(res.json?.result) ? res.json.result : [];
    return {
        matches: rows.slice(0, 3).map(r => {
            const titleObj = r.anilist?.title || {};
            return {
                anilist_id: r.anilist?.id ?? null,
                title: titleObj.romaji || titleObj.native || r.filename || 'Unknown',
                title_english: titleObj.english || null,
                episode: r.episode ?? null,
                similarity: r.similarity !== undefined ? Number((r.similarity * 100).toFixed(2)) : null,
                from_sec: r.from !== undefined ? Number(r.from.toFixed(1)) : null,
                to_sec: r.to !== undefined ? Number(r.to.toFixed(1)) : null,
                preview_image: r.image || null,
                preview_video: r.video || null
            };
        })
    };
}

module.exports = {
    ALLOWED_WAIFU_CATEGORIES,
    setAnimeFetcherForTest,
    resetPixivAuthForTest,
    searchAnime,
    getAnimeSchedule,
    getAnimeSeasonNow,
    getTopAnime,
    searchManga,
    getRandomWaifu,
    downloadPixivImageBuffer,
    traceAnimeScene
};
