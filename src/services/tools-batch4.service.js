const crypto = require('crypto');
const tls = require('tls');
const cheerio = require('cheerio');
const QRCode = require('qrcode');
const sharp = require('sharp');
const { createCanvas, loadImage } = require('@napi-rs/canvas');
const { getConfig } = require('../config/env');
const { isSafeExternalUrl, assertSafeExternalUrlDns, safeFetchExternal } = require('./upstream.service');
const { makeDynamicQris, parseQrisDetails, generateQrisDataUrl } = require('./qris.service');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

let customBatch4Fetcher = null;

function setBatch4FetcherForTest(fn) {
    customBatch4Fetcher = typeof fn === 'function' ? fn : null;
}

function getFetcher() {
    return customBatch4Fetcher || fetch;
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

/* ==================== CANVAS HELPERS ==================== */

function roundRectPath(ctx, x, y, w, h, r) {
    const radius = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + radius, y);
    ctx.lineTo(x + w - radius, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
    ctx.lineTo(x + w, y + h - radius);
    ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
    ctx.lineTo(x + radius, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
    ctx.lineTo(x, y + radius);
    ctx.quadraticCurveTo(x, y, x + radius, y);
    ctx.closePath();
}

function wrapTextLines(ctx, text, maxWidth, maxLines = 16) {
    const paragraphs = String(text || '').replace(/\r/g, '').split('\n');
    const lines = [];
    for (const para of paragraphs) {
        const words = para.split(/\s+/).filter(Boolean);
        if (!words.length) {
            if (lines.length < maxLines) lines.push('');
            continue;
        }
        let current = words[0];
        for (let i = 1; i < words.length; i++) {
            const candidate = `${current} ${words[i]}`;
            if (ctx.measureText(candidate).width <= maxWidth) {
                current = candidate;
            } else {
                lines.push(current);
                current = words[i];
                if (lines.length >= maxLines) break;
            }
        }
        if (current && lines.length < maxLines) lines.push(current);
        if (lines.length >= maxLines) break;
    }
    return lines;
}

async function drawCircularAvatar(ctx, avatarBuffer, cx, cy, radius, fallbackLabel = 'S', ringColor = '#38bdf8') {
    ctx.save();
    ctx.beginPath();
    ctx.arc(cx, cy, radius, 0, Math.PI * 2);
    ctx.closePath();
    ctx.clip();

    let drawn = false;
    if (Buffer.isBuffer(avatarBuffer) && avatarBuffer.length > 0) {
        try {
            const img = await loadImage(avatarBuffer);
            const scale = Math.max((radius * 2) / img.width, (radius * 2) / img.height);
            const w = img.width * scale;
            const h = img.height * scale;
            ctx.drawImage(img, cx - w / 2, cy - h / 2, w, h);
            drawn = true;
        } catch {}
    }

    if (!drawn) {
        const grad = ctx.createLinearGradient(cx - radius, cy - radius, cx + radius, cy + radius);
        grad.addColorStop(0, '#0ea5e9');
        grad.addColorStop(1, '#09203f');
        ctx.fillStyle = grad;
        ctx.fillRect(cx - radius, cy - radius, radius * 2, radius * 2);
        ctx.fillStyle = '#e0f4ff';
        ctx.font = `bold ${Math.round(radius * 0.85)}px sans-serif`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(String(fallbackLabel || 'S').slice(0, 1).toUpperCase(), cx, cy + 2);
    }
    ctx.restore();

    ctx.strokeStyle = ringColor;
    ctx.lineWidth = 4;
    ctx.beginPath();
    ctx.arc(cx, cy, radius + 2, 0, Math.PI * 2);
    ctx.stroke();
}

/* ==================== PAKET 1: LOCAL UTILITY, IMAGE & DEV ==================== */

function assertValidStaticQris(rawQris) {
    const clean = String(rawQris || '').trim();
    if (!clean || clean.length < 40 || !clean.startsWith('000201')) {
        throw makeError('Payload QRIS tidak valid (harus string EMVCo diawali 000201).', 400);
    }
    return clean;
}

async function generateDynamicQrisTool({ qris, amount, format = 'json' } = {}) {
    const cleanQris = assertValidStaticQris(qris);
    const numAmount = Number(amount);
    if (!Number.isFinite(numAmount) || numAmount < 1 || numAmount > 100_000_000) {
        throw makeError('Parameter amount harus angka antara 1 hingga 100.000.000 IDR.', 400);
    }
    const roundedAmount = Math.round(numAmount);
    const dynamicQris = makeDynamicQris(cleanQris, roundedAmount);
    if (!dynamicQris) {
        throw makeError('Gagal membentuk payload QRIS dinamis.', 400);
    }
    const details = parseQrisDetails(dynamicQris);

    if (String(format || 'json').toLowerCase() === 'png') {
        const buffer = await QRCode.toBuffer(dynamicQris, {
            width: 420,
            margin: 2,
            errorCorrectionLevel: 'M',
            color: { dark: '#0f172a', light: '#ffffff' }
        });
        return { mime: 'image/png', buffer };
    }

    const qrDataUrl = await generateQrisDataUrl(dynamicQris);
    return {
        qris_string: dynamicQris,
        amount_idr: roundedAmount,
        merchant_name: details.merchantName || 'Shiroko Merchant',
        merchant_city: details.merchantCity || 'Indonesia',
        qr_data_url: qrDataUrl
    };
}

async function renderQrisStandee({ qris, amount = null, merchant = '', subtitle = 'Scan untuk pembayaran QRIS' } = {}) {
    const cleanQris = assertValidStaticQris(qris);
    const hasAmount = amount !== null && amount !== undefined && amount !== '' && Number.isFinite(Number(amount)) && Number(amount) > 0;
    const roundedAmount = hasAmount ? Math.round(Number(amount)) : null;
    const finalQris = roundedAmount ? makeDynamicQris(cleanQris, roundedAmount) : cleanQris;
    const details = parseQrisDetails(finalQris);
    const merchantName = String(merchant || details.merchantName || 'Shiroko Merchant').trim().slice(0, 48);
    const city = String(details.merchantCity || 'Indonesia').trim().slice(0, 32);

    const qrBuf = await QRCode.toBuffer(finalQris, {
        width: 480,
        margin: 2,
        errorCorrectionLevel: 'M',
        color: { dark: '#0f172a', light: '#ffffff' }
    });
    const qrImg = await loadImage(qrBuf);

    const width = 760;
    const height = 1020;
    const canvas = createCanvas(width, height);
    const ctx = canvas.getContext('2d');

    const bgGrad = ctx.createLinearGradient(0, 0, width, height);
    bgGrad.addColorStop(0, '#0f172a');
    bgGrad.addColorStop(1, '#1e293b');
    ctx.fillStyle = bgGrad;
    ctx.fillRect(0, 0, width, height);

    // Top red/blue accent banner
    const headGrad = ctx.createLinearGradient(0, 0, width, 0);
    headGrad.addColorStop(0, '#0284c7');
    headGrad.addColorStop(1, '#2563eb');
    roundRectPath(ctx, 36, 36, width - 72, 140, 24);
    ctx.fillStyle = headGrad;
    ctx.fill();

    ctx.fillStyle = '#ffffff';
    ctx.font = 'bold 38px sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('QRIS PAYMENT', width / 2, 95);
    ctx.fillStyle = '#dbeafe';
    ctx.font = '22px sans-serif';
    ctx.fillText(String(subtitle || 'Scan untuk pembayaran QRIS').slice(0, 54), width / 2, 138);

    // White card body
    roundRectPath(ctx, 48, 200, width - 96, 730, 28);
    ctx.fillStyle = '#ffffff';
    ctx.fill();

    ctx.fillStyle = '#0f172a';
    ctx.font = 'bold 34px sans-serif';
    ctx.fillText(merchantName, width / 2, 265);

    ctx.fillStyle = '#64748b';
    ctx.font = '20px sans-serif';
    ctx.fillText(city.toUpperCase(), width / 2, 300);

    // QR frame
    roundRectPath(ctx, 130, 326, 500, 500, 20);
    ctx.fillStyle = '#f8fafc';
    ctx.fill();
    ctx.strokeStyle = '#cbd5e1';
    ctx.lineWidth = 3;
    ctx.stroke();

    ctx.drawImage(qrImg, 140, 336, 480, 480);

    if (roundedAmount) {
        roundRectPath(ctx, 180, 846, 400, 58, 16);
        ctx.fillStyle = '#0284c7';
        ctx.fill();
        ctx.fillStyle = '#ffffff';
        ctx.font = 'bold 26px sans-serif';
        ctx.fillText(`Rp ${roundedAmount.toLocaleString('id-ID')}`, width / 2, 884);
    } else {
        ctx.fillStyle = '#475569';
        ctx.font = 'bold 22px sans-serif';
        ctx.fillText('QRIS STATIS - INPUT NOMINAL DI APLIKASI', width / 2, 882);
    }

    ctx.fillStyle = '#94a3b8';
    ctx.font = '18px sans-serif';
    ctx.fillText('GPN • QRIS STANDAR NASIONAL INDONESIA', width / 2, 975);

    return canvas.toBuffer('image/png');
}

const PLATE_REGIONS = {
    BL: 'Aceh',
    BB: 'Sumatera Utara (Tapanuli: Sibolga, Tarutung, Padangsidimpuan)',
    BK: 'Sumatera Utara (Medan, Deli Serdang, Binjai)',
    BA: 'Sumatera Barat',
    BM: 'Riau',
    BP: 'Kepulauan Riau',
    BH: 'Jambi',
    BG: 'Sumatera Selatan',
    BD: 'Bengkulu',
    BE: 'Lampung',
    BN: 'Kepulauan Bangka Belitung',
    A: 'Banten (Serang, Cilegon, Pandeglang, Lebak)',
    B: 'DKI Jakarta, Depok, Tangerang, Bekasi',
    D: 'Jawa Barat (Bandung dan sekitarnya)',
    E: 'Jawa Barat (Cirebon, Indramayu, Majalengka, Kuningan)',
    F: 'Jawa Barat (Bogor, Sukabumi, Cianjur)',
    T: 'Jawa Barat (Karawang, Purwakarta, Subang)',
    Z: 'Jawa Barat (Garut, Tasikmalaya, Sumedang, Ciamis, Banjar, Pangandaran)',
    G: 'Jawa Tengah (Pekalongan, Tegal, Brebes, Batang, Pemalang)',
    H: 'Jawa Tengah (Semarang, Kendal, Salatiga, Demak, Ungaran)',
    K: 'Jawa Tengah (Pati, Kudus, Jepara, Rembang, Blora, Grobogan)',
    R: 'Jawa Tengah (Banyumas, Cilacap, Purbalingga, Banjarnegara)',
    AA: 'Jawa Tengah (Kedu: Magelang, Purworejo, Temanggung, Kebumen, Wonosobo)',
    AD: 'Jawa Tengah (Surakarta, Sukoharjo, Boyolali, Klaten, Karanganyar)',
    AB: 'DI Yogyakarta',
    L: 'Jawa Timur (Surabaya)',
    M: 'Jawa Timur (Madura)',
    N: 'Jawa Timur (Malang, Pasuruan, Probolinggo, Batu, Lumajang)',
    P: 'Jawa Timur (Besuki: Jember, Banyuwangi, Bondowoso, Situbondo)',
    S: 'Jawa Timur (Bojonegoro, Tuban, Lamongan, Mojokerto, Jombang)',
    W: 'Jawa Timur (Sidoarjo, Gresik)',
    AE: 'Jawa Timur (Madiun, Ngawi, Magetan, Ponorogo, Pacitan)',
    AG: 'Jawa Timur (Kediri, Blitar, Tulungagung, Nganjuk, Trenggalek)',
    DK: 'Bali',
    DR: 'Nusa Tenggara Barat (Pulau Lombok)',
    EA: 'Nusa Tenggara Barat (Pulau Sumbawa)',
    DH: 'Nusa Tenggara Timur (Kupang dan Timor)',
    EB: 'Nusa Tenggara Timur (Flores)',
    ED: 'Nusa Tenggara Timur (Sumba)',
    KB: 'Kalimantan Barat',
    KH: 'Kalimantan Tengah',
    DA: 'Kalimantan Selatan',
    KT: 'Kalimantan Timur',
    KU: 'Kalimantan Utara',
    DB: 'Sulawesi Utara (Manado dan sekitarnya)',
    DL: 'Sulawesi Utara (Kepulauan Sangihe dan Talaud)',
    DM: 'Gorontalo',
    DN: 'Sulawesi Tengah',
    DT: 'Sulawesi Tenggara',
    DD: 'Sulawesi Selatan (Makassar dan sekitarnya)',
    DP: 'Sulawesi Selatan (Parepare, Pinrang, Luwu, Tana Toraja)',
    DC: 'Sulawesi Barat',
    DE: 'Maluku',
    DG: 'Maluku Utara',
    PA: 'Papua',
    DS: 'Papua',
    PB: 'Papua Barat'
};

const SPECIAL_PLATE_CODES = {
    CD: 'Korps Diplomatik (kedutaan besar / perwakilan negara asing)',
    CC: 'Korps Konsuler (konsulat negara asing)'
};

const PLATE_COLORS = [
    { color: 'Putih tulisan hitam', usage: 'Kendaraan pribadi' },
    { color: 'Kuning tulisan hitam', usage: 'Angkutan umum' },
    { color: 'Merah tulisan putih', usage: 'Kendaraan dinas pemerintah' },
    { color: 'Hijau tulisan hitam', usage: 'Kawasan perdagangan bebas' },
    { color: 'Hitam tulisan putih', usage: 'Kendaraan lama / sementara / uji coba' }
];

function lookupPlateIndonesia(plateRaw) {
    const input = String(plateRaw || '').trim().toUpperCase().replace(/\s+/g, ' ');
    if (!input) {
        throw makeError('Parameter plate wajib diisi (contoh: BK 1234 ABC atau B).', 400);
    }

    const lettersMatch = input.match(/^[A-Z]{1,2}/);
    if (!lettersMatch) {
        throw makeError('Format plat nomor tidak valid. Harus diawali 1-2 huruf kode wilayah.', 400);
    }

    const two = lettersMatch[0];
    const one = two[0];
    let code = null;
    let isSpecial = false;
    let region = null;

    if (SPECIAL_PLATE_CODES[two]) {
        code = two;
        isSpecial = true;
        region = SPECIAL_PLATE_CODES[two];
    } else if (PLATE_REGIONS[two]) {
        code = two;
        region = PLATE_REGIONS[two];
    } else if (PLATE_REGIONS[one] && (input.length === 1 || /^.[0-9\s]/.test(input))) {
        code = one;
        region = PLATE_REGIONS[one];
    }

    if (!code) {
        throw makeError(`Kode wilayah plat "${two}" tidak ditemukan dalam data Korlantas.`, 404);
    }

    const rest = input.slice(code.length).trim();
    const numMatch = rest.match(/\d+/);
    const suffixMatch = rest.match(/[A-Z]{1,3}$/);

    return {
        plate: input,
        code,
        region,
        is_special: isSpecial,
        number: numMatch ? numMatch[0] : null,
        series_suffix: suffixMatch && !isSpecial ? suffixMatch[0] : null,
        plate_colors: PLATE_COLORS
    };
}

function calculateMlbbWinrate({ matches, winrate, target } = {}) {
    const m = Number(matches);
    const wr = Number(winrate);
    const t = Number(target);

    if (!Number.isFinite(m) || !Number.isFinite(wr) || !Number.isFinite(t)) {
        throw makeError('Parameter matches, winrate, dan target wajib berupa angka.', 400);
    }
    if (m <= 0 || m > 1_000_000) {
        throw makeError('Parameter matches harus antara 1 hingga 1.000.000.', 400);
    }
    if (wr < 0 || wr > 100) {
        throw makeError('Parameter winrate harus antara 0 hingga 100.', 400);
    }
    if (t <= 0 || t >= 100) {
        throw makeError('Parameter target harus lebih dari 0 dan kurang dari 100.', 400);
    }

    const currentWins = Math.round((m * wr) / 100);
    const currentLosses = Math.max(0, m - currentWins);

    if (wr >= t) {
        return {
            matches: m,
            current_wins: currentWins,
            current_losses: currentLosses,
            current_winrate: wr,
            target_winrate: t,
            already_reached: true,
            wins_needed: 0,
            projected_matches: m,
            projected_wins: currentWins,
            projected_winrate: wr
        };
    }

    const winsNeeded = Math.max(0, Math.ceil(((t / 100) * m - currentWins) / (1 - t / 100)));
    const projectedMatches = m + winsNeeded;
    const projectedWins = currentWins + winsNeeded;
    const projectedWinrate = Math.round((projectedWins / projectedMatches) * 10000) / 100;

    return {
        matches: m,
        current_wins: currentWins,
        current_losses: currentLosses,
        current_winrate: wr,
        target_winrate: t,
        already_reached: false,
        wins_needed: winsNeeded,
        projected_matches: projectedMatches,
        projected_wins: projectedWins,
        projected_winrate: projectedWinrate
    };
}

const DISPOSABLE_EMAIL_DOMAINS = new Set([
    '10minutemail.com', '10minutemail.net', '20minutemail.com', '33mail.com', 'anonaddy.me',
    'burnermail.io', 'cock.li', 'crazymailing.com', 'deadaddress.com', 'discard.email',
    'dispostable.com', 'dropmail.me', 'emailondeck.com', 'emkei.cz', 'fakeinbox.com',
    'fakemail.net', 'filzmail.com', 'generator.email', 'getairmail.com', 'getnada.com',
    'guerrillamail.biz', 'guerrillamail.com', 'guerrillamail.de', 'guerrillamail.info',
    'guerrillamail.net', 'guerrillamail.org', 'harakirimail.com', 'inboxkitten.com',
    'incognitomail.org', 'jetable.org', 'mail.tm', 'mail.gw', 'mailcatch.com',
    'maildrop.cc', 'mailinator.com', 'mailinator.net', 'mailnesia.com', 'mailnull.com',
    'mintemail.com', 'mohmal.com', 'mytemp.email', 'nada.email', 'no-spam.ws',
    'nowmymail.com', 'one-time.email', 'sharklasers.com', 'spam4.me', 'spambox.us',
    'spamgourmet.com', 'temp-mail.io', 'temp-mail.org', 'tempail.com', 'tempmail.com',
    'tempmail.dev', 'tempmail.net', 'tempmailo.com', 'throwawaymail.com', 'tmailcloud.com',
    'trashmail.com', 'trashmail.net', 'wegwerfmail.de', 'yopmail.com', 'yopmail.fr'
]);

async function validateEmailAddress(emailRaw) {
    const email = String(emailRaw || '').trim().toLowerCase();
    if (!email) {
        throw makeError('Parameter email wajib diisi.', 400);
    }

    const validSyntax = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) && email.length <= 254;
    const domain = email.includes('@') ? email.split('@').pop() : '';

    if (!validSyntax || !domain) {
        return {
            email,
            valid_syntax: false,
            domain: domain || null,
            is_disposable: false,
            has_mx: false,
            mx_records: [],
            deliverable_likely: false
        };
    }

    const isDisposable = DISPOSABLE_EMAIL_DOMAINS.has(domain);
    let mxRecords = [];
    try {
        const res = await fetchHttp(
            `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(domain)}&type=15`,
            { headers: { Accept: 'application/dns-json' } },
            8000
        );
        if (res.ok && Array.isArray(res.json?.Answer)) {
            mxRecords = res.json.Answer
                .map(a => String(a.data || '').trim())
                .filter(Boolean);
        }
    } catch {}

    const hasMx = mxRecords.length > 0;
    return {
        email,
        valid_syntax: true,
        domain,
        is_disposable: isDisposable,
        has_mx: hasMx,
        mx_records: mxRecords,
        deliverable_likely: validSyntax && hasMx && !isDisposable
    };
}

function inspectTlsCertificate(hostname, port = 443, timeoutMs = 4000) {
    return new Promise((resolve) => {
        let settled = false;
        const done = (val) => {
            if (!settled) {
                settled = true;
                resolve(val);
            }
        };
        try {
            const socket = tls.connect(
                { host: hostname, port, servername: hostname, rejectUnauthorized: false },
                () => {
                    try {
                        const cert = socket.getPeerCertificate();
                        const validTo = cert?.valid_to ? new Date(cert.valid_to) : null;
                        const daysRemaining = validTo && !Number.isNaN(validTo.getTime())
                            ? Math.floor((validTo.getTime() - Date.now()) / (24 * 60 * 60 * 1000))
                            : null;
                        const info = cert && cert.subject ? {
                            subject: cert.subject?.CN || null,
                            issuer: cert.issuer?.O || cert.issuer?.CN || null,
                            valid_from: cert.valid_from || null,
                            valid_to: cert.valid_to || null,
                            days_remaining: daysRemaining,
                            authorized: socket.authorized
                        } : null;
                        socket.end();
                        done(info);
                    } catch {
                        socket.end();
                        done(null);
                    }
                }
            );
            socket.setTimeout(timeoutMs, () => {
                socket.destroy();
                done(null);
            });
            socket.on('error', () => done(null));
        } catch {
            done(null);
        }
    });
}

async function inspectSecurityHeaders(urlRaw) {
    const raw = String(urlRaw || '').trim();
    if (!raw) throw makeError('Parameter url wajib diisi.', 400);
    const normalized = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
    if (!isSafeExternalUrl(normalized, getConfig())) {
        throw makeError('URL tidak valid atau mengarah ke alamat privat yang diblokir.', 400);
    }

    const res = await safeFetchExternal(
        normalized,
        { method: 'GET', headers: { 'User-Agent': UA } },
        10000,
        { config: getConfig(), fetcher: customBatch4Fetcher || null, maxRedirects: 4 }
    );

    const finalUrl = res.url || normalized;
    const isHttps = finalUrl.toLowerCase().startsWith('https://');
    const getHeader = (name) => {
        if (!res.headers) return null;
        if (typeof res.headers.get === 'function') return res.headers.get(name);
        return res.headers[name] || res.headers[name.toLowerCase()] || null;
    };

    const checks = [
        { key: 'strict-transport-security', weight: 20 },
        { key: 'content-security-policy', weight: 25 },
        { key: 'x-frame-options', weight: 15 },
        { key: 'x-content-type-options', weight: 15 },
        { key: 'referrer-policy', weight: 10 },
        { key: 'permissions-policy', weight: 10 }
    ];

    const headers = {};
    const missingHeaders = [];
    let score = isHttps ? 5 : 0;

    for (const item of checks) {
        const val = getHeader(item.key);
        headers[item.key] = val || null;
        if (val) {
            score += item.weight;
        } else {
            missingHeaders.push(item.key);
        }
    }

    score = Math.max(0, Math.min(100, score));
    const grade = score >= 95 ? 'A+' : score >= 85 ? 'A' : score >= 70 ? 'B' : score >= 50 ? 'C' : score >= 30 ? 'D' : 'F';

    let tlsInfo = null;
    if (!customBatch4Fetcher && isHttps) {
        try {
            const parsed = new URL(finalUrl);
            if (await assertSafeExternalUrlDns(finalUrl, getConfig())) {
                tlsInfo = await inspectTlsCertificate(parsed.hostname, Number(parsed.port || 443));
            }
        } catch {}
    }

    return {
        url: normalized,
        final_url: finalUrl,
        status_code: res.status,
        is_https: isHttps,
        score,
        grade,
        headers,
        missing_headers: missingHeaders,
        server_banner: getHeader('server') || null,
        powered_by: getHeader('x-powered-by') || null,
        tls: tlsInfo
    };
}

async function inspectOrStripExif({ imageBuffer, strip = false, format = 'png' } = {}) {
    if (!Buffer.isBuffer(imageBuffer) || !imageBuffer.length) {
        throw makeError('Gambar sumber wajib diisi.', 400);
    }

    const meta = await sharp(imageBuffer).metadata();
    if (!strip) {
        return {
            format: meta.format || null,
            width: meta.width || null,
            height: meta.height || null,
            channels: meta.channels || null,
            space: meta.space || null,
            density: meta.density || null,
            has_alpha: Boolean(meta.hasAlpha),
            orientation: meta.orientation || null,
            has_exif: Boolean(meta.exif),
            has_icc: Boolean(meta.icc),
            size_bytes: imageBuffer.length
        };
    }

    const fmt = String(format || 'png').toLowerCase();
    let pipeline = sharp(imageBuffer).rotate();
    let mime = 'image/png';
    if (fmt === 'jpeg' || fmt === 'jpg') {
        pipeline = pipeline.jpeg({ quality: 90, mozjpeg: true });
        mime = 'image/jpeg';
    } else if (fmt === 'webp') {
        pipeline = pipeline.webp({ quality: 90 });
        mime = 'image/webp';
    } else {
        pipeline = pipeline.png();
    }

    const outBuf = await pipeline.toBuffer();
    const outMeta = await sharp(outBuf).metadata();
    return {
        buffer: outBuf,
        mime,
        width: outMeta.width || null,
        height: outMeta.height || null,
        original_bytes: imageBuffer.length,
        output_bytes: outBuf.length,
        exif_stripped: true
    };
}

async function convertImage({ imageBuffer, to = 'webp', quality = 82, width = null, height = null } = {}) {
    if (!Buffer.isBuffer(imageBuffer) || !imageBuffer.length) {
        throw makeError('Gambar sumber wajib diisi.', 400);
    }
    const target = String(to || 'webp').trim().toLowerCase();
    const allowed = new Set(['webp', 'jpeg', 'jpg', 'png', 'avif']);
    if (!allowed.has(target)) {
        throw makeError('Format tujuan tidak didukung (gunakan: webp, jpeg, png, avif).', 400);
    }

    const q = Math.min(100, Math.max(1, Math.round(Number(quality || 82))));
    let pipeline = sharp(imageBuffer).rotate();

    const w = width !== undefined && width !== null && width !== '' ? Math.min(2560, Math.max(16, Math.round(Number(width)))) : null;
    const h = height !== undefined && height !== null && height !== '' ? Math.min(2560, Math.max(16, Math.round(Number(height)))) : null;
    if ((w && Number.isFinite(w)) || (h && Number.isFinite(h))) {
        pipeline = pipeline.resize({
            width: w || undefined,
            height: h || undefined,
            fit: 'inside',
            withoutEnlargement: true
        });
    }

    let mime = 'image/webp';
    if (target === 'jpeg' || target === 'jpg') {
        pipeline = pipeline.jpeg({ quality: q, mozjpeg: true });
        mime = 'image/jpeg';
    } else if (target === 'png') {
        pipeline = pipeline.png({ compressionLevel: 9 });
        mime = 'image/png';
    } else if (target === 'avif') {
        pipeline = pipeline.avif({ quality: q });
        mime = 'image/avif';
    } else {
        pipeline = pipeline.webp({ quality: q });
    }

    const outBuf = await pipeline.toBuffer();
    const meta = await sharp(outBuf).metadata();
    const savedPercent = imageBuffer.length > 0
        ? Math.round(((imageBuffer.length - outBuf.length) / imageBuffer.length) * 10000) / 100
        : 0;

    return {
        buffer: outBuf,
        mime,
        width: meta.width || null,
        height: meta.height || null,
        original_bytes: imageBuffer.length,
        output_bytes: outBuf.length,
        saved_percent: savedPercent
    };
}

async function imageToAscii({ imageBuffer, width = 64, invert = false } = {}) {
    if (!Buffer.isBuffer(imageBuffer) || !imageBuffer.length) {
        throw makeError('Gambar sumber wajib diisi.', 400);
    }
    const meta = await sharp(imageBuffer).metadata();
    const targetW = Math.min(120, Math.max(20, Math.round(Number(width || 64))));
    const ratio = meta.width && meta.height ? meta.height / meta.width : 1;
    const targetH = Math.min(120, Math.max(8, Math.round(ratio * targetW * 0.5)));

    const raw = await sharp(imageBuffer)
        .resize(targetW, targetH, { fit: 'fill' })
        .grayscale()
        .raw()
        .toBuffer();

    const baseRamp = '@%#*+=-:. ';
    const ramp = invert ? baseRamp.split('').reverse().join('') : baseRamp;
    const lines = [];
    for (let y = 0; y < targetH; y++) {
        let row = '';
        for (let x = 0; x < targetW; x++) {
            const val = raw[y * targetW + x] || 0;
            const idx = Math.min(ramp.length - 1, Math.floor((val / 255) * (ramp.length - 1)));
            row += ramp[idx];
        }
        lines.push(row);
    }

    return {
        width: targetW,
        height: targetH,
        lines,
        ascii: lines.join('\n')
    };
}

function formatOrConvertCode({ code, mode = 'json_pretty' } = {}) {
    const input = String(code || '');
    if (!input.trim()) {
        throw makeError('Parameter code wajib diisi.', 400);
    }
    if (input.length > 200_000) {
        throw makeError('Panjang code maksimal 200.000 karakter.', 400);
    }

    const cleanMode = String(mode || 'json_pretty').trim().toLowerCase();
    let output = '';

    if (cleanMode === 'json_pretty') {
        try {
            output = JSON.stringify(JSON.parse(input), null, 2);
        } catch (err) {
            throw makeError(`JSON tidak valid: ${err.message}`, 400);
        }
    } else if (cleanMode === 'json_minify') {
        try {
            output = JSON.stringify(JSON.parse(input));
        } catch (err) {
            throw makeError(`JSON tidak valid: ${err.message}`, 400);
        }
    } else if (cleanMode === 'cjs2esm') {
        output = input
            .replace(/^\s*(?:const|let|var)\s+(\{[^}]+\})\s*=\s*require\(\s*(['"][^'"]+['"])\s*\)\s*;?/gm, 'import $1 from $2;')
            .replace(/^\s*(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*require\(\s*(['"][^'"]+['"])\s*\)\s*;?/gm, 'import $1 from $2;')
            .replace(/^\s*require\(\s*(['"][^'"]+['"])\s*\)\s*;?/gm, 'import $1;')
            .replace(/^\s*module\.exports\s*=\s*/gm, 'export default ')
            .replace(/^\s*exports\.([A-Za-z_$][\w$]*)\s*=\s*/gm, 'export const $1 = ');
    } else if (cleanMode === 'esm2cjs') {
        output = input
            .replace(/^\s*import\s+(\{[^}]+\})\s+from\s+(['"][^'"]+['"])\s*;?/gm, 'const $1 = require($2);')
            .replace(/^\s*import\s+\*\s+as\s+([A-Za-z_$][\w$]*)\s+from\s+(['"][^'"]+['"])\s*;?/gm, 'const $1 = require($2);')
            .replace(/^\s*import\s+([A-Za-z_$][\w$]*)\s+from\s+(['"][^'"]+['"])\s*;?/gm, 'const $1 = require($2);')
            .replace(/^\s*import\s+(['"][^'"]+['"])\s*;?/gm, 'require($1);')
            .replace(/^\s*export\s+default\s+/gm, 'module.exports = ')
            .replace(/^\s*export\s+(const|let|var|function|async\s+function|class)\s+([A-Za-z_$][\w$]*)/gm, '$1 $2');
    } else {
        throw makeError('Mode tidak didukung (gunakan: json_pretty, json_minify, cjs2esm, esm2cjs).', 400);
    }

    return {
        mode: cleanMode,
        input_length: input.length,
        output_length: output.length,
        output
    };
}

