const crypto = require('crypto');

const STATUS_COOLDOWN_MS = 20_000;
const REQUEST_TIMEOUT_MS = 15_000;
const RELAY_TIMEOUT_MS = 4_000;

let customFetcher = null;
const statusCooldownMap = new Map();

/**
 * Inject custom fetch implementation for unit tests.
 */
function setBuatQrisFetcherForTest(fn) {
    customFetcher = typeof fn === 'function' ? fn : null;
}

/**
 * Clear per-transaction api_check_status cooldown cache (for tests).
 */
function resetStatusCooldownForTest() {
    statusCooldownMap.clear();
}

function getFetcher() {
    return customFetcher || fetch;
}

function verifyWebhookSignature(rawBody, signatureHeader, signingSecret) {
    const secret = String(signingSecret || '').trim();
    const sig = String(signatureHeader || '').trim();
    if (!secret || !sig || !rawBody) return false;

    const payloadBuf = Buffer.isBuffer(rawBody)
        ? rawBody
        : Buffer.from(String(rawBody), 'utf8');
    if (!payloadBuf.length) return false;

    const expected = `sha256=${crypto.createHmac('sha256', secret).update(payloadBuf).digest('hex')}`;
    const expectedBuf = Buffer.from(expected, 'utf8');
    const sigBuf = Buffer.from(sig, 'utf8');
    if (expectedBuf.length !== sigBuf.length) return false;
    return crypto.timingSafeEqual(expectedBuf, sigBuf);
}

async function postForm(action, params, config, timeoutMs = REQUEST_TIMEOUT_MS) {
    const bq = config?.buatqris || {};
    const baseUrl = String(bq.baseUrl || 'https://api.buatqris.site').replace(/\/+$/, '');
    const accountId = String(bq.accountId || '').trim();
    const secretToken = String(bq.secretToken || '').trim();
    if (!accountId || !secretToken) {
        throw new Error('BuatQris account_id atau secret_token belum dikonfigurasi.');
    }

    const form = new URLSearchParams();
    form.set('action', action);
    form.set('account_id', accountId);
    form.set('secret_token', secretToken);
    for (const [k, v] of Object.entries(params || {})) {
        if (v !== undefined && v !== null && v !== '') {
            form.set(k, String(v));
        }
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const res = await getFetcher()(baseUrl, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/x-www-form-urlencoded',
                Accept: 'application/json'
            },
            body: form.toString(),
            signal: controller.signal
        });
        const text = await res.text();
        let json = {};
        try {
            json = text ? JSON.parse(text) : {};
        } catch {
            json = {};
        }
        return { res, json, rawText: text };
    } finally {
        clearTimeout(timer);
    }
}

async function createQris(options = {}, config) {
    const bq = config?.buatqris || {};
    const amount = Math.round(Number(options.amount || 0));
    if (!Number.isFinite(amount) || amount < 1000) {
        throw new Error('Nominal QRIS BuatQris minimal Rp 1.000.');
    }

    const feeByRaw = String(options.feeBy || bq.feeBy || 'buyer').trim().toLowerCase();
    const feeBy = ['user', 'buyer'].includes(feeByRaw) ? feeByRaw : 'buyer';
    const isTest = options.test !== undefined ? Boolean(options.test) : Boolean(bq.testMode);

    const params = {
        amount: String(amount),
        description: String(options.description || 'Top-Up Saldo Shiroko API').trim().slice(0, 100),
        fee_by: feeBy
    };

    const method = String(options.method ?? bq.method ?? '').trim();
    if (method) params.qris_method = method;

    const qrisName = String(options.qrisName ?? bq.qrisName ?? '').trim();
    if (qrisName) params.qris_name = qrisName;

    const callbackUrl = String(options.callbackUrl ?? bq.callbackUrl ?? '').trim();
    if (callbackUrl) params.callback_url = callbackUrl;

    if (isTest) params.test = '1';
    if (options.appName) params.app_name = String(options.appName).slice(0, 64);
    if (options.appVersion) params.app_version = String(options.appVersion).slice(0, 32);
    if (options.appUrl) params.app_url = String(options.appUrl).slice(0, 200);

    const { res, json } = await postForm('api_create_qris', params, config);
    if (!res.ok || !json?.success || !json?.data?.transaction_id) {
        throw new Error(json?.message || `BuatQris api_create_qris gagal (HTTP ${res.status}).`);
    }

    const d = json.data;
    const parsedExp = d.expired_at ? Date.parse(d.expired_at) : NaN;
    const fallbackExp = Date.now() + (Number(config?.topupTtlMinutes || 30) * 60_000);

    return {
        transactionId: String(d.transaction_id),
        amount: Math.round(Number(d.amount ?? amount)),
        totalAmount: Math.round(Number(d.total_amount ?? d.amount ?? amount)),
        uniqueCode: Math.max(0, Math.round(Number(d.amount_uniq || 0))),
        adminFee: Math.max(0, Math.round(Number(d.admin_fee || 0))),
        adminFeePct: Number(d.admin_fee_pct || 0),
        creditAmount: Math.max(0, Math.round(Number(d.credit_amount ?? d.amount ?? amount))),
        feeBy: String(d.fee_by || feeBy),
        qrisMethod: String(d.qris_method || ''),
        umkmName: String(d.umkm_name || 'Shiroko Merchant'),
        qrUrl: String(d.qr_url || ''),
        qrisImage: String(d.qris_image || ''),
        paymentUrl: String(d.payment_url || ''),
        expiredAt: Number.isFinite(parsedExp) ? new Date(parsedExp).toISOString() : new Date(fallbackExp).toISOString(),
        status: String(d.status || 'pending').toLowerCase(),
        isTest
    };
}

