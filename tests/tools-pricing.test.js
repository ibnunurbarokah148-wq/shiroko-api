const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const sharp = require('sharp');

const { setConfigForTest } = require('../src/config/env');
const { initDb, createUser, createApiKey, verifyApiKey, flushDb } = require('../src/db/database');
const { setCatalogForTest } = require('../src/services/model-catalog.service');
const { setMakerFetcherForTest } = require('../src/services/tools-maker.service');
const { createApp } = require('../src/server');

test('Tiered per-tool IDR pricing deducts exact balances, blocks insufficient balance, and supports multiplier', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shiroko-pricing-tools-'));
    const dbPath = path.join(tempDir, 'test.json');
    const sampleImg = await sharp({
        create: { width: 32, height: 32, channels: 4, background: { r: 20, g: 130, b: 220, alpha: 1 } }
    }).png().toBuffer();
    const sampleBase64 = `data:image/png;base64,${sampleImg.toString('base64')}`;

    const cfg = setConfigForTest({
        PORT: '0',
        ADMIN_SECRET: 'pricing-admin-secret',
        TOOL_PRICE_IDR: 'auto',
        TOOL_PRICE_MULTIPLIER: '1',
        FREE_TOOLS_DAILY_REQUEST_LIMIT: '0',
        RATE_LIMIT_PER_KEY_RPM: '240',
        DB_PATH: dbPath
    });

    await initDb(dbPath);
    const user = createUser({
        email: 'pricing-user@example.com',
        name: 'Pricing Tester',
        emailVerified: true,
        balanceIdr: 5
    });
    const paygKey = createApiKey({
        name: 'PAYG Exact Key',
        userId: user.id,
        balanceIdr: 5,
        unlimited: false
    });
    const unlimitedKey = createApiKey({
        name: 'Unlimited Key',
        userId: user.id,
        balanceIdr: 0,
        unlimited: true
    });

    setCatalogForTest({
        unoModels: [],
        unoPricingData: null,
        tmRegularModels: [],
        tmCheapModels: [],
        config: cfg
    });

    let removeBgFetchCount = 0;
    setMakerFetcherForTest(async () => {
        removeBgFetchCount += 1;
        return {
            ok: true,
            status: 200,
            headers: new Headers({ 'content-type': 'image/png' }),
            async arrayBuffer() {
                return sampleImg.buffer.slice(sampleImg.byteOffset, sampleImg.byteOffset + sampleImg.byteLength);
            }
        };
    });

    const app = createApp();
    const server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const authHeader = { Authorization: `Bearer ${paygKey.api_key}` };

    try {
        // 1. /health exposes tiered tool_pricing table
        const healthRes = await fetch(`${baseUrl}/health`);
        assert.equal(healthRes.status, 200);
        const healthJson = await healthRes.json();
        assert.equal(healthJson.tool_pricing.mode, 'tiered');
        assert.equal(healthJson.tool_pricing.prices.qr, 0.5);
        assert.equal(healthJson.tool_pricing.prices.math, 0.5);
        assert.equal(healthJson.tool_pricing.prices.dl, 1);
        assert.equal(healthJson.tool_pricing.prices['image.filter'], 2);
        assert.equal(healthJson.tool_pricing.prices.tts, 2);
        assert.equal(healthJson.tool_pricing.prices.removebg, 3);

        // 2. /v1/tools exposes pricing_mode & per-endpoint cost_idr
        const catalogRes = await fetch(`${baseUrl}/v1/tools`, { headers: authHeader });
        assert.equal(catalogRes.status, 200);
        const catalogJson = await catalogRes.json();
        assert.equal(catalogJson.pricing_mode, 'tiered');
        const byTool = Object.fromEntries(catalogJson.endpoints.map(e => [e.tool, e.cost_idr]));
        assert.equal(byTool.math, 0.5);
        assert.equal(byTool['maker.brat'], 1);
        assert.equal(byTool['image.filter'], 2);
        assert.equal(byTool.removebg, 3);

        // 3. /v1/tools/math deducts Rp0.5 (5 -> 4.5)
        const mathRes = await fetch(`${baseUrl}/v1/tools/math?expr=${encodeURIComponent('2+2')}`, { headers: authHeader });
        assert.equal(mathRes.status, 200);
        assert.equal(mathRes.headers.get('x-shiroko-cost-idr'), '0.5');
        const mathJson = await mathRes.json();
        assert.equal(mathJson.cost_idr, 0.5);
        assert.equal(verifyApiKey(paygKey.api_key).balance_idr, 4.5);

        // 4. /v1/tools/maker/brat deducts Rp1 (4.5 -> 3.5)
        const bratRes = await fetch(`${baseUrl}/v1/tools/maker/brat?text=hi`, { headers: authHeader });
        assert.equal(bratRes.status, 200);
        assert.equal(bratRes.headers.get('x-shiroko-cost-idr'), '1');
        assert.equal(verifyApiKey(paygKey.api_key).balance_idr, 3.5);

        // 5. /v1/tools/image/filter deducts Rp2 (3.5 -> 1.5)
        const filterRes = await fetch(`${baseUrl}/v1/tools/image/filter`, {
            method: 'POST',
            headers: { ...authHeader, 'Content-Type': 'application/json' },
            body: JSON.stringify({ image_base64: sampleBase64, effect: 'blur' })
        });
        assert.equal(filterRes.status, 200);
        assert.equal(filterRes.headers.get('x-shiroko-cost-idr'), '2');
        assert.equal(verifyApiKey(paygKey.api_key).balance_idr, 1.5);

        // 6. /v1/tools/removebg (costs Rp3) blocked with 402 when balance is 1.5, without upstream fetch
        const blockedRes = await fetch(`${baseUrl}/v1/tools/removebg`, {
            method: 'POST',
            headers: { ...authHeader, 'Content-Type': 'application/json' },
            body: JSON.stringify({ image_base64: sampleBase64 })
        });
        assert.equal(blockedRes.status, 402);
        const blockedJson = await blockedRes.json();
        assert.equal(blockedJson.error.code, 'insufficient_balance');
        assert.equal(removeBgFetchCount, 0);
        assert.equal(verifyApiKey(paygKey.api_key).balance_idr, 1.5);

        // 7. Unlimited key succeeds even with balanceIdr: 0
        const unlRes = await fetch(`${baseUrl}/v1/tools/removebg`, {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${unlimitedKey.api_key}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({ image_base64: sampleBase64 })
        });
        assert.equal(unlRes.status, 200);
        assert.equal(removeBgFetchCount, 1);

        // 8. TOOL_PRICE_MULTIPLIER: '2' doubles base prices (math=1, removebg=6)
        setConfigForTest({
            PORT: '0',
            ADMIN_SECRET: 'pricing-admin-secret',
            TOOL_PRICE_IDR: 'auto',
            TOOL_PRICE_MULTIPLIER: '2',
            FREE_TOOLS_DAILY_REQUEST_LIMIT: '0',
            RATE_LIMIT_PER_KEY_RPM: '240',
            DB_PATH: dbPath
        });
        const healthMultRes = await fetch(`${baseUrl}/health`);
        const healthMultJson = await healthMultRes.json();
        assert.equal(healthMultJson.tool_pricing.multiplier, 2);
        assert.equal(healthMultJson.tool_pricing.prices.math, 1);
        assert.equal(healthMultJson.tool_pricing.prices.removebg, 6);
    } finally {
        setMakerFetcherForTest(null);
        flushDb();
        await new Promise(resolve => server.close(resolve));
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});
