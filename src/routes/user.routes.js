const express = require('express');
const multer = require('multer');
const sharp = require('sharp');
const { getConfig } = require('../config/env');
const { requireSession } = require('../middlewares/auth.middleware');
const { rateLimitByUser } = require('../middlewares/rate-limit.middleware');
const {
    createApiKey,
    listUserApiKeys,
    updateUserApiKey,
    deleteUserApiKey,
    getUserById,
    getUserUsageSummary,
    pickUniqueTopupCode,
    createTopupInvoice,
    getTopupInvoiceById,
    listUserTopupInvoices,
    submitTopupInvoiceProof,
    updateTopupBotNotified,
    approveTopupInvoice,
    markTopupInvoiceStatus
} = require('../db/database');
const { serializePublicUser } = require('../services/auth.service');
const { getFreeQuotaStatus, getFreeToolsQuotaStatus } = require('../services/free-quota.service');
const {
    makeDynamicQris,
    parseQrisDetails,
    generateQrisDataUrl,
    notifyBotTopupSubmitted
} = require('../services/qris.service');
const buatqrisService = require('../services/buatqris.service');

const router = express.Router();
const proofUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 5 * 1024 * 1024 }
});
const ALLOWED_PROOF_MIMES = new Set(['image/png', 'image/jpeg', 'image/jpg', 'image/webp', 'image/gif']);

const MAX_KEYS_PER_USER = 10;
const MAX_PENDING_INVOICES_PER_USER = 5;
const topupCreateRateLimit = rateLimitByUser({ maxRequests: 10, windowMs: 15 * 60_000, keyPrefix: 'topup_create' });
const topupProofRateLimit = rateLimitByUser({ maxRequests: 5, windowMs: 10 * 60_000, keyPrefix: 'topup_proof' });

router.use(requireSession);

router.get('/profile', (req, res) => {
    const summary = getUserUsageSummary(req.user.id, 10);
    const keys = listUserApiKeys(req.user.id);
    return res.json({
        user: serializePublicUser(req.user),
        key_count: keys.length,
        free_quota: getFreeQuotaStatus(req.user),
        free_tools_quota: getFreeToolsQuotaStatus(req.user),
        totals: summary.totals,
        overview: summary.overview
    });
});

router.get('/keys', (req, res) => {
    return res.json({
        keys: listUserApiKeys(req.user.id),
        user_balance_idr: req.user.balance_idr,
        user_unlimited: req.user.unlimited
    });
});

router.post('/keys', (req, res) => {
    if (req.user.role !== 'admin') {
        const existingKeys = listUserApiKeys(req.user.id);
        if (existingKeys.length >= MAX_KEYS_PER_USER) {
            return res.status(400).json({
                error: {
                    message: `Maksimal ${MAX_KEYS_PER_USER} API key per akun. Hapus API key lama terlebih dahulu.`,
                    type: 'invalid_request_error',
                    code: 'max_keys_reached'
                }
            });
        }
    }

    const name = String(req.body?.name || 'My API Key').trim();
    if (!name || name.length > 80) {
        return res.status(400).json({
            error: { message: 'Nama API key harus 1–80 karakter.', type: 'invalid_request_error', code: 'invalid_name' }
        });
    }

    let creditLimitIdr = null;
    if (req.body?.credit_limit_idr !== undefined && req.body?.credit_limit_idr !== null && req.body?.credit_limit_idr !== '') {
        const parsed = Number(req.body.credit_limit_idr);
        if (!Number.isFinite(parsed) || parsed < 0) {
            return res.status(400).json({
                error: { message: 'credit_limit_idr harus berupa angka >= 0.', type: 'invalid_request_error', code: 'invalid_credit_limit' }
            });
        }
        creditLimitIdr = parsed;
    }

    const maxAllowedRpm = req.user.role === 'admin' ? 2000 : 120;
    let rpm = 120;
    if (req.body?.rate_limit_rpm !== undefined) {
        const parsedRpm = Number(req.body.rate_limit_rpm);
        if (!Number.isFinite(parsedRpm) || parsedRpm < 1) {
            return res.status(400).json({
                error: { message: 'rate_limit_rpm harus >= 1.', type: 'invalid_request_error', code: 'invalid_rpm' }
            });
        }
        rpm = Math.min(maxAllowedRpm, Math.floor(parsedRpm));
    }

    const created = createApiKey({
        name,
        userId: req.user.id,
        balanceIdr: 0,
        creditLimitIdr,
        unlimited: false,
        rateLimitRpm: rpm
    });

    return res.status(201).json(created);
});

