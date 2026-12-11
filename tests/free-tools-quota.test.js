const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { setConfigForTest } = require('../src/config/env');
const { setCatalogForTest } = require('../src/services/model-catalog.service');
const { resetFreeQuotaStateForTest } = require('../src/services/free-quota.service');
const { initDb, createUser, createApiKey, verifyApiKey, flushDb } = require('../src/db/database');
const { createApp } = require('../src/server');

test('Free tools daily quota: Rp0 access, multi-key anti-bypass, failed-call exemption, RPM, AI quota isolation, PAYG overflow, admin override & unlimited bypass', async () => {
    resetFreeQuotaStateForTest();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shiroko-free-tools-test-'));
    const dbPath = path.join(tmpDir, 'test.db');

    const xkiroServer = http.createServer((req, res) => {
        let raw = '';
        req.on('data', c => { raw += c; });
        req.on('end', () => {
            const body = raw ? JSON.parse(raw) : {};
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({
                id: 'xk-isolation-1',
                object: 'chat.completion',
                model: body.model,
                choices: [{ index: 0, message: { role: 'assistant', content: 'AI reply' }, finish_reason: 'stop' }],
                usage: { prompt_tokens: 20, completion_tokens: 30, total_tokens: 50 }
            }));
        });
    });

    await new Promise(r => xkiroServer.listen(0, '127.0.0.1', r));
    const xkPort = xkiroServer.address().port;

    const cfg = setConfigForTest({
        PORT: '0',
        ADMIN_SECRET: 'ft-admin-secret',
        REQUIRE_API_KEY: 'true',
        TOOL_PRICE_IDR: 'auto',
        TOOL_PRICE_MULTIPLIER: '1',
        XKIRO_BASE_URL: `http://127.0.0.1:${xkPort}/v1`,
        XKIRO_API_KEY: 'sk-xkiro-test-key',
        FREE_AI_DAILY_REQUEST_LIMIT: '2',
        FREE_AI_DAILY_TOKEN_LIMIT: '1000',
        FREE_AI_RPM_LIMIT: '10',
        FREE_TOOLS_DAILY_REQUEST_LIMIT: '3',
        FREE_TOOLS_RPM_LIMIT: '20',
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
        // Free user (Rp0 balance) with TWO API keys (must share ONE daily tools quota)
        const freeUser = createUser({ email: 'freetools@gmail.com', name: 'Free User', emailVerified: true, balanceIdr: 0 });
        const freeKey1 = createApiKey({ name: 'Free Key 1', userId: freeUser.id });
        const freeKey2 = createApiKey({ name: 'Free Key 2', userId: freeUser.id });

        // Paid user (Rp5 balance) -> gets free tools first, then seamlessly overflows to PAYG
        const paidUser = createUser({ email: 'paidtools@gmail.com', name: 'Paid User', emailVerified: true, balanceIdr: 5 });
        const paidKey = createApiKey({ name: 'Paid Key', userId: paidUser.id });

        // Unlimited owner -> bypasses both daily limit & balance
        const owner = createUser({ email: 'ownertools@gmail.com', name: 'Owner', emailVerified: true, unlimited: true });
        const ownerKey = createApiKey({ name: 'Owner Key', userId: owner.id });

        // 1. /health exposes both free_ai_limits and free_tools_limits
        const healthRes = await fetch(`${gwBase}/health`);
        assert.equal(healthRes.status, 200);
        const healthJson = await healthRes.json();
        assert.equal(healthJson.free_ai_limits.daily_requests, 2);
        assert.equal(healthJson.free_tools_limits.daily_requests, 3);
        assert.equal(healthJson.free_tools_limits.rpm, 20);

        // 2. /v1/tools exposes free_tools_quota
        const catRes = await fetch(`${gwBase}/v1/tools`, {
            headers: { Authorization: `Bearer ${freeKey1.api_key}` }
        });
        assert.equal(catRes.status, 200);
        const catJson = await catRes.json();
        assert.equal(catJson.free_tools_quota.requests_limit, 3);
        assert.equal(catJson.free_tools_quota.requests_remaining, 3);

        // 3. Failed tool call (400 invalid input) MUST NOT consume daily free tools quota
        const badRes = await fetch(`${gwBase}/v1/tools/math`, {
            headers: { Authorization: `Bearer ${freeKey1.api_key}` }
        });
        assert.equal(badRes.status, 400);

        // 4. Rp0 user gets 3 free tool requests across Key 1 & Key 2
        const t1 = await fetch(`${gwBase}/v1/tools/math?expr=${encodeURIComponent('2+2')}`, {
            headers: { Authorization: `Bearer ${freeKey1.api_key}` }
        });
        assert.equal(t1.status, 200);
        assert.equal(t1.headers.get('x-shiroko-cost-idr'), '0');
        assert.equal(t1.headers.get('x-shiroko-billing-mode'), 'free_tools_quota');
        assert.equal(t1.headers.get('x-freetools-requests-limit'), '3');
        assert.equal(t1.headers.get('x-freetools-requests-remaining'), '2');
        const t1Body = await t1.json();
        assert.equal(t1Body.cost_idr, 0);
        assert.equal(t1Body.free_quota_used, true);

        const t2 = await fetch(`${gwBase}/v1/tools/math?expr=${encodeURIComponent('3*3')}`, {
            headers: { Authorization: `Bearer ${freeKey2.api_key}` }
        });
        assert.equal(t2.status, 200);
        assert.equal(t2.headers.get('x-freetools-requests-remaining'), '1');

        const t3 = await fetch(`${gwBase}/v1/tools/math?expr=${encodeURIComponent('4+4')}`, {
            headers: { Authorization: `Bearer ${freeKey1.api_key}` }
        });
        assert.equal(t3.status, 200);
        assert.equal(t3.headers.get('x-freetools-requests-remaining'), '0');

        // 5. 4th tool call on Key 2 MUST be blocked with 429 free_tools_daily_limit_exceeded (anti-bypass!)
        const t4 = await fetch(`${gwBase}/v1/tools/math?expr=${encodeURIComponent('5+5')}`, {
            headers: { Authorization: `Bearer ${freeKey2.api_key}` }
        });
        assert.equal(t4.status, 429);
        const t4Body = await t4.json();
        assert.equal(t4Body.error.code, 'free_tools_daily_limit_exceeded');
        assert.ok(Number(t4.headers.get('retry-after')) >= 1);

        // 6. STRICT ISOLATION: exhausting Free Tools quota MUST NOT consume Free AI quota!
        const aiRes = await fetch(`${gwBase}/v1/chat/completions`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${freeKey1.api_key}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ model: 'qwen/qwen3.8-omni-flash:free', messages: [{ role: 'user', content: 'hello' }] })
        });
        assert.equal(aiRes.status, 200);
        assert.equal(aiRes.headers.get('x-freelimit-requests-limit'), '2');
        assert.equal(aiRes.headers.get('x-freelimit-requests-remaining'), '1');

        // Inspect /v1/auth/key & /api/usage: both quotas tracked independently
        const keyInfoRes = await fetch(`${gwBase}/v1/auth/key`, {
            headers: { Authorization: `Bearer ${freeKey1.api_key}` }
        });
        assert.equal(keyInfoRes.status, 200);
        const keyInfo = await keyInfoRes.json();
        assert.equal(keyInfo.data.free_quota.requests_used, 1);
        assert.equal(keyInfo.data.free_quota.requests_remaining, 1);
        assert.equal(keyInfo.data.free_tools_quota.requests_used, 3);
        assert.equal(keyInfo.data.free_tools_quota.requests_remaining, 0);

        const usageRes = await fetch(`${gwBase}/api/usage`, {
            headers: { Authorization: `Bearer ${freeKey1.api_key}` }
        });
        assert.equal(usageRes.status, 200);
        const usageJson = await usageRes.json();
        assert.equal(usageJson.free_tools_quota.requests_used, 3);
        assert.equal(usageJson.free_tools_quota.requests_remaining, 0);

        // 7. Admin per-user override increases free_tools_daily_request_limit to 4 -> next tool call succeeds free!
        const adminPatch = await fetch(`${gwBase}/admin/users/${freeUser.id}`, {
            method: 'PATCH',
            headers: { 'x-admin-secret': 'ft-admin-secret', 'Content-Type': 'application/json' },
            body: JSON.stringify({ free_tools_daily_request_limit: 4 })
        });
        assert.equal(adminPatch.status, 200);
        const adminPatchJson = await adminPatch.json();
        assert.equal(adminPatchJson.free_tools_daily_request_limit, 4);

        const t4After = await fetch(`${gwBase}/v1/tools/math?expr=${encodeURIComponent('6+6')}`, {
            headers: { Authorization: `Bearer ${freeKey2.api_key}` }
        });
        assert.equal(t4After.status, 200);
        assert.equal(t4After.headers.get('x-shiroko-cost-idr'), '0');
        assert.equal(t4After.headers.get('x-freetools-requests-remaining'), '0');

        // 8. Admin sets free_tools_daily_request_limit to 0 -> Rp0 user gets 402 insufficient_balance
        const disablePatch = await fetch(`${gwBase}/admin/users/${freeUser.id}`, {
            method: 'PATCH',
            headers: { 'x-admin-secret': 'ft-admin-secret', 'Content-Type': 'application/json' },
            body: JSON.stringify({ free_tools_daily_request_limit: 0 })
        });
        assert.equal(disablePatch.status, 200);
        const disabledCall = await fetch(`${gwBase}/v1/tools/math?expr=${encodeURIComponent('7+7')}`, {
            headers: { Authorization: `Bearer ${freeKey1.api_key}` }
        });
        assert.equal(disabledCall.status, 402);
        assert.equal((await disabledCall.json()).error.code, 'insufficient_balance');

        // 9. Paid user (Rp5 balance): first 3 tool calls are FREE (balance stays Rp5), 4th seamlessly overflows to PAYG (deducts Rp0.5 -> Rp4.5)
        for (let i = 0; i < 3; i++) {
            const pRes = await fetch(`${gwBase}/v1/tools/math?expr=${encodeURIComponent(`1+${i}`)}`, {
                headers: { Authorization: `Bearer ${paidKey.api_key}` }
            });
            assert.equal(pRes.status, 200);
            assert.equal(pRes.headers.get('x-shiroko-cost-idr'), '0');
            assert.equal(pRes.headers.get('x-shiroko-billing-mode'), 'free_tools_quota');
        }
        assert.equal(verifyApiKey(paidKey.api_key).balance_idr, 5);

        const pOverflow = await fetch(`${gwBase}/v1/tools/math?expr=${encodeURIComponent('10+10')}`, {
            headers: { Authorization: `Bearer ${paidKey.api_key}` }
        });
        assert.equal(pOverflow.status, 200);
        assert.equal(pOverflow.headers.get('x-shiroko-cost-idr'), '0.5');
        assert.equal(pOverflow.headers.get('x-shiroko-billing-mode'), 'payg');
        assert.equal(verifyApiKey(paidKey.api_key).balance_idr, 4.5);

        // 10. Unlimited owner bypasses daily limit completely
        for (let k = 0; k < 5; k++) {
            const oRes = await fetch(`${gwBase}/v1/tools/math?expr=${encodeURIComponent(`2+${k}`)}`, {
                headers: { Authorization: `Bearer ${ownerKey.api_key}` }
            });
            assert.equal(oRes.status, 200);
            assert.equal(oRes.headers.get('x-shiroko-billing-mode'), 'unlimited');
        }

        // 11. Free Tools RPM limit enforcement on Rp0 user
        resetFreeQuotaStateForTest();
        setConfigForTest({
            PORT: '0',
            ADMIN_SECRET: 'ft-admin-secret',
            REQUIRE_API_KEY: 'true',
            TOOL_PRICE_IDR: 'auto',
            TOOL_PRICE_MULTIPLIER: '1',
            FREE_TOOLS_DAILY_REQUEST_LIMIT: '50',
            FREE_TOOLS_RPM_LIMIT: '2',
            DB_PATH: dbPath
        });
        const rpmUser = createUser({ email: 'rpmtools@gmail.com', name: 'RPM User', emailVerified: true, balanceIdr: 0 });
        const rpmKey = createApiKey({ name: 'RPM Key', userId: rpmUser.id });

        assert.equal((await fetch(`${gwBase}/v1/tools/math?expr=${encodeURIComponent('1+1')}`, { headers: { Authorization: `Bearer ${rpmKey.api_key}` } })).status, 200);
        assert.equal((await fetch(`${gwBase}/v1/tools/math?expr=${encodeURIComponent('1+2')}`, { headers: { Authorization: `Bearer ${rpmKey.api_key}` } })).status, 200);
        const rpmBlocked = await fetch(`${gwBase}/v1/tools/math?expr=${encodeURIComponent('1+3')}`, { headers: { Authorization: `Bearer ${rpmKey.api_key}` } });
        assert.equal(rpmBlocked.status, 429);
        assert.equal((await rpmBlocked.json()).error.code, 'free_tools_rate_limit_exceeded');
    } finally {
        gwServer.close();
        xkiroServer.close();
        flushDb();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});
