const path = require('path');
const sharp = require('sharp');
const { createCanvas, loadImage, GlobalFonts } = require('@napi-rs/canvas');
const { isSafeExternalUrl, safeFetchExternal } = require('./upstream.service');
const { getConfig } = require('../config/env');

const BALOGO_ASSETS_DIR = path.join(__dirname, '..', 'assets', 'balogo');
try {
    GlobalFonts.registerFromPath(path.join(BALOGO_ASSETS_DIR, 'BaiJamjuree-Bold.ttf'), 'BA-Logo-Sans');
} catch {}

let balogoAssetsPromise = null;
function loadBalogoAssets() {
    if (!balogoAssetsPromise) {
        balogoAssetsPromise = Promise.all([
            loadImage(path.join(BALOGO_ASSETS_DIR, 'halo.png')),
            loadImage(path.join(BALOGO_ASSETS_DIR, 'cross.png'))
        ]).then(([haloImg, crossImg]) => ({ haloImg, crossImg }))
            .catch((err) => {
                balogoAssetsPromise = null;
                throw err;
            });
    }
    return balogoAssetsPromise;
}

const MAX_IMAGE_BYTES = 16 * 1024 * 1024;
const PIXELCUT_MATTE_URL = 'https://api2.pixelcut.app/image/matte/v1';

let customMakerFetcher = null;

function setMakerFetcherForTest(fn) {
    customMakerFetcher = typeof fn === 'function' ? fn : null;
}

function getMakerFetcher() {
    return customMakerFetcher || fetch;
}

function makeError(message, statusCode = 400) {
    const err = new Error(message);
    err.statusCode = statusCode;
    return err;
}

function detectImageKind(buffer) {
    if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;
    if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'jpeg';
    if (
        buffer[0] === 0x89 &&
        buffer[1] === 0x50 &&
        buffer[2] === 0x4e &&
        buffer[3] === 0x47 &&
        buffer[4] === 0x0d &&
        buffer[5] === 0x0a &&
        buffer[6] === 0x1a &&
        buffer[7] === 0x0a
    ) {
        return 'png';
    }
    if (
        buffer.subarray(0, 4).toString('latin1') === 'RIFF' &&
        buffer.subarray(8, 12).toString('latin1') === 'WEBP'
    ) {
        return 'webp';
    }
    return null;
}

async function resolveImageBuffer({ fileBuffer, imageBase64, imageUrl, required = false } = {}) {
    if (Buffer.isBuffer(fileBuffer) && fileBuffer.length > 0) {
        if (fileBuffer.length > MAX_IMAGE_BYTES) {
            throw makeError('Ukuran gambar terlalu besar (maksimal 16 MB).', 400);
        }
        if (!detectImageKind(fileBuffer)) {
            throw makeError('File gambar harus berformat PNG, JPEG, atau WebP yang valid.', 400);
        }
        return fileBuffer;
    }

    const rawB64 = String(imageBase64 || '').trim();
    if (rawB64) {
        const cleaned = rawB64.replace(/^data:image\/[a-zA-Z0-9+.-]+;base64,/i, '');
        const buf = Buffer.from(cleaned, 'base64');
        if (!buf.length || buf.length > MAX_IMAGE_BYTES || !detectImageKind(buf)) {
            throw makeError('Data image_base64 tidak valid atau melebihi 16 MB.', 400);
        }
        return buf;
    }

    const rawUrl = String(imageUrl || '').trim();
    if (rawUrl) {
        const normalized = /^https?:\/\//i.test(rawUrl) ? rawUrl : `https://${rawUrl}`;
        if (!isSafeExternalUrl(normalized, getConfig())) {
            throw makeError('URL gambar tidak valid atau mengarah ke jaringan privat.', 400);
        }
        const res = await safeFetchExternal(
            normalized,
            { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; Shiroko-API/2.0)' } },
            12000,
            { config: getConfig(), fetcher: customMakerFetcher || null, maxRedirects: 4 }
        );
        if (!res.ok) {
            throw makeError(`Gagal mengunduh gambar sumber (HTTP ${res.status}).`, 400);
        }
        const arr = await res.arrayBuffer();
        const buf = Buffer.from(arr);
        if (!buf.length || buf.length > MAX_IMAGE_BYTES || !detectImageKind(buf)) {
            throw makeError('URL tidak mengembalikan gambar PNG, JPEG, atau WebP yang valid.', 400);
        }
        return buf;
    }

    if (required) {
        throw makeError('Gambar sumber (file upload, image_url, atau image_base64) wajib diisi.', 400);
    }
    return null;
}

