const { execFile } = require('child_process');
const cheerio = require('cheerio');
const { isSafeExternalUrl } = require('./upstream.service');
const { getConfig } = require('../config/env');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const PLATFORMS = [
    { key: 'tiktok', patterns: ['tiktok.com/', 'vt.tiktok.com/', 'vm.tiktok.com/'] },
    { key: 'twitter', patterns: ['twitter.com/', 'x.com/', 'fxtwitter.com/', 'vxtwitter.com/'] },
    { key: 'instagram', patterns: ['instagram.com/', 'instagr.am/'] },
    { key: 'facebook', patterns: ['facebook.com/', 'fb.watch/', 'fb.com/'] },
    { key: 'youtube', patterns: ['youtube.com/', 'youtu.be/', 'music.youtube.com/'] },
    { key: 'pinterest', patterns: [/pinterest\.[a-z.]+\//i, 'pin.it/'] },
    { key: 'spotify', patterns: ['open.spotify.com/', 'spotify.link/', 'spoti.fi/'] },
    { key: 'mediafire', patterns: ['mediafire.com/file/', 'mediafire.com/download/'] },
    { key: 'capcut', patterns: ['capcut.com/'] },
    { key: 'github', patterns: ['github.com/'] },
    { key: 'gdrive', patterns: ['drive.google.com/'] }
];

let customDownloaderFetcher = null;

function setDownloaderFetcherForTest(fn) {
    customDownloaderFetcher = typeof fn === 'function' ? fn : null;
}

function getFetcher() {
    return customDownloaderFetcher || fetch;
}

function makeInputError(message, statusCode = 400) {
    const err = new Error(message);
    err.statusCode = statusCode;
    return err;
}

function assertValidHttpUrl(rawUrl) {
    const raw = String(rawUrl || '').trim();
    if (!raw) throw makeInputError('Parameter url wajib diisi.');
    const normalized = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
    if (!isSafeExternalUrl(normalized, getConfig())) {
        throw makeInputError('URL tidak valid atau tidak diizinkan.');
    }
    return normalized;
}

function detectPlatform(rawUrl) {
    const raw = String(rawUrl || '').trim().toLowerCase();
    for (const p of PLATFORMS) {
        if (p.patterns.some(pat => (pat instanceof RegExp ? pat.test(raw) : raw.includes(pat)))) {
            return p.key;
        }
    }
    return null;
}

function extractYouTubeId(url) {
    const m = String(url || '').match(/(?:youtube\.com\/(?:[^/]+\/.+\/|(?:v|e(?:mbed)?|shorts|live)\/|.*[?&]v=)|youtu\.be\/)([^"&?/\s]{11})/i);
    return m?.[1] || null;
}

async function fetchHttp(url, { headers = {}, method = 'GET', body = null, timeoutMs = 15000 } = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const res = await getFetcher()(url, {
            method,
            headers: { 'User-Agent': UA, ...headers },
            body,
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

async function tryYtDlpMetadata(url) {
    return new Promise((resolve) => {
        execFile('yt-dlp', ['--dump-single-json', '--no-playlist', '--no-warnings', url], {
            timeout: 15000,
            windowsHide: true
        }, (err, stdout) => {
            if (err || !stdout) return resolve(null);
            try {
                const info = JSON.parse(stdout);
                const formats = Array.isArray(info.formats) ? info.formats : [];
                const mp4 = formats
                    .filter(f => f.url && f.ext === 'mp4' && f.vcodec !== 'none' && f.acodec !== 'none')
                    .sort((a, b) => (b.height || 0) - (a.height || 0))[0];
                const audio = formats
                    .filter(f => f.url && f.vcodec === 'none' && f.acodec !== 'none')
                    .sort((a, b) => (b.abr || 0) - (a.abr || 0))[0];
                resolve({
                    title: info.title || null,
                    author: info.uploader || info.channel || null,
                    duration: info.duration || null,
                    thumbnail_url: info.thumbnail || null,
                    video_url: mp4?.url || info.url || null,
                    audio_url: audio?.url || null
                });
            } catch {
                resolve(null);
            }
        });
    });
}

async function downloadTikTok(url) {
    const valid = assertValidHttpUrl(url);
    const api = `https://www.tikwm.com/api/?url=${encodeURIComponent(valid)}&hd=1`;
    const res = await fetchHttp(api);
    const d = res.json?.data;
    if (!res.ok || !d) {
        throw new Error(res.json?.msg || 'Gagal mengambil media TikTok.');
    }

    return {
        platform: 'tiktok',
        source_url: valid,
        id: d.id || null,
        title: d.title || '',
        author: {
            unique_id: d.author?.unique_id || '',
            nickname: d.author?.nickname || ''
        },
        duration: d.duration || 0,
        cover_url: d.cover || d.origin_cover || null,
        video_url: d.play || null,
        hd_video_url: d.hdplay || d.play || null,
        watermark_video_url: d.wmplay || null,
        audio_url: d.music || d.music_info?.play || null,
        images: Array.isArray(d.images) ? d.images : [],
        is_slide: Array.isArray(d.images) && d.images.length > 0,
        stats: {
            plays: d.play_count || 0,
            likes: d.digg_count || 0,
            comments: d.comment_count || 0,
            shares: d.share_count || 0
        }
    };
}

async function downloadTwitter(url) {
    const valid = assertValidHttpUrl(url);
    const parsed = new URL(valid);
    const apiUrl = `https://api.vxtwitter.com${parsed.pathname}`;
    const res = await fetchHttp(apiUrl);
    if (!res.ok || !res.json) {
        throw new Error('Gagal mengambil postingan X/Twitter.');
    }
    const d = res.json;
    const media = Array.isArray(d.media_extended)
        ? d.media_extended.map(m => ({ type: m.type, url: m.url, thumbnail_url: m.thumbnail_url || null }))
        : (Array.isArray(d.mediaURLs) ? d.mediaURLs.map(u => ({ type: /\.mp4/i.test(u) ? 'video' : 'image', url: u })) : []);

    return {
        platform: 'twitter',
        source_url: valid,
        author: d.user_name || d.user_screen_name || '',
        handle: d.user_screen_name || '',
        text: d.text || '',
        likes: d.likes || 0,
        retweets: d.retweets || 0,
        media
    };
}

async function downloadYouTube(url) {
    const valid = assertValidHttpUrl(url);
    const videoId = extractYouTubeId(valid);
    if (!videoId) throw makeInputError('URL YouTube tidak valid.');

    const watchUrl = `https://www.youtube.com/watch?v=${videoId}`;
    const oembedUrl = `https://www.youtube.com/oembed?url=${encodeURIComponent(watchUrl)}&format=json`;
    const [oembed, ytdlp] = await Promise.all([
        fetchHttp(oembedUrl).catch(() => null),
        tryYtDlpMetadata(watchUrl)
    ]);

    if (!oembed?.ok && !ytdlp) {
        throw new Error('Gagal mengambil metadata video YouTube.');
    }

    return {
        platform: 'youtube',
        source_url: watchUrl,
        video_id: videoId,
        title: ytdlp?.title || oembed?.json?.title || '',
        author: ytdlp?.author || oembed?.json?.author_name || '',
        duration: ytdlp?.duration || null,
        thumbnail_url: ytdlp?.thumbnail_url || oembed?.json?.thumbnail_url || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
        video_url: ytdlp?.video_url || null,
        audio_url: ytdlp?.audio_url || null
    };
}

async function downloadPinterest(url) {
    const valid = assertValidHttpUrl(url);
    const res = await fetchHttp(valid);
    if (!res.ok) throw new Error('Gagal mengakses URL Pinterest.');
    const $ = cheerio.load(res.text);

    const title = $('meta[property="og:title"]').attr('content') || $('title').text().trim() || '';
    const image = $('meta[property="og:image"]').attr('content') || null;
    const videoMatch = res.text.match(/"url":"(https:\/\/v1\.pinimg\.com\/videos\/[^"]+\.mp4)"/i);

    return {
        platform: 'pinterest',
        source_url: valid,
        title,
        image_url: image,
        video_url: videoMatch ? videoMatch[1].replace(/\\u002F/g, '/') : null
    };
}

async function searchPinterest(query, limit = 8) {
    const q = String(query || '').trim();
    if (!q) throw makeInputError('Parameter q wajib diisi.');
    const searchUrl = `https://www.pinterest.com/search/pins/?q=${encodeURIComponent(q)}`;
    const res = await fetchHttp(searchUrl);
    if (!res.ok) throw new Error('Gagal mencari gambar di Pinterest.');

    const urls = [];
    const seen = new Set();
    const regex = /https:\/\/i\.pinimg\.com\/(?:originals|736x|564x)\/[a-zA-Z0-9/_.-]+\.(?:jpg|jpeg|png|webp)/gi;
    let m;
    while ((m = regex.exec(res.text)) !== null && urls.length < Math.min(20, Math.max(1, Number(limit || 8)))) {
        if (!seen.has(m[0])) {
            seen.add(m[0]);
            urls.push(m[0]);
        }
    }
    return { platform: 'pinterest_search', query: q, count: urls.length, images: urls };
}

async function downloadSpotify(url) {
    const valid = assertValidHttpUrl(url);
    const oembedUrl = `https://open.spotify.com/oembed?url=${encodeURIComponent(valid)}`;
    const res = await fetchHttp(oembedUrl);
    if (!res.ok || !res.json) throw new Error('Gagal mengambil metadata Spotify.');
    return {
        platform: 'spotify',
        source_url: valid,
        title: res.json.title || '',
        provider_name: res.json.provider_name || 'Spotify',
        thumbnail_url: res.json.thumbnail_url || null,
        embed_url: valid.replace('open.spotify.com/', 'open.spotify.com/embed/')
    };
}

async function downloadMediaFire(url) {
    const valid = assertValidHttpUrl(url);
    const res = await fetchHttp(valid);
    if (!res.ok) throw new Error('Gagal mengakses halaman MediaFire.');
    const $ = cheerio.load(res.text);

    const downloadBtn = $('#downloadButton');
    const directUrl = downloadBtn.attr('href') || $('a[aria-label="Download file"]').attr('href') || null;
    if (!directUrl) throw new Error('Link unduhan langsung MediaFire tidak ditemukan.');

    const fileName = $('.dl-btn-label').attr('title') || $('.filename').first().text().trim() || 'file';
    const fileSize = downloadBtn.text().replace(/\s+/g, ' ').trim();

    return {
        platform: 'mediafire',
        source_url: valid,
        filename: fileName,
        size_label: fileSize,
        download_url: directUrl
    };
}

async function downloadOpenGraphSocial(platform, url) {
    const valid = assertValidHttpUrl(url);
    const [pageRes, ytdlp] = await Promise.all([
        fetchHttp(valid).catch(() => null),
        tryYtDlpMetadata(valid)
    ]);

    let title = ytdlp?.title || '';
    let image = ytdlp?.thumbnail_url || null;
    let video = ytdlp?.video_url || null;

    if (pageRes?.ok && pageRes.text) {
        const $ = cheerio.load(pageRes.text);
        if (!title) title = $('meta[property="og:title"]').attr('content') || $('meta[name="description"]').attr('content') || '';
        if (!image) image = $('meta[property="og:image"]').attr('content') || null;
        if (!video) video = $('meta[property="og:video"]').attr('content') || $('meta[property="og:video:secure_url"]').attr('content') || null;
    }

    if (!title && !image && !video) {
        throw new Error(`Media ${platform} bersifat privat atau gagal diambil.`);
    }

    return {
        platform,
        source_url: valid,
        title,
        thumbnail_url: image,
        video_url: video,
        audio_url: ytdlp?.audio_url || null
    };
}

async function downloadInstagram(url) {
    return downloadOpenGraphSocial('instagram', url);
}

async function downloadFacebook(url) {
    return downloadOpenGraphSocial('facebook', url);
}

async function downloadCapCut(url) {
    return downloadOpenGraphSocial('capcut', url);
}

async function downloadGitHub(url) {
    const valid = assertValidHttpUrl(url);
    let parsed;
    try {
        parsed = new URL(valid);
    } catch {
        throw makeInputError('URL GitHub tidak valid.');
    }
    const parts = parsed.pathname.split('/').filter(Boolean);
    if (parts.length < 2) {
        throw makeInputError('URL harus menyertakan owner dan nama repo GitHub (contoh: https://github.com/owner/repo).');
    }
    const owner = parts[0];
    const repo = parts[1].replace(/\.git$/i, '');

    const res = await fetchHttp(`https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`, {
        headers: {
            'User-Agent': 'Shiroko-Gateway/2.0',
            Accept: 'application/vnd.github+json'
        }
    });
    if (res.status === 404) {
        throw makeInputError(`Repository GitHub "${owner}/${repo}" tidak ditemukan.`, 404);
    }
    if (!res.ok || !res.json?.full_name) {
        throw new Error(res.json?.message || 'Gagal mengambil metadata repository GitHub.');
    }

    const r = res.json;
    const branch = r.default_branch || 'main';
    return {
        platform: 'github',
        source_url: valid,
        owner,
        repo,
        full_name: r.full_name,
        description: r.description || '',
        default_branch: branch,
        stars: r.stargazers_count ?? 0,
        forks: r.forks_count ?? 0,
        language: r.language || null,
        size_kb: r.size ?? 0,
        zip_url: `https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/archive/refs/heads/${encodeURIComponent(branch)}.zip`,
        tar_url: `https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/archive/refs/heads/${encodeURIComponent(branch)}.tar.gz`
    };
}

async function downloadGDrive(url) {
    const valid = assertValidHttpUrl(url);
    const idMatch = valid.match(/\/file\/d\/([A-Za-z0-9_-]+)/) || valid.match(/[?&]id=([A-Za-z0-9_-]+)/);
    const fileId = idMatch?.[1] || null;
    if (!fileId) {
        throw makeInputError('ID file Google Drive tidak ditemukan di URL.');
    }

    let filename = null;
    try {
        const res = await fetchHttp(`https://drive.google.com/file/d/${encodeURIComponent(fileId)}/view`);
        if (res.ok && res.text) {
            const $ = cheerio.load(res.text);
            const rawTitle = $('meta[property="og:title"]').attr('content') || $('title').text() || '';
            const cleaned = rawTitle.replace(/\s*-\s*Google Drive\s*$/i, '').trim();
            if (cleaned) filename = cleaned;
        }
    } catch {}

    return {
        platform: 'gdrive',
        source_url: valid,
        file_id: fileId,
        filename,
        download_url: `https://drive.google.com/uc?export=download&id=${encodeURIComponent(fileId)}`,
        preview_url: `https://drive.google.com/file/d/${encodeURIComponent(fileId)}/view`
    };
}

async function downloadAuto(url, explicitPlatform = '') {
    const valid = assertValidHttpUrl(url);
    const platform = String(explicitPlatform || '').trim().toLowerCase() || detectPlatform(valid);
    if (!platform) {
        throw makeInputError('Platform URL tidak dikenali. Didukung: TikTok, IG, YT, X/Twitter, FB, Pinterest, Spotify, MediaFire, CapCut, GitHub, GDrive.');
    }

    switch (platform) {
        case 'tiktok': return downloadTikTok(valid);
        case 'twitter':
        case 'x': return downloadTwitter(valid);
        case 'youtube':
        case 'yt': return downloadYouTube(valid);
        case 'pinterest':
        case 'pin': return downloadPinterest(valid);
        case 'spotify': return downloadSpotify(valid);
        case 'mediafire': return downloadMediaFire(valid);
        case 'instagram':
        case 'ig': return downloadInstagram(valid);
        case 'facebook':
        case 'fb': return downloadFacebook(valid);
        case 'capcut': return downloadCapCut(valid);
        case 'github':
        case 'gh': return downloadGitHub(valid);
        case 'gdrive':
        case 'drive': return downloadGDrive(valid);
        default:
            throw makeInputError(`Platform downloader "${platform}" tidak tersedia.`);
    }
}

module.exports = {
    PLATFORMS,
    detectPlatform,
    extractYouTubeId,
    downloadTikTok,
    downloadTwitter,
    downloadYouTube,
    downloadPinterest,
    searchPinterest,
    downloadSpotify,
    downloadMediaFire,
    downloadInstagram,
    downloadFacebook,
    downloadCapCut,
    downloadGitHub,
    downloadGDrive,
    downloadAuto,
    setDownloaderFetcherForTest
};
