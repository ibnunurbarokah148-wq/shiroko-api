const { getConfig } = require('../config/env');
const {
    getTopupInvoiceByExternalTxId,
    approveTopupInvoice,
    markTopupInvoiceStatus
} = require('../db/database');
const {
    verifyWebhookSignature,
    relayWebhookToBot
} = require('../services/buatqris.service');

async function handleBuatQrisWebhook(req, res) {
    const config = getConfig();
    const rawBody = Buffer.isBuffer(req.body)
        ? req.body
        : Buffer.from(typeof req.body === 'string' ? req.body : JSON.stringify(req.body || {}), 'utf8');

    const signature = req.get('X-BuatQris-Signature') || '';
    if (!verifyWebhookSignature(rawBody, signature, config.buatqris?.signingSecret)) {
        return res.status(401).json({ ok: false, error: 'invalid_signature' });
    }

    let payload;
    try {
        payload = JSON.parse(rawBody.toString('utf8'));
    } catch {
        return res.status(400).json({ ok: false, error: 'invalid_json' });
    }

    const event = String(payload?.event || req.get('X-BuatQris-Event') || '').trim().toLowerCase();
    const txId = String(payload?.transaction_id || '').trim();
    const status = String(payload?.status || '').trim().toLowerCase();
    const isTestEvent = Boolean(payload?.is_test);

    if (event.startsWith('withdrawal.')) {
        return res.status(200).json({ ok: true, ignored: true, event });
    }

    if (!txId) {
        return res.status(400).json({ ok: false, error: 'missing_transaction_id' });
    }

    const inv = getTopupInvoiceByExternalTxId(txId);
    if (inv) {
        if (event === 'payment.success' || status === 'success') {
            if (isTestEvent && !inv.is_test) {
                console.warn(`[BUATQRIS] Sandbox webhook rejected for non-test invoice ${inv.id} (tx=${txId})`);
                return res.status(200).json({ ok: false, reason: 'sandbox_mismatch' });
            }
            if (payload.total_amount !== undefined && Math.round(Number(payload.total_amount)) !== Math.round(Number(inv.total_amount_idr))) {
                console.warn(`[BUATQRIS] Amount mismatch for ${inv.id}: got ${payload.total_amount}, expected ${inv.total_amount_idr}`);
                return res.status(200).json({ ok: false, reason: 'amount_mismatch' });
            }

            const creditBalance = !inv.is_test || Boolean(config.buatqris?.sandboxCreditBalance);
            const result = approveTopupInvoice(inv.id, {
                approvedBy: inv.is_test ? 'buatqris_sandbox' : 'buatqris_webhook',
                creditBalance
            });

            if (!result.ok && String(result.reason || '').startsWith('already_')) {
                return res.status(200).json({
                    ok: true,
                    duplicate: true,
                    invoice_id: inv.id,
                    status: result.invoice?.status || inv.status
                });
            }

            return res.status(200).json({
                ok: Boolean(result.ok),
                invoice_id: inv.id,
                status: result.invoice?.status || 'paid',
                credited: Boolean(result.credited)
            });
        }

        if (event === 'payment.expired' || status === 'expired' || event === 'payment.failed' || status === 'failed') {
            const targetStatus = (event === 'payment.failed' || status === 'failed') ? 'failed' : 'expired';
            const markRes = markTopupInvoiceStatus(inv.id, {
                status: targetStatus,
                reason: `Webhook BuatQris (${event || targetStatus})`
            });
            return res.status(200).json({
                ok: true,
                invoice_id: inv.id,
                status: markRes.invoice?.status || targetStatus
            });
        }

        return res.status(200).json({ ok: true, ignored: true, event, invoice_id: inv.id });
    }

    const relay = await relayWebhookToBot(rawBody, req.headers, config);
    if (relay.ok || relay.skipped || relay.status === 404) {
        return res.status(200).json({
            ok: true,
            relayed: !relay.skipped,
            bot_status: relay.status || 0,
            reason: relay.reason || null
        });
    }

    console.warn(`[BUATQRIS] Relay to bot failed (status=${relay.status}): ${relay.error || 'upstream error'}`);
    return res.status(502).json({
        ok: false,
        error: 'bot_relay_failed',
        bot_status: relay.status || 0
    });
}

module.exports = {
    handleBuatQrisWebhook
};