async function formatOutputBuffer(pngBuffer, format = 'png') {
    const fmt = String(format || 'png').toLowerCase();
    if (fmt === 'webp') {
        const out = await sharp(pngBuffer).webp({ quality: 90 }).toBuffer();
        const meta = await sharp(out).metadata();
        return { buffer: out, mime: 'image/webp', width: meta.width || null, height: meta.height || null };
    }
    if (fmt === 'sticker') {
        const out = await sharp(pngBuffer)
            .resize(512, 512, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
            .webp({ quality: 90 })
            .toBuffer();
        return { buffer: out, mime: 'image/webp', width: 512, height: 512 };
    }
    const meta = await sharp(pngBuffer).metadata();
    return { buffer: pngBuffer, mime: 'image/png', width: meta.width || null, height: meta.height || null };
}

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

function wrapTextLines(ctx, text, maxWidth, maxLines = 12) {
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

const BRAT_THEMES = {
    white: { bg: '#ffffff', color: '#000000' },
    green: { bg: '#8ace00', color: '#000000' },
    pink: { bg: '#ff66a3', color: '#000000' },
    black: { bg: '#000000', color: '#ffffff' }
};

async function renderBrat({ text, theme = 'white' } = {}) {
    const clean = String(text || '').trim();
    if (!clean) throw makeError('Parameter text wajib diisi untuk brat maker.', 400);

    const palette = BRAT_THEMES[String(theme || 'white').toLowerCase()] || BRAT_THEMES.white;
    const width = 512;
    const height = 512;
    const padding = 38;
    const maxWidth = width - padding * 2;
    const maxHeight = height - padding * 2;
    const fontStack = 'Arial, Helvetica, "Nimbus Sans", sans-serif';

    const canvas = createCanvas(width, height);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = palette.bg;
    ctx.fillRect(0, 0, width, height);

    let fontSize = 90;
    const minFontSize = 20;
    let lines = [];
    let lineHeight = fontSize * 1.05;

    while (fontSize >= minFontSize) {
        lineHeight = fontSize * 1.05;
        ctx.font = `${fontSize}px ${fontStack}`;
        lines = wrapTextLines(ctx, clean, maxWidth, 16);
        const totalHeight = lines.length * lineHeight;
        const fitsWidth = lines.every(l => ctx.measureText(l).width <= maxWidth);
        if (totalHeight <= maxHeight && fitsWidth) break;
        fontSize -= 3;
    }

    ctx.font = `${Math.max(minFontSize, fontSize)}px ${fontStack}`;
    ctx.fillStyle = palette.color;
    ctx.textBaseline = 'top';
    ctx.textAlign = 'left';

    let y = padding + 10;
    for (const line of lines) {
        if (!line) {
            y += lineHeight;
            continue;
        }
        ctx.filter = 'blur(1.4px)';
        ctx.fillText(line, padding, y);
        ctx.fillText(line, padding, y);
        ctx.filter = 'none';
        ctx.fillText(line, padding, y);
        y += lineHeight;
    }

    return canvas.toBuffer('image/png');
}

async function renderBlueArchiveLogo({ left = 'Blue', right = 'Archive', transparent = false, graphX = -15, graphY = 0 } = {}) {
    const leftClean = String(left || 'Blue').trim().slice(0, 32) || 'Blue';
    const rightClean = String(right || 'Archive').trim().slice(0, 32) || 'Archive';
    const isTransparent = transparent === true || String(transparent).toLowerCase() === 'true' || String(transparent) === '1';

    const rawOffsetX = Number(graphX);
    const offsetX = Number.isFinite(rawOffsetX) ? Math.max(-250, Math.min(250, Math.round(rawOffsetX))) : -15;
    const rawOffsetY = Number(graphY);
    const offsetY = Number.isFinite(rawOffsetY) ? Math.max(-100, Math.min(100, Math.round(rawOffsetY))) : 0;

    const canvasHeight = 250;
    const canvasWidth = 900;
    const fontSize = 84;
    const scaleX = 1.15;
    const textBaseLine = 0.68;
    const horizontalTilt = -0.4;
    const paddingX = 16;
    const hollowPath = [
        [284, 136],
        [321, 153],
        [159, 410],
        [148, 403]
    ];
    const fontStr = `700 ${fontSize}px "BA-Logo-Sans", "Segoe UI", Helvetica, Arial, "Microsoft YaHei", "Noto Sans", sans-serif`;

    const { haloImg, crossImg } = await loadBalogoAssets();

    const measureCanvas = createCanvas(10, 10);
    const mCtx = measureCanvas.getContext('2d');
    mCtx.font = fontStr;
    const metricsL = mCtx.measureText(leftClean);
    const metricsR = mCtx.measureText(rightClean);

    const descentL = metricsL.fontBoundingBoxDescent ?? metricsL.actualBoundingBoxDescent ?? 20;
    const ascentR = metricsR.fontBoundingBoxAscent ?? metricsR.actualBoundingBoxAscent ?? 72;

    const textWidthL = metricsL.width * scaleX - (textBaseLine * canvasHeight + descentL) * horizontalTilt;
    const textWidthR = metricsR.width * scaleX + (textBaseLine * canvasHeight - ascentR) * horizontalTilt;

    const canvasWidthL = Math.max(canvasWidth / 2, textWidthL + paddingX);
    const canvasWidthR = Math.max(canvasWidth / 2, textWidthR + paddingX);
    const workWidth = Math.ceil(canvasWidthL + canvasWidthR);

    const canvas = createCanvas(workWidth, canvasHeight);
    const ctx = canvas.getContext('2d');

    if (!isTransparent) {
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, workWidth, canvasHeight);
    }

    const baseY = canvasHeight * textBaseLine;
    const graphPosX = canvasWidthL - canvasHeight / 2 + offsetX;
    const graphPosY = offsetY;

    // 1. Left blue skewed text
    ctx.font = fontStr;
    ctx.fillStyle = '#128AFA';
    ctx.textAlign = 'end';
    ctx.setTransform(scaleX, 0, horizontalTilt, 1, 0, 0);
    ctx.fillText(leftClean, canvasWidthL / scaleX, baseY);
    ctx.resetTransform();

    // 2. Halo behind right text
    ctx.drawImage(haloImg, graphPosX, graphPosY, canvasHeight, canvasHeight);

    // 3. Right dark text with white stroke / transparent cutout
    ctx.textAlign = 'start';
    ctx.lineJoin = 'round';
    ctx.lineWidth = 12;
    ctx.strokeStyle = '#ffffff';
    ctx.setTransform(scaleX, 0, horizontalTilt, 1, 0, 0);
    if (isTransparent) {
        ctx.globalCompositeOperation = 'destination-out';
    }
    ctx.strokeText(rightClean, canvasWidthL / scaleX, baseY);
    ctx.globalCompositeOperation = 'source-over';
    ctx.fillStyle = '#2B2B2B';
    ctx.fillText(rightClean, canvasWidthL / scaleX, baseY);
    ctx.resetTransform();

    // 4. Hollow cutout behind cross overlay
    ctx.beginPath();
    ctx.moveTo(
        graphPosX + (hollowPath[0][0] / 500) * canvasHeight,
        graphPosY + (hollowPath[0][1] / 500) * canvasHeight
    );
    for (let i = 1; i < 4; i++) {
        ctx.lineTo(
            graphPosX + (hollowPath[i][0] / 500) * canvasHeight,
            graphPosY + (hollowPath[i][1] / 500) * canvasHeight
        );
    }
    ctx.closePath();
    if (isTransparent) {
        ctx.globalCompositeOperation = 'destination-out';
    }
    ctx.fillStyle = '#ffffff';
    ctx.fill();
    ctx.globalCompositeOperation = 'source-over';

    // 5. Cross foreground overlay
    ctx.drawImage(crossImg, graphPosX, graphPosY, canvasHeight, canvasHeight);

    // 6. Tight-crop to text + halo/cross bounds
    const minX = Math.max(0, Math.floor(Math.min(canvasWidthL - textWidthL - paddingX, graphPosX - paddingX)));
    const maxX = Math.min(workWidth, Math.ceil(Math.max(canvasWidthL + textWidthR + paddingX, graphPosX + canvasHeight + paddingX)));
    const cropW = Math.max(120, maxX - minX);

    const outputCanvas = createCanvas(cropW, canvasHeight);
    const outCtx = outputCanvas.getContext('2d');
    outCtx.drawImage(canvas, minX, 0, cropW, canvasHeight, 0, 0, cropW, canvasHeight);

    return outputCanvas.toBuffer('image/png');
}

const CARBON_THEMES = {
    ocean: ['#0ea5e9', '#4f46e5'],
    midnight: ['#0f172a', '#1e293b'],
    sunset: ['#f97316', '#db2777']
};

async function renderCarbonCode({ code, lang = 'code', theme = 'ocean' } = {}) {
    const raw = String(code || '').replace(/\t/g, '  ');
    if (!raw.trim()) throw makeError('Parameter code wajib diisi untuk carbon maker.', 400);

    const rawLines = raw.split(/\r?\n/).slice(0, 40);
    const lineHeight = 26;
    const W = 940;
    const H = Math.max(240, 136 + rawLines.length * lineHeight);
    const canvas = createCanvas(W, H);
    const ctx = canvas.getContext('2d');

    const colors = CARBON_THEMES[String(theme || 'ocean').toLowerCase()] || CARBON_THEMES.ocean;
    const bg = ctx.createLinearGradient(0, 0, W, H);
    bg.addColorStop(0, colors[0]);
    bg.addColorStop(1, colors[1]);
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, W, H);

    roundRectPath(ctx, 36, 36, W - 72, H - 72, 18);
    ctx.fillStyle = '#0f172a';
    ctx.fill();

    ['#ef4444', '#f59e0b', '#10b981'].forEach((c, idx) => {
        ctx.fillStyle = c;
        ctx.beginPath();
        ctx.arc(68 + idx * 22, 68, 7, 0, Math.PI * 2);
        ctx.fill();
    });

    ctx.fillStyle = '#64748b';
    ctx.font = 'bold 13px monospace';
    ctx.textAlign = 'right';
    ctx.fillText(String(lang || 'code').toUpperCase().slice(0, 16), W - 62, 72);

    ctx.textAlign = 'left';
    ctx.font = '18px monospace';
    rawLines.forEach((line, idx) => {
        const y = 114 + idx * lineHeight;
        ctx.fillStyle = '#475569';
        ctx.fillText(String(idx + 1).padStart(2, ' '), 56, y);
        ctx.fillStyle = '#e2e8f0';
        ctx.fillText(line.slice(0, 74), 96, y);
    });

    return canvas.toBuffer('image/png');
}

