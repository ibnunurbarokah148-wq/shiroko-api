const QRCode = require('qrcode');

let customBotWebhookFetcher = null;

function setBotWebhookFetcherForTest(fn) {
    customBotWebhookFetcher = typeof fn === 'function' ? fn : null;
}

function calcCrc16(str) {
    let crc = 0xffff;
    for (let c = 0; c < str.length; c++) {
        const code = str.charCodeAt(c);
        crc ^= code << 8;
        for (let i = 0; i < 8; i++) {
            crc = crc & 0x8000 ? (crc << 1) ^ 0x1021 : crc << 1;
        }
    }
    return (crc & 0xffff).toString(16).toUpperCase().padStart(4, '0');
}

function makeDynamicQris(staticQris, amount) {
    const clean = String(staticQris || '').trim();
    if (!clean) return '';

    let qrisWithoutCrc = clean.slice(0, -4);
    if (qrisWithoutCrc.endsWith('6304')) {
        qrisWithoutCrc = qrisWithoutCrc.slice(0, -4);
    } else {
        const idx = qrisWithoutCrc.lastIndexOf('6304');
        if (idx !== -1) qrisWithoutCrc = qrisWithoutCrc.slice(0, idx);
    }

    const tags = {};
    let i = 0;
    while (i < qrisWithoutCrc.length) {
        const tag = qrisWithoutCrc.slice(i, i + 2);
        const len = parseInt(qrisWithoutCrc.slice(i + 2, i + 4), 10);
        if (!tag || Number.isNaN(len) || len < 0) break;
        tags[tag] = qrisWithoutCrc.slice(i + 4, i + 4 + len);
        i += 4 + len;
    }

    tags['01'] = '12';
    tags['54'] = Math.max(1, Math.round(Number(amount || 0))).toFixed(0);

    let reconstructed = '';
    for (const key of Object.keys(tags).sort()) {
        const val = String(tags[key] || '');
        const len = val.length.toString().padStart(2, '0');
        reconstructed += key + len + val;
    }

    reconstructed += '6304';
    return reconstructed + calcCrc16(reconstructed);
}

function parseQrisDetails(qrisString) {
    const str = String(qrisString || '').trim();
    if (!str) return { merchantName: 'Shiroko Merchant', merchantCity: 'Indonesia', postalCode: '' };
    let pos = 0;
    const tags = {};
    while (pos < str.length - 4) {
        const id = str.slice(pos, pos + 2);
        const len = parseInt(str.slice(pos + 2, pos + 4), 10);
        if (Number.isNaN(len) || len <= 0) break;
        tags[id] = str.slice(pos + 4, pos + 4 + len);
        pos += 4 + len;
    }
    return {
        merchantName: tags['59'] || 'Shiroko Merchant',
        merchantCity: tags['60'] || 'Indonesia',
        postalCode: tags['61'] || ''
    };
}

async function generateQrisDataUrl(qrisString) {
    if (!qrisString) throw new Error('QRIS string kosong.');
    return QRCode.toDataURL(qrisString, {
        width: 320,
        margin: 2,
        errorCorrectionLevel: 'M',
        color: { dark: '#0f172a', light: '#ffffff' }
    });
}

async function notifyBotTopupSubmitted({ invoice, proofBuffer, proofMime, note }, config) {
    if (!config?.botWebhookUrl || !config?.botWebhookSecret) {
        return { ok: false, waConnected: false, error: 'bot_webhook_not_configured' };
    }

    const endpoint = `${config.botWebhookUrl.replace(/\/+$/, '')}/api/shiroko-topup-notify`;
    const body = {
        invoiceId: invoice.id,
        userName: invoice.user_name,
        userEmail: invoice.user_email,
        baseAmountIdr: invoice.base_amount_idr,
        uniqueCode: invoice.unique_code || 0,
        totalAmountIdr: invoice.total_amount_idr,
        note: String(note || '').trim(),
        proofBase64: proofBuffer ? proofBuffer.toString('base64') : '',
        proofMime: proofMime || ''
    };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20_000);
    try {
        const doFetch = customBotWebhookFetcher || fetch;
        const res = await doFetch(endpoint, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'x-api-key': config.botWebhookSecret
            },
            body: JSON.stringify(body),
            signal: controller.signal
        });
        let data = {};
        try {
            data = await res.json();
        } catch {}
        return {
            ok: res.ok && data.status === 'ok',
            waConnected: Boolean(data.waConnected),
            error: res.ok ? null : (data.message || `HTTP ${res.status}`)
        };
    } catch (err) {
        return { ok: false, waConnected: false, error: err.message };
    } finally {
        clearTimeout(timer);
    }
}

module.exports = {
    setBotWebhookFetcherForTest,
    calcCrc16,
    makeDynamicQris,
    parseQrisDetails,
    generateQrisDataUrl,
    notifyBotTopupSubmitted
};
