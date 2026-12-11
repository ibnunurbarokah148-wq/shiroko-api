const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const sharp = require('sharp');

const { setConfigForTest } = require('../src/config/env');
const { initDb, createUser, createApiKey, flushDb } = require('../src/db/database');
const { setCatalogForTest } = require('../src/services/model-catalog.service');
const { setMakerFetcherForTest } = require('../src/services/tools-maker.service');
const { setStalkerFetcherForTest } = require('../src/services/tools-stalker.service');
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

function assertPngBuffer(buf, label) {
    assert.ok(buf.length > 32, `${label}: expected non-empty PNG`);
    assert.equal(buf.subarray(0, 4).toString('hex'), '89504e47', `${label}: expected PNG magic header`);
}

function assertWebpBuffer(buf, label) {
    assert.ok(buf.length > 32, `${label}: expected non-empty WebP`);
    assert.equal(buf.subarray(0, 4).toString('latin1'), 'RIFF', `${label}: expected RIFF header`);
    assert.equal(buf.subarray(8, 12).toString('latin1'), 'WEBP', `${label}: expected WEBP signature`);
}

test('Batch 2: Canvas Makers, Sharp Image Filters, RemoveBG (mocked) & Stalker API work end-to-end', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shiroko-batch2-'));
    const dbPath = path.join(tempDir, 'test.json');

    const sampleInputPng = await sharp({
        create: { width: 64, height: 64, channels: 4, background: { r: 18, g: 138, b: 250, alpha: 1 } }
    }).png().toBuffer();
    const sampleAlphaPng = await sharp({
        create: { width: 32, height: 32, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } }
    }).png().toBuffer();
    const sampleBase64 = `data:image/png;base64,${sampleInputPng.toString('base64')}`;

    const cfg = setConfigForTest({
        PORT: '0',
        ADMIN_SECRET: 'batch2-admin-secret',
        TOOL_PRICE_IDR: '0',
        FREE_TOOLS_DAILY_REQUEST_LIMIT: '0',
        RATE_LIMIT_PER_KEY_RPM: '240',
        DB_PATH: dbPath
    });

    await initDb(dbPath);
    const user = createUser({
        email: 'batch2@example.com',
        name: 'Batch Two Tester',
        emailVerified: true,
        balanceIdr: 50000
    });
    const apiKey = createApiKey({
        name: 'Batch 2 Key',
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

    let removeBgCalls = 0;
    setMakerFetcherForTest(async (url, opts = {}) => {
        const u = String(url);
        if (u === 'https://api2.pixelcut.app/image/matte/v1') {
            removeBgCalls += 1;
            assert.equal((opts.method || 'GET').toUpperCase(), 'POST');
            return makeMockResponse(sampleAlphaPng, { status: 200, headers: { 'content-type': 'image/png' } });
        }
        throw new Error(`Unexpected maker fetch URL: ${u}`);
    });

    setStalkerFetcherForTest(async (url, opts = {}) => {
        const u = String(url);
        if (u === 'https://api.github.com/users/octocat') {
            return makeMockResponse({
                login: 'octocat',
                name: 'The Octocat',
                bio: 'GitHub mascot',
                company: '@github',
                location: 'San Francisco',
                blog: 'https://github.blog',
                followers: 12000,
                following: 9,
                public_repos: 8,
                public_gists: 8,
                created_at: '2011-01-25T18:44:36Z',
                avatar_url: 'https://avatars.githubusercontent.com/u/583231?v=4',
                html_url: 'https://github.com/octocat'
            });
        }
        if (u === 'https://registry.npmjs.org/express') {
            return makeMockResponse({
                name: 'express',
                description: 'Fast minimalist web framework',
                'dist-tags': { latest: '4.21.2' },
                maintainers: [{ name: 'dougwilson' }],
                time: { modified: '2025-01-01T00:00:00Z' },
                versions: {
                    '4.21.2': {
                        license: 'MIT',
                        author: { name: 'TJ Holowaychuk' },
                        homepage: 'http://expressjs.com/',
                        repository: { url: 'git+https://github.com/expressjs/express.git' }
                    }
                }
            });
        }
        if (u === 'https://api.npmjs.org/downloads/point/last-week/express') {
            return makeMockResponse({ downloads: 35000000 });
        }
        if (u === 'https://users.roblox.com/v1/usernames/users') {
            assert.equal((opts.method || 'GET').toUpperCase(), 'POST');
            return makeMockResponse({
                data: [{ id: 156, name: 'Builderman', displayName: 'Builderman' }]
            });
        }
        if (u === 'https://users.roblox.com/v1/users/156') {
            return makeMockResponse({
                id: 156,
                name: 'Builderman',
                displayName: 'Builderman',
                description: 'Roblox Admin',
                created: '2006-02-27T21:06:40Z',
                isBanned: false
            });
        }
        if (u === 'https://friends.roblox.com/v1/users/156/friends/count') {
            return makeMockResponse({ count: 42 });
        }
        if (u === 'https://friends.roblox.com/v1/users/156/followers/count') {
            return makeMockResponse({ count: 90000 });
        }
        if (u === 'https://enka.network/api/uid/800000001/') {
            return makeMockResponse({
                playerInfo: {
                    nickname: 'Traveler',
                    level: 60,
                    worldLevel: 8,
                    signature: 'Ad astra abyssosque',
                    finishAchievementNum: 950,
                    towerFloorIndex: 12,
                    towerLevelIndex: 3,
                    showAvatarInfoList: [{ avatarId: 10000005 }]
                }
            });
        }
        if (u === 'https://order-sg.codashop.com/initPayment.action') {
            return makeMockResponse({
                confirmationFields: { username: 'Shiroko%20MVP' }
            });
        }
        if (u === 'https://api.mcsrvstat.us/3/play.example.net') {
            return makeMockResponse({
                online: true,
                ip: '203.0.113.10',
                port: 25565,
                version: '1.21.4',
                software: 'Paper',
                players: { online: 14, max: 100 },
                motd: { clean: ['Abydos Survival', 'Season 2'] }
            });
        }
        if (u.startsWith('https://www.tikwm.com/api/user/info')) {
            return makeMockResponse({
                data: {
                    user: {
                        uniqueId: 'shiroko',
                        nickname: 'Sunaookami Shiroko',
                        signature: 'Abydos Cycling Club',
                        verified: true,
                        avatarLarger: 'https://cdn.example.invalid/tt-avatar.jpg'
                    },
                    stats: {
                        followerCount: 150000,
                        followingCount: 12,
                        heartCount: 2500000,
                        videoCount: 45
                    }
                }
            });
        }
        throw new Error(`Unexpected stalker fetch URL: ${u}`);
    });

    const app = createApp();
    const server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const authHeader = { Authorization: `Bearer ${apiKey.api_key}` };

    try {
        // 1. Brat Maker (PNG, WebP, JSON)
        const bratPngRes = await fetch(`${baseUrl}/v1/tools/maker/brat?text=shiroko+api&theme=green`, {
            headers: authHeader
        });
        assert.equal(bratPngRes.status, 200);
        assert.equal(bratPngRes.headers.get('content-type'), 'image/png');
        assertPngBuffer(Buffer.from(await bratPngRes.arrayBuffer()), 'brat png');

        const bratWebpRes = await fetch(`${baseUrl}/v1/tools/maker/brat?text=shiroko&format=webp`, {
            headers: authHeader
        });
        assert.equal(bratWebpRes.status, 200);
        assert.equal(bratWebpRes.headers.get('content-type'), 'image/webp');
        assertWebpBuffer(Buffer.from(await bratWebpRes.arrayBuffer()), 'brat webp');

        const bratJsonRes = await fetch(`${baseUrl}/v1/tools/maker/brat?text=shiroko&format=json`, {
            headers: authHeader
        });
        assert.equal(bratJsonRes.status, 200);
        const bratJson = await bratJsonRes.json();
        assert.equal(bratJson.ok, true);
        assert.ok(bratJson.data.data_url.startsWith('data:image/png;base64,'));

        // 2. Blue Archive Logo + Carbon Code
        const baLogoRes = await fetch(`${baseUrl}/v1/tools/maker/balogo?left=Shiroko&right=API`, {
            headers: authHeader
        });
        assert.equal(baLogoRes.status, 200);
        assertPngBuffer(Buffer.from(await baLogoRes.arrayBuffer()), 'balogo');

        const baLogoTransRes = await fetch(`${baseUrl}/v1/tools/maker/balogo?left=Blue&right=Archive&transparent=true`, {
            headers: authHeader
        });
        assert.equal(baLogoTransRes.status, 200);
        const baTransBuf = Buffer.from(await baLogoTransRes.arrayBuffer());
        assertPngBuffer(baTransBuf, 'balogo transparent');
        const baTransMeta = await sharp(baTransBuf).metadata();
        assert.equal(baTransMeta.hasAlpha, true);

        const carbonRes = await fetch(`${baseUrl}/v1/tools/maker/carbon`, {
            method: 'POST',
            headers: { ...authHeader, 'Content-Type': 'application/json' },
            body: JSON.stringify({ code: 'const x = 1;', lang: 'js' })
        });
        assert.equal(carbonRes.status, 200);
        assertPngBuffer(Buffer.from(await carbonRes.arrayBuffer()), 'carbon');

        // 3. Remaining Canvas Cards
        const canvasPostCases = [
            ['/v1/tools/maker/qc', { name: 'Shiroko', text: 'Nn, ayo berangkat patroli.' }],
            ['/v1/tools/maker/iqc', { text: 'Fokus ke misi hari ini.', time: '09:41' }],
            ['/v1/tools/maker/faketweet', { name: 'Shiroko', handle: 'abydos_shiroko', text: 'Halo Sensei!', verified: true }],
            ['/v1/tools/maker/fakenotifwa', { name: 'Hoshino', message: 'Uhee, jangan lupa makan siang.' }],
            ['/v1/tools/maker/musiccard', { title: 'Constant Moderato', artist: 'Mitsukiyo', album: 'Blue Archive OST' }],
            ['/v1/tools/maker/ship', { name1: 'Shiroko', name2: 'Sensei' }],
            ['/v1/tools/maker/certificate', { recipient: 'Sensei', reason: 'Atas dedikasi membimbing Abydos.' }],
            ['/v1/tools/maker/welcome', { user_name: 'Ayane', title: 'Abydos Task Force', member_count: 5 }]
        ];
        for (const [endpoint, payload] of canvasPostCases) {
            const res = await fetch(`${baseUrl}${endpoint}`, {
                method: 'POST',
                headers: { ...authHeader, 'Content-Type': 'application/json' },
                body: JSON.stringify(payload)
            });
            assert.equal(res.status, 200, `${endpoint} failed`);
            assertPngBuffer(Buffer.from(await res.arrayBuffer()), endpoint);
        }

        // 4. Sticker Meme & Overlay Effects (wanted, wasted, triggered)
        const smemeRes = await fetch(`${baseUrl}/v1/tools/maker/smeme`, {
            method: 'POST',
            headers: { ...authHeader, 'Content-Type': 'application/json' },
            body: JSON.stringify({ image_base64: sampleBase64, top: 'SHIROKO', bottom: 'GATEWAY' })
        });
        assert.equal(smemeRes.status, 200);
        assertPngBuffer(Buffer.from(await smemeRes.arrayBuffer()), 'smeme');

        for (const effect of ['wanted', 'wasted', 'triggered']) {
            const effRes = await fetch(`${baseUrl}/v1/tools/maker/effect`, {
                method: 'POST',
                headers: { ...authHeader, 'Content-Type': 'application/json' },
                body: JSON.stringify({ image_base64: sampleBase64, effect })
            });
            assert.equal(effRes.status, 200, `effect ${effect} failed`);
            assertPngBuffer(Buffer.from(await effRes.arrayBuffer()), `effect ${effect}`);
        }

        // 5. Sharp Image Filters (blur, circle, sticker 512x512 webp)
        for (const effect of ['blur', 'circle']) {
            const filtRes = await fetch(`${baseUrl}/v1/tools/image/filter`, {
                method: 'POST',
                headers: { ...authHeader, 'Content-Type': 'application/json' },
                body: JSON.stringify({ image_base64: sampleBase64, effect })
            });
            assert.equal(filtRes.status, 200, `filter ${effect} failed`);
            assertPngBuffer(Buffer.from(await filtRes.arrayBuffer()), `filter ${effect}`);
        }

        const stickerRes = await fetch(`${baseUrl}/v1/tools/image/filter`, {
            method: 'POST',
            headers: { ...authHeader, 'Content-Type': 'application/json' },
            body: JSON.stringify({ image_base64: sampleBase64, effect: 'sticker' })
        });
        assert.equal(stickerRes.status, 200);
        assert.equal(stickerRes.headers.get('content-type'), 'image/webp');
        const stickerBuf = Buffer.from(await stickerRes.arrayBuffer());
        assertWebpBuffer(stickerBuf, 'filter sticker');
        const stickerMeta = await sharp(stickerBuf).metadata();
        assert.equal(stickerMeta.width, 512);
        assert.equal(stickerMeta.height, 512);

        // 6. SSRF check + RemoveBG (binary & JSON)
        const ssrfRes = await fetch(`${baseUrl}/v1/tools/removebg`, {
            method: 'POST',
            headers: { ...authHeader, 'Content-Type': 'application/json' },
            body: JSON.stringify({ image_url: 'http://127.0.0.1/private.png' })
        });
        assert.equal(ssrfRes.status, 400);

        const rmbgPngRes = await fetch(`${baseUrl}/v1/tools/removebg`, {
            method: 'POST',
            headers: { ...authHeader, 'Content-Type': 'application/json' },
            body: JSON.stringify({ image_base64: sampleBase64 })
        });
        assert.equal(rmbgPngRes.status, 200);
        assert.equal(rmbgPngRes.headers.get('content-type'), 'image/png');
        const rmbgBuf = Buffer.from(await rmbgPngRes.arrayBuffer());
        assertPngBuffer(rmbgBuf, 'removebg png');
        const rmbgMeta = await sharp(rmbgBuf).metadata();
        assert.equal(rmbgMeta.hasAlpha, true);

        const rmbgJsonRes = await fetch(`${baseUrl}/v1/tools/removebg`, {
            method: 'POST',
            headers: { ...authHeader, 'Content-Type': 'application/json' },
            body: JSON.stringify({ image_base64: sampleBase64, format: 'json' })
        });
        assert.equal(rmbgJsonRes.status, 200);
        const rmbgJson = await rmbgJsonRes.json();
        assert.ok(rmbgJson.data.data_url.startsWith('data:image/png;base64,'));
        assert.equal(removeBgCalls, 2);

        // 7. Stalker API across platforms
        const ghRes = await fetch(`${baseUrl}/v1/tools/stalk/github?username=octocat`, { headers: authHeader });
        assert.equal(ghRes.status, 200);
        const ghJson = await ghRes.json();
        assert.equal(ghJson.data.username, 'octocat');
        assert.equal(ghJson.data.public_repos, 8);

        const npmRes = await fetch(`${baseUrl}/v1/tools/stalk/npm?q=express`, { headers: authHeader });
        assert.equal(npmRes.status, 200);
        const npmJson = await npmRes.json();
        assert.equal(npmJson.data.latest_version, '4.21.2');
        assert.equal(npmJson.data.weekly_downloads, 35000000);

        const robloxRes = await fetch(`${baseUrl}/v1/tools/stalk/roblox?username=Builderman`, { headers: authHeader });
        assert.equal(robloxRes.status, 200);
        const robloxJson = await robloxRes.json();
        assert.equal(robloxJson.data.id, 156);
        assert.equal(robloxJson.data.followers, 90000);

        const genshinRes = await fetch(`${baseUrl}/v1/tools/stalk/genshin?uid=800000001`, { headers: authHeader });
        assert.equal(genshinRes.status, 200);
        const genshinJson = await genshinRes.json();
        assert.equal(genshinJson.data.nickname, 'Traveler');
        assert.equal(genshinJson.data.spiral_abyss, '12-3');

        const mlbbRes = await fetch(`${baseUrl}/v1/tools/stalk/mlbb?id=12345678&zone=1234`, { headers: authHeader });
        assert.equal(mlbbRes.status, 200);
        const mlbbJson = await mlbbRes.json();
        assert.equal(mlbbJson.data.nickname, 'Shiroko MVP');

        const mcRes = await fetch(`${baseUrl}/v1/tools/stalk/minecraft?host=play.example.net`, { headers: authHeader });
        assert.equal(mcRes.status, 200);
        const mcJson = await mcRes.json();
        assert.equal(mcJson.data.online, true);
        assert.equal(mcJson.data.players_online, 14);

        const ttRes = await fetch(`${baseUrl}/v1/tools/stalk/tiktok?username=shiroko`, { headers: authHeader });
        assert.equal(ttRes.status, 200);
        const ttJson = await ttRes.json();
        assert.equal(ttJson.data.username, 'shiroko');
        assert.equal(ttJson.data.verified, true);

        const invalidStalkRes = await fetch(`${baseUrl}/v1/tools/stalk/invalidplatform?q=x`, { headers: authHeader });
        assert.equal(invalidStalkRes.status, 400);

        // 8. Catalog & OpenAPI completeness
        const catalogRes = await fetch(`${baseUrl}/v1/tools`, { headers: authHeader });
        assert.equal(catalogRes.status, 200);
        const catalogJson = await catalogRes.json();
        const catalogPaths = catalogJson.endpoints.map(e => e.path);
        assert.ok(catalogPaths.includes('/v1/tools/maker/brat'));
        assert.ok(catalogPaths.includes('/v1/tools/removebg'));
        assert.ok(catalogPaths.includes('/v1/tools/stalk/:platform'));

        const openapiRes = await fetch(`${baseUrl}/openapi.json`);
        assert.equal(openapiRes.status, 200);
        const openapiJson = await openapiRes.json();
        assert.ok(openapiJson.paths['/tools/maker/brat']);
        assert.ok(openapiJson.paths['/tools/removebg']);
        assert.ok(openapiJson.paths['/tools/stalk/{platform}']);
    } finally {
        setMakerFetcherForTest(null);
        setStalkerFetcherForTest(null);
        flushDb();
        await new Promise(resolve => server.close(resolve));
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});