function getCurrentWibTime() {
    return new Date().toLocaleTimeString('id-ID', {
        timeZone: 'Asia/Jakarta',
        hour: '2-digit',
        minute: '2-digit'
    });
}

async function renderIqcCard({ text, time = '' } = {}) {
    const clean = String(text || '').trim();
    if (!clean) throw makeError('Parameter text wajib diisi untuk IQC maker.', 400);
    const timeStr = String(time || '').trim() || getCurrentWibTime();

    const W = 820;
    const H = 320;
    const canvas = createCanvas(W, H);
    const ctx = canvas.getContext('2d');

    const bg = ctx.createLinearGradient(0, 0, W, H);
    bg.addColorStop(0, '#0f172a');
    bg.addColorStop(1, '#1e293b');
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, W, H);

    roundRectPath(ctx, 40, 38, W - 80, H - 76, 26);
    ctx.fillStyle = '#090d16';
    ctx.fill();
    ctx.strokeStyle = 'rgba(255,255,255,0.12)';
    ctx.lineWidth = 2;
    ctx.stroke();

    ctx.fillStyle = '#94a3b8';
    ctx.font = 'bold 15px sans-serif';
    ctx.textAlign = 'left';
    ctx.fillText(`${timeStr}  •  iMessage Quote`, 74, 82);

    roundRectPath(ctx, 72, 104, W - 144, 144, 20);
    ctx.fillStyle = '#0a84ff';
    ctx.fill();

    ctx.fillStyle = '#ffffff';
    ctx.font = 'bold 24px sans-serif';
    const lines = wrapTextLines(ctx, clean, W - 196, 4);
    lines.forEach((line, idx) => {
        ctx.fillText(line, 96, 148 + idx * 30);
    });

    return canvas.toBuffer('image/png');
}

