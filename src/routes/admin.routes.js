const express = require('express');
const { requireAdmin } = require('../middlewares/auth.middleware');
const {
    createApiKey,
    listApiKeys,
    updateApiKey,
    deleteApiKey,
    listUsers,
    updateUser,
    getGlobalStats,
    listAllTopupInvoices,
    getTopupInvoiceById,
    approveTopupInvoice,
    rejectTopupInvoice
} = require('../db/database');
const { syncCatalog } = require('../services/model-catalog.service');

const router = express.Router();

router.use(requireAdmin);

router.post('/verify', (_req, res) => {
    return res.json({ ok: true });
});

router.post('/keys', (req, res) => {
    const body = req.body || {};
    const balanceIdr = body.balance_idr !== undefined ? Number(body.balance_idr) : 0;
    const rateLimitRpm = body.rate_limit_rpm !== undefined ? Number(body.rate_limit_rpm) : 120;

    if (!Number.isFinite(balanceIdr) || balanceIdr < 0) {
        return res.status(400).json({ error: { message: 'balance_idr must be a finite number >= 0.', type: 'invalid_request_error' } });
    }
    if (!Number.isFinite(rateLimitRpm) || rateLimitRpm < 1 || rateLimitRpm > 10000) {
        return res.status(400).json({ error: { message: 'rate_limit_rpm must be between 1 and 10000.', type: 'invalid_request_error' } });
    }

    const created = createApiKey({
        name: String(body.name || 'Client Key').trim() || 'Client Key',
        balanceIdr,
        unlimited: Boolean(body.unlimited),
        rateLimitRpm: Math.floor(rateLimitRpm)
    });
    return res.status(201).json(created);
});

router.get('/keys', (_req, res) => {
    return res.json({ keys: listApiKeys() });
});

router.patch('/keys/:id', (req, res) => {
    const body = req.body || {};
    if (body.balance_idr !== undefined && (!Number.isFinite(Number(body.balance_idr)) || Number(body.balance_idr) < 0)) {
        return res.status(400).json({ error: { message: 'balance_idr must be a finite number >= 0.', type: 'invalid_request_error' } });
    }
    if (body.add_balance_idr !== undefined && !Number.isFinite(Number(body.add_balance_idr))) {
        return res.status(400).json({ error: { message: 'add_balance_idr must be a finite number.', type: 'invalid_request_error' } });
    }
    if (body.rate_limit_rpm !== undefined && (!Number.isFinite(Number(body.rate_limit_rpm)) || Number(body.rate_limit_rpm) < 1 || Number(body.rate_limit_rpm) > 10000)) {
        return res.status(400).json({ error: { message: 'rate_limit_rpm must be between 1 and 10000.', type: 'invalid_request_error' } });
    }

    const updated = updateApiKey(req.params.id, body);
    if (!updated) {
        return res.status(404).json({ error: { message: 'API key not found.', type: 'not_found' } });
    }
    return res.json(updated);
});

router.delete('/keys/:id', (req, res) => {
    const removed = deleteApiKey(req.params.id);
    if (!removed) {
        return res.status(404).json({ error: { message: 'API key not found.', type: 'not_found' } });
    }
    return res.json({ deleted: true, id: req.params.id });
});

router.get('/users', (_req, res) => {
    return res.json({ users: listUsers() });
});

