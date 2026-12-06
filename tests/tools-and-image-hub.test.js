const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { setConfigForTest } = require('../src/config/env');
const { initDb, createUser, createApiKey, verifyApiKey, flushDb } = require('../src/db/database');
const { setCatalogForTest, getPricingTable } = require('../src/services/model-catalog.service');
const {
    setImageHubFetcherForTest,
    setImageHubPollDelayForTest
} = require('../src/services/image-hub.service');
const { setDownloaderFetcherForTest } = require('../src/services/tools-downloader.service');
const { setToolsFetcherForTest } = require('../src/services/tools-utility.service');
const { createApp } = require('../src/server');

function makeMockResponse(body, { status = 200, headers = {}, url = '' } = {}) {
    const isString = typeof body === 'string';
    const isBuffer = Buffer.isBuffer(body);
    const textBody = isString ? body : isBuffer ? body.toString('utf8') : JSON.stringify(body);
    const buf = isBuffer ? body : Buffer.from(textBody);
    return {
        ok: status >= 200 && status < 300,
        status,
        url,
        headers: new Headers(headers),
        async text() {
            return textBody;
        },
        async arrayBuffer() {
            return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
        }
    };
}

test('curated image hub catalog & generation failover (Civitai -> AI Horde) and /v1/tools endpoints work end-to-end', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shiroko-hub-tools-'));
    const dbPath = path.join(tempDir, 'test.json');
    const tinyPng = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
        'base64'
    );

    const cfg = setConfigForTest({
        PORT: '0',
        ADMIN_SECRET: 'hub-tools-admin-secret',
        CIVITAI_API_KEY: 'civ-test-key-1',
        AIHORDE_ENABLED: 'true',
        AIHORDE_API_KEY: '0000000000',
        USD_TO_IDR: '18000',
        PRICE_MARKUP: '1.15',
        CIVITAI_BUZZ_TO_USD: '0.001',
        TOOL_PRICE_IDR: '0',
        RATE_LIMIT_PER_KEY_RPM: '120',
        DB_PATH: dbPath
    });

    await initDb(dbPath);
    const user = createUser({
        email: 'tester@example.com',
        name: 'Tester',
        emailVerified: true,
        balanceIdr: 50000
    });
    const apiKey = createApiKey({
        name: 'Tools & Image Key',
        userId: user.id,
        balanceIdr: 50000
    });
    const lowBalUser = createUser({
        email: 'lowbal@example.com',
        name: 'Low Balance User',
        emailVerified: true,
        balanceIdr: 50
    });
    const lowBalanceKey = createApiKey({
        name: 'Low Balance Image Key',
        userId: lowBalUser.id,
        balanceIdr: 50
    });

    setCatalogForTest({
        unoModels: [],
        unoPricingData: null,
        tmRegularModels: [],
        tmCheapModels: [],
        config: cfg
    });

    let failCivitai = false;
    let civitaiBuzzOverride = 4;
    let civitaiCalls = 0;
    let hordeSubmitAuth = null;

    setImageHubPollDelayForTest(1);
    setImageHubFetcherForTest(async (url, opts = {}) => {
        const u = String(url);
        if (u.startsWith('https://orchestration.civitai.com/v2/consumer/workflows')) {
            civitaiCalls += 1;
            if (failCivitai) {
                return makeMockResponse({ error: 'Civitai upstream overloaded' }, { status: 500 });
            }
            if ((opts.method || 'GET').toUpperCase() === 'POST') {
                return makeMockResponse({ id: 'wf_test_123', status: 'running' }, { status: 202 });
            }
            return makeMockResponse({
                id: 'wf_test_123',
                status: 'succeeded',
                cost: { total: civitaiBuzzOverride },
                steps: [
                    {
                        output: {
                            images: [{ url: 'https://cdn.example.invalid/civitai-out.png' }]
                        }
                    }
                ]
            });
        }
        if (u === 'https://cdn.example.invalid/civitai-out.png') {
            return makeMockResponse(tinyPng, { status: 200, headers: { 'content-type': 'image/png' } });
        }
        if (u.includes('/api/v2/generate/async')) {
            hordeSubmitAuth = opts.headers?.apikey || null;
            return makeMockResponse({ id: 'horde_job_456' }, { status: 202 });
        }
        if (u.includes('/api/v2/generate/check/')) {
            return makeMockResponse({ done: true, faulted: false });
        }
        if (u.includes('/api/v2/generate/status/')) {
            return makeMockResponse({
                done: true,
                generations: [
                    { img: tinyPng.toString('base64'), model: 'Animagine XL' }
                ]
            });
        }
        throw new Error(`Unexpected image hub fetch URL: ${u}`);
    });

    setDownloaderFetcherForTest(async (url) => {
        const u = String(url);
        if (u.startsWith('https://www.tikwm.com/api/')) {
            return makeMockResponse({
                code: 0,
                data: {
                    id: 'tt_999',
                    title: 'Shiroko Cycling Clip',
                    author: { unique_id: 'abydos', nickname: 'Shiroko' },
                    duration: 15,
                    play: 'https://cdn.example.invalid/video-sd.mp4',
                    hdplay: 'https://cdn.example.invalid/video-hd.mp4',
                    wmplay: 'https://cdn.example.invalid/video-wm.mp4',
                    music: 'https://cdn.example.invalid/audio.mp3',
                    cover: 'https://cdn.example.invalid/cover.jpg',
                    play_count: 1000,
                    digg_count: 250,
                    comment_count: 12,
                    share_count: 5
                }
            });
        }
        throw new Error(`Unexpected downloader fetch URL: ${u}`);
    });

    setToolsFetcherForTest(async (url) => {
        const u = String(url);
        if (u === 'https://data.bmkg.go.id/DataMKG/TEWS/autogempa.json') {
            return makeMockResponse({
                Infogempa: {
                    gempa: {
                        Tanggal: '07 Des 2026',
                        Jam: '00:10:00 WIB',
                        DateTime: '2026-12-06T17:10:00+00:00',
                        Magnitude: '4.8',
                        Kedalaman: '12 km',
                        Coordinates: '-7.15,107.45',
                        Lintang: '7.15 LS',
                        Bujur: '107.45 BT',
                        Wilayah: 'Pusat gempa berada di darat 15 km BaratDaya Kab. Bandung',
                        Potensi: 'Tidak berpotensi TSUNAMI',
                        Dirasakan: 'III Bandung',
                        Shakemap: '20261207001000.mmi.jpg'
                    }
                }
            });
        }
        if (u.startsWith('https://api.myquran.com/v2/sholat/kota/cari/')) {
            return makeMockResponse({
                status: true,
                data: [{ id: '1301', lokasi: 'KOTA JAKARTA' }]
            });
        }
        if (u.startsWith('https://api.myquran.com/v2/sholat/jadwal/1301/')) {
            return makeMockResponse({
                status: true,
                data: {
                    lokasi: 'KOTA JAKARTA',
                    daerah: 'DKI JAKARTA',
                    jadwal: {
                        imsak: '04:01',
                        subuh: '04:11',
                        terbit: '05:27',
                        dzuhur: '11:46',
                        ashar: '15:10',
                        maghrib: '17:58',
                        isya: '19:13'
                    }
                }
            });
        }
        throw new Error(`Unexpected tools fetch URL: ${u}`);
    });

    const app = createApp();
    const server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const authHeader = { Authorization: `Bearer ${apiKey.api_key}` };

    try {
        // 1. Curated Image Hub models appear in /v1/models and pricing table with real Buzz->IDR pricing
        const pricingTable = getPricingTable();
        const animaginePricing = pricingTable.models.find(p => p.id === 'animagine-xl-4');
        const novaPricing = pricingTable.models.find(p => p.id === 'nova-anime-xl');
        const hordeFreePricing = pricingTable.models.find(p => p.id === 'anima-turbo:free');
        assert.ok(animaginePricing, 'Expected animagine-xl-4 in pricing table');
        assert.equal(animaginePricing.pricing.isFree, false);
        assert.equal(animaginePricing.pricing.perRequestIdr, 83); // 4 Buzz * Rp18 * 1.15 = 82.8 -> ceil 83
        assert.equal(animaginePricing.high_availability, true);
        assert.equal(novaPricing.pricing.isFree, false);
        assert.equal(novaPricing.pricing.perRequestIdr, 104); // 5 Buzz * Rp18 * 1.15 = 103.5 -> ceil 104
        assert.equal(hordeFreePricing.pricing.isFree, true);
        assert.equal(hordeFreePricing.pricing.perRequestIdr, 0);

        const modelsRes = await fetch(`${baseUrl}/v1/models`, { headers: authHeader });
        assert.equal(modelsRes.status, 200);
        const modelsJson = await modelsRes.json();
        assert.equal(modelsJson.data.length, 6);
        assert.ok(modelsJson.data.some(m => m.id === 'animagine-xl-4'));
        assert.ok(modelsJson.data.some(m => m.id === 'nova-anime-xl'));
        assert.ok(modelsJson.data.some(m => m.id === 'anima-turbo:free'));

        // 2. Image generation via Civitai primary (4 Buzz -> Rp83)
        const imgPrimaryRes = await fetch(`${baseUrl}/v1/images/generations`, {
            method: 'POST',
            headers: { ...authHeader, 'Content-Type': 'application/json' },
            body: JSON.stringify({
                model: 'animagine-xl-4',
                prompt: 'sunaookami shiroko cycling, blue sky'
            })
        });
        assert.equal(imgPrimaryRes.status, 200);
        assert.equal(imgPrimaryRes.headers.get('x-shiroko-route'), 'primary');
        assert.equal(imgPrimaryRes.headers.get('x-shiroko-cost-idr'), '83');
        assert.equal(verifyApiKey(apiKey.api_key).balance_idr, 49917);
        const imgPrimaryJson = await imgPrimaryRes.json();
        assert.equal(imgPrimaryJson.data.length, 1);
        assert.ok(imgPrimaryJson.data[0].b64_json);

        // 2b. Actual runtime Buzz override (cost.total = 6 Buzz -> Math.ceil(6 * 18 * 1.15) = Rp125)
        civitaiBuzzOverride = 6;
        const imgCustomBuzzRes = await fetch(`${baseUrl}/v1/images/generations`, {
            method: 'POST',
            headers: { ...authHeader, 'Content-Type': 'application/json' },
            body: JSON.stringify({
                model: 'nova-anime-xl',
                prompt: 'sunaookami shiroko studying'
            })
        });
        assert.equal(imgCustomBuzzRes.status, 200);
        assert.equal(imgCustomBuzzRes.headers.get('x-shiroko-cost-idr'), '125');
        assert.equal(verifyApiKey(apiKey.api_key).balance_idr, 49792);

        // 2c. Insufficient balance (Rp50 < Rp83 required) blocked with 402 BEFORE calling Civitai
        const callsBeforeGuard = civitaiCalls;
        const lowBalRes = await fetch(`${baseUrl}/v1/images/generations`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${lowBalanceKey.api_key}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({
                model: 'animagine-xl-4',
                prompt: 'blocked before upstream call'
            })
        });
        assert.equal(lowBalRes.status, 402);
        const lowBalJson = await lowBalRes.json();
        assert.equal(lowBalJson.error.code, 'insufficient_balance');
        assert.equal(civitaiCalls, callsBeforeGuard);

        // 3. Automatic failover from Civitai (500) -> AI Horde charges Rp0 (0 Buzz spent)
        failCivitai = true;
        const imgFailoverRes = await fetch(`${baseUrl}/v1/images/generations`, {
            method: 'POST',
            headers: { ...authHeader, 'Content-Type': 'application/json' },
            body: JSON.stringify({
                model: 'animagine-xl-4',
                prompt: 'sunaookami shiroko, blue archive'
            })
        });
        assert.equal(imgFailoverRes.status, 200);
        assert.equal(imgFailoverRes.headers.get('x-shiroko-route'), 'failover');
        assert.equal(imgFailoverRes.headers.get('x-shiroko-fallback-used'), 'true');
        assert.equal(imgFailoverRes.headers.get('x-shiroko-cost-idr'), '0');
        assert.equal(verifyApiKey(apiKey.api_key).balance_idr, 49792);
        assert.equal(hordeSubmitAuth, '0000000000');
        const imgFailoverJson = await imgFailoverRes.json();
        assert.equal(imgFailoverJson.data[0].b64_json, tinyPng.toString('base64'));

        // 4. /v1/tools auth check
        const unauthToolsRes = await fetch(`${baseUrl}/v1/tools`);
        assert.equal(unauthToolsRes.status, 401);

        const catalogToolsRes = await fetch(`${baseUrl}/v1/tools`, { headers: authHeader });
        assert.equal(catalogToolsRes.status, 200);
        const catalogToolsJson = await catalogToolsRes.json();
        assert.equal(catalogToolsJson.object, 'tools_catalog');
        assert.ok(catalogToolsJson.endpoints.length >= 19);

        // 5. /v1/tools/math and /v1/tools/unit
        const mathRes = await fetch(`${baseUrl}/v1/tools/math?expr=${encodeURIComponent('(12 + 8) * 3')}`, {
            headers: authHeader
        });
        assert.equal(mathRes.status, 200);
        const mathJson = await mathRes.json();
        assert.equal(mathJson.ok, true);
        assert.equal(mathJson.data.result, 60);

        const unitRes = await fetch(`${baseUrl}/v1/tools/unit?value=100&from=c&to=f`, {
            headers: authHeader
        });
        assert.equal(unitRes.status, 200);
        const unitJson = await unitRes.json();
        assert.equal(unitJson.data.value, 212);

        // 6. /v1/tools/qr (JSON data_url and PNG binary)
        const qrJsonRes = await fetch(`${baseUrl}/v1/tools/qr?text=https://shiroko.local`, {
            headers: authHeader
        });
        assert.equal(qrJsonRes.status, 200);
        const qrJson = await qrJsonRes.json();
        assert.ok(qrJson.data.data_url.startsWith('data:image/png;base64,'));

        const qrPngRes = await fetch(`${baseUrl}/v1/tools/qr?text=https://shiroko.local&format=png`, {
            headers: authHeader
        });
        assert.equal(qrPngRes.status, 200);
        assert.equal(qrPngRes.headers.get('content-type'), 'image/png');
        const qrPngBuf = Buffer.from(await qrPngRes.arrayBuffer());
        assert.equal(qrPngBuf.subarray(0, 4).toString('hex'), '89504e47');

        // 7. /v1/tools/phishing SSRF protection
        const ssrfRes = await fetch(`${baseUrl}/v1/tools/phishing?url=${encodeURIComponent('http://127.0.0.1/admin')}`, {
            headers: authHeader
        });
        assert.equal(ssrfRes.status, 400);

        // 8. /v1/tools/dl mocked TikTok
        const dlRes = await fetch(`${baseUrl}/v1/tools/dl?url=${encodeURIComponent('https://www.tiktok.com/@abydos/video/999')}`, {
            headers: authHeader
        });
        assert.equal(dlRes.status, 200);
        const dlJson = await dlRes.json();
        assert.equal(dlJson.data.platform, 'tiktok');
        assert.equal(dlJson.data.hd_video_url, 'https://cdn.example.invalid/video-hd.mp4');

        // 9. /v1/tools/bmkg and /v1/tools/sholat
        const bmkgRes = await fetch(`${baseUrl}/v1/tools/bmkg`, { headers: authHeader });
        assert.equal(bmkgRes.status, 200);
        const bmkgJson = await bmkgRes.json();
        assert.equal(bmkgJson.data.magnitude, '4.8');
        assert.ok(bmkgJson.data.shakemap_url.includes('20261207001000.mmi.jpg'));

        const sholatRes = await fetch(`${baseUrl}/v1/tools/sholat?city=Jakarta`, { headers: authHeader });
        assert.equal(sholatRes.status, 200);
        const sholatJson = await sholatRes.json();
        assert.equal(sholatJson.data.lokasi, 'KOTA JAKARTA');
        assert.equal(sholatJson.data.subuh, '04:11');
    } finally {
        setImageHubFetcherForTest(null);
        setImageHubPollDelayForTest(null);
        setDownloaderFetcherForTest(null);
        setToolsFetcherForTest(null);
        flushDb();
        await new Promise(resolve => server.close(resolve));
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});