async function renderQuoteChat({ name = 'Sensei', text, avatarBuffer = null, theme = 'dark', time = '' } = {}) {
    const clean = String(text || '').trim();
    if (!clean) throw makeError('Parameter text wajib diisi untuk Quote Chat maker.', 400);
    const isLight = String(theme || 'dark').toLowerCase() === 'light';
    const timeLabel = String(time || '').trim() || getCurrentWibTime();

    const W = 840;
    const tmpCanvas = createCanvas(10, 10);
    const tmpCtx = tmpCanvas.getContext('2d');
    tmpCtx.font = '24px sans-serif';
    const lines = wrapTextLines(tmpCtx, clean, W - 250, 8);
    const bubbleH = Math.max(128, 92 + lines.length * 32);
    const H = Math.max(240, bubbleH + 84);

    const canvas = createCanvas(W, H);
    const ctx = canvas.getContext('2d');

    ctx.fillStyle = isLight ? '#e5ddd5' : '#0b141a';
    ctx.fillRect(0, 0, W, H);

    await drawCircularAvatar(ctx, avatarBuffer, 76, 84, 36, name, '#38bdf8');

    roundRectPath(ctx, 130, 38, W - 170, bubbleH, 20);
    ctx.fillStyle = isLight ? '#ffffff' : '#202c33';
    ctx.fill();

    ctx.textAlign = 'left';
    ctx.fillStyle = isLight ? '#0284c7' : '#53bdeb';
    ctx.font = 'bold 20px sans-serif';
    ctx.fillText(String(name || 'Sensei').slice(0, 28), 158, 74);

    ctx.fillStyle = isLight ? '#0f172a' : '#e9edef';
    ctx.font = '24px sans-serif';
    lines.forEach((line, idx) => {
        ctx.fillText(line, 158, 114 + idx * 32);
    });

    ctx.fillStyle = isLight ? '#64748b' : '#8696a0';
    ctx.font = '13px sans-serif';
    ctx.textAlign = 'right';
    ctx.fillText(timeLabel, W - 58, H - 22);

    return canvas.toBuffer('image/png');
}

async function renderFakeTweet({ name = 'Sensei', handle = '', text, avatarBuffer = null, verified = false } = {}) {
    const clean = String(text || '').trim();
    if (!clean) throw makeError('Parameter text wajib diisi untuk Fake Tweet maker.', 400);
    const cleanName = String(name || 'Sensei').trim().slice(0, 26);
    const cleanHandle = String(handle || cleanName.toLowerCase().replace(/[^a-z0-9_]/g, '') || 'sensei')
        .replace(/^@/, '')
        .slice(0, 24);

    const W = 860;
    const H = 360;
    const canvas = createCanvas(W, H);
    const ctx = canvas.getContext('2d');

    ctx.fillStyle = '#0f1419';
    ctx.fillRect(0, 0, W, H);

    await drawCircularAvatar(ctx, avatarBuffer, 92, 84, 38, cleanName);

    ctx.textAlign = 'left';
    ctx.fillStyle = '#e7e9ea';
    ctx.font = 'bold 24px sans-serif';
    ctx.fillText(cleanName, 148, 78);

    if (verified) {
        const nameW = ctx.measureText(cleanName).width;
        const vx = 164 + nameW;
        const vy = 70;
        ctx.fillStyle = '#1d9bf0';
        ctx.beginPath();
        ctx.arc(vx, vy, 10, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 2.4;
        ctx.beginPath();
        ctx.moveTo(vx - 4, vy);
        ctx.lineTo(vx - 1, vy + 3);
        ctx.lineTo(vx + 5, vy - 4);
        ctx.stroke();
    }

    ctx.fillStyle = '#71767b';
    ctx.font = '18px sans-serif';
    ctx.fillText(`@${cleanHandle}`, 148, 106);

    ctx.fillStyle = '#e7e9ea';
    ctx.font = '26px sans-serif';
    const lines = wrapTextLines(ctx, clean, W - 110, 5);
    lines.forEach((line, idx) => {
        ctx.fillText(line, 55, 168 + idx * 34);
    });

    ctx.fillStyle = '#71767b';
    ctx.font = '15px sans-serif';
    ctx.fillText('PARODI • Shiroko Canvas API', 55, H - 30);

    return canvas.toBuffer('image/png');
}

async function renderFakeNotifWa({ name = 'Shiroko', message, time = 'Sekarang', avatarBuffer = null } = {}) {
    const clean = String(message || '').trim();
    if (!clean) throw makeError('Parameter message wajib diisi untuk Fake Notif WA.', 400);

    const width = 920;
    const height = 220;
    const canvas = createCanvas(width, height);
    const ctx = canvas.getContext('2d');

    ctx.fillStyle = '#0f172a';
    ctx.fillRect(0, 0, width, height);

    ctx.fillStyle = '#1e293b';
    roundRectPath(ctx, 24, 24, width - 48, height - 48, 28);
    ctx.fill();

    await drawCircularAvatar(ctx, avatarBuffer, 96, 110, 44, name, '#22c55e');

    ctx.textAlign = 'left';
    ctx.fillStyle = '#22c55e';
    ctx.font = 'bold 16px sans-serif';
    ctx.fillText('WhatsApp', 164, 66);

    ctx.fillStyle = '#94a3b8';
    ctx.textAlign = 'right';
    ctx.fillText(String(time || 'Sekarang').slice(0, 20), width - 56, 66);

    ctx.textAlign = 'left';
    ctx.fillStyle = '#f8fafc';
    ctx.font = 'bold 26px sans-serif';
    ctx.fillText(String(name || 'Shiroko').slice(0, 28), 164, 106);

    ctx.fillStyle = '#cbd5e1';
    ctx.font = '22px sans-serif';
    ctx.fillText(clean.slice(0, 56), 164, 148);

    return canvas.toBuffer('image/png');
}

async function renderMusicCard({
    title,
    artist = 'Unknown Artist',
    album = 'Shiroko Hi-Fi',
    elapsed = '01:28',
    duration = '03:45',
    coverBuffer = null
} = {}) {
    const cleanTitle = String(title || '').trim();
    if (!cleanTitle) throw makeError('Parameter title wajib diisi untuk Music Card.', 400);

    const width = 900;
    const height = 340;
    const canvas = createCanvas(width, height);
    const ctx = canvas.getContext('2d');

    const grad = ctx.createLinearGradient(0, 0, width, height);
    grad.addColorStop(0, '#0f172a');
    grad.addColorStop(0.55, '#1e293b');
    grad.addColorStop(1, '#0c4a6e');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, width, height);

    ctx.save();
    roundRectPath(ctx, 36, 36, 268, 268, 22);
    ctx.clip();
    let coverDrawn = false;
    if (Buffer.isBuffer(coverBuffer) && coverBuffer.length > 0) {
        try {
            const img = await loadImage(coverBuffer);
            const scale = Math.max(268 / img.width, 268 / img.height);
            ctx.drawImage(
                img,
                36 + (268 - img.width * scale) / 2,
                36 + (268 - img.height * scale) / 2,
                img.width * scale,
                img.height * scale
            );
            coverDrawn = true;
        } catch {}
    }
    if (!coverDrawn) {
        const coverGrad = ctx.createLinearGradient(36, 36, 304, 304);
        coverGrad.addColorStop(0, '#0284c7');
        coverGrad.addColorStop(1, '#4f46e5');
        ctx.fillStyle = coverGrad;
        ctx.fillRect(36, 36, 268, 268);

        // Geometric equalizer bars fallback (ASCII-safe, no emoji glyph dependency)
        const bars = [54, 108, 152, 86, 134, 68];
        ctx.fillStyle = 'rgba(255, 255, 255, 0.88)';
        bars.forEach((bh, idx) => {
            roundRectPath(ctx, 82 + idx * 30, 220 - bh, 18, bh, 6);
            ctx.fill();
        });
    }
    ctx.restore();

    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = '#38bdf8';
    ctx.font = 'bold 16px sans-serif';
    ctx.fillText('NOW PLAYING • SHIROKO HI-FI', 340, 74);

    ctx.fillStyle = '#f8fafc';
    ctx.font = 'bold 34px sans-serif';
    ctx.fillText(cleanTitle.slice(0, 26), 340, 126);

    ctx.fillStyle = '#cbd5e1';
    ctx.font = '24px sans-serif';
    ctx.fillText(String(artist || 'Unknown Artist').slice(0, 32), 340, 166);

    ctx.fillStyle = '#94a3b8';
    ctx.font = '18px sans-serif';
    ctx.fillText(String(album || 'Shiroko Hi-Fi').slice(0, 38), 340, 200);

    const barX = 340;
    const barY = 246;
    const barW = 510;
    ctx.fillStyle = 'rgba(255,255,255,0.18)';
    roundRectPath(ctx, barX, barY, barW, 10, 5);
    ctx.fill();

    ctx.fillStyle = '#38bdf8';
    roundRectPath(ctx, barX, barY, Math.round(barW * 0.42), 10, 5);
    ctx.fill();

    ctx.fillStyle = '#e2e8f0';
    ctx.font = '16px sans-serif';
    ctx.fillText(String(elapsed || '01:28'), barX, 282);
    ctx.textAlign = 'right';
    ctx.fillText(String(duration || '03:45'), barX + barW, 282);

    return canvas.toBuffer('image/png');
}

