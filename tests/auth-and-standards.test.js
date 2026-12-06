const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { setConfigForTest } = require('../src/config/env');
const { initDb, flushDb, updateUser, getUserById } = require('../src/db/database');
const { setCatalogForTest } = require('../src/services/model-catalog.service');
const { setGoogleOAuthFetcherForTest } = require('../src/services/auth.service');
const { calcCrc16, makeDynamicQris, setBotWebhookFetcherForTest } = require('../src/services/qris.service');
const { isSafeExternalUrl } = require('../src/services/upstream.service');
const { createApp } = require('../src/server');

function extractCookieHeader(setCookieHeaders = []) {
    return setCookieHeaders
        .map(raw => String(raw).split(';')[0].trim())
        .filter(Boolean)
        .join('; ');
}

function getSetCookies(res) {
    if (typeof res.headers.getSetCookie === 'function') {
        return res.headers.getSetCookie();
    }
    const single = res.headers.get('set-cookie');
    return single ? [single] : [];
}

test('auth flows: Google-only OAuth PKCE + disabled manual auth + session + user self-service keys & isolation', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shiroko-auth-test-'));
    const dbPath = path.join(tmpDir, 'auth.db');
    let currentGoogleProfile = {
        sub: 'google-sub-12345',
        email: 'googleuser@gmail.com',
        email_verified: true,
        name: 'Google Sensei',
        picture: 'https://example.com/avatar.png'
    };

    setGoogleOAuthFetcherForTest(async (url) => {
        if (url.includes('oauth2.googleapis.com/token')) {
            return {
                ok: true,
                status: 200,
                json: async () => ({ access_token: 'mock-google-access-token' })
            };
        }
        if (url.includes('openidconnect.googleapis.com/v1/userinfo')) {
            return {
                ok: true,
                status: 200,
                json: async () => currentGoogleProfile
            };
        }
        throw new Error(`Unexpected Google URL: ${url}`);
    });

    setConfigForTest({
        PORT: '0',
        ADMIN_SECRET: 'adm-test-secret',
        REQUIRE_API_KEY: 'true',
        NEW_USER_BONUS_IDR: '5000',
        GOOGLE_CLIENT_ID: 'mock-google-client-id',
        GOOGLE_CLIENT_SECRET: 'mock-google-client-secret',
        DB_PATH: dbPath
    });

    await initDb(dbPath);
    const app = createApp();
    const server = http.createServer(app);
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;

    try {
        // 1. Auth config reports google_only
        const cfgRes = await fetch(`${base}/api/auth/config`);
        assert.equal(cfgRes.status, 200);
        const cfgJson = await cfgRes.json();
        assert.equal(cfgJson.authMode, 'google_only');
        assert.equal(cfgJson.googleEnabled, true);

        // 2. Manual register & login endpoints are disabled (403 google_only_auth)
        const regRes = await fetch(`${base}/api/auth/register`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: 'Shiroko User', email: 'shiroko.user@gmail.com', password: 'Password123' })
        });
        assert.equal(regRes.status, 403);
        assert.equal((await regRes.json()).error.code, 'google_only_auth');

        const loginRes = await fetch(`${base}/api/auth/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email: 'shiroko.user@gmail.com', password: 'Password123' })
        });
        assert.equal(loginRes.status, 403);
        assert.equal((await loginRes.json()).error.code, 'google_only_auth');

        // 3. Google OAuth PKCE initiation & callback for User 1
        const gInit1 = await fetch(`${base}/api/auth/google`, { redirect: 'manual' });
        assert.equal(gInit1.status, 302);
        const gLoc1 = new URL(gInit1.headers.get('location'));
        assert.equal(gLoc1.hostname, 'accounts.google.com');
        const state1 = gLoc1.searchParams.get('state');
        assert.ok(state1);
        assert.equal(gLoc1.searchParams.get('code_challenge_method'), 'S256');
        const oauthCookie1 = extractCookieHeader(getSetCookies(gInit1));

        const gCb1 = await fetch(
            `${base}/api/auth/google/callback?code=mock-auth-code&state=${encodeURIComponent(state1)}`,
            { redirect: 'manual', headers: { Cookie: oauthCookie1 } }
        );
        assert.equal(gCb1.status, 302);
        assert.equal(gCb1.headers.get('location'), '/?auth_success=google#console');
        const sessionCookie1 = extractCookieHeader(getSetCookies(gCb1));
        assert.match(sessionCookie1, /shiroko_session=/);

        // 4. /api/auth/me returns authenticated Google user with welcome bonus
        const meRes = await fetch(`${base}/api/auth/me`, { headers: { Cookie: sessionCookie1 } });
        assert.equal(meRes.status, 200);
        const meJson = await meRes.json();
        assert.equal(meJson.authenticated, true);
        assert.equal(meJson.user.email, 'googleuser@gmail.com');
        assert.equal(meJson.user.has_google, true);
        assert.equal(meJson.user.balance_idr, 5000);

        // 4b. /api/pricing requires login/auth and returns model catalog when authenticated
        const unauthPricing = await fetch(`${base}/api/pricing`);
        assert.equal(unauthPricing.status, 401);

        const authPricing = await fetch(`${base}/api/pricing`, { headers: { Cookie: sessionCookie1 } });
        assert.equal(authPricing.status, 200);
        const pricingJson = await authPricing.json();
        assert.ok(Array.isArray(pricingJson.models));

        // 4c. Google OAuth supports safe ?next=models redirect
        const gInitModels = await fetch(`${base}/api/auth/google?next=models`, { redirect: 'manual' });
        assert.equal(gInitModels.status, 302);
        const stateModels = new URL(gInitModels.headers.get('location')).searchParams.get('state');
        const gCbModels = await fetch(
            `${base}/api/auth/google/callback?code=mock-code-models&state=${encodeURIComponent(stateModels)}`,
            { redirect: 'manual', headers: { Cookie: extractCookieHeader(getSetCookies(gInitModels)) } }
        );
        assert.equal(gCbModels.status, 302);
        assert.equal(gCbModels.headers.get('location'), '/?auth_success=google#models');

        // 5. User self-service API key creation
        const createKeyRes = await fetch(`${base}/api/user/keys`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: sessionCookie1 },
            body: JSON.stringify({ name: 'Laptop Key', credit_limit_idr: 1500, rate_limit_rpm: 999 })
        });
        assert.equal(createKeyRes.status, 201);
        const userKeyData = await createKeyRes.json();
        assert.ok(userKeyData.api_key.startsWith('sk-shiroko-'));
        assert.equal(userKeyData.credit_limit_idr, 1500);
        assert.equal(userKeyData.rate_limit_rpm, 120); // non-admin capped at 120

        // 6. User 2 signs in with Google -> verify cross-user key isolation
        currentGoogleProfile = {
            sub: 'google-sub-99999',
            email: 'seconduser@gmail.com',
            email_verified: true,
            name: 'Second Sensei',
            picture: 'https://example.com/avatar2.png'
        };
        const gInit2 = await fetch(`${base}/api/auth/google`, { redirect: 'manual' });
        const state2 = new URL(gInit2.headers.get('location')).searchParams.get('state');
        const gCb2 = await fetch(
            `${base}/api/auth/google/callback?code=mock-code-2&state=${encodeURIComponent(state2)}`,
            { redirect: 'manual', headers: { Cookie: extractCookieHeader(getSetCookies(gInit2)) } }
        );
        const sessionCookie2 = extractCookieHeader(getSetCookies(gCb2));
        const isolateDel = await fetch(`${base}/api/user/keys/${encodeURIComponent(userKeyData.id)}`, {
            method: 'DELETE',
            headers: { Cookie: sessionCookie2 }
        });
        assert.equal(isolateDel.status, 404);

        // 7. Logout revokes session
        const logoutRes = await fetch(`${base}/api/auth/logout`, {
            method: 'POST',
            headers: { Cookie: sessionCookie1 }
        });
        assert.equal(logoutRes.status, 200);
        const meAfterLogout = await fetch(`${base}/api/auth/me`, { headers: { Cookie: sessionCookie1 } });
        assert.equal((await meAfterLogout.json()).authenticated, false);

        updateUser(meJson.user.id, { balance_idr: 0 });
    } finally {
        setGoogleOAuthFetcherForTest(null);
        flushDb();
        await new Promise(r => server.close(r));
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('OpenRouter + UnoRouter standards, Anthropic SSE/errors, multi-key retry, image n>1 & balance guards', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shiroko-std-test-'));
    const dbPath = path.join(tmpDir, 'std.db');
    const unoRequests = [];
    const tmRequests = [];

    const unoServer = http.createServer((req, res) => {
        let raw = '';
        req.on('data', c => { raw += c; });
        req.on('end', () => {
            const body = raw ? JSON.parse(raw) : {};
            const auth = req.headers.authorization || req.headers['x-api-key'] || '';
            unoRequests.push({ url: req.url, auth, body });

            // Multi-key retry: key1 returns 429, key2 succeeds
            if (auth.includes('uno-key-1')) {
                res.writeHead(429, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ error: { message: 'Rate limited on key 1 at unorouter.com' } }));
            }

            if (req.url === '/v1/messages') {
                if (body.stream) {
                    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
                    res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'msg_1', usage: { input_tokens: 1000, cache_read_input_tokens: 500 } } })}\n\n`);
                    res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hi!' } })}\n\n`);
                    res.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 200 } })}\n\n`);
                    res.write(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
                    return res.end();
                }
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({
                    id: 'msg_1',
                    type: 'message',
                    content: [{ type: 'text', text: 'Hello Anthropic' }],
                    usage: { input_tokens: 100, output_tokens: 50 }
                }));
            }

            if (req.url === '/v1/chat/completions') {
                if (body.stream) {
                    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
                    res.write(`data: ${JSON.stringify({ id: 'chat-1', choices: [{ index: 0, delta: { content: 'ok' } }] })}\n\n`);
                    res.write(`data: ${JSON.stringify({ id: 'chat-1', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 } })}\n\n`);
                    res.write('data: [DONE]\n\n');
                    return res.end();
                }
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({
                    id: 'chat-uno',
                    choices: [{ index: 0, message: { role: 'assistant', content: 'from uno' } }],
                    usage: { prompt_tokens: 1000, completion_tokens: 500, total_tokens: 1500 }
                }));
            }

            if (req.url === '/v1/images/generations') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({
                    created: 1700000000,
                    data: [
                        { b64_json: Buffer.from('img1').toString('base64') },
                        { b64_json: Buffer.from('img2').toString('base64') }
                    ]
                }));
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
            tmRequests.push({ url: req.url, body });
            if (req.url === '/v1/chat/completions') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({
                    id: 'chat-tm',
                    choices: [{ index: 0, message: { role: 'assistant', content: 'from tokenmurah' } }],
                    usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 }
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
        ADMIN_SECRET: 'adm-std',
        REQUIRE_API_KEY: 'true',
        UNOROUTER_BASE_URL: `http://127.0.0.1:${unoPort}/v1`,
        UNOROUTER_API_KEY: 'uno-key-1,uno-key-2',
        TOKENMURAH_BASE_URL: `http://127.0.0.1:${tmPort}/v1`,
        TOKENMURAH_API_KEY: 'tm-key-1',
        USD_TO_IDR: '16500',
        UNIFIED_PRICE_STRATEGY: 'max',
        PRICE_MARKUP: '1.0',
        DB_PATH: dbPath
    });

    await initDb(dbPath);
    setCatalogForTest({
        unoModels: [
            { id: 'anthropic/claude-sonnet-4.5', owned_by: 'anthropic', supported_endpoint_types: ['openai', 'anthropic'] },
            { id: 'gpt-image-2', owned_by: 'openai', supported_endpoint_types: ['image-generation'] }
        ],
        unoPricingData: {
            group_ratio: { g1: 1 },
            data: [
                { model_name: 'anthropic/claude-sonnet-4.5', quota_type: 0, model_ratio: 1, completion_ratio: 2, enable_groups: ['g1'] },
                { model_name: 'gpt-image-2', quota_type: 1, model_price: 0.01, enable_groups: ['g1'] }
            ]
        },
        tmRegularModels: [
            {
                id: 'claude-sonnet-4.5',
                key_tier: 'performance',
                pricing: { charge_type: 'per_token', input_per_mtoken_idr: 33000, output_per_mtoken_idr: 66000 }
            }
        ],
        config: cfg
    });

    const app = createApp();
    const gwServer = http.createServer(app);
    await new Promise(r => gwServer.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${gwServer.address().port}`;

    // Verify SSRF block helper
    assert.equal(isSafeExternalUrl('http://127.0.0.1/secret.png', cfg), false);
    assert.equal(isSafeExternalUrl('http://169.254.169.254/latest/meta-data/', cfg), false);
    assert.equal(isSafeExternalUrl('https://cdn.example.com/image.png', cfg), true);

    try {
        // Create verified user with 0 balance & API key, plus funded user
        const { createUser, createApiKey } = require('../src/db/database');
        const zeroUser = createUser({ email: 'zero@gmail.com', name: 'Zero', emailVerified: true, balanceIdr: 0 });
        const zeroKey = createApiKey({ name: 'ZeroKey', userId: zeroUser.id });

        const richUser = createUser({ email: 'rich@gmail.com', name: 'Rich', emailVerified: true, balanceIdr: 5000 });
        const limitedKey = createApiKey({ name: 'LimitedKey', userId: richUser.id, creditLimitIdr: 300 });

        // 1. Regression: balance 0 MUST be blocked on /v1/images/edits (multipart) and /v1/images/generations (omitted model)
        const form = new FormData();
        form.append('prompt', 'edit');
        form.append('model', 'gpt-image-2');
        form.append('image', new Blob([Buffer.from('png')], { type: 'image/png' }), 'a.png');
        const editBlocked = await fetch(`${base}/v1/images/edits`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${zeroKey.api_key}` },
            body: form
        });
        assert.equal(editBlocked.status, 402);

        const genDefaultBlocked = await fetch(`${base}/v1/images/generations`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${zeroKey.api_key}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ prompt: 'a cat' })
        });
        assert.equal(genDefaultBlocked.status, 402);

        // 2. OpenRouter model detail with slash ID + OpenRouter metadata fields
        const modelRes = await fetch(`${base}/v1/models/anthropic/claude-sonnet-4.5`, {
            headers: { Authorization: `Bearer ${limitedKey.api_key}` }
        });
        assert.equal(modelRes.status, 200);
        const modelJson = await modelRes.json();
        assert.equal(modelJson.id, 'anthropic/claude-sonnet-4.5');
        assert.ok(modelJson.context_length >= 128000);
        assert.ok(modelJson.architecture?.modality);
        assert.ok(modelJson.top_provider?.max_completion_tokens);
        assert.ok(Array.isArray(modelJson.supported_parameters));
        assert.ok(modelJson.pricing.prompt !== undefined);

        // 3. Anthropic /v1/messages error format check (missing auth -> 401 Anthropic error format)
        const anthUnauth = await fetch(`${base}/v1/messages`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ model: 'anthropic/claude-sonnet-4.5', messages: [{ role: 'user', content: 'hi' }] })
        });
        assert.equal(anthUnauth.status, 401);
        const anthErr = await anthUnauth.json();
        assert.equal(anthErr.type, 'error');
        assert.equal(anthErr.error.type, 'authentication_error');

        // 4. Multi-key retry within UnoRouter (key1 -> 429, key2 -> 200) + stream_options.include_usage injection + rate limit headers
        const streamChat = await fetch(`${base}/v1/chat/completions`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${limitedKey.api_key}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({
                model: 'anthropic/claude-sonnet-4.5',
                stream: true,
                messages: [{ role: 'user', content: 'hi' }]
            })
        });
        assert.equal(streamChat.status, 200);
        assert.ok(streamChat.headers.get('x-ratelimit-reset'));
        const genIdChat = streamChat.headers.get('x-shiroko-generation-id');
        assert.match(genIdChat, /^gen_/);
        await streamChat.text();

        // Check that key1 failed 429 and key2 succeeded on UnoRouter, and stream_options was injected
        assert.ok(unoRequests.some(r => r.auth.includes('uno-key-1')));
        const key2Req = unoRequests.find(r => r.auth.includes('uno-key-2') && r.url === '/v1/chat/completions');
        assert.equal(key2Req.body.stream_options?.include_usage, true);

        // 5. Anthropic SSE captures message_start input_tokens + cache_read_input_tokens + message_delta output_tokens
        const anthStream = await fetch(`${base}/v1/messages`, {
            method: 'POST',
            headers: { 'x-api-key': limitedKey.api_key, 'Content-Type': 'application/json' },
            body: JSON.stringify({
                model: 'anthropic/claude-sonnet-4.5',
                stream: true,
                messages: [{ role: 'user', content: 'hello' }]
            })
        });
        assert.equal(anthStream.status, 200);
        const anthGenId = anthStream.headers.get('x-shiroko-generation-id');
        await anthStream.text();

        // Lookup generation via OpenRouter /v1/generation?id=...
        const genLookup = await fetch(`${base}/v1/generation?id=${encodeURIComponent(anthGenId)}`, {
            headers: { Authorization: `Bearer ${limitedKey.api_key}` }
        });
        assert.equal(genLookup.status, 200);
        const genData = (await genLookup.json()).data;
        assert.equal(genData.tokens_prompt, 1500); // 1000 uncached + 500 cached
        assert.equal(genData.native_tokens_cached, 500);
        assert.equal(genData.tokens_completion, 200);

        // 6. OpenRouter body `provider: { order: ['failover'] }` routing (internal failover node, zero upstream name leak)
        const tmRouted = await fetch(`${base}/api/v1/chat/completions`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${limitedKey.api_key}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({
                model: 'anthropic/claude-sonnet-4.5',
                provider: { order: ['failover'], allow_fallbacks: false },
                messages: [{ role: 'user', content: 'route to tm' }]
            })
        });
        assert.equal(tmRouted.status, 200);
        assert.equal(tmRouted.headers.get('x-shiroko-provider'), null);
        assert.equal(tmRouted.headers.get('x-shiroko-upstream-model'), null);
        assert.equal(tmRouted.headers.get('x-shiroko-route'), 'primary');
        const tmSentBody = tmRequests[tmRequests.length - 1].body;
        assert.equal(tmSentBody.provider, undefined); // gateway-only field stripped
        assert.equal(tmSentBody.messages[0].content, 'route to tm');

        // 7. Image n=2 billed 2x (0.01 * 16500 = 165 IDR/img => 330 IDR for 2)
        const imgN2 = await fetch(`${base}/v1/images/generations`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${limitedKey.api_key}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ model: 'gpt-image-2', prompt: 'two cats', n: 2 })
        });
        assert.equal(imgN2.status, 200);
        assert.equal(Number(imgN2.headers.get('x-shiroko-cost-idr')), 330);
        const imgN2Json = await imgN2.json();
        assert.equal(imgN2Json.data.length, 2);

        // 8. Key credit_limit_idr (300 IDR) now exceeded -> next paid request returns 402
        const overLimitRes = await fetch(`${base}/v1/chat/completions`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${limitedKey.api_key}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ model: 'anthropic/claude-sonnet-4.5', messages: [{ role: 'user', content: 'over' }] })
        });
        assert.equal(overLimitRes.status, 402);
        const overJson = await overLimitRes.json();
        assert.equal(overJson.error.code, 'key_credit_limit_exceeded');

        // 9. OpenRouter /api/v1/auth/key, /v1/credits, UnoRouter /v1/dashboard/billing/*, /openapi.json & CORS exposed headers
        const keyInfoRes = await fetch(`${base}/api/v1/auth/key`, {
            headers: { Authorization: `Bearer ${limitedKey.api_key}`, Origin: 'https://client.example.com' }
        });
        assert.equal(keyInfoRes.status, 200);
        assert.match(keyInfoRes.headers.get('access-control-expose-headers') || '', /x-shiroko-generation-id/i);
        const keyInfoJson = await keyInfoRes.json();
        assert.equal(keyInfoJson.data.label, 'LimitedKey');
        assert.ok(keyInfoJson.data.usage_idr >= 330);

        const creditsRes = await fetch(`${base}/v1/credits`, {
            headers: { Authorization: `Bearer ${limitedKey.api_key}` }
        });
        assert.equal(creditsRes.status, 200);

        const subRes = await fetch(`${base}/v1/dashboard/billing/subscription`, {
            headers: { Authorization: `Bearer ${limitedKey.api_key}` }
        });
        assert.equal(subRes.status, 200);
        assert.equal((await subRes.json()).object, 'billing_subscription');

        const billingUsageRes = await fetch(`${base}/v1/dashboard/billing/usage`, {
            headers: { Authorization: `Bearer ${limitedKey.api_key}` }
        });
        assert.equal(billingUsageRes.status, 200);
        assert.ok(Array.isArray((await billingUsageRes.json()).daily_costs));

        const openapiRes = await fetch(`${base}/openapi.json`);
        assert.equal(openapiRes.status, 200);
        const spec = await openapiRes.json();
        assert.equal(spec.openapi, '3.1.0');
        assert.ok(spec.paths['/chat/completions']);
        assert.ok(spec.paths['/generation']);

        // 10. White-label, no-em-dash & no-emoji checks across public files, headers, and public endpoints
        const leakRegex = /unorouter|tokenmurah/i;
        const emDashRegex = /\u2014/;
        const emojiRegex = /\p{Extended_Pictographic}/u;
        for (const publicFile of ['index.html', 'app.js', 'styles.css']) {
            const content = fs.readFileSync(path.join(__dirname, '..', 'public', publicFile), 'utf8');
            assert.equal(leakRegex.test(content), false, `Found upstream provider leak in public/${publicFile}`);
            assert.equal(emDashRegex.test(content), false, `Found em-dash in public/${publicFile}`);
            assert.equal(emojiRegex.test(content), false, `Found emoji in public/${publicFile}`);
        }

        const publicEndpoints = [
            { url: `${base}/health`, headers: {} },
            { url: `${base}/api`, headers: {} },
            { url: `${base}/openapi.json`, headers: {} },
            { url: `${base}/api/pricing`, headers: { Authorization: `Bearer ${limitedKey.api_key}` } },
            { url: `${base}/v1/models`, headers: { Authorization: `Bearer ${limitedKey.api_key}` } },
            { url: `${base}/v1/models/anthropic/claude-sonnet-4.5`, headers: { Authorization: `Bearer ${limitedKey.api_key}` } },
            { url: `${base}/v1/generation?id=${encodeURIComponent(anthGenId)}`, headers: { Authorization: `Bearer ${limitedKey.api_key}` } },
            { url: `${base}/api/usage`, headers: { Authorization: `Bearer ${limitedKey.api_key}` } }
        ];
        for (const ep of publicEndpoints) {
            const r = await fetch(ep.url, { headers: ep.headers });
            const txt = await r.text();
            assert.equal(leakRegex.test(txt), false, `Found upstream provider leak in ${ep.url}: ${txt}`);
        }

        const exposedHdrs = keyInfoRes.headers.get('access-control-expose-headers') || '';
        assert.equal(leakRegex.test(exposedHdrs), false, 'Found upstream header leak in Access-Control-Expose-Headers');
        assert.equal(imgN2.headers.get('x-shiroko-provider'), null);
        assert.equal(imgN2.headers.get('x-shiroko-upstream-model'), null);
    } finally {
        flushDb();
        await new Promise(r => gwServer.close(r));
        await new Promise(r => unoServer.close(r));
        await new Promise(r => tmServer.close(r));
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('QRIS PAYG top-up: dynamic EMVCo CRC16, invoice creation, proof forwarding to bot webhook, atomic approve & anti-replay', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shiroko-qris-test-'));
    const dbPath = path.join(tmpDir, 'qris.db');
    const baseStatic = '0002010102115802ID5915Shiroko Merchant6007Jakarta6304';
    const sampleStaticQris = baseStatic + calcCrc16(baseStatic);

    // 1. Dynamic QRIS sets Tag 01=12, Tag 54=25000, and valid CRC16
    const dyn = makeDynamicQris(sampleStaticQris, 25000);
    assert.ok(dyn.includes('010212'));
    assert.ok(dyn.includes('540525000'));
    assert.equal(dyn.slice(-4), calcCrc16(dyn.slice(0, -4)));

    const botNotifications = [];
    setBotWebhookFetcherForTest(async (url, opts) => {
        botNotifications.push({
            url,
            apiKey: opts.headers['x-api-key'],
            body: JSON.parse(opts.body)
        });
        return {
            ok: true,
            status: 200,
            json: async () => ({ status: 'ok', waConnected: true })
        };
    });

    setGoogleOAuthFetcherForTest(async (url) => {
        if (url.includes('oauth2.googleapis.com/token')) {
            return { ok: true, status: 200, json: async () => ({ access_token: 'tok-qris' }) };
        }
        return {
            ok: true,
            status: 200,
            json: async () => ({
                sub: 'google-qris-1',
                email: 'qrisuser@gmail.com',
                email_verified: true,
                name: 'QRIS Sensei'
            })
        };
    });

    setConfigForTest({
        PORT: '0',
        ADMIN_SECRET: 'adm-qris-secret',
        GOOGLE_CLIENT_ID: 'gid',
        GOOGLE_CLIENT_SECRET: 'gsec',
        STATIC_QRIS: sampleStaticQris,
        QRIS_UNIQUE_CODE: 'false',
        TOPUP_MIN_IDR: '5000',
        TOPUP_MAX_IDR: '5000000',
        BOT_WEBHOOK_URL: 'http://127.0.0.1:3999',
        BOT_WEBHOOK_SECRET: 'bot-secret-123',
        DB_PATH: dbPath
    });

    await initDb(dbPath);
    const app = createApp();
    const server = http.createServer(app);
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;

    try {
        // Sign in with Google to get session cookie
        const gInit = await fetch(`${base}/api/auth/google`, { redirect: 'manual' });
        const state = new URL(gInit.headers.get('location')).searchParams.get('state');
        const gCb = await fetch(
            `${base}/api/auth/google/callback?code=c1&state=${encodeURIComponent(state)}`,
            { redirect: 'manual', headers: { Cookie: extractCookieHeader(getSetCookies(gInit)) } }
        );
        const sessionCookie = extractCookieHeader(getSetCookies(gCb));
        const meJson = await (await fetch(`${base}/api/auth/me`, { headers: { Cookie: sessionCookie } })).json();
        const userId = meJson.user.id;
        assert.equal(meJson.user.balance_idr, 0);

        // 2. Create QRIS PAYG invoice
        const createRes = await fetch(`${base}/api/user/topup/invoices`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
            body: JSON.stringify({ amount_idr: 25000 })
        });
        assert.equal(createRes.status, 201);
        const createData = await createRes.json();
        assert.ok(createData.invoice.id.startsWith('INV-'));
        assert.equal(createData.invoice.status, 'pending');
        assert.equal(createData.invoice.base_amount_idr, 25000);
        assert.match(createData.qr_data_url, /^data:image\/png;base64,/);

        // 3. Submit proof PNG -> waiting_approval + bot webhook receives x-api-key, invoiceId & proofBase64
        const form = new FormData();
        form.append('note', 'DANA a.n. Sensei');
        form.append('proof', new Blob([Buffer.from('fake-png-proof')], { type: 'image/png' }), 'proof.png');
        const proofRes = await fetch(`${base}/api/user/topup/invoices/${encodeURIComponent(createData.invoice.id)}/proof`, {
            method: 'POST',
            headers: { Cookie: sessionCookie },
            body: form
        });
        assert.equal(proofRes.status, 200);
        const proofJson = await proofRes.json();
        assert.equal(proofJson.invoice.status, 'waiting_approval');
        assert.equal(proofJson.bot_notified, true);
        assert.equal(botNotifications.length, 1);
        assert.equal(botNotifications[0].apiKey, 'bot-secret-123');
        assert.equal(botNotifications[0].body.invoiceId, createData.invoice.id);
        assert.equal(Buffer.from(botNotifications[0].body.proofBase64, 'base64').toString('utf8'), 'fake-png-proof');

        // 4. Admin approves invoice -> atomically credits balance_idr
        const appRes = await fetch(`${base}/admin/topup/invoices/${encodeURIComponent(createData.invoice.id)}/approve`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-admin-secret': 'adm-qris-secret' },
            body: JSON.stringify({ approved_by: 'owner_wa:628123456' })
        });
        assert.equal(appRes.status, 200);
        const appJson = await appRes.json();
        assert.equal(appJson.invoice.status, 'paid');
        assert.equal(appJson.user.balance_idr, 25000);
        assert.equal(getUserById(userId).balance_idr, 25000);

        // 5. Anti-replay: second /approve returns 409 and does NOT double-credit balance
        const replayRes = await fetch(`${base}/admin/topup/invoices/${encodeURIComponent(createData.invoice.id)}/approve`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-admin-secret': 'adm-qris-secret' },
            body: JSON.stringify({ approved_by: 'owner_wa:628123456' })
        });
        assert.equal(replayRes.status, 409);
        assert.equal(getUserById(userId).balance_idr, 25000);

        // 6. Reject second invoice keeps balance unchanged
        const inv2Res = await fetch(`${base}/api/user/topup/invoices`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
            body: JSON.stringify({ amount_idr: 50000 })
        });
        const inv2 = (await inv2Res.json()).invoice;
        const rejRes = await fetch(`${base}/admin/topup/invoices/${encodeURIComponent(inv2.id)}/reject`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-admin-secret': 'adm-qris-secret' },
            body: JSON.stringify({ rejected_by: 'owner_wa:628123456', reason: 'Dana belum masuk' })
        });
        assert.equal(rejRes.status, 200);
        const rejJson = await rejRes.json();
        assert.equal(rejJson.invoice.status, 'rejected');
        assert.equal(rejJson.invoice.rejection_reason, 'Dana belum masuk');
        assert.equal(getUserById(userId).balance_idr, 25000);
    } finally {
        setGoogleOAuthFetcherForTest(null);
        setBotWebhookFetcherForTest(null);
        flushDb();
        await new Promise(r => server.close(r));
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});