async function checkStatus(transactionId, config) {
    const txId = String(transactionId || '').trim();
    if (!txId) {
        return { ok: false, message: 'transaction_id kosong.' };
    }

    const now = Date.now();
    const blockedUntil = statusCooldownMap.get(txId) || 0;
    if (blockedUntil > now) {
        const retryAfterSec = Math.max(1, Math.ceil((blockedUntil - now) / 1000));
        return {
            ok: false,
            rateLimited: true,
            retryAfterSec,
            message: `Tunggu ${retryAfterSec} detik sebelum mengecek status lagi.`
        };
    }

    // Reserve 20s cooldown immediately to protect BuatQris 1 req / 20s per (account + tx) limit.
    statusCooldownMap.set(txId, now + STATUS_COOLDOWN_MS);

    try {
        const { res, json } = await postForm('api_check_status', { transaction_id: txId }, config);
        if (res.status === 429 || json?.error === 'rate_limited') {
            const retrySec = Math.max(1, Math.ceil(Number(json?.retry_after || res.headers?.get?.('retry-after') || 20)));
            statusCooldownMap.set(txId, Date.now() + retrySec * 1000);
            return {
                ok: false,
                rateLimited: true,
                retryAfterSec: retrySec,
                message: json?.message || `Rate limited. Coba lagi dalam ${retrySec} detik.`
            };
        }
        if (!res.ok || !json?.success || !json?.data) {
            return {
                ok: false,
                rateLimited: false,
                message: json?.message || `Gagal memeriksa status transaksi (HTTP ${res.status}).`
            };
        }

        const d = json.data;
        return {
            ok: true,
            data: {
                transactionId: String(d.transaction_id || txId),
                status: String(d.status || 'pending').toLowerCase(),
                amount: Math.round(Number(d.amount || 0)),
                totalAmount: Math.round(Number(d.total_amount || 0)),
                adminFee: Math.max(0, Math.round(Number(d.admin_fee || 0))),
                creditAmount: Math.max(0, Math.round(Number(d.credit_amount || 0))),
                qrisMethod: String(d.qris_method || ''),
                updatedAt: String(d.updated_at || '')
            }
        };
    } catch (err) {
        return {
            ok: false,
            rateLimited: false,
            message: err.message
        };
    }
}

async function relayWebhookToBot(rawBody, headers = {}, config) {
    const botUrl = String(config?.botWebhookUrl || '').trim().replace(/\/+$/, '');
    const botSecret = String(config?.botWebhookSecret || '').trim();
    if (!botUrl || !botSecret) {
        return { ok: false, skipped: true, reason: 'bot_not_configured' };
    }

    const endpoint = `${botUrl}/api/payment/buatqris-webhook`;
    const bodyText = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody || '');

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), RELAY_TIMEOUT_MS);
    try {
        const res = await getFetcher()(endpoint, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'x-api-key': botSecret,
                'x-buatqris-event': String(headers['x-buatqris-event'] || ''),
                'x-buatqris-delivery': String(headers['x-buatqris-delivery'] || '')
            },
            body: bodyText,
            signal: controller.signal
        });
        let data = {};
        try {
            data = await res.json();
        } catch {}
        return { ok: res.ok, status: res.status, data };
    } catch (err) {
        return { ok: false, status: 0, error: err.message };
    } finally {
        clearTimeout(timer);
    }
}

module.exports = {
    STATUS_COOLDOWN_MS,
    setBuatQrisFetcherForTest,
    resetStatusCooldownForTest,
    verifyWebhookSignature,
    createQris,
    checkStatus,
    relayWebhookToBot
};