async function renderShipCard({ name1, name2, avatar1Buffer = null, avatar2Buffer = null, percent, verdict = '' } = {}) {
    const clean1 = String(name1 || '').trim();
    const clean2 = String(name2 || '').trim();
    if (!clean1 || !clean2) throw makeError('Parameter name1 dan name2 wajib diisi untuk Ship Card.', 400);

    let pct;
    if (percent !== undefined && percent !== '' && percent !== null && Number.isFinite(Number(percent))) {
        pct = Math.max(0, Math.min(100, Math.round(Number(percent))));
    } else {
        const seed = `${clean1.toLowerCase()}|${clean2.toLowerCase()}`
            .split('')
            .reduce((acc, ch) => acc + ch.charCodeAt(0), 0);
        pct = (seed % 91) + 10;
    }

    const width = 900;
    const height = 420;
    const canvas = createCanvas(width, height);
    const ctx = canvas.getContext('2d');

    const grad = ctx.createLinearGradient(0, 0, width, height);
    grad.addColorStop(0, '#3b0764');
    grad.addColorStop(0.5, '#831843');
    grad.addColorStop(1, '#1e1b4b');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, width, height);

    ctx.fillStyle = 'rgba(255,255,255,0.08)';
    roundRectPath(ctx, 28, 28, width - 56, height - 56, 28);
    ctx.fill();

    await drawCircularAvatar(ctx, avatar1Buffer, 185, 195, 86, clean1, '#f472b6');
    await drawCircularAvatar(ctx, avatar2Buffer, 715, 195, 86, clean2, '#38bdf8');

    ctx.textAlign = 'center';
    ctx.fillStyle = '#fbcfe8';
    ctx.font = 'bold 20px sans-serif';
    ctx.fillText('COMPATIBILITY METER', 450, 74);

    ctx.fillStyle = '#ffffff';
    ctx.font = 'bold 64px sans-serif';
    ctx.fillText(`${pct}%`, 450, 200);

    const status = String(verdict || '').trim() || (
        pct >= 85 ? 'Jodoh Banget!' :
            pct >= 60 ? 'Cocok & Serasi' :
                pct >= 35 ? 'Lumayan Nyambung' : 'Teman Aja Dulu'
    );
    ctx.fillStyle = '#f9a8d4';
    ctx.font = 'bold 22px sans-serif';
    ctx.fillText(status.slice(0, 28), 450, 245);

    ctx.fillStyle = '#ffffff';
    ctx.font = 'bold 22px sans-serif';
    ctx.fillText(clean1.slice(0, 18), 185, 326);
    ctx.fillText(clean2.slice(0, 18), 715, 326);

    return canvas.toBuffer('image/png');
}