/* ==================== PAKET 2: CANVAS MAKERS & EMOJI MIX ==================== */

const EMOJI_ALIASES = {
    smile: '😀',
    happy: '😊',
    laugh: '😂',
    love: '😍',
    heart: '❤️',
    fire: '🔥',
    cry: '😭',
    sad: '😢',
    skull: '💀',
    ghost: '👻',
    cat: '🐱',
    star: '⭐',
    angry: '😡',
    cool: '😎',
    kiss: '😘',
    wink: '😉',
    robot: '🤖',
    alien: '👽',
    sparkle: '✨',
    sparkles: '✨'
};

const EMOJI_KITCHEN_DATES = ['20201001', '20231113', '20230301', '20220823'];

function normalizeEmojiToken(raw) {
    const trimmed = String(raw || '').trim();
    if (!trimmed) return '';
    const lower = trimmed.toLowerCase();
    if (EMOJI_ALIASES[lower]) return EMOJI_ALIASES[lower];
    return trimmed;
}

function splitEmojiTokens({ emoji1 = '', emoji2 = '', text = '' } = {}) {
    const e1 = normalizeEmojiToken(emoji1);
    const e2 = normalizeEmojiToken(emoji2);
    if (e1 && e2) return [e1, e2];

    const rawText = String(text || '').trim();
    if (!rawText) return [];
    const spaced = rawText.split(/[\s,|+/]+/).filter(Boolean);
    if (spaced.length >= 2) {
        return [normalizeEmojiToken(spaced[0]), normalizeEmojiToken(spaced[1])];
    }

    const compact = rawText.replace(/\s+/g, '');
    if (typeof Intl !== 'undefined' && Intl.Segmenter) {
        const seg = new Intl.Segmenter('en', { granularity: 'grapheme' });
        return [...seg.segment(compact)].map(s => s.segment).filter(Boolean).slice(0, 2);
    }
    return [...compact].slice(0, 2);
}

