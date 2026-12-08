const crypto = require('crypto');
const net = require('net');
const sharp = require('sharp');
const jsQR = require('jsqr');
const { isSafeExternalUrl, safeFetchExternal } = require('./upstream.service');
const { getConfig } = require('../config/env');
const { detectImageKind } = require('./tools-maker.service');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

let customExtraFetcher = null;

function setExtraFetcherForTest(fn) {
    customExtraFetcher = typeof fn === 'function' ? fn : null;
}

function getFetcher() {
    return customExtraFetcher || fetch;
}

function makeError(message, statusCode = 400) {
    const err = new Error(message);
    err.statusCode = statusCode;
    return err;
}

async function fetchHttp(url, options = {}, timeoutMs = 12000) {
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
        return { ok: res.ok, status: res.status, headers: res.headers, url: res.url || url, text, json };
    } finally {
        clearTimeout(timer);
    }
}

/* ==================== 1. NETWORK TOOLS ==================== */
const DNS_TYPES = {
    A: 1,
    AAAA: 28,
    MX: 15,
    TXT: 16,
    CNAME: 5,
    NS: 2,
    SOA: 6
};

const DNS_CODE_NAMES = {
    1: 'A',
    2: 'NS',
    5: 'CNAME',
    6: 'SOA',
    15: 'MX',
    16: 'TXT',
    28: 'AAAA'
};