async function renderCertificate({
    title = 'SERTIFIKAT PENGHARGAAN',
    recipient,
    reason = 'Atas dedikasi dan kontribusi luar biasa.',
    date = ''
} = {}) {
    const cleanRecipient = String(recipient || '').trim();
    if (!cleanRecipient) throw makeError('Parameter recipient wajib diisi untuk Certificate.', 400);

    const width = 1000;
    const height = 680;
    const canvas = createCanvas(width, height);
    const ctx = canvas.getContext('2d');

    ctx.fillStyle = '#fffdf7';
    ctx.fillRect(0, 0, width, height);

    ctx.strokeStyle = '#0284c7';
    ctx.lineWidth = 14;
    ctx.strokeRect(24, 24, width - 48, height - 48);

    ctx.strokeStyle = '#eab308';
    ctx.lineWidth = 4;
    ctx.strokeRect(42, 42, width - 84, height - 84);

    ctx.textAlign = 'center';
    ctx.fillStyle = '#0369a1';
    ctx.font = 'bold 20px sans-serif';
    ctx.fillText('ABYDOS ACADEMY • OFFICIAL CERTIFICATE', width / 2, 112);

    ctx.fillStyle = '#0f172a';
    ctx.font = 'bold 46px serif';
    ctx.fillText(String(title || 'SERTIFIKAT PENGHARGAAN').toUpperCase().slice(0, 32), width / 2, 178);

    ctx.fillStyle = '#475569';
    ctx.font = '22px sans-serif';
    ctx.fillText('Diberikan dengan hormat kepada:', width / 2, 245);

    ctx.fillStyle = '#0284c7';
    ctx.font = 'bold 54px serif';
    ctx.fillText(cleanRecipient.slice(0, 26), width / 2, 326);

    ctx.strokeStyle = '#cbd5e1';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(220, 352);
    ctx.lineTo(780, 352);
    ctx.stroke();

    ctx.fillStyle = '#334155';
    ctx.font = '24px sans-serif';
    const lines = wrapTextLines(ctx, reason, 720, 3);
    lines.forEach((line, idx) => {
        ctx.fillText(line, width / 2, 412 + idx * 34);
    });

    const dateLabel = String(date || '').trim() || new Date().toLocaleDateString('id-ID', {
        timeZone: 'Asia/Jakarta',
        dateStyle: 'long'
    });
    ctx.fillStyle = '#64748b';
    ctx.font = '18px sans-serif';
    ctx.fillText(`Diterbitkan: ${dateLabel}`, 240, 585);
    ctx.fillStyle = '#0f172a';
    ctx.font = 'bold 20px sans-serif';
    ctx.fillText('Sunaookami Shiroko', 760, 585);

    return canvas.toBuffer('image/png');
}

async function renderWelcomeCard({
    title = 'Grup Komunitas',
    subtitle = 'Selamat datang!',
    userName = 'Member Baru',
    memberCount = 1,
    avatarBuffer = null,
    mode = 'welcome'
} = {}) {
    const isGoodbye = String(mode || 'welcome').toLowerCase() === 'goodbye';
    const accentHex = isGoodbye ? '#fb7185' : '#38bdf8';
    const accentLight = isGoodbye ? '#fda4af' : '#7dd3fc';

    const W = 1200;
    const H = 600;
    const canvas = createCanvas(W, H);
    const ctx = canvas.getContext('2d');

    const grad = ctx.createLinearGradient(0, 0, W, H);
    grad.addColorStop(0, '#04101f');
    grad.addColorStop(0.55, '#0b223f');
    grad.addColorStop(1, '#083358');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, W, H);

    // Architectural blueprint grid
    ctx.strokeStyle = 'rgba(56, 189, 248, 0.1)';
    ctx.lineWidth = 1;
    for (let x = 0; x < W; x += 48) {
        ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, H); ctx.stroke();
    }
    for (let y = 0; y < H; y += 48) {
        ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W, y); ctx.stroke();
    }

    // Center frosted frame
    roundRectPath(ctx, 64, 52, W - 128, H - 104, 24);
    ctx.fillStyle = 'rgba(10, 22, 42, 0.84)';
    ctx.fill();
    ctx.strokeStyle = accentHex;
    ctx.lineWidth = 2;
    ctx.stroke();

    // Accent badge
    roundRectPath(ctx, W / 2 - 110, 82, 220, 36, 18);
    ctx.fillStyle = accentHex;
    ctx.fill();
    ctx.fillStyle = '#04101f';
    ctx.font = 'bold 16px sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(isGoodbye ? 'GOODBYE' : 'WELCOME', W / 2, 105);

    await drawCircularAvatar(ctx, avatarBuffer, W / 2, 220, 74, userName, accentHex);

    ctx.textAlign = 'center';
    ctx.fillStyle = accentLight;
    ctx.font = 'bold 38px sans-serif';
    ctx.fillText(String(userName || 'Member Baru').slice(0, 28), W / 2, 344);

    ctx.fillStyle = '#f8fafc';
    ctx.font = 'bold 24px sans-serif';
    ctx.fillText(String(title || 'Grup Komunitas').slice(0, 42), W / 2, 386);

    ctx.fillStyle = '#cbd5e1';
    ctx.font = '20px sans-serif';
    const subLines = wrapTextLines(ctx, subtitle, 820, 2);
    subLines.forEach((line, idx) => {
        ctx.fillText(line, W / 2, 424 + idx * 28);
    });

    ctx.fillStyle = '#94a3b8';
    ctx.font = 'bold 16px sans-serif';
    ctx.fillText(`Total Anggota: ${Number(memberCount) || 1}  •  Shiroko Gateway`, W / 2, 514);

    return canvas.toBuffer('image/png');
}

