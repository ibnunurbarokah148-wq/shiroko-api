const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { setConfigForTest } = require('../src/config/env');
const { parseXkiroPricing } = require('../src/services/pricing.service');
const { setCatalogForTest, getCatalogState, getOpenAIModelList, getPricingTable, resolveModel } = require('../src/services/model-catalog.service');
const { resetFreeQuotaStateForTest } = require('../src/services/free-quota.service');
const { initDb, createUser, createApiKey, flushDb } = require('../src/db/database');
const { createApp } = require('../src/server');

test('xKiro catalog integration: excludes UnoRouter free models, ingests available xKiro free models, skips locked paid models', () => {
    const cfg = setConfigForTest({
        UNOROUTER_INCLUDE_FREE_MODELS: 'false',
        USD_TO_IDR: '18000',
        AIHORDE_ENABLED: 'true'
    });

    const state = setCatalogForTest({
        unoModels: [
            { id: 'gpt-6-luna:free', owned_by: 'openai', supported_endpoint_types: ['openai'] },
            { id: 'gemini-3-flash:free', owned_by: 'google', supported_endpoint_types: ['openai'] },
            { id: 'claude-haiku-5-5:free[1m]', owned_by: 'anthropic', supported_endpoint_types: ['openai'] },
            { id: 'claude-fable-5.1[1m]', owned_by: 'anthropic', supported_endpoint_types: ['openai'] },
            { id: 'claude-haiku-4.5', owned_by: 'anthropic', supported_endpoint_types: ['openai'] }
        ],
        unoPricingData: {
            group_ratio: { g1: 1 },
            data: [
                { model_name: 'gpt-6-luna:free', quota_type: 0, model_ratio: 0, is_free: true },
                { model_name: 'gemini-3-flash:free', quota_type: 0, model_ratio: 0, is_free: true },
                { model_name: 'claude-haiku-4.5', quota_type: 0, model_ratio: 0.5, completion_ratio: 5, enable_groups: ['g1'], is_free: false }
            ]
        },
        xkiroModels: [
            {
                id: 'qwen/qwen3.8-omni-flash:free',
                display_name: 'Qwen3.8 Omni Flash (Free)',
                owned_by: 'qwen',
                modality: 'chat',
                access_tier: 'free',
                billing: 'free',
                context_length: 1000000,
                max_output_tokens: 65536,
                capabilities: { vision: true, tools: true, reasoning: true },
                pricing: { currency: 'USD', unit: 'per_1m_tokens', input: 0, output: 0 },
                access: { available: true }
            },
            {
                id: 'cohere/command-a-plus',
                display_name: 'Command A Plus',
                owned_by: 'cohere',
                modality: 'chat',
                access_tier: 'free',
                billing: 'free',
                context_length: 256000,
                max_output_tokens: 8192,
                capabilities: { vision: false, tools: true, reasoning: false },
                pricing: { currency: 'USD', unit: 'per_1m_tokens', input: 0, output: 0 },
                access: { available: true }
            },
            {
                id: 'openai/gpt-6.1-sol',
                display_name: 'GPT-6.1 Sol',
                owned_by: 'openai',
                modality: 'chat',
                access_tier: 'paid',
                billing: 'plan',
                pricing: { currency: 'USD', unit: 'per_1m_tokens', input: 2, output: 10 },
                access: { available: false, reason: 'payment_required' }
            }
        ],
        config: cfg
    });

    // UnoRouter free models MUST be excluded (including :free[1m])
    assert.equal(state.byCanonicalId.has('gpt-6-luna:free'), false);
    assert.equal(state.byCanonicalId.has('gemini-3-flash:free'), false);
    assert.equal(state.byCanonicalId.has('claude-haiku-5-5:free[1m]'), false);
    // Paid UnoRouter model stays
    assert.equal(state.byCanonicalId.has('claude-haiku-4.5'), true);
    // Unpriced UnoRouter [1m] model is hidden from public catalog & pricing table (never shown as Rp0!)
    const publicModelIds = new Set(getOpenAIModelList().data.map(m => m.id));
    const pricingIds = new Set(getPricingTable().models.map(m => m.id));
    assert.equal(publicModelIds.has('claude-fable-5.1[1m]'), false);
    assert.equal(pricingIds.has('claude-fable-5.1[1m]'), false);
    // AI Horde free image model stays
    assert.equal(state.byCanonicalId.has('anima-turbo:free'), true);

    // xKiro available free models MUST be ingested
    const qwen = resolveModel('qwen/qwen3.8-omni-flash:free');
    assert.ok(qwen && !qwen.passthrough);
    assert.equal(qwen.pricing.isFree, true);
    assert.equal(qwen.providers.xkiro.id, 'qwen/qwen3.8-omni-flash:free');
    assert.equal(qwen.capabilities.supportsVision, true);
    assert.equal(qwen.capabilities.supportsReasoning, true);

    // $0 xKiro model without :free upstream suffix gets canonical `:free` suffix in catalog/frontend,
    // while keeping original upstream ID in providers.xkiro.id and resolving both forms
    const cohere = resolveModel('cohere/command-a-plus');
    const cohereAlias = resolveModel('cohere/command-a-plus:free');
    assert.ok(cohere && !cohere.passthrough);
    assert.equal(cohere.id, 'cohere/command-a-plus:free');
    assert.equal(cohere.providers.xkiro.id, 'cohere/command-a-plus');
    assert.equal(cohere.pricing.isFree, true);
    assert.equal(cohereAlias.id, 'cohere/command-a-plus:free');
    assert.equal(publicModelIds.has('cohere/command-a-plus:free'), true);

    // Locked xKiro paid model (available: false) MUST be skipped
    assert.equal(state.byCanonicalId.has('openai/gpt-6.1-sol'), false);
    assert.equal(state.stats.xkiroCount, 2);
    assert.equal(state.stats.unorouterCount, 2);

    // Paid xKiro pricing parser unit test
    const paidXk = parseXkiroPricing({
        id: 'openai/gpt-6.1-sol',
        access_tier: 'paid',
        billing: 'plan',
        pricing: { currency: 'USD', unit: 'per_1m_tokens', input: 2, output: 10, cache_read: 0.1 }
    }, cfg);
    assert.equal(paidXk.isFree, false);
    assert.equal(paidXk.inputUsdPer1M, 2);
    assert.equal(paidXk.outputUsdPer1M, 10);
    assert.equal(paidXk.inputIdrPer1M, 36000);
    assert.equal(paidXk.outputIdrPer1M, 180000);
});

