const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { setConfigForTest } = require('../src/config/env');
const { normalizeModelKey, toCanonicalTokenMurahId } = require('../src/config/model-aliases');
const {
    setCatalogForTest,
    resolveModel,
    getPricingTable,
    getPublicCatalogStats
} = require('../src/services/model-catalog.service');
const { initDb, createApiKey, flushDb } = require('../src/db/database');
const { createApp } = require('../src/server');

test('TokenMurah cheap prefix and image model normalization keep uncensored strictly separated', () => {
    assert.equal(normalizeModelKey('gpt-image-2'), normalizeModelKey('c/gpt-image-2-cheap'));
    assert.equal(normalizeModelKey('gpt-image-2-performance'), normalizeModelKey('c/gpt-image-2-cheap'));
    assert.equal(normalizeModelKey('flux.2-max'), normalizeModelKey('c/flux.2-max'));
    assert.equal(normalizeModelKey('flux.2-max'), normalizeModelKey('flux-2-max'));
    assert.equal(toCanonicalTokenMurahId('c/gpt-image-2.6-flare-cheap'), 'gpt-image-2.6-flare');
    assert.equal(toCanonicalTokenMurahId('c/ideogram-4'), 'ideogram-4');
    assert.equal(toCanonicalTokenMurahId('seedream-5.5-uncensored'), 'seedream-5.5-uncensored');

    assert.notEqual(normalizeModelKey('seedream-5.5'), normalizeModelKey('seedream-5.5-uncensored'));
    assert.notEqual(normalizeModelKey('c/doubao-seedream-5.5'), normalizeModelKey('seedream-5.5-uncensored'));
});