function emojiToKitchenCode(emoji) {
    return [...String(emoji)]
        .map(ch => ch.codePointAt(0).toString(16).toLowerCase())
        .filter(hex => hex !== 'fe0f')
        .join('-');
}

async function renderEmojiMix({ emoji1 = '', emoji2 = '', text = '' } = {}) {
    const pair = splitEmojiTokens({ emoji1, emoji2, text });
    if (pair.length < 2) {
        throw makeError('Butuh 2 emoji (parameter emoji1 & emoji2 atau text, contoh: smile fire).', 400);
    }

    const c1 = emojiToKitchenCode(pair[0]);
    const c2 = emojiToKitchenCode(pair[1]);
    if (!c1 || !c2) {
        throw makeError('Input emoji tidak valid.', 400);
    }

    const candidates = [];
    for (const date of EMOJI_KITCHEN_DATES) {
        candidates.push(`https://www.gstatic.com/android/keyboard/emojikitchen/${date}/u${c1}/u${c1}_u${c2}.png`);
        candidates.push(`https://www.gstatic.com/android/keyboard/emojikitchen/${date}/u${c2}/u${c2}_u${c1}.png`);
    }

    for (const url of candidates) {
        try {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), 8000);
            try {
                const res = await getFetcher()(url, {
                    headers: { 'User-Agent': UA },
                    signal: controller.signal
                });
                if (res.ok) {
                    const buf = Buffer.from(await res.arrayBuffer());
                    if (buf.length > 100) return buf;
                }
            } finally {
                clearTimeout(timer);
            }
        } catch {}
    }

    throw makeError(`Kombinasi Emoji Kitchen untuk "${pair[0]} + ${pair[1]}" tidak tersedia.`, 404);
}