async function renderStickerMeme({ imageBuffer, top = '', bottom = '' } = {}) {
    if (!Buffer.isBuffer(imageBuffer) || !imageBuffer.length) {
        throw makeError('Gambar sumber wajib diisi untuk Sticker Meme.', 400);
    }
    const topClean = String(top || '').trim().toUpperCase();
    const bottomClean = String(bottom || '').trim().toUpperCase();
    if (!topClean && !bottomClean) {
        throw makeError('Minimal teks top atau bottom wajib diisi.', 400);
    }

    const img = await loadImage(imageBuffer);
    const maxSide = 768;
    const scale = Math.min(1, maxSide / Math.max(img.width, img.height));
    const width = Math.max(256, Math.round(img.width * scale));
    const height = Math.max(256, Math.round(img.height * scale));

    const canvas = createCanvas(width, height);
    const ctx = canvas.getContext('2d');
    ctx.drawImage(img, 0, 0, width, height);

    const fontSize = Math.max(24, Math.min(64, Math.round(height / 10)));
    ctx.font = `900 ${fontSize}px Impact, "Arial Black", sans-serif`;
    ctx.textAlign = 'center';
    ctx.fillStyle = '#ffffff';
    ctx.strokeStyle = '#000000';
    ctx.lineJoin = 'round';
    ctx.lineWidth = Math.max(4, Math.round(fontSize / 7));

    if (topClean) {
        ctx.textBaseline = 'top';
        const topLines = wrapTextLines(ctx, topClean, width - 36, 2);
        topLines.forEach((line, idx) => {
            const y = 14 + idx * (fontSize * 1.1);
            ctx.strokeText(line, width / 2, y);
            ctx.fillText(line, width / 2, y);
        });
    }

    if (bottomClean) {
        ctx.textBaseline = 'bottom';
        const botLines = wrapTextLines(ctx, bottomClean, width - 36, 2);
        botLines.reverse().forEach((line, idx) => {
            const y = height - 14 - idx * (fontSize * 1.1);
            ctx.strokeText(line, width / 2, y);
            ctx.fillText(line, width / 2, y);
        });
    }

    return canvas.toBuffer('image/png');
}

async function renderOverlayEffect({ imageBuffer, effect = 'wanted' } = {}) {
    if (!Buffer.isBuffer(imageBuffer) || !imageBuffer.length) {
        throw makeError('Gambar sumber wajib diisi.', 400);
    }
    const mode = String(effect || 'wanted').toLowerCase();
    if (!['wanted', 'wasted', 'triggered'].includes(mode)) {
        throw makeError(`Efek "${mode}" tidak didukung (gunakan: wanted, wasted, triggered).`, 400);
    }

    const img = await loadImage(imageBuffer);

    if (mode === 'wanted') {
        const width = 620;
        const height = 820;
        const canvas = createCanvas(width, height);
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#e7d3ad';
        ctx.fillRect(0, 0, width, height);
        ctx.strokeStyle = '#5b3a1a';
        ctx.lineWidth = 10;
        ctx.strokeRect(20, 20, width - 40, height - 40);

        ctx.fillStyle = '#3b220d';
        ctx.textAlign = 'center';
        ctx.font = 'bold 74px serif';
        ctx.fillText('WANTED', width / 2, 112);
        ctx.font = 'bold 26px serif';
        ctx.fillText('DEAD OR ALIVE', width / 2, 152);

        const boxX = 75;
        const boxY = 180;
        const boxW = 470;
        const boxH = 440;
        ctx.save();
        ctx.beginPath();
        ctx.rect(boxX, boxY, boxW, boxH);
        ctx.clip();
        const scale = Math.max(boxW / img.width, boxH / img.height);
        ctx.drawImage(
            img,
            boxX + (boxW - img.width * scale) / 2,
            boxY + (boxH - img.height * scale) / 2,
            img.width * scale,
            img.height * scale
        );
        ctx.fillStyle = 'rgba(112, 66, 20, 0.25)';
        ctx.fillRect(boxX, boxY, boxW, boxH);
        ctx.restore();
        ctx.strokeRect(boxX, boxY, boxW, boxH);

        ctx.fillStyle = '#3b220d';
        ctx.font = 'bold 34px serif';
        ctx.fillText('ABYDOS BOUNTY', width / 2, 685);
        ctx.font = 'bold 42px serif';
        ctx.fillText('$ 500,000,000', width / 2, 745);
        return canvas.toBuffer('image/png');
    }

    const size = 640;
    const canvas = createCanvas(size, size);
    const ctx = canvas.getContext('2d');
    const scale = Math.max(size / img.width, size / img.height);
    ctx.drawImage(
        img,
        (size - img.width * scale) / 2,
        (size - img.height * scale) / 2,
        img.width * scale,
        img.height * scale
    );

    if (mode === 'wasted') {
        ctx.fillStyle = 'rgba(15, 23, 42, 0.55)';
        ctx.fillRect(0, 0, size, size);
        ctx.fillStyle = 'rgba(0, 0, 0, 0.72)';
        ctx.fillRect(0, size / 2 - 68, size, 136);
        ctx.fillStyle = '#ef4444';
        ctx.font = 'bold 84px sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText('WASTED', size / 2, size / 2);
        return canvas.toBuffer('image/png');
    }

    ctx.fillStyle = 'rgba(220, 38, 38, 0.28)';
    ctx.fillRect(0, 0, size, size);
    ctx.fillStyle = '#dc2626';
    ctx.fillRect(0, size - 108, size, 108);
    ctx.fillStyle = '#ffffff';
    ctx.font = 'bold 64px sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('TRIGGERED', size / 2, size - 54);
    return canvas.toBuffer('image/png');
}