router.patch('/users/:id', (req, res) => {
    const body = req.body || {};
    if (body.balance_idr !== undefined && (!Number.isFinite(Number(body.balance_idr)) || Number(body.balance_idr) < 0)) {
        return res.status(400).json({ error: { message: 'balance_idr must be a finite number >= 0.', type: 'invalid_request_error' } });
    }
    if (body.add_balance_idr !== undefined && !Number.isFinite(Number(body.add_balance_idr))) {
        return res.status(400).json({ error: { message: 'add_balance_idr must be a finite number.', type: 'invalid_request_error' } });
    }
    if (body.role !== undefined && !['user', 'admin'].includes(String(body.role))) {
        return res.status(400).json({ error: { message: 'role must be user or admin.', type: 'invalid_request_error' } });
    }
    if (body.free_daily_request_limit !== undefined && body.free_daily_request_limit !== null && body.free_daily_request_limit !== '' && (!Number.isFinite(Number(body.free_daily_request_limit)) || Number(body.free_daily_request_limit) < 0)) {
        return res.status(400).json({ error: { message: 'free_daily_request_limit must be null or a finite number >= 0.', type: 'invalid_request_error' } });
    }
    if (body.free_daily_token_limit !== undefined && body.free_daily_token_limit !== null && body.free_daily_token_limit !== '' && (!Number.isFinite(Number(body.free_daily_token_limit)) || Number(body.free_daily_token_limit) < 0)) {
        return res.status(400).json({ error: { message: 'free_daily_token_limit must be null or a finite number >= 0.', type: 'invalid_request_error' } });
    }
    if (body.free_tools_daily_request_limit !== undefined && body.free_tools_daily_request_limit !== null && body.free_tools_daily_request_limit !== '' && (!Number.isFinite(Number(body.free_tools_daily_request_limit)) || Number(body.free_tools_daily_request_limit) < 0)) {
        return res.status(400).json({ error: { message: 'free_tools_daily_request_limit must be null or a finite number >= 0.', type: 'invalid_request_error' } });
    }

    const updated = updateUser(req.params.id, {
        ...(body.name !== undefined ? { name: String(body.name).trim() } : {}),
        ...(body.balance_idr !== undefined ? { balance_idr: Number(body.balance_idr) } : {}),
        ...(body.add_balance_idr !== undefined ? { add_balance_idr: Number(body.add_balance_idr) } : {}),
        ...(body.unlimited !== undefined ? { unlimited: Boolean(body.unlimited) } : {}),
        ...(body.active !== undefined ? { active: Boolean(body.active) } : {}),
        ...(body.role !== undefined ? { role: String(body.role) } : {}),
        ...(body.free_daily_request_limit !== undefined ? { free_daily_request_limit: body.free_daily_request_limit } : {}),
        ...(body.free_daily_token_limit !== undefined ? { free_daily_token_limit: body.free_daily_token_limit } : {}),
        ...(body.free_tools_daily_request_limit !== undefined ? { free_tools_daily_request_limit: body.free_tools_daily_request_limit } : {})
    });

    if (!updated) {
        return res.status(404).json({ error: { message: 'User not found.', type: 'not_found' } });
    }
    return res.json({
        id: updated.id,
        email: updated.email,
        name: updated.name,
        role: updated.role,
        email_verified: updated.email_verified,
        balance_idr: updated.balance_idr,
        unlimited: updated.unlimited,
        active: updated.active,
        free_daily_request_limit: updated.free_daily_request_limit,
        free_daily_token_limit: updated.free_daily_token_limit,
        free_tools_daily_request_limit: updated.free_tools_daily_request_limit
    });
});

router.post('/sync-models', async (_req, res, next) => {
    try {
        const state = await syncCatalog({ force: true });
        return res.json({
            ok: true,
            lastSyncedAt: state.lastSyncedAt,
            syncError: state.syncError,
            stats: state.stats
        });
    } catch (err) {
        return next(err);
    }
});

router.get('/stats', (_req, res) => {
    return res.json(getGlobalStats());
});

/* ==================== ADMIN PAYG QRIS TOP-UP APPROVAL ==================== */

router.get('/topup/invoices', (req, res) => {
    return res.json({
        invoices: listAllTopupInvoices({
            status: req.query.status || '',
            limit: req.query.limit || 60
        })
    });
});

router.get('/topup/invoices/:id', (req, res) => {
    const invoice = getTopupInvoiceById(req.params.id, { includeProof: true });
    if (!invoice) {
        return res.status(404).json({
            error: { message: 'Top-up invoice not found.', type: 'not_found', code: 'invoice_not_found' }
        });
    }
    return res.json({ invoice });
});

router.post('/topup/invoices/:id/approve', (req, res) => {
    const approvedBy = String(req.body?.approved_by || 'admin_web').trim();
    const result = approveTopupInvoice(req.params.id, { approvedBy });
    if (!result.ok) {
        const status = result.reason === 'not_found' ? 404 : 409;
        return res.status(status).json({
            error: {
                message: result.reason === 'not_found'
                    ? 'Top-up invoice not found.'
                    : `Invoice already processed (${result.reason}).`,
                type: 'invalid_request_error',
                code: result.reason
            }
        });
    }
    return res.json({
        ok: true,
        invoice: result.invoice,
        user: result.user
    });
});

router.post('/topup/invoices/:id/reject', (req, res) => {
    const rejectedBy = String(req.body?.rejected_by || 'admin_web').trim();
    const reason = String(req.body?.reason || '').trim();
    const result = rejectTopupInvoice(req.params.id, { rejectedBy, reason });
    if (!result.ok) {
        const status = result.reason === 'not_found' ? 404 : 409;
        return res.status(status).json({
            error: {
                message: result.reason === 'not_found'
                    ? 'Top-up invoice not found.'
                    : `Invoice already processed (${result.reason}).`,
                type: 'invalid_request_error',
                code: result.reason
            }
        });
    }
    return res.json({
        ok: true,
        invoice: result.invoice
    });
});

module.exports = router;