router.patch('/keys/:id', (req, res) => {
    const body = req.body || {};
    const updates = {};

    if (body.name !== undefined) {
        const name = String(body.name || '').trim();
        if (!name || name.length > 80) {
            return res.status(400).json({
                error: { message: 'Nama API key harus 1–80 karakter.', type: 'invalid_request_error', code: 'invalid_name' }
            });
        }
        updates.name = name;
    }

    if (body.active !== undefined) {
        updates.active = Boolean(body.active);
    }

    if (body.credit_limit_idr !== undefined) {
        if (body.credit_limit_idr === null || body.credit_limit_idr === '') {
            updates.credit_limit_idr = null;
        } else {
            const parsed = Number(body.credit_limit_idr);
            if (!Number.isFinite(parsed) || parsed < 0) {
                return res.status(400).json({
                    error: { message: 'credit_limit_idr harus berupa angka >= 0.', type: 'invalid_request_error', code: 'invalid_credit_limit' }
                });
            }
            updates.credit_limit_idr = parsed;
        }
    }

    const updated = updateUserApiKey(req.user.id, req.params.id, updates);
    if (!updated) {
        return res.status(404).json({
            error: { message: 'API key tidak ditemukan.', type: 'not_found_error', code: 'key_not_found' }
        });
    }
    return res.json(updated);
});

router.delete('/keys/:id', (req, res) => {
    const removed = deleteUserApiKey(req.user.id, req.params.id);
    if (!removed) {
        return res.status(404).json({
            error: { message: 'API key tidak ditemukan.', type: 'not_found_error', code: 'key_not_found' }
        });
    }
    return res.json({ deleted: true, id: req.params.id });
});

router.get('/usage', (req, res) => {
    const summary = getUserUsageSummary(req.user.id, req.query.limit || 50, req.query.key_id || null);
    const sanitizedRecent = (summary.recent || []).map(row => {
        const copy = { ...row };
        copy.route = copy.fallback_used ? 'failover' : 'primary';
        delete copy.provider;
        delete copy.upstream_model;
        return copy;
    });
    return res.json({
        user: serializePublicUser(req.user),
        free_quota: getFreeQuotaStatus(req.user),
        free_tools_quota: getFreeToolsQuotaStatus(req.user),
        totals: summary.totals,
        overview: summary.overview,
        recent: sanitizedRecent
    });
});

/* ==================== PAYG QRIS TOP-UP ==================== */

router.get('/topup/config', (_req, res) => {
    const config = getConfig();
    const buatqrisEnabled = Boolean(config.buatqris?.enabled);
    const details = config.staticQris ? parseQrisDetails(config.staticQris) : {};
    return res.json({
        provider: buatqrisEnabled ? 'buatqris' : 'static_qris',
        qrisEnabled: Boolean(buatqrisEnabled || config.staticQris),
        autoVerifyEnabled: buatqrisEnabled,
        testMode: Boolean(buatqrisEnabled && config.buatqris?.testMode),
        feeBy: config.buatqris?.feeBy || 'buyer',
        merchantName: details.merchantName || 'Shiroko Merchant',
        merchantCity: details.merchantCity || 'Indonesia',
        minAmountIdr: config.topupMinIdr,
        maxAmountIdr: config.topupMaxIdr,
        ttlMinutes: config.topupTtlMinutes,
        uniqueCodeEnabled: Boolean(config.qrisUniqueCode),
        botBridgeEnabled: Boolean(config.botWebhookUrl && config.botWebhookSecret),
        presets: [10000, 25000, 50000, 100000, 250000]
    });
});