test('xKiro proxy & per-user free AI quota: request limit, token limit, RPM, multi-key anti-bypass, failed-call exemption & unlimited bypass', async () => {
    resetFreeQuotaStateForTest();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shiroko-xkiro-test-'));
    const dbPath = path.join(tmpDir, 'test.db');

    const xkiroCalls = [];
    let xkiroMode = 'ok';
    let tokensPerReply = 100;

    const xkiroServer = http.createServer((req, res) => {
        let raw = '';
        req.on('data', c => { raw += c; });
        req.on('end', () => {
            const body = raw ? JSON.parse(raw) : {};
            xkiroCalls.push({ url: req.url, auth: req.headers.authorization, body });

            if (xkiroMode === 'fail502') {
                res.writeHead(502, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ error: { message: 'xkiro.com backend temporarily down' } }));
            }

            if (body.stream) {
                res.writeHead(200, { 'Content-Type': 'text/event-stream' });
                res.write(`data: ${JSON.stringify({ id: 'xk-stream', choices: [{ index: 0, delta: { content: 'hi' } }] })}\n\n`);
                res.write(`data: ${JSON.stringify({ id: 'xk-stream', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 40, completion_tokens: 60, total_tokens: 100 } })}\n\n`);
                res.write('data: [DONE]\n\n');
                return res.end();
            }

            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({
                id: 'xk-chat-1',
                object: 'chat.completion',
                model: body.model,
                choices: [{ index: 0, message: { role: 'assistant', content: 'Hello from xKiro!' }, finish_reason: 'stop' }],
                usage: { prompt_tokens: Math.floor(tokensPerReply / 2), completion_tokens: Math.ceil(tokensPerReply / 2), total_tokens: tokensPerReply }
            }));
        });
    });

    await new Promise(r => xkiroServer.listen(0, '127.0.0.1', r));
    const xkPort = xkiroServer.address().port;

    const cfg = setConfigForTest({
        PORT: '0',
        ADMIN_SECRET: 'xk-admin-secret',
        REQUIRE_API_KEY: 'true',
        XKIRO_BASE_URL: `http://127.0.0.1:${xkPort}/v1`,
        XKIRO_API_KEY: 'sk-xkiro-test-key',
        FREE_AI_DAILY_REQUEST_LIMIT: '3',
        FREE_AI_DAILY_TOKEN_LIMIT: '1000',
        FREE_AI_RPM_LIMIT: '10',
        DB_PATH: dbPath
    });

    await initDb(dbPath);
    setCatalogForTest({
        unoModels: [],
        unoPricingData: null,
        xkiroModels: [
            {
                id: 'qwen/qwen3.8-omni-flash:free',
                display_name: 'Qwen3.8 Omni Flash (Free)',
                owned_by: 'qwen',
                modality: 'chat',
                access_tier: 'free',
                billing: 'free',
                context_length: 1000000,
                max_output_tokens: 8192,
                capabilities: { vision: true, tools: true, reasoning: true },
                pricing: { currency: 'USD', unit: 'per_1m_tokens', input: 0, output: 0 },
                access: { available: true }
            }
        ],
        config: cfg
    });

    const app = createApp();
    const gwServer = http.createServer(app);
    await new Promise(r => gwServer.listen(0, '127.0.0.1', r));
    const gwBase = `http://127.0.0.1:${gwServer.address().port}`;

    try {
        // User A with TWO API keys (must share ONE daily quota!)
        const userA = createUser({ email: 'usera@gmail.com', name: 'User A', emailVerified: true, balanceIdr: 0 });
        const keyA1 = createApiKey({ name: 'Key A1', userId: userA.id });
        const keyA2 = createApiKey({ name: 'Key A2', userId: userA.id });

        // User B for token-limit test
        const userB = createUser({ email: 'userb@gmail.com', name: 'User B', emailVerified: true, balanceIdr: 0 });
        const keyB = createApiKey({ name: 'Key B', userId: userB.id });

        // Unlimited owner user
        const owner = createUser({ email: 'owner@gmail.com', name: 'Owner', emailVerified: true, unlimited: true });
        const ownerKey = createApiKey({ name: 'OwnerKey', userId: owner.id });

        // 1. Failed upstream call MUST NOT count against daily quota & must sanitize xkiro name
        xkiroMode = 'fail502';
        const failRes = await fetch(`${gwBase}/v1/chat/completions`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${keyA1.api_key}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ model: 'qwen/qwen3.8-omni-flash:free', messages: [{ role: 'user', content: 'hi' }] })
        });
        assert.equal(failRes.status, 502);
        const failBody = await failRes.json();
        assert.ok(!/xkiro/i.test(failBody.error.message), `Upstream name leaked: ${failBody.error.message}`);

        // 2. Successful calls across Key A1 & Key A2 share User A's 3 req/day quota
        xkiroMode = 'ok';
        tokensPerReply = 120;
        const r1 = await fetch(`${gwBase}/v1/chat/completions`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${keyA1.api_key}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ model: 'qwen/qwen3.8-omni-flash:free', messages: [{ role: 'user', content: 'req 1' }] })
        });
        assert.equal(r1.status, 200);
        assert.equal(r1.headers.get('x-freelimit-requests-limit'), '3');
        assert.equal(r1.headers.get('x-freelimit-requests-remaining'), '2');
        assert.equal(r1.headers.get('x-freelimit-tokens-limit'), '1000');
        assert.equal(r1.headers.get('x-freelimit-tokens-remaining'), '880');

        // 2nd call via streaming on Key A2
        const r2 = await fetch(`${gwBase}/v1/chat/completions`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${keyA2.api_key}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ model: 'qwen/qwen3.8-omni-flash:free', stream: true, messages: [{ role: 'user', content: 'req 2' }] })
        });
        assert.equal(r2.status, 200);
        await r2.text();

        // 3rd call on Key A1
        const r3 = await fetch(`${gwBase}/v1/chat/completions`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${keyA1.api_key}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ model: 'qwen/qwen3.8-omni-flash:free', messages: [{ role: 'user', content: 'req 3' }] })
        });
        assert.equal(r3.status, 200);
        assert.equal(r3.headers.get('x-freelimit-requests-remaining'), '0');

        // 4th call on Key A2 MUST be blocked with 429 free_daily_request_limit_exceeded (cannot bypass with 2nd key!)
        const callsBeforeBlock = xkiroCalls.length;
        const r4 = await fetch(`${gwBase}/v1/chat/completions`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${keyA2.api_key}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ model: 'qwen/qwen3.8-omni-flash:free', messages: [{ role: 'user', content: 'req 4' }] })
        });
        assert.equal(r4.status, 429);
        const b4 = await r4.json();
        assert.equal(b4.error.code, 'free_daily_request_limit_exceeded');
        assert.equal(xkiroCalls.length, callsBeforeBlock);

        // Inspect /v1/auth/key shows exact free_quota
        const keyInfoRes = await fetch(`${gwBase}/v1/auth/key`, {
            headers: { Authorization: `Bearer ${keyA1.api_key}` }
        });
        assert.equal(keyInfoRes.status, 200);
        const keyInfo = await keyInfoRes.json();
        assert.equal(keyInfo.data.free_quota.requests_used, 3);
        assert.equal(keyInfo.data.free_quota.requests_remaining, 0);
        assert.equal(keyInfo.data.free_quota.tokens_used, 340);

        // 3. Admin per-user override increases User A's limit to 5 -> 4th call succeeds!
        const adminPatch = await fetch(`${gwBase}/admin/users/${userA.id}`, {
            method: 'PATCH',
            headers: { 'x-admin-secret': 'xk-admin-secret', 'Content-Type': 'application/json' },
            body: JSON.stringify({ free_daily_request_limit: 5 })
        });
        assert.equal(adminPatch.status, 200);
        const r4After = await fetch(`${gwBase}/v1/chat/completions`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${keyA2.api_key}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ model: 'qwen/qwen3.8-omni-flash:free', messages: [{ role: 'user', content: 'req 4 allowed' }] })
        });
        assert.equal(r4After.status, 200);

        // 4. Token limit enforcement on User B (1000 tokens/day)
        tokensPerReply = 1050;
        const b1 = await fetch(`${gwBase}/v1/chat/completions`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${keyB.api_key}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ model: 'qwen/qwen3.8-omni-flash:free', messages: [{ role: 'user', content: 'big reply' }] })
        });
        assert.equal(b1.status, 200);
        // Verify max_tokens sent to xKiro was clamped to remaining token budget (1000)
        const lastCallBody = xkiroCalls[xkiroCalls.length - 1].body;
        assert.ok(lastCallBody.max_tokens <= 1000, `Expected max_tokens <= 1000, got ${lastCallBody.max_tokens}`);

        const b2 = await fetch(`${gwBase}/v1/chat/completions`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${keyB.api_key}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ model: 'qwen/qwen3.8-omni-flash:free', messages: [{ role: 'user', content: 'second call' }] })
        });
        assert.equal(b2.status, 429);
        assert.equal((await b2.json()).error.code, 'free_daily_token_limit_exceeded');

        // 5. Unlimited owner bypasses both request and token limits
        tokensPerReply = 2000;
        for (let k = 0; k < 4; k++) {
            const ownRes = await fetch(`${gwBase}/v1/chat/completions`, {
                method: 'POST',
                headers: { Authorization: `Bearer ${ownerKey.api_key}`, 'Content-Type': 'application/json' },
                body: JSON.stringify({ model: 'qwen/qwen3.8-omni-flash:free', messages: [{ role: 'user', content: `owner ${k}` }] })
            });
            assert.equal(ownRes.status, 200);
        }

        // Verify xKiro Authorization header was used
        assert.ok(xkiroCalls.every(c => c.auth === 'Bearer sk-xkiro-test-key'));
    } finally {
        gwServer.close();
        xkiroServer.close();
        flushDb();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});