async function processImageFilter({ imageBuffer, effect = 'blur', width, height, sigma = 6 } = {}) {
    if (!detectImageKind(imageBuffer)) {
        throw makeError('Gambar sumber PNG, JPEG, atau WebP yang valid wajib diisi.', 400);
    }
    const mode = String(effect || 'blur').toLowerCase();

    if (mode === 'blur') {
        const val = Math.max(0.3, Math.min(40, Number(sigma) || 6));
        const buf = await sharp(imageBuffer).blur(val).png().toBuffer();
        const meta = await sharp(buf).metadata();
        return { buffer: buf, mime: 'image/png', width: meta.width || null, height: meta.height || null };
    }

    if (mode === 'grayscale') {
        const buf = await sharp(imageBuffer).grayscale().png().toBuffer();
        const meta = await sharp(buf).metadata();
        return { buffer: buf, mime: 'image/png', width: meta.width || null, height: meta.height || null };
    }

    if (mode === 'invert') {
        const buf = await sharp(imageBuffer).negate({ alpha: false }).png().toBuffer();
        const meta = await sharp(buf).metadata();
        return { buffer: buf, mime: 'image/png', width: meta.width || null, height: meta.height || null };
    }

    if (mode === 'sepia') {
        const buf = await sharp(imageBuffer)
            .recomb([
                [0.393, 0.769, 0.189],
                [0.349, 0.686, 0.168],
                [0.272, 0.534, 0.131]
            ])
            .png()
            .toBuffer();
        const meta = await sharp(buf).metadata();
        return { buffer: buf, mime: 'image/png', width: meta.width || null, height: meta.height || null };
    }

    if (mode === 'pixelate') {
        const srcMeta = await sharp(imageBuffer).metadata();
        const targetW = Math.max(64, Math.min(1024, srcMeta.width || 512));
        const targetH = Math.max(64, Math.min(1024, srcMeta.height || 512));
        const tiny = await sharp(imageBuffer).resize(36, null, { fit: 'inside' }).png().toBuffer();
        const buf = await sharp(tiny)
            .resize(targetW, targetH, { fit: 'fill', kernel: sharp.kernel.nearest })
            .png()
            .toBuffer();
        const meta = await sharp(buf).metadata();
        return { buffer: buf, mime: 'image/png', width: meta.width || targetW, height: meta.height || targetH };
    }

    if (mode === 'circle') {
        const srcMeta = await sharp(imageBuffer).metadata();
        const size = Math.max(64, Math.min(512, Math.min(srcMeta.width || 512, srcMeta.height || 512)));
        const mask = Buffer.from(
            `<svg width="${size}" height="${size}"><circle cx="${size / 2}" cy="${size / 2}" r="${size / 2}" fill="#ffffff"/></svg>`
        );
        const buf = await sharp(imageBuffer)
            .resize(size, size, { fit: 'cover' })
            .ensureAlpha()
            .composite([{ input: mask, blend: 'dest-in' }])
            .png()
            .toBuffer();
        return { buffer: buf, mime: 'image/png', width: size, height: size };
    }

    if (mode === 'resize') {
        const w = width ? Math.max(32, Math.min(2048, Number(width))) : null;
        const h = height ? Math.max(32, Math.min(2048, Number(height))) : null;
        if (!w && !h) throw makeError('Parameter width atau height wajib diisi untuk efek resize.', 400);
        const buf = await sharp(imageBuffer).resize(w, h, { fit: 'inside' }).png().toBuffer();
        const meta = await sharp(buf).metadata();
        return { buffer: buf, mime: 'image/png', width: meta.width || w, height: meta.height || h };
    }

    if (mode === 'sticker') {
        const buf = await sharp(imageBuffer)
            .resize(512, 512, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
            .webp({ quality: 90 })
            .toBuffer();
        return { buffer: buf, mime: 'image/webp', width: 512, height: 512 };
    }

    throw makeError(
        `Efek "${mode}" tidak dikenal (gunakan: blur, grayscale, invert, sepia, pixelate, circle, resize, sticker).`,
        400
    );
}

async function removeBackground({ imageBuffer } = {}) {
    const kind = detectImageKind(imageBuffer);
    if (!kind) {
        throw makeError('Gambar sumber PNG, JPEG, atau WebP yang valid wajib diisi.', 400);
    }
    if (imageBuffer.length > MAX_IMAGE_BYTES) {
        throw makeError('Ukuran gambar melebihi batas maksimal 16 MB.', 400);
    }

    const mime = kind === 'jpeg' ? 'image/jpeg' : kind === 'png' ? 'image/png' : 'image/webp';
    const ext = kind === 'jpeg' ? 'jpg' : kind;

    const form = new FormData();
    form.append('image', new Blob([imageBuffer], { type: mime }), `image.${ext}`);
    form.append('format', 'png');
    form.append('model', 'v1');

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 60000);
    try {
        const res = await getMakerFetcher()(PIXELCUT_MATTE_URL, {
            method: 'POST',
            headers: {
                'User-Agent':
                    'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/139.0.0.0 Mobile Safari/537.36',
                Accept: 'application/json, text/plain, */*',
                'x-locale': 'en',
                'x-client-version': 'web:pixa.com:4a5b0af2',
                origin: 'https://www.pixa.com',
                referer: 'https://www.pixa.com/'
            },
            body: form,
            signal: controller.signal
        });

        const outBuf = Buffer.from(await res.arrayBuffer());
        if (!res.ok) {
            let detail = '';
            try { detail = JSON.parse(outBuf.toString('utf8'))?.error || ''; } catch {}
            throw new Error(`RemoveBG upstream HTTP ${res.status}${detail ? `: ${detail}` : ''}`);
        }

        const meta = await sharp(outBuf).metadata();
        if (meta.format !== 'png' || !meta.hasAlpha) {
            throw new Error('RemoveBG upstream tidak mengembalikan PNG transparan yang valid.');
        }

        return {
            buffer: outBuf,
            mime: 'image/png',
            width: meta.width || null,
            height: meta.height || null
        };
    } finally {
        clearTimeout(timer);
    }
}

module.exports = {
    MAX_IMAGE_BYTES,
    setMakerFetcherForTest,
    detectImageKind,
    resolveImageBuffer,
    formatOutputBuffer,
    renderBrat,
    renderBlueArchiveLogo,
    renderCarbonCode,
    renderIqcCard,
    renderQuoteChat,
    renderFakeTweet,
    renderFakeNotifWa,
    renderMusicCard,
    renderShipCard,
    renderCertificate,
    renderWelcomeCard,
    renderStickerMeme,
    renderOverlayEffect,
    processImageFilter,
    removeBackground
};
