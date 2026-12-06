const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { setConfigForTest } = require('../src/config/env');
const { normalizeModelKey } = require('../src/config/model-aliases');
const {
    parseUnoRouterPricing,
    parseTokenMurahPricing,
    computeUnifiedPricing,
    calculateRequestCost
} = require('../src/services/pricing.service');
const {
    setCatalogForTest,
    resolveModel
} = require('../src/services/model-catalog.service');
const { initDb, createApiKey, verifyApiKey, getKeyUsageSummary, flushDb } = require('../src/db/database');
const { createApp } = require('../src/server');

test('normalizeModelKey matches cross-provider variants while separating strict tiers', () => {
    assert.equal(normalizeModelKey('gpt 6 luna'), normalizeModelKey('gpt-6-luna'));
    assert.equal(normalizeModelKey('claude-haiku-4-5-20251001'), normalizeModelKey('claude-haiku-4.5'));
    assert.equal(normalizeModelKey('claude-sonnet-5-5'), normalizeModelKey('claude-sonnet-5.5'));
    assert.equal(normalizeModelKey('deepseek-v4.1-flash-1017'), normalizeModelKey('deepseek-v4.1-flash-1017-fast'));
    assert.equal(normalizeModelKey('gpt-image-2'), normalizeModelKey('gpt-image-2-performance'));

    // Strict qualifier separation
    assert.notEqual(normalizeModelKey('gpt-6-luna'), normalizeModelKey('gpt-6-luna:free'));
    assert.notEqual(normalizeModelKey('claude-opus-4.6'), normalizeModelKey('claude-opus-4.6[1m]'));
    assert.notEqual(normalizeModelKey('claude-opus-4-5'), normalizeModelKey('claude-opus-4-5-thinking'));
    assert.notEqual(normalizeModelKey('deepseek-v4.1-flash-1017'), normalizeModelKey('deepseek-v4.1-flash-1017-abliterated-fast'));
    assert.notEqual(normalizeModelKey('seedream-5.5'), normalizeModelKey('seedream-5.5-uncensored'));
});

test('pricing engine computes UnoRouter, TokenMurah, max/primary/actual strategies and free=0', () => {
    const cfg = setConfigForTest({
        USD_TO_IDR: '16500',
        UNOROUTER_GROUP_RATIO_MODE: 'avg',
        UNIFIED_PRICE_STRATEGY: 'max',
        PRICE_MARKUP: '1.15'
    });

    const unoToken = parseUnoRouterPricing(
        {
            model_name: 'claude-sonnet-4.5',
            quota_type: 0,
            model_ratio: 1.5,
            completion_ratio: 5,
            model_price: 0,
            enable_groups: ['g1', 'g2'],
            is_free: false
        },
        { g1: 0.4, g2: 0.6 },
        cfg
    );
    // avgRatio = 0.5 => inputUsdPer1M = 1.5 * 2 * 0.5 = 1.5 USD = 24750 IDR
    assert.equal(unoToken.inputUsdPer1M, 1.5);
    assert.equal(unoToken.outputUsdPer1M, 7.5);
    assert.equal(unoToken.inputIdrPer1M, 24750);
    assert.equal(unoToken.outputIdrPer1M, 123750);

    const tmToken = parseTokenMurahPricing(
        {
            id: 'claude-sonnet-4.5',
            pricing: {
                charge_type: 'per_token',
                input_per_mtoken_idr: 30000,
                output_per_mtoken_idr: 100000,
                cache_read_per_mtoken_idr: 5000
            }
        },
        cfg
    );

    const unifiedMax = computeUnifiedPricing(unoToken, tmToken, cfg, 'claude-sonnet-4.5', {});
    assert.equal(unifiedMax.inputIdrPer1M, Math.round(30000 * 1.15 * 10000) / 10000);
    assert.equal(unifiedMax.outputIdrPer1M, Math.round(123750 * 1.15 * 10000) / 10000);

    const freeUno = parseUnoRouterPricing(
        { model_name: 'gpt-6-luna:free', quota_type: 0, model_ratio: 0, model_price: 0, is_free: true },
        {},
        cfg
    );
    const unifiedFree = computeUnifiedPricing(freeUno, null, cfg, 'gpt-6-luna:free', {});
    assert.equal(unifiedFree.isFree, true);
    assert.equal(unifiedFree.inputIdrPer1M, 0);

    const unoReq = parseUnoRouterPricing(
        { model_name: 'gpt-image-2', quota_type: 1, model_price: 0.02, enable_groups: ['g1'], is_free: false },
        { g1: 1 },
        cfg
    );
    assert.equal(unoReq.chargeType, 'per_request');
    assert.equal(unoReq.perRequestIdr, 330);

    const cost = calculateRequestCost({
        modelEntry: { pricing: unifiedMax },
        providerUsed: 'unorouter',
        usage: { prompt_tokens: 1_000_000, completion_tokens: 1_000_000 },
        config: cfg
    });
    assert.equal(cost.upstreamCostIdr, 24750 + 123750);
    assert.equal(cost.billedCostIdr, unifiedMax.inputIdrPer1M + unifiedMax.outputIdrPer1M);

    const cfgActual = setConfigForTest({ ...cfg, UNIFIED_PRICE_STRATEGY: 'actual', PRICE_MARKUP: '1.2' });
    const costActual = calculateRequestCost({
        modelEntry: { pricing: unifiedMax },
        providerUsed: 'tokenmurah',
        usage: { prompt_tokens: 1_000_000, completion_tokens: 0 },
        config: cfgActual
    });
    assert.equal(costActual.upstreamCostIdr, 30000);
    assert.equal(costActual.billedCostIdr, 36000);
});

