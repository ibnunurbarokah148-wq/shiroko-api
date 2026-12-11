const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const { setConfigForTest } = require('../src/config/env');
const {
    initDb,
    closeDb,
    createUser,
    createSession,
    getUserById,
    getTopupInvoiceById
} = require('../src/db/database');
const { hashToken } = require('../src/services/auth.service');
const {
    setBuatQrisFetcherForTest,
    resetStatusCooldownForTest
} = require('../src/services/buatqris.service');
const { createApp } = require('../src/server');

function signBuatQris(rawBody, secret) {
    return `sha256=${crypto.createHmac('sha256', secret).update(rawBody).digest('hex')}`;
}

test('BuatQris payment flow: create QRIS, HMAC verification, idempotency, sandbox guard, expired/failed, relay & 20s sync cooldown', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shiroko-buatqris-test-'));
    const dbPath = path.join(tmpDir, 'bq.db');
    const signingSecret = 'bq_signing_secret_test_12345';
    const botSecret = 'bot_relay_secret_12345';

    let txCounter = 100043729500;
    let checkStatusCallCount = 0;
    const relayedPayloads = [];
    const createdForms = [];

    setBuatQrisFetcherForTest(async (url, opts) => {
        if (String(url).includes('/api/payment/buatqris-webhook')) {
            relayedPayloads.push({
                url,
                apiKey: opts.headers?.['x-api-key'] || opts.headers?.['X-Api-Key'],
                body: JSON.parse(String(opts.body || '{}'))
            });
            return {
                ok: true,
                status: 200,
                json: async () => ({ status: 'ok', invoiceId: 'INV-BOT-1' }),
                text: async () => JSON.stringify({ status: 'ok' })
            };
        }

        const params = new URLSearchParams(String(opts.body || ''));
        const action = params.get('action');

        if (action === 'api_create_qris') {
            createdForms.push(Object.fromEntries(params.entries()));
            txCounter += 1;
            const amt = Number(params.get('amount') || 0);
            const fee = Math.round(amt * 0.02);
            const uniq = 37;
            return {
                ok: true,
                status: 200,
                headers: new Headers(),
                text: async () => JSON.stringify({
                    success: true,
                    data: {
                        transaction_id: String(txCounter),
                        amount: amt,
                        total_amount: amt + fee + uniq,
                        amount_uniq: uniq,
                        admin_fee: fee,
                        admin_fee_pct: 2,
                        credit_amount: amt,
                        fee_by: params.get('fee_by') || 'buyer',
                        qris_method: 'qris_two',
                        description: params.get('description'),
                        umkm_name: 'Shiroko Store',
                        qr_url: `https://app.buatqris.site/poto/qris/${txCounter}.png`,
                        qris_image: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
                        qris_url: null,
                        qris_string: null,
                        direct_url: null,
                        expired_at: new Date(Date.now() + 15 * 60_000).toISOString(),
                        status: 'pending',
                        payment_url: `https://app.buatqris.site/trx/${txCounter}`
                    }
                })
            };
        }

        if (action === 'api_check_status') {
            checkStatusCallCount += 1;
            const txId = params.get('transaction_id');
            return {
                ok: true,
                status: 200,
                headers: new Headers(),
                text: async () => JSON.stringify({
                    success: true,
                    data: {
                        transaction_id: txId,
                        status: 'pending',
                        amount: 10000,
                        total_amount: 10237,
                        admin_fee: 200,
                        credit_amount: 10000,
                        qris_method: 'qris_two',
                        updated_at: new Date().toISOString()
                    }
                })
            };
        }

        throw new Error(`Unexpected BuatQris call: ${url} (${action})`);
    });

    resetStatusCooldownForTest();
    setConfigForTest({
        PORT: '0',
        ADMIN_SECRET: 'adm-bq-test',
        DB_PATH: dbPath,
        BOT_WEBHOOK_URL: 'http://127.0.0.1:4999',
        BOT_WEBHOOK_SECRET: botSecret,
        BUATQRIS_ACCOUNT_ID: 'acc_test_01',
        BUATQRIS_SECRET_TOKEN: 'sk_live_test_secret_token_123456',
        BUATQRIS_SIGNING_SECRET: signingSecret,
        BUATQRIS_FEE_BY: 'buyer',
        BUATQRIS_TEST_MODE: 'false',
        BUATQRIS_SANDBOX_CREDIT_BALANCE: 'false'
    });

    await initDb(dbPath);
    const user = createUser({
        email: 'sensei.bq@gmail.com',
        name: 'Sensei BQ',
        googleId: 'g-bq-1',
        emailVerified: true,
        balanceIdr: 0
    });
    const rawSessToken = 'sess_bq_token_12345';
    createSession({
        userId: user.id,
        tokenHash: hashToken(rawSessToken),
        expiresAt: new Date(Date.now() + 86400_000).toISOString()
    });

    const app = createApp();
    const server = http.createServer(app);
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;

    try {
        // 1. Config reports buatqris provider
        const cfgRes = await fetch(`${base}/api/user/topup/config`, {
            headers: { 'x-session-token': rawSessToken }
        });
        assert.equal(cfgRes.status, 200);
        const cfgJson = await cfgRes.json();
        assert.equal(cfgJson.provider, 'buatqris');
        assert.equal(cfgJson.qrisEnabled, true);
        assert.equal(cfgJson.autoVerifyEnabled, true);
        assert.equal(cfgJson.testMode, false);
        assert.equal(cfgJson.feeBy, 'buyer');

        // 2. Create production invoice
        const createRes1 = await fetch(`${base}/api/user/topup/invoices`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'x-session-token': rawSessToken
            },
            body: JSON.stringify({ amount_idr: 10000 })
        });
        assert.equal(createRes1.status, 201);
        const created1 = await createRes1.json();
        assert.equal(created1.invoice.provider, 'buatqris');
        assert.equal(created1.invoice.external_tx_id, '100043729501');
        assert.equal(created1.invoice.total_amount_idr, 10237);
        assert.equal(created1.invoice.is_test, false);
        assert.ok(created1.qr_data_url.startsWith('data:image/png;base64,'));
        assert.equal(created1.payment_url, 'https://app.buatqris.site/trx/100043729501');
        assert.equal(createdForms[0].fee_by, 'buyer');
        assert.equal(createdForms[0].test, undefined);

        // 3. Sandbox webhook (is_test: true) MUST NOT approve non-test invoice
        const sandboxMismatchBody = JSON.stringify({
            event: 'payment.success',
            transaction_id: '100043729501',
            status: 'success',
            amount: 10000,
            total_amount: 10237,
            is_test: true
        });
        const mismatchRes = await fetch(`${base}/api/webhooks/buatqris`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-BuatQris-Signature': signBuatQris(sandboxMismatchBody, signingSecret)
            },
            body: sandboxMismatchBody
        });
        assert.equal(mismatchRes.status, 200);
        assert.equal((await mismatchRes.json()).reason, 'sandbox_mismatch');
        assert.equal(getTopupInvoiceById(created1.invoice.id).status, 'pending');
        assert.equal(getUserById(user.id).balance_idr, 0);

        // 4. Invalid signature rejected with 401
        const badSigRes = await fetch(`${base}/api/webhooks/buatqris`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-BuatQris-Signature': 'sha256=deadbeef'
            },
            body: sandboxMismatchBody
        });
        assert.equal(badSigRes.status, 401);

        // 5. Valid webhook approves invoice ONCE and is idempotent on replay
        const prodWebhookBody = JSON.stringify({
            event: 'payment.success',
            transaction_id: '100043729501',
            status: 'success',
            amount: 10000,
            total_amount: 10237,
            is_test: false
        });
        const validSig = signBuatQris(prodWebhookBody, signingSecret);
        const whRes1 = await fetch(`${base}/api/webhooks/buatqris`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-BuatQris-Signature': validSig
            },
            body: prodWebhookBody
        });
        assert.equal(whRes1.status, 200);
        const whJson1 = await whRes1.json();
        assert.equal(whJson1.ok, true);
        assert.equal(whJson1.credited, true);
        assert.equal(getUserById(user.id).balance_idr, 10000);
        assert.equal(getTopupInvoiceById(created1.invoice.id).status, 'paid');

        // Replay same webhook
        const whRes2 = await fetch(`${base}/api/webhooks/buatqris`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-BuatQris-Signature': validSig
            },
            body: prodWebhookBody
        });
        assert.equal(whRes2.status, 200);
        assert.equal((await whRes2.json()).duplicate, true);
        assert.equal(getUserById(user.id).balance_idr, 10000);

        // 6. Create second invoice for sync cooldown & expired handling
        const createRes2 = await fetch(`${base}/api/user/topup/invoices`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'x-session-token': rawSessToken
            },
            body: JSON.stringify({ amount_idr: 10000 })
        });
        assert.equal(createRes2.status, 201);
        const created2 = await createRes2.json();

        // Sync once -> hits upstream once
        const sync1 = await fetch(`${base}/api/user/topup/invoices/${created2.invoice.id}?sync=1`, {
            headers: { 'x-session-token': rawSessToken }
        });
        assert.equal(sync1.status, 200);
        assert.equal((await sync1.json()).sync_rate_limited, false);
        assert.equal(checkStatusCallCount, 1);

        // Immediate second sync -> rate limited locally without hitting upstream
        const sync2 = await fetch(`${base}/api/user/topup/invoices/${created2.invoice.id}?sync=1`, {
            headers: { 'x-session-token': rawSessToken }
        });
        assert.equal(sync2.status, 200);
        const sync2Json = await sync2.json();
        assert.equal(sync2Json.sync_rate_limited, true);
        assert.ok(sync2Json.retry_after >= 1);
        assert.equal(checkStatusCallCount, 1);

        // payment.expired marks invoice expired
        const expBody = JSON.stringify({
            event: 'payment.expired',
            transaction_id: created2.invoice.external_tx_id,
            status: 'expired'
        });
        const expRes = await fetch(`${base}/api/webhooks/buatqris`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-BuatQris-Signature': signBuatQris(expBody, signingSecret)
            },
            body: expBody
        });
        assert.equal(expRes.status, 200);
        assert.equal(getTopupInvoiceById(created2.invoice.id).status, 'expired');

        // 7. Unknown transaction_id relays to bot-shiroko webhook
        const botBody = JSON.stringify({
            event: 'payment.success',
            transaction_id: '999999999999',
            status: 'success',
            total_amount: 15200,
            is_test: false
        });
        const relayRes = await fetch(`${base}/api/webhooks/buatqris`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-BuatQris-Signature': signBuatQris(botBody, signingSecret),
                'X-BuatQris-Event': 'payment.success'
            },
            body: botBody
        });
        assert.equal(relayRes.status, 200);
        const relayJson = await relayRes.json();
        assert.equal(relayJson.relayed, true);
        assert.equal(relayedPayloads.length, 1);
        assert.equal(relayedPayloads[0].apiKey, botSecret);
        assert.equal(relayedPayloads[0].body.transaction_id, '999999999999');

        // 8. Sandbox mode invoice (BUATQRIS_TEST_MODE=true, SANDBOX_CREDIT_BALANCE=false) does NOT add real balance
        setConfigForTest({
            PORT: '0',
            ADMIN_SECRET: 'adm-bq-test',
            DB_PATH: dbPath,
            BUATQRIS_ACCOUNT_ID: 'acc_test_01',
            BUATQRIS_SECRET_TOKEN: 'sk_live_test_secret_token_123456',
            BUATQRIS_SIGNING_SECRET: signingSecret,
            BUATQRIS_FEE_BY: 'buyer',
            BUATQRIS_TEST_MODE: 'true',
            BUATQRIS_SANDBOX_CREDIT_BALANCE: 'false'
        });

        const createSb = await fetch(`${base}/api/user/topup/invoices`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'x-session-token': rawSessToken
            },
            body: JSON.stringify({ amount_idr: 25000 })
        });
        assert.equal(createSb.status, 201);
        const sbData = await createSb.json();
        assert.equal(sbData.invoice.is_test, true);
        assert.equal(createdForms[2].test, '1');

        const sbBody = JSON.stringify({
            event: 'payment.success',
            transaction_id: sbData.invoice.external_tx_id,
            status: 'success',
            total_amount: sbData.invoice.total_amount_idr,
            is_test: true
        });
        const sbWhRes = await fetch(`${base}/api/webhooks/buatqris`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-BuatQris-Signature': signBuatQris(sbBody, signingSecret)
            },
            body: sbBody
        });
        assert.equal(sbWhRes.status, 200);
        const sbWhJson = await sbWhRes.json();
        assert.equal(sbWhJson.credited, false);
        assert.equal(getTopupInvoiceById(sbData.invoice.id).status, 'paid');
        assert.equal(getTopupInvoiceById(sbData.invoice.id).approved_by, 'buatqris_sandbox');
        assert.equal(getUserById(user.id).balance_idr, 10000);
    } finally {
        setBuatQrisFetcherForTest(null);
        resetStatusCooldownForTest();
        await new Promise(r => server.close(r));
        closeDb();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});