test('Catalog merges duplicate non-uncensored image models into 1 entry with fallback and isolates uncensored models', () => {
    const cfg = setConfigForTest({
        USD_TO_IDR: '18000',
        PRICE_MARKUP: '1.15',
        UNIFIED_PRICE_STRATEGY: 'max'
    });

    const state = setCatalogForTest({
        config: cfg,
        unoModels: [
            { id: 'gpt-image-2', owned_by: 'openai', supported_endpoint_types: ['image-generation', 'openai'] },
            { id: 'gemini-nano-banana-2.1', owned_by: 'google gemini', supported_endpoint_types: ['gemini', 'openai'] },
            { id: 'flux.2-max', owned_by: 'runware', supported_endpoint_types: ['image-generation'] },
            { id: 'custom-uncensored-image', owned_by: 'runware', supported_endpoint_types: ['image-generation'] }
        ],
        unoPricingData: {
            group_ratio: { g1: 1 },
            data: [
                { model_name: 'gpt-image-2', quota_type: 1, model_price: 0.06, enable_groups: ['g1'] },
                { model_name: 'gemini-nano-banana-2.1', quota_type: 1, model_price: 0.08, enable_groups: ['g1'] },
                { model_name: 'flux.2-max', quota_type: 1, model_price: 0.14, enable_groups: ['g1'] },
                { model_name: 'custom-uncensored-image', quota_type: 1, model_price: 0.02, enable_groups: ['g1'] }
            ]
        },
        tmRegularModels: [
            {
                id: 'gpt-image-2-performance',
                display_name: 'GPT Image 2',
                owned_by: 'OpenAI',
                key_tier: 'performance',
                pricing: { charge_type: 'per_request', per_request_idr: 337 }
            },
            {
                id: 'seedream-5.5',
                display_name: 'Seedream 5.5',
                owned_by: 'ByteDance',
                key_tier: 'performance',
                media_rates: { output_idr: { '1K': 644 }, default_resolution: '1K', reference_image_idr: 178 },
                pricing: { charge_type: 'per_request', per_request_idr: 644 }
            },
            {
                id: 'seedream-5.5-uncensored',
                display_name: 'Seedream 5.5 Uncensored',
                owned_by: 'ByteDance',
                key_tier: 'performance',
                media_rates: { output_idr: { '1K': 644 }, default_resolution: '1K', reference_image_idr: 178 },
                pricing: { charge_type: 'per_request', per_request_idr: 644 }
            },
            {
                id: 'seedance-2.0-fast-uncensored',
                display_name: 'Seedance 2.0 Fast Uncensored',
                owned_by: 'ByteDance',
                key_tier: 'performance',
                pricing: { charge_type: 'per_second', per_request_idr: 1625 }
            },
            {
                id: 'deepseek-v4.1-flash-uncensored',
                display_name: 'DeepSeek V4.1 Flash Uncensored',
                owned_by: 'DeepSeek',
                key_tier: 'performance',
                pricing: { charge_type: 'per_token', input_per_mtoken_idr: 1712, output_per_mtoken_idr: 3424 }
            }
        ],
        tmCheapModels: [
            {
                id: 'c/gpt-image-2-cheap',
                display_name: 'gpt-image-2-cheap',
                owned_by: 'OpenAI',
                key_tier: 'cheap',
                pricing: { charge_type: 'per_request', per_request_idr: 22 }
            },
            {
                id: 'c/nano-banana-2.1',
                display_name: 'nano-banana-2.1',
                owned_by: 'Google',
                key_tier: 'cheap',
                pricing: { charge_type: 'per_request', per_request_idr: 197 }
            },
            {
                id: 'c/gemini-3.1-flash-image-preview',
                display_name: 'gemini-3.1-flash-image-preview',
                owned_by: 'Google',
                key_tier: 'cheap',
                pricing: { charge_type: 'per_request', per_request_idr: 189 }
            },
            {
                id: 'c/gemini-3.1-flash-image',
                display_name: 'gemini-3.1-flash-image',
                owned_by: 'Google',
                key_tier: 'cheap',
                pricing: { charge_type: 'per_request', per_request_idr: 514 }
            },
            {
                id: 'c/doubao-seedream-5.5',
                display_name: 'doubao-seedream-5.5',
                owned_by: 'Doubao',
                key_tier: 'cheap',
                pricing: { charge_type: 'per_request', per_request_idr: 7560 }
            },
            {
                id: 'c/gemini-3-pro-image-preview',
                display_name: 'gemini-3-pro-image-preview',
                owned_by: 'Google',
                key_tier: 'cheap',
                pricing: { charge_type: 'per_request', per_request_idr: 197 }
            },
            {
                id: 'c/gemini-3-pro-image',
                display_name: 'gemini-3-pro-image',
                owned_by: 'Google',
                key_tier: 'cheap',
                pricing: { charge_type: 'per_request', per_request_idr: 662 }
            },
            {
                id: 'c/flux.2-max',
                display_name: 'flux.2-max',
                owned_by: 'Black Forest Labs',
                key_tier: 'cheap',
                pricing: { charge_type: 'per_request', per_request_idr: 2381 }
            },
            {
                id: 'c/ideogram-4',
                display_name: 'ideogram-4',
                owned_by: 'Ideogram',
                key_tier: 'cheap',
                pricing: { charge_type: 'per_request', per_request_idr: 1270 }
            },
            {
                id: 'c/google-imagen-4',
                display_name: 'google-imagen-4',
                owned_by: 'Google',
                key_tier: 'cheap',
                pricing: { charge_type: 'per_request', per_request_idr: 5670 }
            },
            {
                id: 'c/sora-2',
                display_name: 'sora-2',
                owned_by: 'OpenAI',
                key_tier: 'cheap',
                pricing: { charge_type: 'per_request', per_request_idr: 23 }
            },
            {
                id: 'c/custom-uncensored-image',
                display_name: 'custom-uncensored-image',
                owned_by: 'Custom',
                key_tier: 'cheap',
                pricing: { charge_type: 'per_request', per_request_idr: 500 }
            },
            {
                id: 'c/hy4-uncensored',
                display_name: 'hy4-uncensored',
                owned_by: 'tencent',
                key_tier: 'cheap',
                pricing: { charge_type: 'per_token', input_per_mtoken_idr: 63050, output_per_mtoken_idr: 189000 }
            }
        ]
    });

    // 1. gpt-image-2 is 1 catalog entry with UnoRouter + 2 TokenMurah targets (cheap first, then performance)
    const gpt2Entries = state.models.filter(m => m.id.includes('gpt-image-2'));
    assert.equal(gpt2Entries.length, 1);
    assert.equal(gpt2Entries[0].id, 'gpt-image-2');
    assert.equal(gpt2Entries[0].category, 'image');
    assert.equal(gpt2Entries[0].providers.unorouter.id, 'gpt-image-2');
    assert.deepEqual(
        gpt2Entries[0].providers.tokenmurah.targets.map(t => `${t.id}:${t.keyTier}`),
        ['c/gpt-image-2-cheap:cheap', 'gpt-image-2-performance:performance']
    );

    // 2. gemini-nano-banana-2.1 merged with all 3 TokenMurah variants into 1 catalog entry
    const banana = resolveModel('c/gemini-3.1-flash-image');
    assert.equal(banana.id, 'gemini-nano-banana-2.1');
    assert.equal(banana.providers.tokenmurah.targets.length, 3);
    assert.equal(banana.providers.tokenmurah.targets[0].id, 'c/gemini-3.1-flash-image-preview');

    // 3. seedream-5.5 merged with c/doubao-seedream-5.5, while seedream-5.5-uncensored stays strictly separate
    const seedreamNormal = state.models.filter(m => m.id === 'seedream-5.5');
    const seedreamUnc = state.models.filter(m => m.id === 'seedream-5.5-uncensored');
    assert.equal(seedreamNormal.length, 1);
    assert.equal(seedreamUnc.length, 1);
    assert.equal(seedreamNormal[0].providers.tokenmurah.targets.length, 2);
    assert.equal(seedreamNormal[0].providers.tokenmurah.targets[0].id, 'seedream-5.5');
    assert.equal(seedreamUnc[0].providers.tokenmurah.targets.length, 1);

    // 4. Duplicate uncensored image models across providers stay separate (NOT merged)
    const customUncImages = state.models.filter(m => m.id.includes('custom-uncensored-image'));
    assert.equal(customUncImages.length, 2);

    // 5. gemini-3-pro-image merged from preview + standard into canonical gemini-3-pro-image
    const gem3Pro = state.models.filter(m => m.id.includes('gemini-3-pro-image'));
    assert.equal(gem3Pro.length, 1);
    assert.equal(gem3Pro[0].id, 'gemini-3-pro-image');
    assert.equal(gem3Pro[0].providers.tokenmurah.targets.length, 2);

    // 6. New TokenMurah image & video models classified accurately with clean IDs
    const ideogram = resolveModel('ideogram-4');
    assert.equal(ideogram.category, 'image');
    assert.equal(ideogram.providers.tokenmurah.id, 'c/ideogram-4');
    assert.equal(resolveModel('c/ideogram-4').id, 'ideogram-4');

    const imagen = resolveModel('google-imagen-4');
    assert.equal(imagen.category, 'image');

    const sora = resolveModel('sora-2');
    assert.equal(sora.category, 'video');

    // 7. Uncensored filter returns only models containing "uncensored" across categories
    const uncTable = getPricingTable({ type: 'uncensored' });
    const uncIds = uncTable.models.map(m => m.id).sort();
    assert.deepEqual(uncIds, [
        'c/custom-uncensored-image',
        'custom-uncensored-image',
        'deepseek-v4.1-flash-uncensored',
        'hy4-uncensored',
        'seedance-2.0-fast-uncensored',
        'seedream-5.5-uncensored'
    ]);
    assert.ok(uncTable.models.every(m => m.is_uncensored === true));
    assert.equal(getPublicCatalogStats(state).uncensoredModels, 6);
});

