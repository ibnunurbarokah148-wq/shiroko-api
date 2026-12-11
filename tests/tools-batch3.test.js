const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const sharp = require('sharp');

const { setConfigForTest } = require('../src/config/env');
const { initDb, createUser, createApiKey, flushDb, closeDb } = require('../src/db/database');
const { setCatalogForTest } = require('../src/services/model-catalog.service');
const { setAnimeFetcherForTest, resetPixivAuthForTest } = require('../src/services/tools-anime.service');
const { setExtraFetcherForTest } = require('../src/services/tools-extra.service');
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

test('Batch 3: Anime, Network, Dev/Crypto, Al-Quran, Free TTS & Real QR Scanner work end-to-end', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shiroko-batch3-'));
    const dbPath = path.join(tempDir, 'test.json');
    const sampleImg = await sharp({
        create: { width: 32, height: 32, channels: 3, background: { r: 20, g: 130, b: 220 } }
    }).png().toBuffer();
    const sampleBase64 = `data:image/png;base64,${sampleImg.toString('base64')}`;
    const fakeMp3 = Buffer.from('ID3\x03\x00\x00\x00\x00\x00\x00SHIROKO-TTS-AUDIO');

    const cfg = setConfigForTest({
        PORT: '0',
        ADMIN_SECRET: 'batch3-admin-secret',
        TOOL_PRICE_IDR: '0',
        FREE_TOOLS_DAILY_REQUEST_LIMIT: '0',
        RATE_LIMIT_PER_KEY_RPM: '240',
        DB_PATH: dbPath
    });

    await initDb(dbPath);
    const user = createUser({
        email: 'batch3@example.com',
        name: 'Batch Three Tester',
        emailVerified: true,
        balanceIdr: 50000
    });
    const apiKey = createApiKey({
        name: 'Batch 3 Key',
        userId: user.id,
        balanceIdr: 50000
    });

    setCatalogForTest({
        unoModels: [],
        unoPricingData: null,
        tmRegularModels: [],
        tmCheapModels: [],
        config: cfg
    });

    setAnimeFetcherForTest(async (url, opts = {}) => {
        const u = String(url);
        if (u === 'https://graphql.anilist.co') {
            const payload = JSON.parse(opts.body || '{}');
            const queryText = payload.query || '';
            if (queryText.includes('airingSchedules')) {
                return makeMockResponse({
                    data: {
                        Page: {
                            airingSchedules: [
                                {
                                    airingAt: 1733558400,
                                    episode: 10,
                                    media: {
                                        id: 1701,
                                        title: { romaji: 'Blue Archive The Animation', english: 'Blue Archive' },
                                        isAdult: false,
                                        format: 'TV'
                                    }
                                }
                            ]
                        }
                    }
                });
            }
            if (queryText.includes('POPULARITY_DESC')) {
                return makeMockResponse({
                    data: {
                        Page: {
                            media: [
                                { id: 1702, title: { romaji: 'Seasonal Hit Anime' }, averageScore: 84, episodes: 12, format: 'TV' }
                            ]
                        }
                    }
                });
            }
            if (queryText.includes('SCORE_DESC')) {
                return makeMockResponse({
                    data: {
                        Page: {
                            media: [
                                { id: 1703, title: { romaji: 'Frieren' }, averageScore: 93, episodes: 28, format: 'TV' }
                            ]
                        }
                    }
                });
            }
            return makeMockResponse({
                data: {
                    Media: {
                        id: 1701,
                        siteUrl: 'https://anilist.co/anime/1701',
                        title: { romaji: 'Blue Archive The Animation', english: 'Blue Archive', native: 'ブルーアーカイブ' },
                        format: 'TV',
                        status: 'FINISHED',
                        episodes: 12,
                        averageScore: 76,
                        season: 'SPRING',
                        seasonYear: 2024,
                        genres: ['Action', 'Comedy'],
                        description: 'Abydos Countermeasures Council story.',
                        coverImage: { large: 'https://cdn.example.invalid/ba-cover.jpg' }
                    }
                }
            });
        }
        if (u.startsWith('https://api.mangadex.org/manga')) {
            return makeMockResponse({
                data: [
                    {
                        id: 'md_101',
                        attributes: {
                            title: { en: 'Blue Archive: Problem Solver 68' },
                            description: { en: 'Spin-off manga.' },
                            status: 'ongoing',
                            year: 2023,
                            tags: [{ attributes: { name: { en: 'Comedy' } } }]
                        }
                    }
                ]
            });
        }
        if (u === 'https://api.waifu.pics/sfw/neko') {
            return makeMockResponse({ url: 'https://i.waifu.pics/neko-test.jpg' });
        }
        if (u.startsWith('https://api.trace.moe/search')) {
            return makeMockResponse({
                result: [
                    {
                        anilist: { id: 1701, title: { romaji: 'Blue Archive The Animation', english: 'Blue Archive' } },
                        episode: 1,
                        similarity: 0.9625,
                        from: 12.34,
                        to: 14.56,
                        image: 'https://media.trace.moe/image.jpg',
                        video: 'https://media.trace.moe/video.mp4'
                    }
                ]
            });
        }
        throw new Error(`Unexpected anime fetch URL: ${u}`);
    });

    setExtraFetcherForTest(async (url, opts = {}) => {
        const u = String(url);
        if (u.startsWith('https://cloudflare-dns.com/dns-query')) {
            return makeMockResponse({
                Status: 0,
                Answer: [{ name: 'example.com', type: 15, TTL: 300, data: '10 mail.example.com.' }]
            });
        }
        if (u === 'https://ipwho.is/8.8.8.8') {
            return makeMockResponse({
                success: true,
                ip: '8.8.8.8',
                continent: 'North America',
                country: 'United States',
                country_code: 'US',
                region: 'California',
                city: 'Mountain View',
                latitude: 37.386,
                longitude: -122.083,
                connection: { isp: 'Google LLC', org: 'Google Public DNS', asn: 15169 },
                timezone: { id: 'America/Los_Angeles' }
            });
        }
        if (u === 'https://example.com/' || u === 'https://example.com') {
            assert.equal((opts.method || 'GET').toUpperCase(), 'HEAD');
            return makeMockResponse('', {
                status: 200,
                url: 'https://example.com/',
                headers: { 'content-type': 'text/html; charset=UTF-8', server: 'ECS' }
            });
        }
        if (u === 'https://equran.id/api/v2/surat/2') {
            return makeMockResponse({
                data: {
                    nomor: 2,
                    nama: 'البقرة',
                    namaLatin: 'Al-Baqarah',
                    arti: 'Sapi',
                    jumlahAyat: 286,
                    audioFull: { '05': 'https://cdn.equran.id/002.mp3' },
                    ayat: [
                        {
                            nomorAyat: 255,
                            teksArab: 'اللَّهُ لَا إِلَٰهَ إِلَّا هُوَ',
                            teksLatin: 'Allahu la ilaha illa huwa...',
                            teksIndonesia: 'Allah, tidak ada tuhan selain Dia.',
                            audio: { '05': 'https://cdn.equran.id/002255.mp3' }
                        }
                    ]
                }
            });
        }
        if (u.startsWith('https://translate.google.com/translate_tts')) {
            return makeMockResponse(fakeMp3, { status: 200, headers: { 'content-type': 'audio/mpeg' } });
        }
        throw new Error(`Unexpected extra fetch URL: ${u}`);
    });

    const app = createApp();
    const server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const authHeader = { Authorization: `Bearer ${apiKey.api_key}` };

    try {
        // 1. Anime & Manga endpoints
        const animeRes = await fetch(`${baseUrl}/v1/tools/anime/search?q=Blue+Archive`, { headers: authHeader });
        assert.equal(animeRes.status, 200);
        const animeJson = await animeRes.json();
        assert.equal(animeJson.data.id, 1701);
        assert.equal(animeJson.data.score, 7.6);

        const schedRes = await fetch(`${baseUrl}/v1/tools/anime/schedule?day=senin`, { headers: authHeader });
        assert.equal(schedRes.status, 200);
        const schedJson = await schedRes.json();
        assert.equal(schedJson.data.day, 'Senin');
        assert.equal(schedJson.data.items.length, 1);

        const seasonRes = await fetch(`${baseUrl}/v1/tools/anime/season`, { headers: authHeader });
        assert.equal(seasonRes.status, 200);
        const seasonJson = await seasonRes.json();
        assert.equal(seasonJson.data.items[0].title, 'Seasonal Hit Anime');

        const topRes = await fetch(`${baseUrl}/v1/tools/anime/top`, { headers: authHeader });
        assert.equal(topRes.status, 200);
        const topJson = await topRes.json();
        assert.equal(topJson.data.items[0].title, 'Frieren');

        const mangaRes = await fetch(`${baseUrl}/v1/tools/anime/manga?q=Blue+Archive`, { headers: authHeader });
        assert.equal(mangaRes.status, 200);
        const mangaJson = await mangaRes.json();
        assert.equal(mangaJson.data.items[0].id, 'md_101');

        const waifuRes = await fetch(`${baseUrl}/v1/tools/anime/waifu?category=neko`, { headers: authHeader });
        assert.equal(waifuRes.status, 200);
        const waifuJson = await waifuRes.json();
        assert.equal(waifuJson.data.url, 'https://i.waifu.pics/neko-test.jpg');

        const traceSsrfRes = await fetch(`${baseUrl}/v1/tools/anime/trace`, {
            method: 'POST',
            headers: { ...authHeader, 'Content-Type': 'application/json' },
            body: JSON.stringify({ image_url: 'http://127.0.0.1/a.jpg' })
        });
        assert.equal(traceSsrfRes.status, 400);

        const traceRes = await fetch(`${baseUrl}/v1/tools/anime/trace`, {
            method: 'POST',
            headers: { ...authHeader, 'Content-Type': 'application/json' },
            body: JSON.stringify({ image_base64: sampleBase64 })
        });
        assert.equal(traceRes.status, 200);
        const traceJson = await traceRes.json();
        assert.equal(traceJson.data.matches[0].similarity, 96.25);

        // 2. Network endpoints + SSRF/private IP guards
        const dnsRes = await fetch(`${baseUrl}/v1/tools/net/dns?domain=example.com&type=MX`, { headers: authHeader });
        assert.equal(dnsRes.status, 200);
        const dnsJson = await dnsRes.json();
        assert.equal(dnsJson.data.type, 'MX');
        assert.equal(dnsJson.data.records[0].data, '10 mail.example.com.');

        const privIpRes = await fetch(`${baseUrl}/v1/tools/net/ip?ip=192.168.1.1`, { headers: authHeader });
        assert.equal(privIpRes.status, 400);

        const ipRes = await fetch(`${baseUrl}/v1/tools/net/ip?ip=8.8.8.8`, { headers: authHeader });
        assert.equal(ipRes.status, 200);
        const ipJson = await ipRes.json();
        assert.equal(ipJson.data.country_code, 'US');
        assert.equal(ipJson.data.asn, 15169);

        const privHttpRes = await fetch(`${baseUrl}/v1/tools/net/http?url=${encodeURIComponent('http://127.0.0.1')}`, {
            headers: authHeader
        });
        assert.equal(privHttpRes.status, 400);

        const httpRes = await fetch(`${baseUrl}/v1/tools/net/http?url=${encodeURIComponent('https://example.com')}`, {
            headers: authHeader
        });
        assert.equal(httpRes.status, 200);
        const httpJson = await httpRes.json();
        assert.equal(httpJson.data.status, 200);
        assert.equal(httpJson.data.server, 'ECS');

        // 3. Dev & Crypto tools (pure local)
        const b64EncRes = await fetch(`${baseUrl}/v1/tools/dev/encode`, {
            method: 'POST',
            headers: { ...authHeader, 'Content-Type': 'application/json' },
            body: JSON.stringify({ text: 'Shiroko Gateway', codec: 'base64', mode: 'encode' })
        });
        assert.equal(b64EncRes.status, 200);
        const b64EncJson = await b64EncRes.json();

        const b64DecRes = await fetch(`${baseUrl}/v1/tools/dev/encode`, {
            method: 'POST',
            headers: { ...authHeader, 'Content-Type': 'application/json' },
            body: JSON.stringify({ text: b64EncJson.data.output, codec: 'base64', mode: 'decode' })
        });
        assert.equal(b64DecRes.status, 200);
        assert.equal((await b64DecRes.json()).data.output, 'Shiroko Gateway');

        const morseEncRes = await fetch(`${baseUrl}/v1/tools/dev/encode?text=SOS&codec=morse&mode=encode`, {
            headers: authHeader
        });
        assert.equal(morseEncRes.status, 200);
        const morseEncJson = await morseEncRes.json();
        assert.equal(morseEncJson.data.output, '... --- ...');

        const morseDecRes = await fetch(`${baseUrl}/v1/tools/dev/encode`, {
            method: 'POST',
            headers: { ...authHeader, 'Content-Type': 'application/json' },
            body: JSON.stringify({ text: morseEncJson.data.output, codec: 'morse', mode: 'decode' })
        });
        assert.equal(morseDecRes.status, 200);
        assert.equal((await morseDecRes.json()).data.output, 'SOS');

        const hashRes = await fetch(`${baseUrl}/v1/tools/dev/hash?text=abydos&algo=sha256`, { headers: authHeader });
        assert.equal(hashRes.status, 200);
        const expectedSha = crypto.createHash('sha256').update('abydos', 'utf8').digest('hex');
        assert.equal((await hashRes.json()).data.digest_hex, expectedSha);

        const uuidRes = await fetch(`${baseUrl}/v1/tools/dev/keygen?type=uuid`, { headers: authHeader });
        assert.equal(uuidRes.status, 200);
        assert.match((await uuidRes.json()).data.value, /^[0-9a-f-]{36}$/i);

        const pwRes = await fetch(`${baseUrl}/v1/tools/dev/keygen?type=password&length=24`, { headers: authHeader });
        assert.equal(pwRes.status, 200);
        assert.equal((await pwRes.json()).data.value.length, 24);

        // 4. Al-Quran
        const quranRes = await fetch(`${baseUrl}/v1/tools/quran?surah=2:255`, { headers: authHeader });
        assert.equal(quranRes.status, 200);
        const quranJson = await quranRes.json();
        assert.equal(quranJson.data.name_latin, 'Al-Baqarah');
        assert.equal(quranJson.data.verses[0].number, 255);

        // 5. Free TTS (MP3 binary + JSON data_url)
        const ttsMp3Res = await fetch(`${baseUrl}/v1/tools/tts?text=Halo+Sensei&lang=id`, { headers: authHeader });
        assert.equal(ttsMp3Res.status, 200);
        assert.equal(ttsMp3Res.headers.get('content-type'), 'audio/mpeg');
        const ttsBuf = Buffer.from(await ttsMp3Res.arrayBuffer());
        assert.equal(ttsBuf.toString('utf8'), fakeMp3.toString('utf8'));

        const ttsJsonRes = await fetch(`${baseUrl}/v1/tools/tts?text=Halo+Sensei&lang=id&format=json`, {
            headers: authHeader
        });
        assert.equal(ttsJsonRes.status, 200);
        const ttsJson = await ttsJsonRes.json();
        assert.ok(ttsJson.data.data_url.startsWith('data:audio/mpeg;base64,'));

        // 6. Real QR Code Round-Trip (generate PNG -> scan with jsQR)
        const qrGenRes = await fetch(`${baseUrl}/v1/tools/qr?text=SHIROKO-QR-OK&format=png`, { headers: authHeader });
        assert.equal(qrGenRes.status, 200);
        const qrPngBuf = Buffer.from(await qrGenRes.arrayBuffer());

        const qrScanRes = await fetch(`${baseUrl}/v1/tools/qr/scan`, {
            method: 'POST',
            headers: { ...authHeader, 'Content-Type': 'application/json' },
            body: JSON.stringify({ image_base64: qrPngBuf.toString('base64') })
        });
        assert.equal(qrScanRes.status, 200);
        const qrScanJson = await qrScanRes.json();
        assert.equal(qrScanJson.data.decoded, 'SHIROKO-QR-OK');

        // 7. Catalog & OpenAPI completeness
        const catalogRes = await fetch(`${baseUrl}/v1/tools`, { headers: authHeader });
        assert.equal(catalogRes.status, 200);
        const catalogPaths = (await catalogRes.json()).endpoints.map(e => e.path);
        assert.ok(catalogPaths.includes('/v1/tools/anime/search'));
        assert.ok(catalogPaths.includes('/v1/tools/net/dns'));
        assert.ok(catalogPaths.includes('/v1/tools/dev/encode'));
        assert.ok(catalogPaths.includes('/v1/tools/quran'));
        assert.ok(catalogPaths.includes('/v1/tools/tts'));
        assert.ok(catalogPaths.includes('/v1/tools/qr/scan'));

        const openapiRes = await fetch(`${baseUrl}/openapi.json`);
        assert.equal(openapiRes.status, 200);
        const openapiPaths = (await openapiRes.json()).paths;
        assert.ok(openapiPaths['/tools/anime/search']);
        assert.ok(openapiPaths['/tools/net/dns']);
        assert.ok(openapiPaths['/tools/dev/encode']);
        assert.ok(openapiPaths['/tools/quran']);
        assert.ok(openapiPaths['/tools/tts']);
        assert.ok(openapiPaths['/tools/qr/scan']);

        // 8. /health tool_price_idr & Tools Collection UI + Playground markers
        const healthRes = await fetch(`${baseUrl}/health`);
        assert.equal(healthRes.status, 200);
        const healthJson = await healthRes.json();
        assert.equal(healthJson.tool_price_idr, 0);

        const indexHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
        const appJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
        assert.ok(indexHtml.includes('data-nav="tools"'));
        assert.ok(indexHtml.includes('id="view-tools"'));
        assert.ok(indexHtml.includes('id="pg-tools-panel"'));
        assert.ok(appJs.includes('TOOLS_CATALOG'));
        assert.ok(appJs.includes('openToolInPlayground'));
    } finally {
        setAnimeFetcherForTest(null);
        setExtraFetcherForTest(null);
        flushDb();
        await new Promise(resolve => server.close(resolve));
        closeDb();
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});

