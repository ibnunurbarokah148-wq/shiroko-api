const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const { setConfigForTest } = require('../src/config/env');
const { initDb, closeDb } = require('../src/db/database');
const { createApp } = require('../src/server');
const { isPrivateIp, isSafeExternalUrl, safeFetchExternal } = require('../src/services/upstream.service');
const { canAffordModel, acquireBudgetSlot } = require('../src/services/balance-guard.service');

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