async function renderNulisBook({ text, title = '', date = '' } = {}) {
    const clean = String(text || '').trim();
    if (!clean) throw makeError('Parameter text wajib diisi untuk nulis buku.', 400);

    const width = 820;
    const height = 1120;
    const canvas = createCanvas(width, height);
    const ctx = canvas.getContext('2d');

    ctx.fillStyle = '#fcf8ec';
    ctx.fillRect(0, 0, width, height);

    // Top margin space + ruled horizontal lines
    const topMargin = 148;
    const lineHeight = 36;
    ctx.strokeStyle = '#bfdbfe';
    ctx.lineWidth = 1.5;
    for (let y = topMargin; y < height - 56; y += lineHeight) {
        ctx.beginPath();
        ctx.moveTo(40, y);
        ctx.lineTo(width - 40, y);
        ctx.stroke();
    }

    // Double red margin rule on left
    ctx.strokeStyle = '#f87171';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(118, 40);
    ctx.lineTo(118, height - 40);
    ctx.moveTo(124, 40);
    ctx.lineTo(124, height - 40);
    ctx.stroke();

    // Binder holes
    for (let i = 0; i < 6; i++) {
        const hy = 130 + i * 175;
        ctx.fillStyle = '#e2e8f0';
        ctx.beginPath();
        ctx.arc(62, hy, 12, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = '#cbd5e1';
        ctx.lineWidth = 1.5;
        ctx.stroke();
    }

    // Header title & date
    ctx.fillStyle = '#1e293b';
    ctx.font = 'italic 22px Georgia, serif';
    if (title) {
        ctx.fillText(String(title).slice(0, 48), 140, 96);
    }
    if (date) {
        ctx.textAlign = 'right';
        ctx.fillText(String(date).slice(0, 24), width - 56, 96);
        ctx.textAlign = 'left';
    }

    ctx.fillStyle = '#1e3a8a';
    ctx.font = 'italic 24px Georgia, serif';
    const lines = wrapTextLines(ctx, clean, width - 190, 24);
    for (let i = 0; i < lines.length; i++) {
        ctx.fillText(lines[i], 140, topMargin + i * lineHeight - 8);
    }

    return canvas.toBuffer('image/png');
}

async function renderTextLogo({ text, subtitle = '', style = 'neon' } = {}) {
    const clean = String(text || '').trim();
    if (!clean) throw makeError('Parameter text wajib diisi untuk text logo.', 400);

    const mode = String(style || 'neon').trim().toLowerCase();
    const width = 1000;
    const height = 440;
    const canvas = createCanvas(width, height);
    const ctx = canvas.getContext('2d');

    if (mode === 'gold') {
        const bg = ctx.createRadialGradient(500, 220, 40, 500, 220, 560);
        bg.addColorStop(0, '#2a1d0a');
        bg.addColorStop(1, '#090704');
        ctx.fillStyle = bg;
        ctx.fillRect(0, 0, width, height);
    } else if (mode === 'metal') {
        const bg = ctx.createLinearGradient(0, 0, width, height);
        bg.addColorStop(0, '#0f172a');
        bg.addColorStop(1, '#1e293b');
        ctx.fillStyle = bg;
        ctx.fillRect(0, 0, width, height);
    } else if (mode === 'flaming') {
        const bg = ctx.createRadialGradient(500, 260, 30, 500, 220, 560);
        bg.addColorStop(0, '#450a0a');
        bg.addColorStop(1, '#09090b');
        ctx.fillStyle = bg;
        ctx.fillRect(0, 0, width, height);
    } else if (mode === '3d') {
        const bg = ctx.createLinearGradient(0, 0, width, height);
        bg.addColorStop(0, '#1e1b4b');
        bg.addColorStop(1, '#090d16');
        ctx.fillStyle = bg;
        ctx.fillRect(0, 0, width, height);
    } else {
        // neon default
        ctx.fillStyle = '#050816';
        ctx.fillRect(0, 0, width, height);
        ctx.strokeStyle = 'rgba(56, 189, 248, 0.12)';
        ctx.lineWidth = 1;
        for (let x = 0; x <= width; x += 40) {
            ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, height); ctx.stroke();
        }
        for (let y = 0; y <= height; y += 40) {
            ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(width, y); ctx.stroke();
        }
    }

    let fontSize = 112;
    while (fontSize >= 36) {
        ctx.font = `900 ${fontSize}px sans-serif`;
        if (ctx.measureText(clean).width <= width - 120) break;
        fontSize -= 4;
    }

    const cy = subtitle ? 200 : 225;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    if (mode === '3d') {
        for (let d = 14; d >= 1; d--) {
            ctx.fillStyle = d > 7 ? '#312e81' : '#4338ca';
            ctx.fillText(clean, width / 2 + d, cy + d);
        }
        const fg = ctx.createLinearGradient(0, cy - 50, 0, cy + 50);
        fg.addColorStop(0, '#f8fafc');
        fg.addColorStop(1, '#38bdf8');
        ctx.fillStyle = fg;
        ctx.fillText(clean, width / 2, cy);
    } else if (mode === 'gold') {
        ctx.shadowColor = 'rgba(251, 191, 36, 0.55)';
        ctx.shadowBlur = 24;
        const grad = ctx.createLinearGradient(0, cy - 60, 0, cy + 60);
        grad.addColorStop(0, '#fef08a');
        grad.addColorStop(0.45, '#f59e0b');
        grad.addColorStop(0.55, '#b45309');
        grad.addColorStop(1, '#fde047');
        ctx.fillStyle = grad;
        ctx.fillText(clean, width / 2, cy);
        ctx.shadowBlur = 0;
        ctx.strokeStyle = '#78350f';
        ctx.lineWidth = 3;
        ctx.strokeText(clean, width / 2, cy);
    } else if (mode === 'metal') {
        ctx.shadowColor = 'rgba(148, 163, 184, 0.45)';
        ctx.shadowBlur = 16;
        const grad = ctx.createLinearGradient(0, cy - 60, 0, cy + 60);
        grad.addColorStop(0, '#ffffff');
        grad.addColorStop(0.48, '#94a3b8');
        grad.addColorStop(0.52, '#475569');
        grad.addColorStop(1, '#e2e8f0');
        ctx.fillStyle = grad;
        ctx.fillText(clean, width / 2, cy);
        ctx.shadowBlur = 0;
        ctx.strokeStyle = '#0f172a';
        ctx.lineWidth = 2.5;
        ctx.strokeText(clean, width / 2, cy);
    } else if (mode === 'flaming') {
        ctx.shadowColor = '#ea580c';
        ctx.shadowBlur = 32;
        const grad = ctx.createLinearGradient(0, cy - 60, 0, cy + 60);
        grad.addColorStop(0, '#fef08a');
        grad.addColorStop(0.45, '#f97316');
        grad.addColorStop(1, '#dc2626');
        ctx.fillStyle = grad;
        ctx.fillText(clean, width / 2, cy);
        ctx.shadowBlur = 0;
    } else {
        ctx.shadowColor = '#06b6d4';
        ctx.shadowBlur = 28;
        ctx.strokeStyle = '#22d3ee';
        ctx.lineWidth = 6;
        ctx.strokeText(clean, width / 2, cy);
        ctx.shadowColor = '#ec4899';
        ctx.shadowBlur = 14;
        ctx.fillStyle = '#f8fafc';
        ctx.fillText(clean, width / 2, cy);
        ctx.shadowBlur = 0;
    }

    if (subtitle) {
        ctx.fillStyle = '#cbd5e1';
        ctx.font = 'bold 24px sans-serif';
        ctx.fillText(String(subtitle).slice(0, 64), width / 2, 316);
    }

    return canvas.toBuffer('image/png');
}