async function dnsLookup(domainRaw, typeRaw = 'A') {
    const clean = String(domainRaw || '')
        .trim()
        .replace(/^https?:\/\//i, '')
        .split('/')[0]
        .split(':')[0]
        .toLowerCase();
    if (!clean || !/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(clean) || clean === 'localhost' || clean.endsWith('.local')) {
        throw makeError('Parameter domain tidak valid.', 400);
    }

    const typeKey = String(typeRaw || 'A').trim().toUpperCase();
    if (!(typeKey in DNS_TYPES)) {
        throw makeError(`Tipe DNS "${typeKey}" tidak didukung (gunakan: A, AAAA, MX, TXT, CNAME, NS, SOA).`, 400);
    }
    const typeNum = DNS_TYPES[typeKey];

    const res = await fetchHttp(
        `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(clean)}&type=${typeNum}`,
        { headers: { Accept: 'application/dns-json' } }
    );
    if (!res.ok || !res.json) {
        throw new Error(`DNS resolver mengembalikan HTTP ${res.status}.`);
    }

    const answers = Array.isArray(res.json.Answer) ? res.json.Answer : [];
    return {
        domain: clean,
        type: typeKey,
        status: res.json.Status ?? 0,
        records: answers.map(a => ({
            name: a.name || clean,
            type: DNS_CODE_NAMES[a.type] || String(a.type || typeKey),
            ttl: a.TTL ?? null,
            data: a.data || ''
        }))
    };
}

function isPrivateIpAddress(ip) {
    const kind = net.isIP(ip);
    if (!kind) return true;
    if (kind === 4) {
        const parts = ip.split('.').map(Number);
        if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true;
        const [a, b] = parts;
        if (a === 0 || a === 10 || a === 127) return true;
        if (a === 169 && b === 254) return true;
        if (a === 172 && b >= 16 && b <= 31) return true;
        if (a === 192 && b === 168) return true;
        if (a === 100 && b >= 64 && b <= 127) return true;
        return false;
    }
    const lower = ip.toLowerCase();
    return (
        lower === '::1' ||
        lower === '::' ||
        lower.startsWith('fc') ||
        lower.startsWith('fd') ||
        lower.startsWith('fe80') ||
        lower.startsWith('::ffff:127.') ||
        lower.startsWith('::ffff:10.') ||
        lower.startsWith('::ffff:192.168.')
    );
}

async function ipLookup(ipRaw) {
    const clean = String(ipRaw || '').trim();
    if (!clean || !net.isIP(clean) || isPrivateIpAddress(clean)) {
        throw makeError('Parameter ip harus berupa alamat IP publik yang valid (bukan localhost/privat).', 400);
    }

    const res = await fetchHttp(`https://ipwho.is/${encodeURIComponent(clean)}`);
    if (!res.ok || !res.json) {
        throw new Error(`Layanan lookup IP mengembalikan HTTP ${res.status}.`);
    }
    const d = res.json;
    if (d.success === false) {
        throw makeError(d.message || `Alamat IP "${clean}" tidak ditemukan.`, 404);
    }

    return {
        ip: d.ip || clean,
        continent: d.continent || null,
        country: d.country || null,
        country_code: d.country_code || null,
        region: d.region || null,
        city: d.city || null,
        latitude: d.latitude ?? null,
        longitude: d.longitude ?? null,
        isp: d.connection?.isp || null,
        org: d.connection?.org || null,
        asn: d.connection?.asn ?? null,
        timezone: d.timezone?.id || null
    };
}

async function inspectHttp(urlRaw) {
    const raw = String(urlRaw || '').trim();
    if (!raw) throw makeError('Parameter url wajib diisi.', 400);
    const normalized = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
    if (!isSafeExternalUrl(normalized, getConfig())) {
        throw makeError('Format URL tidak valid atau mengarah ke jaringan privat.', 400);
    }

    const started = Date.now();
    let res = await safeFetchExternal(
        normalized,
        { method: 'HEAD', headers: { 'User-Agent': UA } },
        10000,
        { config: getConfig(), fetcher: customExtraFetcher || null, maxRedirects: 4 }
    );
    if (res.status === 405) {
        res = await safeFetchExternal(
            normalized,
            { method: 'GET', headers: { 'User-Agent': UA } },
            10000,
            { config: getConfig(), fetcher: customExtraFetcher || null, maxRedirects: 4 }
        );
    }
    const latency_ms = Date.now() - started;

    const pickedHeaders = {};
    if (res.headers && typeof res.headers.forEach === 'function') {
        for (const key of ['content-type', 'server', 'cache-control', 'content-length', 'location', 'x-powered-by']) {
            const val = res.headers.get(key);
            if (val !== null) pickedHeaders[key] = val;
        }
    }

    return {
        url: normalized,
        final_url: res.url || normalized,
        status: res.status,
        ok: Boolean(res.ok),
        latency_ms,
        content_type: pickedHeaders['content-type'] || null,
        server: pickedHeaders.server || null,
        cache_control: pickedHeaders['cache-control'] || null,
        headers: pickedHeaders
    };
}

/* ==================== 2. DEV & CRYPTO TOOLS (LOCAL) ==================== */
const MORSE_MAP = {
    A: '.-', B: '-...', C: '-.-.', D: '-..', E: '.', F: '..-.',
    G: '--.', H: '....', I: '..', J: '.---', K: '-.-', L: '.-..',
    M: '--', N: '-.', O: '---', P: '.--.', Q: '--.-', R: '.-.',
    S: '...', T: '-', U: '..-', V: '...-', W: '.--', X: '-..-',
    Y: '-.--', Z: '--..',
    0: '-----', 1: '.----', 2: '..---', 3: '...--', 4: '....-',
    5: '.....', 6: '-....', 7: '--...', 8: '---..', 9: '----.',
    '.': '.-.-.-', ',': '--..--', '?': '..--..', '/': '-..-.',
    '-': '-....-', '(': '-.--.', ')': '-.--.-'
};
const MORSE_REVERSE = Object.fromEntries(Object.entries(MORSE_MAP).map(([k, v]) => [v, k]));

function rot13(str) {
    return str.replace(/[a-zA-Z]/g, ch => {
        const base = ch <= 'Z' ? 65 : 97;
        return String.fromCharCode(((ch.charCodeAt(0) - base + 13) % 26) + base);
    });
}

function transformEncoding({ text, codec = 'base64', mode = 'encode' } = {}) {
    const input = String(text ?? '');
    if (!input) throw makeError('Parameter text wajib diisi.', 400);
    if (input.length > 10000) throw makeError('Teks terlalu panjang (maksimal 10.000 karakter).', 400);

    const fmt = String(codec || 'base64').trim().toLowerCase();
    const op = String(mode || 'encode').trim().toLowerCase();
    if (!['encode', 'decode'].includes(op)) {
        throw makeError('Parameter mode harus encode atau decode.', 400);
    }

    let output;
    if (fmt === 'base64') {
        if (op === 'encode') {
            output = Buffer.from(input, 'utf8').toString('base64');
        } else {
            const clean = input.replace(/\s+/g, '');
            if (!/^[A-Za-z0-9+/]*={0,2}$/.test(clean) || clean.length % 4 !== 0) {
                throw makeError('Input Base64 tidak valid untuk didecode.', 400);
            }
            output = Buffer.from(clean, 'base64').toString('utf8');
        }
    } else if (fmt === 'hex') {
        if (op === 'encode') {
            output = Buffer.from(input, 'utf8').toString('hex');
        } else {
            const clean = input.replace(/\s+/g, '');
            if (!clean || clean.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(clean)) {
                throw makeError('Input Hex tidak valid untuk didecode.', 400);
            }
            output = Buffer.from(clean, 'hex').toString('utf8');
        }
    } else if (fmt === 'binary') {
        if (op === 'encode') {
            output = Array.from(Buffer.from(input, 'utf8'))
                .map(b => b.toString(2).padStart(8, '0'))
                .join(' ');
        } else {
            const bits = input.trim().split(/\s+/).filter(Boolean);
            if (!bits.length || bits.some(b => !/^[01]{1,8}$/.test(b))) {
                throw makeError('Input Binary tidak valid untuk didecode.', 400);
            }
            output = Buffer.from(bits.map(b => parseInt(b, 2))).toString('utf8');
        }
    } else if (fmt === 'morse') {
        if (op === 'encode') {
            output = input
                .toUpperCase()
                .trim()
                .split(/\s+/)
                .map(word =>
                    word
                        .split('')
                        .map(ch => MORSE_MAP[ch] || '?')
                        .join(' ')
                )
                .join(' / ');
        } else {
            output = input
                .trim()
                .split(/\s*\/\s*/)
                .map(word =>
                    word
                        .trim()
                        .split(/\s+/)
                        .map(sym => MORSE_REVERSE[sym] || '')
                        .join('')
                )
                .join(' ');
        }
    } else if (fmt === 'url') {
        if (op === 'encode') {
            output = encodeURIComponent(input);
        } else {
            try {
                output = decodeURIComponent(input);
            } catch {
                throw makeError('Input URL-encoded tidak valid.', 400);
            }
        }
    } else if (fmt === 'rot13') {
        output = rot13(input);
    } else {
        throw makeError(
            `Codec "${fmt}" tidak didukung (gunakan: base64, hex, binary, morse, url, rot13).`,
            400
        );
    }

    return { codec: fmt, mode: op, input, output };
}

function computeHash({ text, algo = 'sha256' } = {}) {
    const input = String(text ?? '');
    if (!input) throw makeError('Parameter text wajib diisi untuk hashing.', 400);

    const cleanAlgo = String(algo || 'sha256').trim().toLowerCase();
    if (!['md5', 'sha1', 'sha256', 'sha512'].includes(cleanAlgo)) {
        throw makeError(`Algoritma hash "${cleanAlgo}" tidak didukung (gunakan: md5, sha1, sha256, sha512).`, 400);
    }

    const digestHex = crypto.createHash(cleanAlgo).update(input, 'utf8').digest('hex');
    const digestBase64 = crypto.createHash(cleanAlgo).update(input, 'utf8').digest('base64');
    return {
        algo: cleanAlgo,
        digest_hex: digestHex,
        digest_base64: digestBase64
    };
}

function generateSecret({ type = 'password', length = 20 } = {}) {
    const kind = String(type || 'password').trim().toLowerCase();

    if (kind === 'uuid') {
        const value = crypto.randomUUID();
        return { type: 'uuid', value, length: value.length };
    }

    const len = Math.max(8, Math.min(128, Number(length) || 20));
    if (kind === 'password') {
        const charset = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%^&*-_+=';
        const bytes = crypto.randomBytes(len);
        let value = '';
        for (let i = 0; i < len; i++) {
            value += charset[bytes[i] % charset.length];
        }
        return { type: 'password', value, length: value.length };
    }

    if (kind === 'hex') {
        const value = crypto.randomBytes(len).toString('hex');
        return { type: 'hex', value, length: value.length };
    }

    if (kind === 'base64url') {
        const value = crypto.randomBytes(len).toString('base64url');
        return { type: 'base64url', value, length: value.length };
    }

    throw makeError(`Tipe keygen "${kind}" tidak didukung (gunakan: password, uuid, hex, base64url).`, 400);
}

/* ==================== 3. AL-QURAN (EQURAN.ID) ==================== */
async function getQuran({ surah = '', ayat = null, limit = 20 } = {}) {
    const rawSurah = String(surah || '').trim();
    if (!rawSurah) {
        const res = await fetchHttp('https://equran.id/api/v2/surat', {}, 15000);
        const list = res.json?.data;
        if (!res.ok || !Array.isArray(list)) {
            throw new Error('Gagal mengambil daftar surah Al-Quran.');
        }
        return {
            count: list.length,
            surahs: list.map(s => ({
                number: s.nomor,
                name_arabic: s.nama || '',
                name_latin: s.namaLatin || '',
                meaning: s.arti || '',
                verses_count: s.jumlahAyat ?? 0,
                revelation_place: s.tempatTurun || ''
            }))
        };
    }

    const colonMatch = rawSurah.match(/^(\d{1,3})(?::(\d{1,3}))?$/);
    if (!colonMatch) {
        throw makeError('Format surah harus nomor surah 1..114 atau surah:ayat (contoh: 2:255).', 400);
    }
    const surahNo = Number(colonMatch[1]);
    const targetAyat = colonMatch[2]
        ? Number(colonMatch[2])
        : (ayat !== null && ayat !== '' && ayat !== undefined ? Number(ayat) : null);

    if (surahNo < 1 || surahNo > 114) {
        throw makeError('Nomor surah harus antara 1 sampai 114.', 400);
    }

    const res = await fetchHttp(`https://equran.id/api/v2/surat/${surahNo}`, {}, 15000);
    const d = res.json?.data;
    if (!res.ok || !d) {
        throw new Error(`Gagal mengambil data QS ${surahNo}.`);
    }

    let verses = Array.isArray(d.ayat) ? d.ayat : [];
    if (targetAyat !== null) {
        if (!Number.isInteger(targetAyat) || targetAyat < 1) {
            throw makeError('Nomor ayat harus angka positif.', 400);
        }
        verses = verses.filter(v => Number(v.nomorAyat) === targetAyat);
        if (!verses.length) {
            throw makeError(`Ayat ${surahNo}:${targetAyat} tidak ditemukan.`, 404);
        }
    }

    const maxCount = Math.max(1, Math.min(300, Number(limit) || 20));
    const sliced = verses.slice(0, maxCount);

    return {
        number: d.nomor,
        name_arabic: d.nama || '',
        name_latin: d.namaLatin || '',
        meaning: d.arti || '',
        verses_count: d.jumlahAyat ?? sliced.length,
        audio_full: d.audioFull?.['05'] || Object.values(d.audioFull || {})[0] || null,
        verses: sliced.map(v => ({
            number: v.nomorAyat,
            arabic: v.teksArab || '',
            latin: v.teksLatin || '',
            translation_id: v.teksIndonesia || '',
            audio: v.audio?.['05'] || Object.values(v.audio || {})[0] || null
        }))
    };
}

/* ==================== 4. FREE MULTI-LANGUAGE TTS ==================== */
async function synthesizeTts({ text, lang = 'id', slow = false } = {}) {
    const cleanText = String(text || '').trim();
    if (!cleanText) throw makeError('Parameter text wajib diisi untuk TTS.', 400);
    if (cleanText.length > 200) throw makeError('Teks TTS maksimal 200 karakter per request.', 400);

    const cleanLang = String(lang || 'id').trim();
    if (!/^[a-z]{2}(?:-[a-zA-Z]{2})?$/.test(cleanLang)) {
        throw makeError('Kode bahasa tidak valid (contoh: id, en, ja, ar, ko).', 400);
    }

    const isSlow = slow === true || String(slow).toLowerCase() === 'true' || slow === '1';
    const url =
        `https://translate.google.com/translate_tts?ie=UTF-8&client=tw-ob` +
        `&tl=${encodeURIComponent(cleanLang)}&ttsspeed=${isSlow ? '0.24' : '1'}&q=${encodeURIComponent(cleanText)}`;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
        const res = await getFetcher()(url, {
            headers: {
                'User-Agent': UA,
                Referer: 'https://translate.google.com/'
            },
            signal: controller.signal
        });
        if (!res.ok) {
            throw new Error(`TTS upstream mengembalikan HTTP ${res.status}.`);
        }
        const buf = Buffer.from(await res.arrayBuffer());
        if (!buf.length) {
            throw new Error('TTS upstream mengembalikan audio kosong.');
        }
        return {
            buffer: buf,
            mime: 'audio/mpeg',
            lang: cleanLang,
            text: cleanText
        };
    } finally {
        clearTimeout(timer);
    }
}

/* ==================== 5. QR CODE SCANNER ==================== */
async function scanQrCode(imageBuffer) {
    if (!detectImageKind(imageBuffer)) {
        throw makeError('Gambar QR sumber PNG, JPEG, atau WebP yang valid wajib diisi.', 400);
    }

    const { data, info } = await sharp(imageBuffer)
        .ensureAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });

    const code = jsQR(new Uint8ClampedArray(data), info.width, info.height);
    if (!code || !code.data) {
        throw makeError('Tidak ada QR code yang terdeteksi di gambar.', 404);
    }

    return {
        decoded: code.data,
        width: info.width,
        height: info.height
    };
}

module.exports = {
    setExtraFetcherForTest,
    dnsLookup,
    ipLookup,
    inspectHttp,
    transformEncoding,
    computeHash,
    generateSecret,
    getQuran,
    synthesizeTts,
    scanQrCode
};
