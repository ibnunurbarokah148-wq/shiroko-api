const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const { setConfigForTest } = require('../src/config/env');
const { initDb, closeDb, flushDb, createUser, createApiKey } = require('../src/db/database');
const { createApp } = require('../src/server');
const { isPrivateIp, isSafeExternalUrl, safeFetchExternal } = require('../src/services/upstream.service');
const { canAffordModel, acquireBudgetSlot } = require('../src/services/balance-guard.service');
const {
    parseUnoRouterPricing,
    parseTokenMurahPricing,
    computeUnifiedPricing,
    hasValidModelPricing
} = require('../src/services/pricing.service');
const { setCatalogForTest } = require('../src/services/model-catalog.service');

test('security hardening: SSRF IPv6/redirect, concurrent budget guard, admin brute-force, CORS & removed Connect UI', async () => {
    // 1. SSRF IP & URL checks
    assert.equal(isPrivateIp('::ffff:127.0.0.1'), true);
    assert.equal(isPrivateIp('::ffff:7f00:1'), true);
    assert.equal(isPrivateIp('100.64.0.1'), true);
    assert.equal(isPrivateIp('169.254.169.254'), true);
    assert.equal(isPrivateIp('8.8.8.8'), false);
    assert.equal(isSafeExternalUrl('http://[::ffff:127.0.0.1]:4000/', { allowPrivateImageFetch: false }), false);
    assert.equal(isSafeExternalUrl('https://user:pass@example.com/a.png', { allowPrivateImageFetch: false }), false);

    // 2. Redirect SSRF blocked by safeFetchExternal
    await assert.rejects(
        () => safeFetchExternal(
            'https://public.example/start',
            {},
            5000,
            {
                config: { allowPrivateImageFetch: false },
                fetcher: async () => ({
                    status: 302,
                    headers: { get: (k) => (k.toLowerCase() === 'location' ? 'http://127.0.0.1:4000/api/dashboard' : null) }
                })
            }
        ),
        /Blocked unsafe external URL/i
    );

    // 3. Concurrent budget reservation blocks overdraft & excess concurrency
    const fakeRec = { id: 'key_sec_1', user_id: 'usr_sec_1', balance_idr: 100, usage_idr: 0, credit_limit_idr: 120, unlimited: false };
    const slot1 = acquireBudgetSlot(fakeRec, { estimatedCostIdr: 60, maxConcurrent: 2, requirePositive: true });
    assert.equal(slot1.ok, true);
    const slot2 = acquireBudgetSlot(fakeRec, { estimatedCostIdr: 60, maxConcurrent: 2, requirePositive: true });
    assert.equal(slot2.ok, false);
    assert.equal(slot2.status, 402);
    const slot3 = acquireBudgetSlot(fakeRec, { estimatedCostIdr: 20, maxConcurrent: 2, requirePositive: true });
    assert.equal(slot3.ok, true);
    const slot4 = acquireBudgetSlot(fakeRec, { estimatedCostIdr: 5, maxConcurrent: 2, requirePositive: true });
    assert.equal(slot4.ok, false);
    assert.equal(slot4.status, 429);
    slot1.release();
    slot3.release();

    // 4. FREE -> PAID fallback affordability guard
    assert.equal(canAffordModel({ id: 'k0', balance_idr: 0, usage_idr: 0, unlimited: false }, { pricing: { isFree: true } }).ok, true);
    assert.equal(canAffordModel({ id: 'k0', balance_idr: 0, usage_idr: 0, unlimited: false }, { pricing: { isFree: false, perRequestIdr: 500 } }).ok, false);
    assert.equal(canAffordModel({ id: 'k1', balance_idr: 1000, usage_idr: 100, credit_limit_idr: 100, unlimited: false }, { pricing: { isFree: false } }).ok, false);

    // 5. Frontend HTML no longer exposes Connect API Key / Admin Secret button or dialog
    const indexHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    assert.equal(indexHtml.includes('id="btn-open-auth"'), false);
    assert.equal(indexHtml.includes('id="auth-dialog"'), false);
    assert.equal(indexHtml.includes('id="input-admin-secret"'), false);

    // 6. Admin brute-force lockout & CORS hardening
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shiroko-sec-'));
    const dbPath = path.join(tmpDir, 'sec.db');
    setConfigForTest({
        NODE_ENV: 'production',
        PUBLIC_BASE_URL: 'https://api.shiroko-project.com',
        CORS_ORIGINS: 'https://api.shiroko-project.com',
        ADMIN_SECRET: 'super-secret-admin-test',
        DB_PATH: dbPath
    });
    await initDb();
    const app = createApp();
    const server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const base = `http://127.0.0.1:${port}`;

    try {
        // Untrusted origin on user route must NOT receive Allow-Credentials: true
        const corsRes = await fetch(`${base}/api/user/profile`, {
            headers: { Origin: 'https://evil.example' }
        });
        assert.notEqual(corsRes.headers.get('access-control-allow-credentials'), 'true');
        assert.notEqual(corsRes.headers.get('access-control-allow-origin'), 'https://evil.example');

        // 10 failed admin attempts trigger 429 lockout on the 11th
        for (let i = 0; i < 10; i++) {
            const r = await fetch(`${base}/admin/verify`, {
                method: 'POST',
                headers: { 'x-admin-secret': `wrong-${i}` }
            });
            assert.equal(r.status, 401);
        }
        const blocked = await fetch(`${base}/admin/verify`, {
            method: 'POST',
            headers: { 'x-admin-secret': 'super-secret-admin-test' }
        });
        assert.equal(blocked.status, 429);
    } finally {
        await new Promise(resolve => server.close(resolve));
        closeDb();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('billing & pricing security: strict catalog, no zero-price free fallback, max_tokens reservation & race guard', async () => {
    const cfg = setConfigForTest({
        USD_TO_IDR: '20000',
        PRICE_MARKUP: '1.0',
        UNIFIED_PRICE_STRATEGY: 'max'
    });

    // 1. Unit tests: zero/missing upstream pricing must NEVER become isFree: true
    assert.equal(parseUnoRouterPricing({ model_name: 'paid-missing', quota_type: 0, model_ratio: 0, model_price: 0, is_free: false }, {}, cfg), null);
    assert.equal(parseUnoRouterPricing({ model_name: 'paid-req-missing', quota_type: 1, model_price: 0 }, {}, cfg), null);
    assert.equal(parseTokenMurahPricing({ id: 'tm-missing', pricing: { input_per_mtoken_idr: 0, output_per_mtoken_idr: 0 } }, cfg), null);
    assert.equal(parseTokenMurahPricing({ id: 'tm-negative', pricing: { input_per_mtoken_idr: -10, output_per_mtoken_idr: 100 } }, cfg), null);

    const unknownUnified = computeUnifiedPricing(null, null, cfg, 'unknown-model', {});
    assert.equal(unknownUnified.isFree, false);
    assert.equal(unknownUnified.chargeType, 'unknown');
    assert.equal(hasValidModelPricing({ pricing: unknownUnified }), false);

    const explicitFreeUno = parseUnoRouterPricing({ model_name: 'demo:free', quota_type: 0, model_ratio: 0, model_price: 0, is_free: true }, {}, cfg);
    assert.equal(explicitFreeUno.isFree, true);
    const unifiedFree = computeUnifiedPricing(explicitFreeUno, null, cfg, 'demo:free', {});
    assert.equal(unifiedFree.isFree, true);
    assert.equal(hasValidModelPricing({ pricing: unifiedFree }), true);

    // 2. End-to-end HTTP tests with mock upstream tracking calls
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shiroko-bill-sec-'));
    const dbPath = path.join(tmpDir, 'bill-sec.db');
    const upstreamCalls = [];

    const mockUpstream = http.createServer((req, res) => {
        let raw = '';
        req.on('data', c => { raw += c; });
        req.on('end', async () => {
            const body = raw ? JSON.parse(raw) : {};
            upstreamCalls.push({ url: req.url, model: body.model, body });

            if (body.model === 'cheap-model') {
                res.writeHead(503, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ error: { message: 'cheap upstream overloaded' } }));
            }

            if (req.url === '/v1/chat/completions' && body.stream === false && Array.isArray(body.messages) && String(body.messages[0]?.content || '').includes('slow-race')) {
                await new Promise(r => setTimeout(r, 120));
            }

            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({
                id: 'chatcmpl-sec',
                object: 'chat.completion',
                model: body.model,
                choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
                usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
            }));
        });
    });

    await new Promise(r => mockUpstream.listen(0, '127.0.0.1', r));
    const unoPort = mockUpstream.address().port;

    const testCfg = setConfigForTest({
        PORT: '0',
        ADMIN_SECRET: 'bill-sec-admin',
        REQUIRE_API_KEY: 'true',
        UNOROUTER_BASE_URL: `http://127.0.0.1:${unoPort}/v1`,
        UNOROUTER_API_KEY: 'uno-sec-key',
        XKIRO_BASE_URL: `http://127.0.0.1:${unoPort}/v1`,
        XKIRO_API_KEY: 'xkiro-sec-key',
        USD_TO_IDR: '20000',
        PRICE_MARKUP: '1.0',
        UNIFIED_PRICE_STRATEGY: 'max',
        DEFAULT_MAX_OUTPUT_TOKENS: '4096',
        DB_PATH: dbPath
    });

    await initDb(dbPath);
    const app = createApp();
    const gwServer = http.createServer(app);
    await new Promise(r => gwServer.listen(0, '127.0.0.1', r));
    const gwBase = `http://127.0.0.1:${gwServer.address().port}`;

    try {
        const zeroUser = createUser({ email: 'zero-sec@gmail.com', name: 'Zero', emailVerified: true, balanceIdr: 0 });
        const zeroKey = createApiKey({ name: 'ZeroKey', userId: zeroUser.id });

        const lowUser = createUser({ email: 'low-sec@gmail.com', name: 'Low', emailVerified: true, balanceIdr: 100 });
        const lowKey = createApiKey({ name: 'LowKey', userId: lowUser.id });

        const fundedUser = createUser({ email: 'funded-sec@gmail.com', name: 'Funded', emailVerified: true, balanceIdr: 5000 });
        const fundedKey = createApiKey({ name: 'FundedKey', userId: fundedUser.id });

        const raceUser = createUser({ email: 'race-sec@gmail.com', name: 'Race', emailVerified: true, balanceIdr: 100 });
        const raceKey = createApiKey({ name: 'RaceKey', userId: raceUser.id });

        // Empty catalog -> paid model rejected 503 catalog_unavailable, 0 upstream calls
        setCatalogForTest({ unoModels: [], unoPricingData: null, tmRegularModels: [], tmCheapModels: [], config: testCfg });
        const emptyRes = await fetch(`${gwBase}/v1/chat/completions`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${fundedKey.api_key}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ model: 'expensive-model', messages: [{ role: 'user', content: 'hi' }] })
        });
        assert.equal(emptyRes.status, 503);
        assert.equal((await emptyRes.json()).error.code, 'catalog_unavailable');
        assert.equal(upstreamCalls.length, 0);

        // Populate catalog with expensive, cheap, unpriced (UnoRouter) and :free (xKiro) models
        setCatalogForTest({
            unoModels: [
                { id: 'expensive-model', owned_by: 'test', supported_endpoint_types: ['openai'] },
                { id: 'cheap-model', owned_by: 'test', supported_endpoint_types: ['openai'] },
                { id: 'unpriced-model', owned_by: 'test', supported_endpoint_types: ['openai'] }
            ],
            unoPricingData: {
                group_ratio: { g1: 1 },
                data: [
                    // 10 * 2 * 20000 = 400k IDR/1M input (0.4/tok), 10 * 2.5 * 2 * 20000 = 1M IDR/1M output (1.0/tok)
                    { model_name: 'expensive-model', quota_type: 0, model_ratio: 10, completion_ratio: 2.5, enable_groups: ['g1'], is_free: false },
                    // 400 IDR/1M input & output
                    { model_name: 'cheap-model', quota_type: 0, model_ratio: 0.01, completion_ratio: 1, enable_groups: ['g1'], is_free: false },
                    // Missing/zero pricing without is_free: true -> must NOT be free
                    { model_name: 'unpriced-model', quota_type: 0, model_ratio: 0, model_price: 0, enable_groups: ['g1'], is_free: false }
                ]
            },
            xkiroModels: [
                {
                    id: 'free-model:free',
                    display_name: 'Free Model',
                    owned_by: 'test',
                    modality: 'chat',
                    access_tier: 'free',
                    billing: 'free',
                    pricing: { currency: 'USD', unit: 'per_1m_tokens', input: 0, output: 0 },
                    access: { available: true }
                }
            ],
            config: testCfg
        });

        // Unknown / passthrough model (both normal and fake :free) -> 404 model_not_found, 0 upstream calls
        for (const badModel of ['unknown-expensive-model', 'unknown-model:free']) {
            const r = await fetch(`${gwBase}/v1/chat/completions`, {
                method: 'POST',
                headers: { Authorization: `Bearer ${fundedKey.api_key}`, 'Content-Type': 'application/json' },
                body: JSON.stringify({ model: badModel, messages: [{ role: 'user', content: 'hi' }] })
            });
            assert.equal(r.status, 404, `Expected 404 for ${badModel}`);
            assert.equal((await r.json()).error.code, 'model_not_found');
        }
        assert.equal(upstreamCalls.length, 0);

        // Catalog model with zero/missing pricing -> 503 model_pricing_unavailable, 0 upstream calls
        const unpricedRes = await fetch(`${gwBase}/v1/chat/completions`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${fundedKey.api_key}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ model: 'unpriced-model', messages: [{ role: 'user', content: 'hi' }] })
        });
        assert.equal(unpricedRes.status, 503);
        assert.equal((await unpricedRes.json()).error.code, 'model_pricing_unavailable');
        assert.equal(upstreamCalls.length, 0);

        // Legitimate :free model works with balance 0
        const freeRes = await fetch(`${gwBase}/v1/chat/completions`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${zeroKey.api_key}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ model: 'free-model:free', messages: [{ role: 'user', content: 'hi' }] })
        });
        assert.equal(freeRes.status, 200);
        assert.equal(upstreamCalls.length, 1);

        // Low-balance user (Rp 100) omitting max_tokens on expensive-model -> 402 (default 4096 costs Rp 4096)
        const countBefore = upstreamCalls.length;
        const noMaxRes = await fetch(`${gwBase}/v1/chat/completions`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${lowKey.api_key}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ model: 'expensive-model', messages: [{ role: 'user', content: 'hi' }] })
        });
        assert.equal(noMaxRes.status, 402);
        assert.equal(upstreamCalls.length, countBefore);

        // Low-balance user (Rp 100) with max_tokens: 500 -> 402
        const highMaxRes = await fetch(`${gwBase}/v1/chat/completions`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${lowKey.api_key}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ model: 'expensive-model', max_tokens: 500, messages: [{ role: 'user', content: 'hi' }] })
        });
        assert.equal(highMaxRes.status, 402);
        assert.equal(upstreamCalls.length, countBefore);

        // Conflicting max_tokens: 1 + max_completion_tokens: 64000 -> 402
        const conflictRes = await fetch(`${gwBase}/v1/chat/completions`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${lowKey.api_key}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({
                model: 'expensive-model',
                max_tokens: 1,
                max_completion_tokens: 64000,
                messages: [{ role: 'user', content: 'hi' }]
            })
        });
        assert.equal(conflictRes.status, 402);
        assert.equal(upstreamCalls.length, countBefore);

        // Low-balance user (Rp 100) with affordable max_tokens: 50 -> 200 & forwards max_tokens: 50
        const okLowRes = await fetch(`${gwBase}/v1/chat/completions`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${lowKey.api_key}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ model: 'expensive-model', max_tokens: 50, messages: [{ role: 'user', content: 'hi' }] })
        });
        assert.equal(okLowRes.status, 200);
        assert.equal(upstreamCalls[upstreamCalls.length - 1].body.max_tokens, 50);

        // Funded user (Rp 5000) omitting max_tokens -> 200 & injects default 4096
        const okFundedRes = await fetch(`${gwBase}/v1/chat/completions`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${fundedKey.api_key}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ model: 'expensive-model', messages: [{ role: 'user', content: 'hi' }] })
        });
        assert.equal(okFundedRes.status, 200);
        assert.equal(upstreamCalls[upstreamCalls.length - 1].body.max_tokens, 4096);

        // Concurrent overdraft race: 2 parallel requests each needing ~Rp 63 on Rp 100 balance -> 1 x 200, 1 x 402
        const [race1, race2] = await Promise.all([
            fetch(`${gwBase}/v1/chat/completions`, {
                method: 'POST',
                headers: { Authorization: `Bearer ${raceKey.api_key}`, 'Content-Type': 'application/json' },
                body: JSON.stringify({ model: 'expensive-model', max_tokens: 60, messages: [{ role: 'user', content: 'slow-race-1' }] })
            }),
            fetch(`${gwBase}/v1/chat/completions`, {
                method: 'POST',
                headers: { Authorization: `Bearer ${raceKey.api_key}`, 'Content-Type': 'application/json' },
                body: JSON.stringify({ model: 'expensive-model', max_tokens: 60, messages: [{ role: 'user', content: 'slow-race-2' }] })
            })
        ]);
        const raceStatuses = [race1.status, race2.status].sort();
        assert.deepEqual(raceStatuses, [200, 402]);

        // Fallback upgrade bypass: cheap-model (503) -> expensive-model (max_tokens: 500 > balance 100) -> 402, 0 calls to expensive-model
        const expCallsBefore = upstreamCalls.filter(c => c.model === 'expensive-model').length;
        const fbBypassRes = await fetch(`${gwBase}/v1/chat/completions`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${lowKey.api_key}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({
                model: 'cheap-model',
                models: ['expensive-model'],
                max_tokens: 500,
                messages: [{ role: 'user', content: 'fallback bypass' }]
            })
        });
        assert.equal(fbBypassRes.status, 402);
        const expCallsAfter = upstreamCalls.filter(c => c.model === 'expensive-model').length;
        assert.equal(expCallsAfter, expCallsBefore);
    } finally {
        flushDb();
        await new Promise(r => gwServer.close(r));
        await new Promise(r => mockUpstream.close(r));
        closeDb();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});