async function renderNokiaCard({ text, sender = 'Shiroko' } = {}) {
    const clean = String(text || '').trim();
    if (!clean) throw makeError('Parameter text wajib diisi untuk Nokia card.', 400);

    const width = 680;
    const height = 820;
    const canvas = createCanvas(width, height);
    const ctx = canvas.getContext('2d');

    ctx.fillStyle = '#0f172a';
    ctx.fillRect(0, 0, width, height);

    // Phone shell
    roundRectPath(ctx, 130, 36, 420, 748, 64);
    const shell = ctx.createLinearGradient(130, 36, 550, 784);
    shell.addColorStop(0, '#334155');
    shell.addColorStop(1, '#1e293b');
    ctx.fillStyle = shell;
    ctx.fill();
    ctx.strokeStyle = '#64748b';
    ctx.lineWidth = 5;
    ctx.stroke();

    // Speaker & brand
    roundRectPath(ctx, 290, 74, 100, 14, 7);
    ctx.fillStyle = '#0f172a';
    ctx.fill();
    ctx.fillStyle = '#cbd5e1';
    ctx.font = 'bold 22px sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('NOKIA', width / 2, 126);

    // LCD bezel
    roundRectPath(ctx, 174, 148, 332, 290, 18);
    ctx.fillStyle = '#0f172a';
    ctx.fill();

    // Monochrome green LCD
    roundRectPath(ctx, 192, 166, 296, 254, 10);
    ctx.fillStyle = '#9bbc0f';
    ctx.fill();

    // Signal + battery bars
    ctx.fillStyle = '#0f380f';
    for (let i = 0; i < 4; i++) {
        ctx.fillRect(208 + i * 7, 194 - i * 4, 5, 6 + i * 4);
    }
    ctx.fillRect(438, 180, 32, 16);
    ctx.fillRect(470, 184, 4, 8);
    ctx.font = 'bold 16px monospace';
    ctx.textAlign = 'center';
    ctx.fillText(`SMS: ${String(sender || 'Shiroko').slice(0, 18)}`, width / 2, 194);

    ctx.strokeStyle = '#306230';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(202, 206);
    ctx.lineTo(478, 206);
    ctx.stroke();

    ctx.fillStyle = '#0f380f';
    ctx.font = 'bold 22px monospace';
    ctx.textAlign = 'left';
    const lines = wrapTextLines(ctx, clean, 266, 6);
    for (let i = 0; i < lines.length; i++) {
        ctx.fillText(lines[i], 208, 240 + i * 28);
    }

    ctx.font = 'bold 16px monospace';
    ctx.fillText('Reply', 208, 406);
    ctx.textAlign = 'right';
    ctx.fillText('Back', 472, 406);

    // Keypad buttons
    roundRectPath(ctx, 276, 464, 128, 44, 16);
    ctx.fillStyle = '#0ea5e9';
    ctx.fill();
    const labels = ['1', '2 abc', '3 def', '4 ghi', '5 jkl', '6 mno', '7 pqrs', '8 tuv', '9 wxyz', '*', '0 +', '#'];
    for (let r = 0; r < 4; r++) {
        for (let c = 0; c < 3; c++) {
            const bx = 186 + c * 108;
            const by = 532 + r * 54;
            roundRectPath(ctx, bx, by, 92, 40, 12);
            ctx.fillStyle = '#475569';
            ctx.fill();
            ctx.fillStyle = '#f8fafc';
            ctx.font = 'bold 16px sans-serif';
            ctx.textAlign = 'center';
            ctx.fillText(labels[r * 3 + c], bx + 46, by + 26);
        }
    }

    return canvas.toBuffer('image/png');
}