router.get('/topup/invoices', (req, res) => {
    return res.json({
        invoices: listUserTopupInvoices(req.user.id, req.query.limit || 25),
        balance_idr: req.user.balance_idr,
        unlimited: req.user.unlimited
    });
});

router.post('/topup/invoices', topupCreateRateLimit, async (req, res, next) => {
    try {
        const config = getConfig();
        const buatqrisEnabled = Boolean(config.buatqris?.enabled);
        if (!buatqrisEnabled && !config.staticQris) {
            return res.status(503).json({
                error: {
                    message: 'Pembayaran QRIS (BuatQris / STATIC_QRIS) belum dikonfigurasi oleh admin server.',
                    type: 'server_error',
                    code: 'qris_not_configured'
                }
            });
        }

        const existingInvoices = listUserTopupInvoices(req.user.id, 30);
        const activePendingCount = existingInvoices.filter(inv => inv.status === 'pending').length;
        if (activePendingCount >= MAX_PENDING_INVOICES_PER_USER) {
            return res.status(429).json({
                error: {
                    message: `Maksimal ${MAX_PENDING_INVOICES_PER_USER} invoice pending bersamaan. Selesaikan atau tunggu invoice sebelumnya kedaluwarsa.`,
                    type: 'rate_limit_error',
                    code: 'too_many_pending_invoices'
                }
            });
        }

        const rawAmount = Number(req.body?.amount_idr);
        const amount = Math.round(rawAmount);
        if (!Number.isFinite(rawAmount) || amount < config.topupMinIdr || amount > config.topupMaxIdr) {
            return res.status(400).json({
                error: {
                    message: `Nominal top-up harus antara Rp ${config.topupMinIdr.toLocaleString('id-ID')} hingga Rp ${config.topupMaxIdr.toLocaleString('id-ID')}.`,
                    type: 'invalid_request_error',
                    code: 'invalid_topup_amount'
                }
            });
        }

        if (buatqrisEnabled) {
            let bq;
            try {
                bq = await buatqrisService.createQris(
                    {
                        amount,
                        description: `Top-Up Saldo Shiroko API (${req.user.email || req.user.id})`,
                        feeBy: config.buatqris.feeBy,
                        method: config.buatqris.method,
                        qrisName: config.buatqris.qrisName,
                        callbackUrl: config.buatqris.callbackUrl,
                        test: config.buatqris.testMode,
                        appName: 'shiroko-api',
                        appUrl: config.publicBaseUrl
                    },
                    config
                );
            } catch (err) {
                return res.status(502).json({
                    error: {
                        message: `Gagal membuat QRIS BuatQris: ${err.message}`,
                        type: 'upstream_error',
                        code: 'buatqris_create_failed'
                    }
                });
            }

            const invoice = createTopupInvoice({
                userId: req.user.id,
                userEmail: req.user.email,
                userName: req.user.name,
                baseAmountIdr: amount,
                uniqueCode: bq.uniqueCode,
                totalAmountIdr: bq.totalAmount,
                qrisString: '',
                expiresAt: bq.expiredAt,
                provider: 'buatqris',
                externalTxId: bq.transactionId,
                qrUrl: bq.qrUrl,
                qrisImage: bq.qrisImage,
                paymentUrl: bq.paymentUrl,
                adminFeeIdr: bq.adminFee,
                creditAmountIdr: bq.creditAmount,
                feeBy: bq.feeBy,
                qrisMethod: bq.qrisMethod,
                isTest: bq.isTest
            });

            return res.status(201).json({
                invoice,
                qr_data_url: bq.qrisImage || bq.qrUrl,
                qr_url: bq.qrUrl,
                payment_url: bq.paymentUrl,
                merchant_name: bq.umkmName || 'Shiroko Merchant',
                merchant_city: 'Indonesia'
            });
        }

        const uniqueCode = config.qrisUniqueCode ? pickUniqueTopupCode(amount) : 0;
        const totalAmount = amount + uniqueCode;
        const dynamicQris = makeDynamicQris(config.staticQris, totalAmount);
        if (!dynamicQris) {
            return res.status(500).json({
                error: {
                    message: 'Gagal membentuk payload QRIS dinamis.',
                    type: 'server_error',
                    code: 'qris_generation_failed'
                }
            });
        }

        const qrDataUrl = await generateQrisDataUrl(dynamicQris);
        const details = parseQrisDetails(dynamicQris);
        const expiresAt = new Date(Date.now() + config.topupTtlMinutes * 60 * 1000).toISOString();

        const invoice = createTopupInvoice({
            userId: req.user.id,
            userEmail: req.user.email,
            userName: req.user.name,
            baseAmountIdr: amount,
            uniqueCode,
            totalAmountIdr: totalAmount,
            qrisString: dynamicQris,
            expiresAt
        });

        return res.status(201).json({
            invoice,
            qr_data_url: qrDataUrl,
            merchant_name: details.merchantName || 'Shiroko Merchant',
            merchant_city: details.merchantCity || 'Indonesia'
        });
    } catch (err) {
        return next(err);
    }
});