test('Pixiv SFW waifu search filters R-18, supports tag autocomplete, and proxies format=image', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shiroko-pixiv-waifu-'));
    const dbPath = path.join(tempDir, 'pixiv.db');
    const sampleImg = await sharp({
        create: { width: 32, height: 32, channels: 3, background: { r: 56, g: 189, b: 248 } }
    }).png().toBuffer();

    resetPixivAuthForTest();
    const cfg = setConfigForTest({
        PORT: '0',
        ADMIN_SECRET: 'pixiv-admin',
        TOOL_PRICE_IDR: '0',
        PIXIV_REFRESH_TOKEN: 'test-pixiv-refresh',
        DB_PATH: dbPath
    });

    await initDb(dbPath);
    const user = createUser({ email: 'pixiv@example.com', name: 'Pixiv Tester', emailVerified: true, balanceIdr: 1000 });
    const apiKey = createApiKey({ name: 'Pixiv Key', userId: user.id, balanceIdr: 1000 });
    setCatalogForTest({ unoModels: [], unoPricingData: null, tmRegularModels: [], tmCheapModels: [], config: cfg });

    let oauthCalls = 0;
    let cdnReferer = null;
    setAnimeFetcherForTest(async (url, opts = {}) => {
        const u = String(url);
        if (u === 'https://oauth.secure.pixiv.net/auth/token') {
            oauthCalls += 1;
            return makeMockResponse({ response: { access_token: 'pixiv-access-123', expires_in: 3600 } });
        }
        if (u.startsWith('https://app-api.pixiv.net/v2/search/autocomplete')) {
            return makeMockResponse({
                tags: [{ name: '砂狼シロコ', translated_name: 'Sunaookami Shiroko' }]
            });
        }
        if (u.startsWith('https://app-api.pixiv.net/v1/search/illust')) {
            return makeMockResponse({
                illusts: [
                    {
                        id: 999111,
                        title: 'Blocked R18 Item',
                        x_restrict: 1,
                        sanity_level: 6,
                        tags: [{ name: 'R-18' }],
                        user: { name: 'BadArtist' },
                        total_bookmarks: 9999,
                        image_urls: { large: 'https://i.pximg.net/img-master/r18.jpg', medium: 'https://i.pximg.net/c/r18.jpg' }
                    },
                    {
                        id: 999222,
                        title: 'Blocked High Sanity Item',
                        x_restrict: 0,
                        sanity_level: 6,
                        tags: [{ name: '砂狼シロコ' }],
                        user: { name: 'EdgeArtist' },
                        total_bookmarks: 5000,
                        image_urls: { large: 'https://i.pximg.net/img-master/edge.jpg', medium: 'https://i.pximg.net/c/edge.jpg' }
                    },
                    {
                        id: 123456,
                        title: 'Shiroko Cycling SFW',
                        x_restrict: 0,
                        sanity_level: 2,
                        tags: [{ name: '砂狼シロコ', translated_name: 'Sunaookami Shiroko' }, { name: 'ブルーアーカイブ', translated_name: 'Blue Archive' }],
                        user: { name: 'AbydosSensei' },
                        total_bookmarks: 2500,
                        image_urls: { large: 'https://i.pximg.net/img-master/img/shiroko_p0.png', medium: 'https://i.pximg.net/c/540x540_70/shiroko_p0.png' }
                    }
                ]
            });
        }
        if (u === 'https://i.pximg.net/img-master/img/shiroko_p0.png') {
            cdnReferer = opts.headers?.Referer || opts.headers?.referer || null;
            return makeMockResponse(sampleImg, { status: 200, headers: { 'content-type': 'image/png' } });
        }
        throw new Error(`Unexpected Pixiv mock URL: ${u}`);
    });

    const app = createApp();
    const server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const authHeader = { Authorization: `Bearer ${apiKey.api_key}` };

    try {
        const jsonRes = await fetch(`${baseUrl}/v1/tools/anime/waifu?q=shiroko`, { headers: authHeader });
        assert.equal(jsonRes.status, 200);
        const json = await jsonRes.json();
        assert.equal(json.data.source, 'pixiv');
        assert.equal(json.data.id, '123456');
        assert.equal(json.data.title, 'Shiroko Cycling SFW');
        assert.equal(json.data.author, 'AbydosSensei');
        assert.equal(json.data.likes, 2500);
        assert.equal(json.data.url, 'https://i.pixiv.re/img-master/img/shiroko_p0.png');
        assert.equal(json.data.source_url, 'https://www.pixiv.net/artworks/123456');
        assert.equal(oauthCalls, 1);

        // Second request reuses cached OAuth token and proxies binary image
        const imgRes = await fetch(`${baseUrl}/v1/tools/anime/waifu?q=shiroko&format=image`, { headers: authHeader });
        assert.equal(imgRes.status, 200);
        assert.equal(imgRes.headers.get('content-type'), 'image/png');
        assert.equal(imgRes.headers.get('x-pixiv-id'), '123456');
        assert.equal(imgRes.headers.get('x-pixiv-source'), 'pixiv');
        assert.equal(cdnReferer, 'https://app-api.pixiv.net/');
        assert.equal(oauthCalls, 1);
    } finally {
        resetPixivAuthForTest();
        setAnimeFetcherForTest(null);
        flushDb();
        await new Promise(resolve => server.close(resolve));
        closeDb();
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});