async function renderBoardMeme({ text, title = '', style = 'whiteboard' } = {}) {
    const clean = String(text || '').trim();
    if (!clean) throw makeError('Parameter text wajib diisi untuk board maker.', 400);

    const mode = String(style || 'whiteboard').trim().toLowerCase();
    const width = 900;
    const height = 600;
    const canvas = createCanvas(width, height);
    const ctx = canvas.getContext('2d');

    if (mode === 'chalkboard') {
        ctx.fillStyle = '#78350f';
        ctx.fillRect(0, 0, width, height);
        roundRectPath(ctx, 28, 28, width - 56, height - 56, 12);
        ctx.fillStyle = '#14532d';
        ctx.fill();
        ctx.strokeStyle = '#92400e';
        ctx.lineWidth = 6;
        ctx.stroke();

        ctx.fillStyle = '#f0fdf4';
        if (title) {
            ctx.font = 'bold 30px sans-serif';
            ctx.textAlign = 'center';
            ctx.fillText(String(title).slice(0, 48), width / 2, 92);
        }
        ctx.font = 'bold 34px sans-serif';
        ctx.textAlign = 'center';
        const lines = wrapTextLines(ctx, clean, width - 140, 8);
        const startY = (title ? 170 : 120) + Math.max(0, (8 - lines.length) * 20);
        for (let i = 0; i < lines.length; i++) {
            ctx.fillText(lines[i], width / 2, startY + i * 48);
        }
    } else if (mode === 'presentation') {
        const bg = ctx.createLinearGradient(0, 0, width, height);
        bg.addColorStop(0, '#0f172a');
        bg.addColorStop(1, '#1e3a8a');
        ctx.fillStyle = bg;
        ctx.fillRect(0, 0, width, height);

        roundRectPath(ctx, 48, 48, width - 96, height - 96, 24);
        ctx.fillStyle = '#ffffff';
        ctx.fill();

        roundRectPath(ctx, 48, 48, width - 96, 92, 24);
        ctx.fillStyle = '#0284c7';
        ctx.fill();
        ctx.fillStyle = '#ffffff';
        ctx.font = 'bold 28px sans-serif';
        ctx.textAlign = 'left';
        ctx.fillText(String(title || 'PRESENTATION NOTE').slice(0, 46), 86, 104);

        ctx.fillStyle = '#0f172a';
        ctx.font = 'bold 34px sans-serif';
        const lines = wrapTextLines(ctx, clean, width - 170, 7);
        for (let i = 0; i < lines.length; i++) {
            ctx.fillText(lines[i], 86, 210 + i * 48);
        }
    } else {
        // whiteboard default
        ctx.fillStyle = '#cbd5e1';
        ctx.fillRect(0, 0, width, height);
        roundRectPath(ctx, 26, 26, width - 52, height - 68, 14);
        ctx.fillStyle = '#ffffff';
        ctx.fill();
        ctx.strokeStyle = '#64748b';
        ctx.lineWidth = 4;
        ctx.stroke();

        // Marker tray
        roundRectPath(ctx, 260, height - 42, 380, 18, 6);
        ctx.fillStyle = '#475569';
        ctx.fill();
        ctx.fillStyle = '#ef4444';
        ctx.fillRect(300, height - 46, 56, 8);
        ctx.fillStyle = '#2563eb';
        ctx.fillRect(374, height - 46, 56, 8);

        ctx.fillStyle = '#0f172a';
        if (title) {
            ctx.font = 'bold 28px sans-serif';
            ctx.textAlign = 'center';
            ctx.fillText(String(title).slice(0, 48), width / 2, 86);
        }
        ctx.font = 'bold 36px sans-serif';
        ctx.textAlign = 'center';
        const lines = wrapTextLines(ctx, clean, width - 130, 8);
        const startY = (title ? 160 : 120) + Math.max(0, (8 - lines.length) * 20);
        for (let i = 0; i < lines.length; i++) {
            ctx.fillText(lines[i], width / 2, startY + i * 48);
        }
    }

    return canvas.toBuffer('image/png');
}

const NGL_THEMES = {
    pink: ['#ec4899', '#f97316'],
    sunset: ['#f43f5e', '#f59e0b'],
    ocean: ['#06b6d4', '#3b82f6'],
    dark: ['#312e81', '#0f172a']
};

async function renderFakeNgl({ text, header = 'send me anonymous messages!', theme = 'pink' } = {}) {
    const clean = String(text || '').trim();
    if (!clean) throw makeError('Parameter text wajib diisi untuk Fake NGL.', 400);

    const [c1, c2] = NGL_THEMES[String(theme || 'pink').toLowerCase()] || NGL_THEMES.pink;
    const width = 760;
    const height = 640;
    const canvas = createCanvas(width, height);
    const ctx = canvas.getContext('2d');

    ctx.fillStyle = '#0f172a';
    ctx.fillRect(0, 0, width, height);

    roundRectPath(ctx, 48, 48, width - 96, height - 96, 36);
    ctx.fillStyle = '#ffffff';
    ctx.fill();

    // Top gradient header
    ctx.save();
    roundRectPath(ctx, 48, 48, width - 96, 176, 36);
    ctx.clip();
    const grad = ctx.createLinearGradient(48, 48, width - 48, 224);
    grad.addColorStop(0, c1);
    grad.addColorStop(1, c2);
    ctx.fillStyle = grad;
    ctx.fillRect(48, 48, width - 96, 180);
    ctx.restore();
    // Square bottom of top banner
    ctx.fillStyle = grad;
    ctx.fillRect(48, 176, width - 96, 48);

    ctx.fillStyle = '#ffffff';
    ctx.font = 'bold 28px sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(String(header || 'send me anonymous messages!').slice(0, 44), width / 2, 148);

    ctx.fillStyle = '#0f172a';
    ctx.font = 'bold 34px sans-serif';
    const lines = wrapTextLines(ctx, clean, width - 170, 7);
    const startY = 300 + Math.max(0, (7 - lines.length) * 18);
    for (let i = 0; i < lines.length; i++) {
        ctx.fillText(lines[i], width / 2, startY + i * 44);
    }

    ctx.fillStyle = '#94a3b8';
    ctx.font = 'bold 18px sans-serif';
    ctx.fillText('ANONIM • SHIROKO NGL', width / 2, height - 74);

    return canvas.toBuffer('image/png');
}