router.get('/topup/invoices/:id', async (req, res, next) => {
    try {
        let inv = getTopupInvoiceById(req.params.id, { includeQrisImage: true });
        if (!inv || inv.user_id !== req.user.id) {
            return res.status(404).json({
                error: { message: 'Invoice top-up tidak ditemukan.', type: 'not_found_error', code: 'invoice_not_found' }
            });
        }

        const config = getConfig();
        let syncRateLimited = false;
        let retryAfterSec = 0;

        if (inv.provider === 'buatqris') {
            if (req.query.sync === '1' && inv.status === 'pending' && inv.external_tx_id && config.buatqris?.enabled) {
                const syncRes = await buatqrisService.checkStatus(inv.external_tx_id, config);
                if (syncRes.rateLimited) {
                    syncRateLimited = true;
                    retryAfterSec = syncRes.retryAfterSec || 20;
                } else if (syncRes.ok && syncRes.data) {
                    const remoteStatus = syncRes.data.status;
                    if (remoteStatus === 'success') {
                        const remoteTotal = Math.round(Number(syncRes.data.totalAmount || 0));
                        if (!remoteTotal || remoteTotal === Math.round(Number(inv.total_amount_idr))) {
                            approveTopupInvoice(inv.id, {
                                approvedBy: inv.is_test ? 'buatqris_sandbox' : 'buatqris_sync',
                                creditBalance: !inv.is_test || Boolean(config.buatqris.sandboxCreditBalance)
                            });
                        }
                    } else if (remoteStatus === 'expired' || remoteStatus === 'failed') {
                        markTopupInvoiceStatus(inv.id, {
                            status: remoteStatus,
                            reason: `Status BuatQris: ${remoteStatus}`
                        });
                    }
                    inv = getTopupInvoiceById(inv.id, { includeQrisImage: true });
                }
            }

            const freshUser = getUserById(req.user.id);
            return res.json({
                invoice: inv,
                qr_data_url: inv.qris_image || inv.qr_url || null,
                qr_url: inv.qr_url || '',
                payment_url: inv.payment_url || '',
                merchant_name: 'Shiroko Merchant',
                merchant_city: 'Indonesia',
                balance_idr: freshUser ? freshUser.balance_idr : req.user.balance_idr,
                sync_rate_limited: syncRateLimited,
                retry_after: retryAfterSec
            });
        }

        let qrDataUrl = null;
        let details = {};
        if (inv.qris_string && (inv.status === 'pending' || inv.status === 'waiting_approval')) {
            details = parseQrisDetails(inv.qris_string);
            try {
                qrDataUrl = await generateQrisDataUrl(inv.qris_string);
            } catch {}
        }

        const freshUser = getUserById(req.user.id);
        return res.json({
            invoice: inv,
            qr_data_url: qrDataUrl,
            merchant_name: details.merchantName || 'Shiroko Merchant',
            merchant_city: details.merchantCity || 'Indonesia',
            balance_idr: freshUser ? freshUser.balance_idr : req.user.balance_idr
        });
    } catch (err) {
        return next(err);
    }
});

