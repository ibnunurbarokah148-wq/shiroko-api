const QRCode = require('qrcode');
const cheerio = require('cheerio');
const { isSafeExternalUrl } = require('./upstream.service');
const { getConfig } = require('../config/env');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const BYPASS_BASE_URL = 'https://sannxyz.my.id/';
const BYPASS_PROCESS_URL = 'https://sannxyz.my.id/process';

let customToolsFetcher = null;

function setToolsFetcherForTest(fn) {
    customToolsFetcher = typeof fn === 'function' ? fn : null;
}

function getFetcher() {
    return customToolsFetcher || fetch;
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

function assertExternalHttpUrl(rawUrl) {
    const raw = String(rawUrl || '').trim();
    if (!raw) throw makeError('Parameter url wajib diisi.');
    const normalized = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
    if (!isSafeExternalUrl(normalized, getConfig())) {
        throw makeError('Format URL tidak valid atau mengarah ke jaringan privat.');
    }
    return normalized;
}

/* ==================== 1. QR GENERATOR ==================== */
async function generateQr(text, { format = 'json' } = {}) {
    const clean = String(text || '').trim();
    if (!clean) throw makeError('Teks atau URL untuk QR tidak boleh kosong.');
    if (clean.length > 2000) throw makeError('Teks terlalu panjang (maksimal 2000 karakter).');

    if (String(format).toLowerCase() === 'png') {
        const buffer = await QRCode.toBuffer(clean, { type: 'png', width: 512, margin: 2, errorCorrectionLevel: 'M' });
        return { buffer, mime: 'image/png', text: clean };
    }
    const data_url = await QRCode.toDataURL(clean, { type: 'image/png', width: 512, margin: 2, errorCorrectionLevel: 'M' });
    return { text: clean, mime: 'image/png', data_url };
}

/* ==================== 2. SAFE MATH EVALUATOR ==================== */
function evaluateMath(exprRaw) {
    const expr = String(exprRaw || '').trim();
    if (!expr || expr.length > 200) throw makeError('Ekspresi matematika tidak valid atau terlalu panjang.');
    if (/[^0-9+\-*/%^().,\s a-zA-Z]/.test(expr)) throw makeError('Karakter tidak diizinkan dalam ekspresi.');

    const tokens = [];
    let i = 0;
    while (i < expr.length) {
        const ch = expr[i];
        if (/\s/.test(ch)) { i++; continue; }
        if (/\d|\./.test(ch)) {
            let num = '';
            while (i < expr.length && /[\d.]/.test(expr[i])) num += expr[i++];
            const parsed = Number(num);
            if (!Number.isFinite(parsed)) throw makeError(`Angka tidak valid: ${num}`);
            tokens.push({ type: 'num', value: parsed });
            continue;
        }
        if (/[a-zA-Z]/.test(ch)) {
            let id = '';
            while (i < expr.length && /[a-zA-Z0-9]/.test(expr[i])) id += expr[i++];
            tokens.push({ type: 'id', value: id.toLowerCase() });
            continue;
        }
        if ('+-*/%^(),'.includes(ch)) {
            tokens.push({ type: 'op', value: ch });
            i++;
            continue;
        }
        throw makeError(`Token tidak dikenal: ${ch}`);
    }

    let pos = 0;
    const peek = () => tokens[pos];
    const consume = () => tokens[pos++];
    const CONSTANTS = { pi: Math.PI, e: Math.E };
    const FUNCS = {
        sqrt: Math.sqrt, abs: Math.abs, sin: Math.sin, cos: Math.cos, tan: Math.tan,
        log: Math.log10, ln: Math.log, floor: Math.floor, ceil: Math.ceil, round: Math.round,
        min: Math.min, max: Math.max, pow: Math.pow
    };

    function parseExpr() {
        let left = parseTerm();
        while (peek()?.type === 'op' && (peek().value === '+' || peek().value === '-')) {
            const op = consume().value;
            const right = parseTerm();
            left = op === '+' ? left + right : left - right;
        }
        return left;
    }

    function parseTerm() {
        let left = parsePower();
        while (peek()?.type === 'op' && (peek().value === '*' || peek().value === '/' || peek().value === '%')) {
            const op = consume().value;
            const right = parsePower();
            if (op === '*') left *= right;
            else if (op === '/') {
                if (right === 0) throw makeError('Pembagian dengan nol.');
                left /= right;
            } else {
                if (right === 0) throw makeError('Modulo dengan nol.');
                left %= right;
            }
        }
        return left;
    }

    function parsePower() {
        const base = parseUnary();
        if (peek()?.type === 'op' && peek().value === '^') {
            consume();
            return Math.pow(base, parsePower());
        }
        return base;
    }

    function parseUnary() {
        if (peek()?.type === 'op' && peek().value === '-') { consume(); return -parseUnary(); }
        if (peek()?.type === 'op' && peek().value === '+') { consume(); return parseUnary(); }
        return parsePrimary();
    }

    function parsePrimary() {
        const t = peek();
        if (!t) throw makeError('Ekspresi tidak lengkap.');
        if (t.type === 'num') { consume(); return t.value; }
        if (t.type === 'op' && t.value === '(') {
            consume();
            const val = parseExpr();
            if (peek()?.type !== 'op' || peek().value !== ')') throw makeError('Kurung tutup ")" tidak ditemukan.');
            consume();
            return val;
        }
        if (t.type === 'id') {
            consume();
            if (t.value in CONSTANTS) return CONSTANTS[t.value];
            if (t.value in FUNCS) {
                if (peek()?.type !== 'op' || peek().value !== '(') throw makeError(`Fungsi ${t.value} butuh kurung ().`);
                consume();
                const args = [parseExpr()];
                while (peek()?.type === 'op' && peek().value === ',') {
                    consume();
                    args.push(parseExpr());
                }
                if (peek()?.type !== 'op' || peek().value !== ')') throw makeError(`Kurung tutup fungsi ${t.value} kurang.`);
                consume();
                return FUNCS[t.value](...args);
            }
            throw makeError(`Identifier "${t.value}" tidak diizinkan.`);
        }
        throw makeError('Sintaks ekspresi matematika salah.');
    }

    const result = parseExpr();
    if (pos < tokens.length) throw makeError('Terdapat token berlebih pada ekspresi.');
    if (!Number.isFinite(result)) throw makeError('Hasil perhitungan tidak terdefinisi.');
    return { expression: expr, result: Math.round(result * 1e10) / 1e10 };
}

/* ==================== 3. UNIT CONVERTER ==================== */
const UNIT_GROUPS = {
    length: { m: 1, km: 1000, cm: 0.01, mm: 0.001, mile: 1609.344, mi: 1609.344, ft: 0.3048, inch: 0.0254, yd: 0.9144 },
    mass: { kg: 1, g: 0.001, mg: 0.000001, ton: 1000, lb: 0.45359237, oz: 0.0283495 },
    time: { s: 1, detik: 1, min: 60, menit: 60, h: 3600, jam: 3600, d: 86400, hari: 86400 },
    data: { b: 1, kb: 1024, mb: 1024 ** 2, gb: 1024 ** 3, tb: 1024 ** 4 }
};

function convertUnit(valueRaw, fromRaw, toRaw) {
    const val = Number(valueRaw);
    if (!Number.isFinite(val)) throw makeError('Nilai angka tidak valid.');
    const from = String(fromRaw || '').trim().toLowerCase();
    const to = String(toRaw || '').trim().toLowerCase();
    if (!from || !to) throw makeError('Satuan asal (from) dan tujuan (to) wajib diisi.');

    const tempAliases = { c: 'c', celcius: 'c', celsius: 'c', f: 'f', fahrenheit: 'f', k: 'k', kelvin: 'k' };
    if (from in tempAliases && to in tempAliases) {
        const f = tempAliases[from];
        const t = tempAliases[to];
        const cVal = f === 'c' ? val : f === 'f' ? (val - 32) * 5 / 9 : val - 273.15;
        const out = t === 'c' ? cVal : t === 'f' ? (cVal * 9 / 5) + 32 : cVal + 273.15;
        return { input: val, value: Math.round(out * 1e6) / 1e6, from: f.toUpperCase(), to: t.toUpperCase() };
    }

    for (const group of Object.values(UNIT_GROUPS)) {
        if (from in group && to in group) {
            const out = (val * group[from]) / group[to];
            return { input: val, value: Math.round(out * 1e8) / 1e8, from, to };
        }
    }
    throw makeError(`Konversi dari "${from}" ke "${to}" tidak didukung.`);
}

/* ==================== 4. TRANSLATE ==================== */
async function translateText(textRaw, targetLang = 'id', sourceLang = 'auto') {
    const q = String(textRaw || '').trim();
    const tl = String(targetLang || 'id').trim().toLowerCase();
    const sl = String(sourceLang || 'auto').trim().toLowerCase();
    if (!q) throw makeError('Teks terjemahan wajib diisi.');

    try {
        const gtx = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${encodeURIComponent(sl)}&tl=${encodeURIComponent(tl)}&dt=t&q=${encodeURIComponent(q)}`;
        const res = await fetchHttp(gtx);
        const chunks = res.json?.[0];
        if (res.ok && Array.isArray(chunks)) {
            const translated = chunks.map(c => c?.[0] || '').join('');
            if (translated) return { translated, detected_source: res.json?.[2] || sl, target: tl };
        }
    } catch {}

    const pairSrc = sl === 'auto' ? 'id' : sl;
    const mm = await fetchHttp(`https://api.mymemory.translated.net/get?q=${encodeURIComponent(q)}&langpair=${encodeURIComponent(`${pairSrc}|${tl}`)}`);
    const out = mm.json?.responseData?.translatedText;
    if (!out) throw new Error('Layanan terjemahan tidak merespons.');
    return { translated: out, detected_source: pairSrc, target: tl };
}

/* ==================== 5. WIKIPEDIA ==================== */
async function searchWikipedia(query, lang = 'id') {
    const clean = String(query || '').trim();
    const code = /^[a-z]{2}$/i.test(String(lang || '')) ? String(lang).toLowerCase() : 'id';
    if (!clean) throw makeError('Kata kunci Wikipedia wajib diisi.');

    const search = await fetchHttp(`https://${code}.wikipedia.org/w/api.php?action=opensearch&search=${encodeURIComponent(clean)}&limit=1&namespace=0&format=json`);
    const title = search.json?.[1]?.[0] || clean;
    const summaryRes = await fetchHttp(`https://${code}.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(title)}`);
    const d = summaryRes.json;
    if (!d?.extract) throw makeError(`Artikel "${clean}" tidak ditemukan di Wikipedia ${code.toUpperCase()}.`, 404);
    return {
        title: d.title,
        description: d.description || '',
        extract: d.extract,
        thumbnail_url: d.thumbnail?.source || null,
        url: d.content_urls?.desktop?.page || `https://${code}.wikipedia.org/wiki/${encodeURIComponent(d.title)}`
    };
}

/* ==================== 6. KBBI ==================== */
async function lookupKbbi(word) {
    const clean = String(word || '').trim().toLowerCase();
    if (!clean) throw makeError('Parameter word wajib diisi.');

    try {
        const res = await fetchHttp(`https://kbbi.kemendikdasmen.go.id/entri/${encodeURIComponent(clean)}`);
        if (res.ok) {
            const $ = cheerio.load(res.text);
            const defs = [];
            $('ol li, ul.adjusted-par li').each((_, el) => {
                const txt = $(el).text().replace(/\s+/g, ' ').trim();
                if (txt && defs.length < 8) defs.push(txt);
            });
            if (defs.length) return { word: clean, source: 'kemendikdasmen', definitions: defs };
        }
    } catch {}

    const res2 = await fetchHttp(`https://kbbi.web.id/${encodeURIComponent(clean)}`);
    if (res2.ok) {
        const $ = cheerio.load(res2.text);
        const rawText = $('#d1').text().replace(/\s+/g, ' ').trim();
        if (rawText) {
            const parts = rawText.split(/\s+(?=\d+\s+[a-z]\b)|;\s*/).map(s => s.trim()).filter(Boolean).slice(0, 8);
            if (parts.length) return { word: clean, source: 'kbbi.web.id', definitions: parts };
        }
    }
    throw makeError(`Entri "${clean}" tidak ditemukan di KBBI.`, 404);
}

/* ==================== 7. WEATHER ==================== */
async function fetchWeather(city) {
    const clean = String(city || '').trim();
    if (!clean) throw makeError('Parameter city wajib diisi.');

    const geo = await fetchHttp(`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(clean)}&count=1&language=id&format=json`);
    const place = geo.json?.results?.[0];
    if (!place) throw makeError(`Lokasi "${clean}" tidak ditemukan.`, 404);

    const wx = await fetchHttp(
        `https://api.open-meteo.com/v1/forecast?latitude=${place.latitude}&longitude=${place.longitude}&current=temperature_2m,relative_humidity_2m,apparent_temperature,wind_speed_10m,weather_code&timezone=Asia/Jakarta`
    );
    const cur = wx.json?.current || {};
    return {
        location: `${place.name}${place.admin1 ? `, ${place.admin1}` : ''} (${place.country || ''})`,
        latitude: place.latitude,
        longitude: place.longitude,
        temperature_c: cur.temperature_2m ?? null,
        feels_like_c: cur.apparent_temperature ?? null,
        humidity_pct: cur.relative_humidity_2m ?? null,
        wind_kmh: cur.wind_speed_10m ?? null,
        weather_code: cur.weather_code ?? null
    };
}

/* ==================== 8. BMKG GEMPA TERBARU ==================== */
async function fetchBmkgGempa() {
    const res = await fetchHttp('https://data.bmkg.go.id/DataMKG/TEWS/autogempa.json');
    const g = res.json?.Infogempa?.gempa;
    if (!res.ok || !g) throw new Error('Gagal mengambil data gempa terbaru BMKG.');
    return {
        tanggal: g.Tanggal,
        jam: g.Jam,
        datetime: g.DateTime,
        magnitude: g.Magnitude,
        kedalaman: g.Kedalaman,
        koordinat: g.Coordinates,
        lintang: g.Lintang,
        bujur: g.Bujur,
        wilayah: g.Wilayah,
        potensi: g.Potensi,
        dirasakan: g.Dirasakan || '-',
        shakemap_url: g.Shakemap ? `https://data.bmkg.go.id/DataMKG/TEWS/${g.Shakemap}` : null
    };
}

/* ==================== 9. JADWAL SHOLAT ==================== */
function getTodayWib() {
    const wib = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Jakarta' }));
    const y = wib.getFullYear();
    const m = String(wib.getMonth() + 1).padStart(2, '0');
    const d = String(wib.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
}

async function fetchPrayerTimes(cityRaw = 'Jakarta') {
    const city = String(cityRaw || 'Jakarta').trim();
    const today = getTodayWib();

    try {
        const searchRes = await fetchHttp(`https://api.myquran.com/v2/sholat/kota/cari/${encodeURIComponent(city)}`);
        const kota = searchRes.json?.data?.[0];
        if (kota?.id) {
            const [y, m, d] = today.split('-');
            const schedRes = await fetchHttp(`https://api.myquran.com/v2/sholat/jadwal/${kota.id}/${y}/${m}/${d}`);
            const j = schedRes.json?.data?.jadwal;
            if (j) {
                return {
                    date: today,
                    lokasi: schedRes.json.data.lokasi || kota.lokasi || city,
                    source: 'myquran',
                    imsak: j.imsak,
                    subuh: j.subuh,
                    terbit: j.terbit,
                    dzuhur: j.dzuhur,
                    ashar: j.ashar,
                    maghrib: j.maghrib,
                    isya: j.isya
                };
            }
        }
    } catch {}

    const aladhan = await fetchHttp(`https://api.aladhan.com/v1/timingsByCity?city=${encodeURIComponent(city)}&country=Indonesia&method=11`);
    const t = aladhan.json?.data?.timings;
    if (!t) throw new Error(`Jadwal sholat untuk kota "${city}" tidak ditemukan.`);
    return {
        date: today,
        lokasi: city.toUpperCase(),
        source: 'aladhan',
        imsak: String(t.Imsak || '').slice(0, 5),
        subuh: String(t.Fajr || '').slice(0, 5),
        terbit: String(t.Sunrise || '').slice(0, 5),
        dzuhur: String(t.Dhuhr || '').slice(0, 5),
        ashar: String(t.Asr || '').slice(0, 5),
        maghrib: String(t.Maghrib || '').slice(0, 5),
        isya: String(t.Isha || '').slice(0, 5)
    };
}

/* ==================== 10. CURRENCY & CRYPTO ==================== */
async function convertCurrency(amountRaw = 1, fromRaw = 'USD', toRaw = 'IDR') {
    const amount = Number(amountRaw || 1);
    if (!Number.isFinite(amount) || amount <= 0) throw makeError('Nominal amount harus angka positif.');
    const from = String(fromRaw || 'USD').toUpperCase().trim();
    const to = String(toRaw || 'IDR').toUpperCase().trim();

    const res = await fetchHttp(`https://open.er-api.com/v6/latest/${encodeURIComponent(from)}`);
    const rate = res.json?.rates?.[to];
    if (!rate) throw makeError(`Kode mata uang "${from}" atau "${to}" tidak ditemukan.`, 404);
    return { amount, from, to, rate, converted: Math.round(amount * rate * 10000) / 10000 };
}

async function fetchCrypto(coinRaw = 'bitcoin') {
    const clean = String(coinRaw || 'bitcoin').trim().toLowerCase();
    const alias = { btc: 'bitcoin', eth: 'ethereum', sol: 'solana', bnb: 'binancecoin', doge: 'dogecoin', usdt: 'tether', ton: 'the-open-network', xrp: 'ripple' };
    const id = alias[clean] || clean;
    const res = await fetchHttp(`https://api.coingecko.com/api/v3/simple/price?ids=${encodeURIComponent(id)}&vs_currencies=idr,usd&include_24hr_change=true`);
    const entry = res.json?.[id];
    if (!entry) throw makeError(`Koin "${clean}" tidak ditemukan.`, 404);
    return { id, idr: entry.idr, usd: entry.usd, change_24h_pct: entry.idr_24h_change ?? entry.usd_24h_change ?? null };
}

/* ==================== 11. LYRICS ==================== */
async function searchLyrics(query) {
    const clean = String(query || '').trim();
    if (!clean) throw makeError('Parameter q / title wajib diisi.');
    const res = await fetchHttp(`https://lrclib.net/api/search?q=${encodeURIComponent(clean)}`);
    const list = Array.isArray(res.json) ? res.json : [];
    const hit = list.find(i => i.plainLyrics) || list[0];
    if (!hit?.plainLyrics) throw makeError(`Lirik untuk "${clean}" tidak ditemukan.`, 404);
    return { title: hit.trackName, artist: hit.artistName, album: hit.albumName || null, lyrics: hit.plainLyrics };
}

/* ==================== 12. SHORTLINK & BYPASS ==================== */
async function createShortlink(rawUrl) {
    const url = assertExternalHttpUrl(rawUrl);
    try {
        const res = await fetchHttp(`https://tinyurl.com/api-create.php?url=${encodeURI(url)}`);
        const out = res.text.trim();
        if (res.ok && /^https?:\/\//i.test(out)) return { original_url: url, short_url: out, provider: 'tinyurl' };
    } catch {}
    try {
        const res2 = await fetchHttp(`https://da.gd/s?url=${encodeURIComponent(url)}`);
        const out = res2.text.trim();
        if (res2.ok && /^https?:\/\//i.test(out)) return { original_url: url, short_url: out, provider: 'dagd' };
    } catch {}
    const res3 = await fetchHttp(`https://is.gd/create.php?format=simple&url=${encodeURIComponent(url)}`);
    const out = res3.text.trim();
    if (!res3.ok || !/^https?:\/\//i.test(out)) throw new Error('Gagal membuat shortlink saat ini.');
    return { original_url: url, short_url: out, provider: 'isgd' };
}

function extractCsrfFromHtml(html) {
    const m =
        String(html || '').match(/<input[^>]*name=["']([^"']*csrf[^"']*)["'][^>]*value=["']([^"']*)["'][^>]*>/i) ||
        String(html || '').match(/<input[^>]*value=["']([^"']*)["'][^>]*name=["']([^"']*csrf[^"']*)["'][^>]*>/i);
    if (m) {
        if (/value=/i.test(m[0].split('name=')[0])) return { name: m[2] || 'csrf_test_name', hash: m[1] || '' };
        return { name: m[1] || 'csrf_test_name', hash: m[2] || '' };
    }
    const fallback = String(html || '').match(/name=["']csrf_test_name["'][^>]*value=["']([a-f0-9]+)["']/i);
    return { name: 'csrf_test_name', hash: fallback ? fallback[1] : '' };
}

async function followRedirects(startUrl, maxHops = 6) {
    let current = startUrl;
    const hops = [current];
    for (let i = 0; i < maxHops; i++) {
        if (!isSafeExternalUrl(current, getConfig())) break;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 8000);
        try {
            const res = await getFetcher()(current, {
                method: 'HEAD',
                redirect: 'manual',
                headers: { 'User-Agent': UA },
                signal: controller.signal
            });
            const loc = res.headers.get('location');
            if (loc && res.status >= 300 && res.status < 400) {
                const next = new URL(loc, current).href;
                if (!isSafeExternalUrl(next, getConfig()) || next === current) break;
                current = next;
                hops.push(current);
                continue;
            }
            break;
        } catch {
            break;
        } finally {
            clearTimeout(timer);
        }
    }
    return { finalUrl: current, hops };
}

async function bypassShortlink(rawUrl) {
    const url = assertExternalHttpUrl(rawUrl);
    const { finalUrl, hops } = await followRedirects(url);
    if (hops.length > 1 && !/sfl\.|ouo\.|safelink|linkvertise|sub4unlock|shrink/i.test(finalUrl)) {
        return { original_url: url, bypassed_url: finalUrl, hops, method: 'http_redirect' };
    }

    // Fallback solver for ad-gated skip-links (sfl.gl, ouo.io, safelinku, linkvertise, dll)
    const home = await fetchHttp(BYPASS_BASE_URL);
    if (!home.ok) throw new Error('Layanan bypass skip-link tidak merespons.');
    const csrf = extractCsrfFromHtml(home.text);
    const setCookie = home.headers?.getSetCookie ? home.headers.getSetCookie() : (home.headers?.get('set-cookie') ? [home.headers.get('set-cookie')] : []);
    const cookieHeader = setCookie.map(c => String(c).split(';')[0].trim()).filter(Boolean).join('; ');

    const form = new URLSearchParams();
    form.set(csrf.name, csrf.hash);
    form.set('url', url);

    const solved = await fetchHttp(BYPASS_PROCESS_URL, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            Origin: 'https://sannxyz.my.id',
            Referer: BYPASS_BASE_URL,
            ...(cookieHeader ? { Cookie: cookieHeader } : {})
        },
        body: form.toString()
    });

    const matches = String(solved.text || '').match(/https?:\/\/[^\s"'<>\\)]+/gi) || [];
    const target = matches.find(u => !u.includes('sannxyz.my.id') && !u.includes('sfl.gl'));
    if (!target) {
        return { original_url: url, bypassed_url: finalUrl, hops, method: 'direct_fallback' };
    }
    return { original_url: url, bypassed_url: target.replace(/[.,;]+$/, ''), hops, method: 'skip_link_solver' };
}

/* ==================== 13. PHISHING URL CHECK & HARI LIBUR ==================== */
async function checkPhishingUrl(rawUrl) {
    const url = assertExternalHttpUrl(rawUrl);
    const parsed = new URL(url);
    const reasons = [];
    let riskScore = 0;

    if (parsed.protocol !== 'https:') { riskScore += 20; reasons.push('Tidak memakai HTTPS'); }
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(parsed.hostname)) { riskScore += 35; reasons.push('Menggunakan IP mentah sebagai host'); }
    if (parsed.hostname.includes('xn--')) { riskScore += 30; reasons.push('Menggunakan Punycode/IDN homograph'); }
    if (parsed.hostname.split('.').length >= 4) { riskScore += 15; reasons.push('Subdomain berlapis mencurigakan'); }
    if (/(login|verify|dana|gopay|ovo|bca|bri|bni|mandiri|claim|reward|gift|nitro|steam|wallet)/i.test(parsed.hostname)) {
        riskScore += 30;
        reasons.push('Domain mengandung kata kunci sensitif impersonasi');
    }
    if (/\.(xyz|top|tk|ml|ga|cf|gq|click|buzz|rest|work)$/i.test(parsed.hostname)) {
        riskScore += 20;
        reasons.push('TLD berisiko tinggi');
    }

    const { finalUrl, hops } = await followRedirects(url, 4);
    const riskLevel = riskScore >= 60 ? 'high' : riskScore >= 30 ? 'medium' : 'low';
    return {
        url,
        final_url: finalUrl,
        hostname: parsed.hostname,
        risk_score: Math.min(100, riskScore),
        risk_level: riskLevel,
        safe: riskScore < 30,
        redirects: Math.max(0, hops.length - 1),
        reasons
    };
}

async function getHariLibur(yearRaw) {
    const year = yearRaw && /^\d{4}$/.test(String(yearRaw)) ? String(yearRaw) : String(new Date().getFullYear());
    const res = await fetchHttp(`https://api-harilibur.vercel.app/api?year=${encodeURIComponent(year)}`);
    if (!res.ok || !Array.isArray(res.json)) {
        throw new Error('Gagal mengambil data hari libur nasional.');
    }
    return {
        year: Number(year),
        count: res.json.length,
        holidays: res.json.map(item => ({
            date: item.holiday_date,
            name: item.holiday_name,
            is_national_holiday: Boolean(item.is_national_holiday)
        }))
    };
}

module.exports = {
    generateQr,
    evaluateMath,
    convertUnit,
    translateText,
    searchWikipedia,
    lookupKbbi,
    fetchWeather,
    fetchBmkgGempa,
    fetchPrayerTimes,
    convertCurrency,
    fetchCrypto,
    searchLyrics,
    createShortlink,
    bypassShortlink,
    checkPhishingUrl,
    getHariLibur,
    setToolsFetcherForTest
};