async function renderIqcPink({ text, time = '', battery = 89 } = {}) {
    const clean = String(text || '').trim();
    if (!clean) throw makeError('Parameter text wajib diisi untuk IQC Pink.', 400);

    const clock = String(time || '').trim() || new Date().toLocaleTimeString('id-ID', {
        hour: '2-digit',
        minute: '2-digit'
    });
    const bat = Math.min(100, Math.max(1, Math.round(Number(battery || 89))));

    const width = 820;
    const height = 620;
    const canvas = createCanvas(width, height);
    const ctx = canvas.getContext('2d');

    const bg = ctx.createLinearGradient(0, 0, width, height);
    bg.addColorStop(0, '#fbcfe8');
    bg.addColorStop(0.5, '#f9a8d4');
    bg.addColorStop(1, '#f472b6');
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, width, height);

    // Status bar
    ctx.fillStyle = '#831843';
    ctx.font = 'bold 22px sans-serif';
    ctx.textAlign = 'left';
    ctx.fillText(clock, 46, 52);
    ctx.textAlign = 'right';
    ctx.fillText(`5G  ${bat}%`, width - 46, 52);

    // Glass reaction pill
    roundRectPath(ctx, 180, 108, 460, 62, 31);
    ctx.fillStyle = 'rgba(255, 255, 255, 0.72)';
    ctx.fill();
    ctx.fillStyle = '#9d174d';
    ctx.font = 'bold 22px sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('LOVE   HAHA   WOW   SAD   THUMBS UP', width / 2, 146);

    // Main quote bubble
    roundRectPath(ctx, 64, 196, width - 128, 344, 34);
    ctx.fillStyle = 'rgba(255, 255, 255, 0.92)';
    ctx.fill();
    ctx.strokeStyle = 'rgba(244, 114, 182, 0.5)';
    ctx.lineWidth = 3;
    ctx.stroke();

    ctx.fillStyle = '#500724';
    ctx.font = 'bold 34px sans-serif';
    ctx.textAlign = 'left';
    const lines = wrapTextLines(ctx, clean, width - 210, 6);
    for (let i = 0; i < lines.length; i++) {
        ctx.fillText(lines[i], 106, 272 + i * 46);
    }

    ctx.fillStyle = '#be185d';
    ctx.font = '18px sans-serif';
    ctx.textAlign = 'right';
    ctx.fillText(`Delivered • ${clock}`, width - 106, 514);

    return canvas.toBuffer('image/png');
}

const GAME_THEMES = {
    mlbb: { label: 'MOBILE LEGENDS', c1: '#1e1b4b', c2: '#312e81', accent: '#f59e0b' },
    ff: { label: 'FREE FIRE', c1: '#27272a', c2: '#7c2d12', accent: '#fb923c' },
    valorant: { label: 'VALORANT', c1: '#18181b', c2: '#7f1d1d', accent: '#f43f5e' },
    genshin: { label: 'GENSHIN IMPACT', c1: '#0f172a', c2: '#164e63', accent: '#38bdf8' }
};

async function renderGameCard({ name, game = 'mlbb', rank = 'Mythic', level = 60, guild = '', winrate = '', avatarBuffer = null } = {}) {
    const cleanName = String(name || '').trim();
    if (!cleanName) throw makeError('Parameter name wajib diisi untuk Game Card.', 400);

    const gKey = String(game || 'mlbb').trim().toLowerCase();
    const theme = GAME_THEMES[gKey] || GAME_THEMES.mlbb;
    const width = 960;
    const height = 440;
    const canvas = createCanvas(width, height);
    const ctx = canvas.getContext('2d');

    const grad = ctx.createLinearGradient(0, 0, width, height);
    grad.addColorStop(0, theme.c1);
    grad.addColorStop(1, theme.c2);
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, width, height);

    roundRectPath(ctx, 28, 28, width - 56, height - 56, 28);
    ctx.fillStyle = 'rgba(15, 23, 42, 0.55)';
    ctx.fill();
    ctx.strokeStyle = theme.accent;
    ctx.lineWidth = 3;
    ctx.stroke();

    await drawCircularAvatar(ctx, avatarBuffer, 165, 220, 96, cleanName, theme.accent);

    ctx.fillStyle = theme.accent;
    ctx.font = 'bold 20px sans-serif';
    ctx.textAlign = 'left';
    ctx.fillText(theme.label, 300, 92);

    ctx.fillStyle = '#ffffff';
    ctx.font = 'bold 48px sans-serif';
    ctx.fillText(cleanName.slice(0, 22), 300, 152);

    const pills = [
        `RANK: ${String(rank || 'Mythic').slice(0, 20)}`,
        `LVL: ${Math.max(1, Math.round(Number(level || 60)))}`,
        ...(winrate ? [`WR: ${String(winrate).slice(0, 10)}`] : []),
        ...(guild ? [`GUILD: ${String(guild).slice(0, 18)}`] : [])
    ];

    let px = 300;
    let py = 210;
    ctx.font = 'bold 20px sans-serif';
    for (const pill of pills) {
        const pw = ctx.measureText(pill).width + 36;
        if (px + pw > width - 60) {
            px = 300;
            py += 64;
        }
        roundRectPath(ctx, px, py, pw, 46, 14);
        ctx.fillStyle = 'rgba(255, 255, 255, 0.12)';
        ctx.fill();
        ctx.strokeStyle = theme.accent;
        ctx.lineWidth = 2;
        ctx.stroke();
        ctx.fillStyle = '#f8fafc';
        ctx.fillText(pill, px + 18, py + 30);
        px += pw + 16;
    }

    ctx.fillStyle = '#94a3b8';
    ctx.font = '18px sans-serif';
    ctx.fillText('SHIROKO PLAYER CARD', 300, height - 62);

    return canvas.toBuffer('image/png');
}

/* ==================== PAKET 3: DIRECT FREE SCRAPERS & PUBLIC APIS ==================== */

const NEWS_RSS_PORTALS = {
    cnn: { name: 'CNN Indonesia', url: 'https://www.cnnindonesia.com/nasional/rss' },
    antara: { name: 'Antara News', url: 'https://www.antaranews.com/rss/terkini.xml' },
    cnbc: { name: 'CNBC Indonesia', url: 'https://www.cnbcindonesia.com/news/rss' },
    tempo: { name: 'Tempo.co', url: 'https://rss.tempo.co/nasional' },
    bbc: { name: 'BBC News Indonesia', url: 'https://feeds.bbci.co.uk/indonesia/rss.xml' },
    republika: { name: 'Republika', url: 'https://www.republika.co.id/rss' },
    sindonews: { name: 'Sindonews', url: 'https://www.sindonews.com/feed' }
};