router.post('/topup/invoices/:id/proof', topupProofRateLimit, proofUpload.single('proof'), async (req, res, next) => {
    try {
        const inv = getTopupInvoiceById(req.params.id);
        if (!inv || inv.user_id !== req.user.id) {
            return res.status(404).json({
                error: { message: 'Invoice top-up tidak ditemukan.', type: 'not_found_error', code: 'invoice_not_found' }
            });
        }

        if (inv.provider === 'buatqris') {
            return res.status(400).json({
                error: {
                    message: 'Invoice BuatQris terverifikasi otomatis dan tidak memerlukan upload bukti manual.',
                    type: 'invalid_request_error',
                    code: 'auto_verify_enabled'
                }
            });
        }

        if (!['pending', 'waiting_approval'].includes(inv.status)) {
            return res.status(409).json({
                error: {
                    message: `Invoice sudah berstatus "${inv.status}".`,
                    type: 'invalid_request_error',
                    code: `already_${inv.status}`
                }
            });
        }

        if (!req.file || !req.file.buffer?.length) {
            return res.status(400).json({
                error: {
                    message: 'Upload gambar screenshot bukti transfer QRIS wajib diisi.',
                    type: 'invalid_request_error',
                    code: 'missing_proof_image'
                }
            });
        }

        const mime = String(req.file.mimetype || '').toLowerCase();
        if (!ALLOWED_PROOF_MIMES.has(mime)) {
            return res.status(400).json({
                error: {
                    message: 'Format gambar harus PNG, JPG, WEBP, atau GIF.',
                    type: 'invalid_request_error',
                    code: 'invalid_proof_mime'
                }
            });
        }

        const note = String(req.body?.note || '').trim().slice(0, 300);
        let finalBuffer = req.file.buffer;
        let finalMime = mime;
        if (mime !== 'image/gif' && finalBuffer.length > 250 * 1024) {
            try {
                const compressed = await sharp(finalBuffer)
                    .rotate()
                    .resize({ width: 1440, height: 2200, fit: 'inside', withoutEnlargement: true })
                    .jpeg({ quality: 82, mozjpeg: true })
                    .toBuffer();
                if (compressed.length > 0 && compressed.length < finalBuffer.length) {
                    finalBuffer = compressed;
                    finalMime = 'image/jpeg';
                }
            } catch {}
        }
        const proofDataUrl = `data:${finalMime};base64,${finalBuffer.toString('base64')}`;

        const submitResult = submitTopupInvoiceProof(inv.id, req.user.id, {
            proofMime: finalMime,
            proofDataUrl,
            note,
            botNotified: false
        });
        if (!submitResult?.ok) {
            return res.status(409).json({
                error: {
                    message: 'Invoice tidak dapat diperbarui lagi.',
                    type: 'invalid_request_error',
                    code: submitResult?.reason || 'conflict'
                }
            });
        }

        const config = getConfig();
        const botResult = await notifyBotTopupSubmitted(
            {
                invoice: submitResult.invoice,
                proofBuffer: finalBuffer,
                proofMime: finalMime,
                note
            },
            config
        );

        if (botResult.ok) {
            updateTopupBotNotified(inv.id, true);
            submitResult.invoice.bot_notified = true;
        }

        return res.json({
            ok: true,
            invoice: submitResult.invoice,
            bot_notified: botResult.ok,
            wa_connected: Boolean(botResult.waConnected),
            bot_note: botResult.error || null
        });
    } catch (err) {
        return next(err);
    }
});

module.exports = router;