test('end-to-end gateway proxy: primary, fallback with remapped model ID, streaming SSE tool_calls, images, auth & billing', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shiroko-api-test-'));
    const dbPath = path.join(tmpDir, 'test.db');

    const upstreamLogs = { uno: [], tm: [] };
    let unoMode = 'ok';

    const unoServer = http.createServer((req, res) => {
        let raw = '';
        req.on('data', c => { raw += c; });
        req.on('end', () => {
            const body = raw ? JSON.parse(raw) : {};
            upstreamLogs.uno.push({ url: req.url, body });

            if (unoMode === 'fail503') {
                res.writeHead(503, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ error: { message: 'UnoRouter overloaded' } }));
            }

            if (req.url === '/v1/chat/completions') {
                if (body.stream) {
                    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
                    res.write(`data: ${JSON.stringify({ id: 'chatcmpl-1', choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.txt"}' } }] } }] })}\n\n`);
                    res.write(`data: ${JSON.stringify({ id: 'chatcmpl-1', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 } })}\n\n`);
                    res.write('data: [DONE]\n\n');
                    return res.end();
                }
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({
                    id: 'chatcmpl-uno',
                    object: 'chat.completion',
                    model: body.model,
                    choices: [{ index: 0, message: { role: 'assistant', content: 'Hello from UnoRouter' }, finish_reason: 'stop' }],
                    usage: { prompt_tokens: 200, completion_tokens: 100, total_tokens: 300 }
                }));
            }

            if (req.url === '/v1/images/generations') {
                res.writeHead(502, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ error: { message: 'Image backend error' } }));
            }

            res.writeHead(404);
            res.end();
        });
    });

    const tmServer = http.createServer((req, res) => {
        let raw = '';
        req.on('data', c => { raw += c; });
        req.on('end', () => {
            const body = raw ? JSON.parse(raw) : {};
            upstreamLogs.tm.push({ url: req.url, body });

            if (req.url === '/v1/chat/completions') {
                if (body.stream) {
                    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
                    res.write(`data: ${JSON.stringify({ id: 'chatcmpl-tm', choices: [{ index: 0, delta: { content: 'Stream fallback ok' } }] })}\n\n`);
                    res.write(`data: ${JSON.stringify({ id: 'chatcmpl-tm', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 } })}\n\n`);
                    res.write('data: [DONE]\n\n');
                    return res.end();
                }
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({
                    id: 'chatcmpl-tm',
                    object: 'chat.completion',
                    model: body.model,
                    choices: [{ index: 0, message: { role: 'assistant', content: 'Hello from TokenMurah fallback' }, finish_reason: 'stop' }],
                    usage: { prompt_tokens: 500, completion_tokens: 200, total_tokens: 700 }
                }));
            }

            if (req.url === '/v1/images/generations') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({
                    created: 1700000000,
                    data: [{ b64_json: Buffer.from('fake-png-bytes').toString('base64') }]
                }));
            }

            res.writeHead(404);
            res.end();
        });
    });

    await new Promise(r => unoServer.listen(0, '127.0.0.1', r));
    await new Promise(r => tmServer.listen(0, '127.0.0.1', r));

    const unoPort = unoServer.address().port;
    const tmPort = tmServer.address().port;

    const cfg = setConfigForTest({
        PORT: '0',
        ADMIN_SECRET: 'test-admin',
        MASTER_API_KEY: 'sk-test-master',
        REQUIRE_API_KEY: 'true',
        UNOROUTER_BASE_URL: `http://127.0.0.1:${unoPort}/v1`,
        UNOROUTER_API_KEY: 'uno-test-key',
        TOKENMURAH_BASE_URL: `http://127.0.0.1:${tmPort}/v1`,
        TOKENMURAH_API_KEY: 'tm-test-key',
        USD_TO_IDR: '16500',
        UNIFIED_PRICE_STRATEGY: 'max',
        PRICE_MARKUP: '1.15',
        DB_PATH: dbPath
    });

    await initDb(dbPath);

    setCatalogForTest({
        unoModels: [
            { id: 'claude-haiku-4-5-20251001', owned_by: 'anthropic', supported_endpoint_types: ['openai'] },
            { id: 'gpt-6-luna', owned_by: 'openai', supported_endpoint_types: ['openai'] },
            { id: 'gpt-image-2', owned_by: 'openai', supported_endpoint_types: ['image-generation'] }
        ],
        unoPricingData: {
            group_ratio: { g1: 1 },
            data: [
                { model_name: 'claude-haiku-4-5-20251001', quota_type: 0, model_ratio: 0.5, completion_ratio: 5, enable_groups: ['g1'], is_free: false },
                { model_name: 'gpt-6-luna', quota_type: 0, model_ratio: 0.05, completion_ratio: 5, enable_groups: ['g1'], is_free: false },
                { model_name: 'gpt-image-2', quota_type: 1, model_price: 0.02, enable_groups: ['g1'], is_free: false }
            ]
        },
        tmRegularModels: [
            {
                id: 'claude-haiku-4.5',
                key_tier: 'performance',
                pricing: { charge_type: 'per_token', input_per_mtoken_idr: 20000, output_per_mtoken_idr: 80000 }
            },
            {
                id: 'gpt-image-2-performance',
                key_tier: 'performance',
                pricing: { charge_type: 'per_request', per_request_idr: 337 }
            }
        ],
        config: cfg
    });

    const userKey = createApiKey({ name: 'Dev Client', balanceIdr: 10000, unlimited: false });
    const app = createApp();
    const gwServer = http.createServer(app);
    await new Promise(r => gwServer.listen(0, '127.0.0.1', r));
    const gwBase = `http://127.0.0.1:${gwServer.address().port}`;

    try {
        // 1. Unauthorized check
        const unauthRes = await fetch(`${gwBase}/v1/models`);
        assert.equal(unauthRes.status, 401);

        // 2. Models list + friendly alias resolution
        const modelsRes = await fetch(`${gwBase}/v1/models`, {
            headers: { Authorization: `Bearer ${userKey.api_key}` }
        });
        assert.equal(modelsRes.status, 200);
        const modelsJson = await modelsRes.json();
        assert.equal(modelsJson.data.length, 3);
        assert.equal(resolveModel('claude-haiku-4.5').id, 'claude-haiku-4-5-20251001');
        assert.equal(resolveModel('gpt 6 luna').id, 'gpt-6-luna');

        // 3. Primary UnoRouter chat via friendly alias
        unoMode = 'ok';
        const chat1 = await fetch(`${gwBase}/v1/chat/completions`, {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${userKey.api_key}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                model: 'gpt 6 luna',
                messages: [{ role: 'user', content: 'hi' }]
            })
        });
        assert.equal(chat1.status, 200);
        assert.equal(chat1.headers.get('x-shiroko-route'), 'primary');
        assert.equal(chat1.headers.get('x-shiroko-model'), 'gpt-6-luna');
        assert.equal(chat1.headers.get('x-shiroko-fallback-used'), 'false');
        assert.equal(chat1.headers.get('x-shiroko-provider'), null);
        assert.equal(chat1.headers.get('x-shiroko-upstream-model'), null);

        // 4. Streaming SSE with tool_calls on primary
        const sseRes = await fetch(`${gwBase}/v1/chat/completions`, {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${userKey.api_key}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                model: 'claude-haiku-4.5',
                stream: true,
                tools: [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } }],
                messages: [{ role: 'user', content: 'read a.txt' }]
            })
        });
        assert.equal(sseRes.status, 200);
        assert.match(sseRes.headers.get('content-type'), /text\/event-stream/);
        const sseText = await sseRes.text();
        assert.match(sseText, /"tool_calls"/);
        assert.match(sseText, /read_file/);
        assert.match(sseText, /\[DONE\]/);

        // 5. Automatic fallback UnoRouter -> TokenMurah with remapped model ID (claude-haiku-4-5-20251001 -> claude-haiku-4.5)
        unoMode = 'fail503';
        const chatFb = await fetch(`${gwBase}/v1/chat/completions`, {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${userKey.api_key}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                model: 'claude-haiku-4-5-20251001',
                messages: [{ role: 'user', content: 'fallback test' }]
            })
        });
        assert.equal(chatFb.status, 200);
        assert.equal(chatFb.headers.get('x-shiroko-route'), 'failover');
        assert.equal(chatFb.headers.get('x-shiroko-model'), 'claude-haiku-4-5-20251001');
        assert.equal(chatFb.headers.get('x-shiroko-fallback-used'), 'true');
        assert.equal(chatFb.headers.get('x-shiroko-provider'), null);
        assert.equal(upstreamLogs.tm[upstreamLogs.tm.length - 1].body.model, 'claude-haiku-4.5');
        const chatFbJson = await chatFb.json();
        assert.equal(chatFbJson.choices[0].message.content, 'Hello from TokenMurah fallback');

        // 6. Streaming fallback before headers sent
        const sseFb = await fetch(`${gwBase}/v1/chat/completions`, {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${userKey.api_key}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                model: 'claude-haiku-4-5-20251001',
                stream: true,
                messages: [{ role: 'user', content: 'stream fallback' }]
            })
        });
        assert.equal(sseFb.status, 200);
        assert.equal(sseFb.headers.get('x-shiroko-route'), 'failover');
        assert.equal(sseFb.headers.get('x-shiroko-fallback-used'), 'true');
        const sseFbText = await sseFb.text();
        assert.match(sseFbText, /Stream fallback ok/);

        // 7. Image generation fallback (gpt-image-2 -> gpt-image-2-performance)
        unoMode = 'ok';
        const imgRes = await fetch(`${gwBase}/v1/images/generations`, {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${userKey.api_key}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                model: 'gpt-image-2',
                prompt: 'blue sky anime landscape'
            })
        });
        assert.equal(imgRes.status, 200);
        assert.equal(imgRes.headers.get('x-shiroko-route'), 'failover');
        assert.equal(imgRes.headers.get('x-shiroko-model'), 'gpt-image-2');
        assert.equal(upstreamLogs.tm[upstreamLogs.tm.length - 1].body.model, 'gpt-image-2-performance');
        const imgJson = await imgRes.json();
        assert.equal(Buffer.from(imgJson.data[0].b64_json, 'base64').toString('utf8'), 'fake-png-bytes');

        // 8. Verify balance was deducted and usage logs recorded
        const verified = verifyApiKey(userKey.api_key);
        assert.ok(verified.balance_idr < 10000, 'balance should be deducted after requests');
        const summary = getKeyUsageSummary(userKey.id);
        assert.equal(summary.totals.total_requests, 5);
        assert.equal(summary.totals.fallback_requests, 3);

        // 9. Dashboard static UI, /api discovery, and /admin/verify
        const homeRes = await fetch(`${gwBase}/`);
        assert.equal(homeRes.status, 200);
        assert.match(homeRes.headers.get('content-type') || '', /text\/html/);
        const homeHtml = await homeRes.text();
        assert.match(homeHtml, /SHIROKO \/\/ AI/);

        const cssRes = await fetch(`${gwBase}/styles.css`);
        assert.equal(cssRes.status, 200);
        assert.match(cssRes.headers.get('content-type') || '', /text\/css/);

        const jsRes = await fetch(`${gwBase}/app.js`);
        assert.equal(jsRes.status, 200);

        const apiRes = await fetch(`${gwBase}/api`);
        assert.equal(apiRes.status, 200);
        const apiJson = await apiRes.json();
        assert.equal(apiJson.openai_compatible, true);

        const badVerify = await fetch(`${gwBase}/admin/verify`, { method: 'POST' });
        assert.equal(badVerify.status, 401);

        const okVerify = await fetch(`${gwBase}/admin/verify`, {
            method: 'POST',
            headers: { 'x-admin-secret': 'test-admin' }
        });
        assert.equal(okVerify.status, 200);
        const okVerifyJson = await okVerify.json();
        assert.equal(okVerifyJson.ok, true);
    } finally {
        flushDb();
        await new Promise(r => gwServer.close(r));
        await new Promise(r => unoServer.close(r));
        await new Promise(r => tmServer.close(r));
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});