function stripHtmlTags(raw) {
    return String(raw || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
}

async function fetchIndonesiaNews({ portal = 'cnn', q = '', limit = 10 } = {}) {
    const key = String(portal || 'cnn').trim().toLowerCase();
    const cfg = NEWS_RSS_PORTALS[key];
    if (!cfg) {
        throw makeError(
            `Portal berita "${portal}" tidak didukung (gunakan: ${Object.keys(NEWS_RSS_PORTALS).join(', ')}).`,
            400
        );
    }

    const res = await fetchHttp(cfg.url, { headers: { Accept: 'application/rss+xml, application/xml, text/xml' } });
    if (!res.ok || !res.text) {
        throw new Error(`Gagal mengambil RSS ${cfg.name} (HTTP ${res.status}).`);
    }

    const $ = cheerio.load(res.text, { xmlMode: true });
    const items = [];
    $('item').each((_, el) => {
        const title = $(el).find('title').first().text().trim();
        const link = $(el).find('link').first().text().trim();
        const pubDate = $(el).find('pubDate').first().text().trim() || null;
        const description = stripHtmlTags($(el).find('description').first().text());
        const enclosureUrl = $(el).find('enclosure').attr('url') || $(el).find('media\\:content, content').attr('url') || null;
        if (title && link) {
            items.push({
                title,
                link,
                published_at: pubDate,
                description: description.slice(0, 320),
                image_url: enclosureUrl
            });
        }
    });

    const query = String(q || '').trim().toLowerCase();
    const filtered = query
        ? items.filter(it => it.title.toLowerCase().includes(query) || it.description.toLowerCase().includes(query))
        : items;

    const maxItems = Math.min(20, Math.max(1, Math.round(Number(limit || 10))));
    return {
        portal: key,
        portal_name: cfg.name,
        query: query || null,
        total: filtered.length,
        items: filtered.slice(0, maxItems)
    };
}

const BLUEARCHIVE_BASE = 'https://api.dotgg.gg';
const BLUEARCHIVE_IMG_BASE = 'https://images.dotgg.gg/bluearchive/characters/';
let baListCache = { ts: 0, items: null };

async function lookupBlueArchive({ q = '', limit = 20 } = {}) {
    const now = Date.now();
    let chars;
    if (!customBatch4Fetcher && baListCache.items && now - baListCache.ts < 10 * 60_000) {
        chars = baListCache.items;
    } else {
        const listRes = await fetchHttp(`${BLUEARCHIVE_BASE}/bluearchive/characters`);
        if (!listRes.ok || !Array.isArray(listRes.json)) {
            throw new Error(`Gagal mengambil daftar karakter Blue Archive (HTTP ${listRes.status}).`);
        }
        chars = listRes.json.map(item => ({
            ...item,
            imgSmall: item.imgSmall && !String(item.imgSmall).startsWith('http')
                ? `${BLUEARCHIVE_IMG_BASE}${item.imgSmall}`
                : (item.imgSmall || null),
            img: item.img && !String(item.img).startsWith('http')
                ? `${BLUEARCHIVE_IMG_BASE}${item.img}`
                : (item.img || null)
        }));
        if (!customBatch4Fetcher) {
            baListCache = { ts: now, items: chars };
        }
    }

    const query = String(q || '').trim();
    const maxItems = Math.min(50, Math.max(1, Math.round(Number(limit || 20))));
    if (!query) {
        return {
            mode: 'list',
            total: chars.length,
            items: chars.slice(0, maxItems)
        };
    }

    const cleanSlug = query.toLowerCase().replace(/\s+/g, '_');
    const words = cleanSlug.split('_').filter(Boolean);
    const exact = chars.find(c => String(c.url || '').toLowerCase() === cleanSlug || String(c.name || '').toLowerCase() === query.toLowerCase());
    const partial = exact || chars.find(c => {
        const u = String(c.url || '').toLowerCase();
        const n = String(c.name || '').toLowerCase();
        return words.every(w => u.includes(w) || n.includes(w));
    });

    if (!partial || !partial.url) {
        throw makeError(`Karakter Blue Archive "${query}" tidak ditemukan.`, 404);
    }

    const detailRes = await fetchHttp(`${BLUEARCHIVE_BASE}/bluearchive/characters/${encodeURIComponent(partial.url)}`);
    if (!detailRes.ok || !detailRes.json) {
        throw new Error(`Gagal mengambil detail karakter Blue Archive (HTTP ${detailRes.status}).`);
    }
    const d = detailRes.json;
    return {
        mode: 'detail',
        character: {
            ...d,
            imgSmall: d.imgSmall && !String(d.imgSmall).startsWith('http') ? `${BLUEARCHIVE_IMG_BASE}${d.imgSmall}` : (d.imgSmall || null),
            img: d.img && !String(d.img).startsWith('http') ? `${BLUEARCHIVE_IMG_BASE}${d.img}` : (d.img || null)
        }
    };
}

const KOMIKU_ALLOWED_HOSTS = new Set(['komiku.org', 'www.komiku.org', 'api.komiku.org', 'komiku.id', 'www.komiku.id']);

async function lookupKomiku({ q = '', url = '', limit = 12 } = {}) {
    const cleanUrl = String(url || '').trim();
    if (cleanUrl) {
        if (!isSafeExternalUrl(cleanUrl, getConfig())) {
            throw makeError('URL Komiku tidak valid.', 400);
        }
        const parsed = new URL(cleanUrl);
        if (!KOMIKU_ALLOWED_HOSTS.has(parsed.hostname.toLowerCase())) {
            throw makeError('URL harus berasal dari domain komiku.org atau komiku.id.', 400);
        }

        const res = await fetchHttp(cleanUrl, { headers: { Referer: 'https://komiku.org/' } });
        if (!res.ok || !res.text) {
            throw new Error(`Gagal mengambil detail komik Komiku (HTTP ${res.status}).`);
        }
        const $ = cheerio.load(res.text);
        const title = $('h1[itemprop="name"]').text().trim() || $('h1').first().text().trim();
        const image = $('.ims img').attr('src') || $('meta[property="og:image"]').attr('content') || null;
        const synopsis = ($('.desc').text() || $('#sinopsis').text() || '').replace(/\s+/g, ' ').trim();

        const metadata = {};
        $('.inftbl tr').each((_, el) => {
            const tds = $(el).find('td');
            if (tds.length >= 2) {
                const k = $(tds[0]).text().replace(/\s+/g, ' ').trim().toLowerCase();
                const v = $(tds[1]).text().replace(/\s+/g, ' ').trim();
                if (k && v) metadata[k] = v;
            }
        });

        const chapters = [];
        $('#Daftar_Chapter tr, table.tbl tr, .cl li, #chapterlist li').each((_, el) => {
            const a = $(el).find('a').first();
            const chTitle = a.text().replace(/\s+/g, ' ').trim();
            let chUrl = a.attr('href');
            if (chUrl && !chUrl.startsWith('http')) chUrl = `https://komiku.org${chUrl}`;
            if (chTitle && chUrl) {
                chapters.push({ title: chTitle, url: chUrl });
            }
        });

        return {
            mode: 'detail',
            title,
            url: cleanUrl,
            image_url: image,
            synopsis,
            metadata,
            chapters: chapters.slice(0, 50)
        };
    }

    const query = String(q || '').trim();
    if (!query) {
        throw makeError('Parameter q (pencarian) atau url (detail komik) wajib diisi.', 400);
    }

    let res = await fetchHttp(`https://api.komiku.org/?post_type=manga&s=${encodeURIComponent(query)}`, {
        headers: { Referer: 'https://komiku.org/' }
    });
    if (!res.ok || !res.text?.includes('bge')) {
        res = await fetchHttp(`https://komiku.org/?post_type=manga&s=${encodeURIComponent(query)}`, {
            headers: { Referer: 'https://komiku.org/' }
        });
    }
    if (!res.ok || !res.text) {
        throw new Error(`Gagal mencari komik di Komiku (HTTP ${res.status}).`);
    }

    const $ = cheerio.load(res.text);
    const items = [];
    const maxItems = Math.min(25, Math.max(1, Math.round(Number(limit || 12))));

    $('.bge').each((_, el) => {
        if (items.length >= maxItems) return;
        const a = $(el).find('.kan a').first();
        const title = ($(el).find('h3').text() || $(el).find('.kan h3').text() || '').replace(/\s+/g, ' ').trim();
        let mangaUrl = a.attr('href') || '';
        if (mangaUrl && !mangaUrl.startsWith('http')) mangaUrl = `https://komiku.org${mangaUrl}`;
        const image = $(el).find('.bgei img').attr('src') || $(el).find('.bgei img').attr('data-src') || null;
        const description = $(el).find('.kan p').text().replace(/\s+/g, ' ').trim();
        if (title && mangaUrl && !items.some(d => d.url === mangaUrl)) {
            items.push({ title, url: mangaUrl, image_url: image, description });
        }
    });

    return {
        mode: 'search',
        query,
        count: items.length,
        items
    };
}

async function searchMyInstants({ q, limit = 10 } = {}) {
    const query = String(q || '').trim();
    if (!query) throw makeError('Parameter q kata kunci sound effect wajib diisi.', 400);

    const res = await fetchHttp(`https://www.myinstants.com/en/search/?name=${encodeURIComponent(query)}`);
    if (!res.ok || !res.text) {
        throw new Error(`Gagal mencari audio di MyInstants (HTTP ${res.status}).`);
    }

    const $ = cheerio.load(res.text);
    const maxItems = Math.min(25, Math.max(1, Math.round(Number(limit || 10))));
    const results = [];

    $('.instant').each((_, el) => {
        if (results.length >= maxItems) return;
        const title = $(el).find('.instant-link').text().trim();
        const onclick = $(el).find('button.small-button').attr('onclick') || '';
        const mp3Match = onclick.match(/play\(['"]([^'"]+)['"]/);
        const href = $(el).find('.instant-link').attr('href');

        if (title && mp3Match) {
            const mp3Path = mp3Match[1];
            results.push({
                title,
                mp3_url: mp3Path.startsWith('http') ? mp3Path : `https://www.myinstants.com${mp3Path}`,
                page_url: href ? (href.startsWith('http') ? href : `https://www.myinstants.com${href}`) : null
            });
        }
    });

    return {
        query,
        count: results.length,
        results
    };
}

module.exports = {
    setBatch4FetcherForTest,
    generateDynamicQrisTool,
    renderQrisStandee,
    lookupPlateIndonesia,
    calculateMlbbWinrate,
    validateEmailAddress,
    inspectSecurityHeaders,
    inspectOrStripExif,
    convertImage,
    imageToAscii,
    formatOrConvertCode,
    renderEmojiMix,
    renderNulisBook,
    renderTextLogo,
    renderNokiaCard,
    renderBoardMeme,
    renderFakeNgl,
    renderIqcPink,
    renderGameCard,
    fetchIndonesiaNews,
    lookupBlueArchive,
    lookupKomiku,
    searchMyInstants
};