test('Image generation fails over from UnoRouter -> TokenMurah cheap -> TokenMurah performance using matching tier keys', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shiroko-tm-img-'));
    const dbPath = path.join(tmpDir, 'test.db');
    const calls = [];

    const unoServer = http.createServer((req, res) => {
        let raw = '';
        req.on('data', c => { raw += c; });
        req.on('end', () => {
            calls.push({ server: 'unorouter', auth: req.headers.authorization, body: JSON.parse(raw || '{}') });
            res.writeHead(503, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'UnoRouter overloaded' } }));
        });
    });

    const tmServer = http.createServer((req, res) => {
        let raw = '';
        req.on('data', c => { raw += c; });
        req.on('end', () => {
            const body = JSON.parse(raw || '{}');
            calls.push({ server: 'tokenmurah', auth: req.headers.authorization, body });
            if (body.model === 'c/gpt-image-2-cheap') {
                res.writeHead(429, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: { message: 'Cheap channel rate limited' } }));
                return;
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                created: 1700000000,
                data: [{ b64_json: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==' }]
            }));
        });
    });

    await new Promise(r => unoServer.listen(0, '127.0.0.1', r));
    await new Promise(r => tmServer.listen(0, '127.0.0.1', r));

    const unoPort = unoServer.address().port;
    const tmPort = tmServer.address().port;

    const cfg = setConfigForTest({
        DB_PATH: dbPath,
        ADMIN_SECRET: 'test-admin',
        REQUIRE_API_KEY: 'true',
        UNOROUTER_BASE_URL: `http://127.0.0.1:${unoPort}/v1`,
        UNOROUTER_API_KEY: 'uno-key-1',
        TOKENMURAH_BASE_URL: `http://127.0.0.1:${tmPort}/v1`,
        TOKENMURAH_API_KEY: 'tm-regular-key',
        TOKENMURAH_CHEAP_API_KEY: 'tm-cheap-key',
        USD_TO_IDR: '18000',
        PRICE_MARKUP: '1.15',
        UNIFIED_PRICE_STRATEGY: 'max'
    });

    await initDb(dbPath);
    const { api_key: clientKey } = createApiKey({ name: 'test-img', balanceIdr: 50000 });

    setCatalogForTest({
        config: cfg,
        unoModels: [{ id: 'gpt-image-2', owned_by: 'openai', supported_endpoint_types: ['image-generation'] }],
        unoPricingData: {
            group_ratio: { g1: 1 },
            data: [{ model_name: 'gpt-image-2', quota_type: 1, model_price: 0.05, enable_groups: ['g1'] }]
        },
        tmRegularModels: [
            {
                id: 'gpt-image-2-performance',
                display_name: 'GPT Image 2',
                owned_by: 'OpenAI',
                key_tier: 'performance',
                pricing: { charge_type: 'per_request', per_request_idr: 337 }
            },
            {
                id: 'seedream-5.5-uncensored',
                display_name: 'Seedream 5.5 Uncensored',
                owned_by: 'ByteDance',
                key_tier: 'performance',
                pricing: { charge_type: 'per_request', per_request_idr: 644 }
            }
        ],
        tmCheapModels: [
            {
                id: 'c/gpt-image-2-cheap',
                display_name: 'gpt-image-2-cheap',
                owned_by: 'OpenAI',
                key_tier: 'cheap',
                pricing: { charge_type: 'per_request', per_request_idr: 22 }
            }
        ]
    });

    const app = createApp();
    const gwServer = http.createServer(app);
    await new Promise(r => gwServer.listen(0, '127.0.0.1', r));
    const gwBase = `http://127.0.0.1:${gwServer.address().port}`;

    try {
        const res = await fetch(`${gwBase}/v1/images/generations`, {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${clientKey}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({ model: 'gpt-image-2', prompt: 'cyberpunk shiba inu' })
        });
        assert.equal(res.status, 200);
        assert.equal(res.headers.get('x-shiroko-route'), 'failover');
        assert.equal(res.headers.get('x-shiroko-model'), 'gpt-image-2');
        const body = await res.json();
        assert.equal(body.data.length, 1);

        // Verify exact 3-hop failover chain and key tier selection
        assert.equal(calls.length, 3);
        assert.equal(calls[0].server, 'unorouter');
        assert.equal(calls[0].body.model, 'gpt-image-2');
        assert.equal(calls[1].server, 'tokenmurah');
        assert.equal(calls[1].auth, 'Bearer tm-cheap-key');
        assert.equal(calls[1].body.model, 'c/gpt-image-2-cheap');
        assert.equal(calls[2].server, 'tokenmurah');
        assert.equal(calls[2].auth, 'Bearer tm-regular-key');
        assert.equal(calls[2].body.model, 'gpt-image-2-performance');

        // Verify /api/pricing?type=uncensored endpoint
        const uncRes = await fetch(`${gwBase}/api/pricing?type=uncensored`, {
            headers: { 'x-admin-secret': 'test-admin' }
        });
        assert.equal(uncRes.status, 200);
        const uncJson = await uncRes.json();
        assert.equal(uncJson.count, 1);
        assert.equal(uncJson.models[0].id, 'seedream-5.5-uncensored');
        assert.equal(uncJson.models[0].is_uncensored, true);
    } finally {
        flushDb();
        await new Promise(r => gwServer.close(r));
        await new Promise(r => unoServer.close(r));
        await new Promise(r => tmServer.close(r));
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});
