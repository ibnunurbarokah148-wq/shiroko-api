const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const sharp = require('sharp');

const { setConfigForTest } = require('../src/config/env');
const { initDb, createUser, createApiKey, verifyApiKey, flushDb, closeDb } = require('../src/db/database');
const { setCatalogForTest } = require('../src/services/model-catalog.service');
const { calcCrc16 } = require('../src/services/qris.service');
const { setBatch4FetcherForTest } = require('../src/services/tools-batch4.service');
const { setStalkerFetcherForTest } = require('../src/services/tools-stalker.service');
const { setDownloaderFetcherForTest } = require('../src/services/tools-downloader.service');
const { createApp } = require('../src/server');

function makeMockResponse(body, { status = 200, headers = {}, url = '' } = {}) {
    const isString = typeof body === 'string';
    const isBuffer = Buffer.isBuffer(body);
    const textBody = isString ? body : isBuffer ? body.toString('latin1') : JSON.stringify(body);
    const buf = isBuffer ? body : Buffer.from(textBody);
    return {
        ok: status >= 200 && status < 300,
        status,
        url,
        headers: new Headers(headers),
        async text() {
            return textBody;
        },
        async json() {
            return isString ? JSON.parse(body) : body;
        },
        async arrayBuffer() {
            return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
        }
    };
}

test('Batch 4: Local QRIS/Utility/Image/Dev tools, Canvas Makers & Direct Free Scrapers work end-to-end', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shiroko-batch4-'));
    const dbPath = path.join(tempDir, 'batch4.db');

    const samplePng = await sharp({
        create: { width: 48, height: 48, channels: 4, background: { r: 24, g: 144, b: 255, alpha: 1 } }
    }).png().toBuffer();
    const sampleBase64 = `data:image/png;base64,${samplePng.toString('base64')}`;

    const baseStatic = '0002010102115802ID5915Shiroko Merchant6007Jakarta6304';
    const sampleStaticQris = baseStatic + calcCrc16(baseStatic);

    const cfg = setConfigForTest({
        PORT: '0',
        ADMIN_SECRET: 'batch4-admin-secret',
        TOOL_PRICE_IDR: 'auto',
        TOOL_PRICE_MULTIPLIER: '1',
        RATE_LIMIT_PER_KEY_RPM: '300',
        DB_PATH: dbPath
    });

    await initDb(dbPath);
    const user = createUser({
        email: 'batch4@example.com',
        name: 'Batch4 Tester',
        emailVerified: true,
        balanceIdr: 500
    });
    const apiKey = createApiKey({
        name: 'Batch4 Key',
        userId: user.id,
        balanceIdr: 500
    });

    setCatalogForTest({
        unoModels: [],
        unoPricingData: null,
        tmRegularModels: [],
        tmCheapModels: [],
        config: cfg
    });

    setBatch4FetcherForTest(async (url) => {
        const u = String(url);
        if (u.startsWith('https://cloudflare-dns.com/dns-query')) {
            if (u.includes('disposable-mail.test') || u.includes('mailinator.com')) {
                return makeMockResponse({ Status: 0, Answer: [{ type: 15, data: '10 mx.mailinator.com.' }] });
            }
            return makeMockResponse({ Status: 0, Answer: [{ type: 15, data: '5 gmail-smtp-in.l.google.com.' }] });
        }
        if (u === 'https://secure.example.com' || u === 'https://secure.example.com/') {
            return makeMockResponse('<html>ok</html>', {
                status: 200,
                url: 'https://secure.example.com/',
                headers: {
                    'strict-transport-security': 'max-age=31536000',
                    'content-security-policy': "default-src 'self'",
                    'x-frame-options': 'DENY',
                    'x-content-type-options': 'nosniff',
                    'referrer-policy': 'strict-origin-when-cross-origin',
                    'permissions-policy': 'camera=()'
                }
            });
        }
        if (u.startsWith('https://www.gstatic.com/android/keyboard/emojikitchen/')) {
            return makeMockResponse(samplePng, { status: 200, headers: { 'content-type': 'image/png' } });
        }
        if (u.includes('cnnindonesia.com/nasional/rss')) {
            const rss = `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel>
                <item><title>Teknologi AI Berkembang Pesat</title><link>https://www.cnnindonesia.com/nasional/1</link><pubDate>Tue, 08 Dec 2026 07:00:00 +0700</pubDate><description>&lt;p&gt;Berita AI nasional.&lt;/p&gt;</description><enclosure url="https://cdn.cnn.test/a.jpg" type="image/jpeg"/></item>
                <item><title>Cuaca Cerah di Jakarta</title><link>https://www.cnnindonesia.com/nasional/2</link><pubDate>Tue, 08 Dec 2026 06:00:00 +0700</pubDate><description>Prakiraan cuaca.</description></item>
            </channel></rss>`;
            return makeMockResponse(rss, { status: 200, headers: { 'content-type': 'application/xml' } });
        }
        if (u === 'https://api.dotgg.gg/bluearchive/characters') {
            return makeMockResponse([
                { name: 'Shiroko', url: 'shiroko', school: 'Abydos', imgSmall: 'shiroko_sm.png', img: 'shiroko.png' },
                { name: 'Hoshino', url: 'hoshino', school: 'Abydos', imgSmall: 'hoshino_sm.png', img: 'hoshino.png' }
            ]);
        }
        if (u === 'https://api.dotgg.gg/bluearchive/characters/shiroko') {
            return makeMockResponse({
                name: 'Sunaookami Shiroko',
                url: 'shiroko',
                school: 'Abydos High School',
                role: 'Striker',
                imgSmall: 'shiroko_sm.png',
                img: 'shiroko.png'
            });
        }
        if (u.includes('komiku.org/?post_type=manga')) {
            const html = `<div class="bge"><div class="bgei"><img src="https://img.komiku.test/frieren.jpg"/></div><div class="kan"><a href="/manga/frieren/"><h3>Sousou no Frieren</h3></a><p>Fantasy petualangan elf.</p></div></div>`;
            return makeMockResponse(html, { status: 200, headers: { 'content-type': 'text/html' } });
        }
        if (u.includes('myinstants.com/en/search/')) {
            const html = `<div class="instant"><a class="instant-link" href="/en/instant/bruh-123/">Bruh Sound</a><button class="small-button" onclick="play('/media/sounds/bruh.mp3', 'loader', '1')"></button></div>`;
            return makeMockResponse(html, { status: 200, headers: { 'content-type': 'text/html' } });
        }
        return makeMockResponse({ error: 'unexpected url ' + u }, { status: 404 });
    });

    setStalkerFetcherForTest(async (url) => {
        const u = String(url);
        if (u === 'https://api.chess.com/pub/player/hikaru') {
            return makeMockResponse({
                username: 'hikaru',
                name: 'Hikaru Nakamura',
                title: 'GM',
                status: 'premium',
                league: 'Legend',
                followers: 1200000,
                country: 'https://api.chess.com/pub/country/US',
                joined: 1388534400,
                last_online: 1700000000,
                avatar: 'https://images.chesscomfiles.com/hikaru.jpg',
                url: 'https://www.chess.com/member/hikaru'
            });
        }
        if (u === 'https://api.chess.com/pub/player/hikaru/stats') {
            return makeMockResponse({
                chess_blitz: { last: { rating: 3250 }, best: { rating: 3350 }, record: { win: 5000, loss: 800, draw: 400 } },
                chess_rapid: { last: { rating: 2900 }, best: { rating: 2950 }, record: { win: 300, loss: 50, draw: 40 } }
            });
        }
        return makeMockResponse({ message: 'not found' }, { status: 404 });
    });

    setDownloaderFetcherForTest(async (url) => {
        const u = String(url);
        if (u === 'https://api.github.com/repos/expressjs/express') {
            return makeMockResponse({
                full_name: 'expressjs/express',
                description: 'Fast web framework for Node.js',
                default_branch: 'master',
                stargazers_count: 65000,
                forks_count: 15000,
                language: 'JavaScript',
                size: 1234
            });
        }
        if (u.includes('drive.google.com/file/d/1AbCdEfGhIjKlMnOpQrStUvWxYz/view')) {
            return makeMockResponse('<html><head><title>shiroko-guide.pdf - Google Drive</title></head></html>');
        }
        return makeMockResponse({ error: 'unexpected' }, { status: 404 });
    });

    const app = createApp();
    const server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const authHeader = { Authorization: `Bearer ${apiKey.api_key}` };

    try {
        // 1. /v1/tools catalog includes Batch 4 tools
        const catRes = await fetch(`${baseUrl}/v1/tools`, { headers: authHeader });
        assert.equal(catRes.status, 200);
        const catJson = await catRes.json();
        const toolNames = new Set(catJson.endpoints.map(e => e.tool));
        for (const expected of ['qris', 'cekplat', 'mlbb.wr', 'net.email', 'net.security', 'image.exif', 'image.convert', 'image.ascii', 'dev.format', 'maker.qrisimg', 'maker.emojimix', 'maker.nulis', 'maker.textlogo', 'maker.nokia', 'maker.board', 'maker.fakengl', 'maker.iqcpink', 'maker.gamecard', 'news.portal', 'anime.bluearchive', 'anime.komiku', 'search.myinstants']) {
            assert.equal(toolNames.has(expected), true, `Expected ${expected} in /v1/tools catalog`);
        }

        // 2. Local QRIS dynamic JSON & PNG
        const qrisJsonRes = await fetch(`${baseUrl}/v1/tools/qris`, {
            method: 'POST',
            headers: { ...authHeader, 'Content-Type': 'application/json' },
            body: JSON.stringify({ qris: sampleStaticQris, amount: 25000 })
        });
        assert.equal(qrisJsonRes.status, 200);
        const qrisJson = await qrisJsonRes.json();
        assert.equal(qrisJson.data.amount_idr, 25000);
        assert.ok(qrisJson.data.qris_string.includes('010212'));
        assert.match(qrisJson.data.qr_data_url, /^data:image\/png;base64,/);

        const qrisPngRes = await fetch(`${baseUrl}/v1/tools/qris`, {
            method: 'POST',
            headers: { ...authHeader, 'Content-Type': 'application/json' },
            body: JSON.stringify({ qris: sampleStaticQris, amount: 15000, format: 'png' })
        });
        assert.equal(qrisPngRes.status, 200);
        assert.equal(qrisPngRes.headers.get('content-type'), 'image/png');

        // 3. Cek Plat Indonesia & Kalkulator WR MLBB
        const platRes = await fetch(`${baseUrl}/v1/tools/cekplat?plate=${encodeURIComponent('BK 1234 ABC')}`, { headers: authHeader });
        assert.equal(platRes.status, 200);
        const platJson = await platRes.json();
        assert.equal(platJson.data.code, 'BK');
        assert.match(platJson.data.region, /Medan/i);

        const wrRes = await fetch(`${baseUrl}/v1/tools/mlbb/wr?matches=100&winrate=50&target=60`, { headers: authHeader });
        assert.equal(wrRes.status, 200);
        assert.equal((await wrRes.json()).data.wins_needed, 25);

        // 4. Image EXIF inspect & strip, Convert, ASCII, Dev Format
        const exifMetaRes = await fetch(`${baseUrl}/v1/tools/image/exif`, {
            method: 'POST',
            headers: { ...authHeader, 'Content-Type': 'application/json' },
            body: JSON.stringify({ image_base64: sampleBase64 })
        });
        assert.equal(exifMetaRes.status, 200);
        assert.equal((await exifMetaRes.json()).data.width, 48);

        const exifStripRes = await fetch(`${baseUrl}/v1/tools/image/exif`, {
            method: 'POST',
            headers: { ...authHeader, 'Content-Type': 'application/json' },
            body: JSON.stringify({ image_base64: sampleBase64, strip: true, format: 'json' })
        });
        assert.equal(exifStripRes.status, 200);
        assert.equal((await exifStripRes.json()).data.exif_stripped, true);

        const convertRes = await fetch(`${baseUrl}/v1/tools/image/convert`, {
            method: 'POST',
            headers: { ...authHeader, 'Content-Type': 'application/json' },
            body: JSON.stringify({ image_base64: sampleBase64, to: 'webp', quality: 80 })
        });
        assert.equal(convertRes.status, 200);
        assert.equal(convertRes.headers.get('content-type'), 'image/webp');

        const asciiRes = await fetch(`${baseUrl}/v1/tools/image/ascii`, {
            method: 'POST',
            headers: { ...authHeader, 'Content-Type': 'application/json' },
            body: JSON.stringify({ image_base64: sampleBase64, width: 24 })
        });
        assert.equal(asciiRes.status, 200);
        const asciiJson = await asciiRes.json();
        assert.equal(asciiJson.data.width, 24);
        assert.ok(asciiJson.data.ascii.length > 20);

        const fmtJsonRes = await fetch(`${baseUrl}/v1/tools/dev/format`, {
            method: 'POST',
            headers: { ...authHeader, 'Content-Type': 'application/json' },
            body: JSON.stringify({ code: '{"a":1,"b":[2,3]}', mode: 'json_pretty' })
        });
        assert.equal(fmtJsonRes.status, 200);
        assert.match((await fmtJsonRes.json()).data.output, /"a": 1/);

        const cjsRes = await fetch(`${baseUrl}/v1/tools/dev/format`, {
            method: 'POST',
            headers: { ...authHeader, 'Content-Type': 'application/json' },
            body: JSON.stringify({ code: "const fs = require('fs');\nmodule.exports = fs;", mode: 'cjs2esm' })
        });
        assert.equal(cjsRes.status, 200);
        const cjsOut = (await cjsRes.json()).data.output;
        assert.match(cjsOut, /import fs from 'fs';/);
        assert.match(cjsOut, /export default fs;/);

        // 5. All Batch 4 Canvas Makers + Emoji Mix
        const visualCalls = [
            { path: '/v1/tools/maker/qrisimg', body: { qris: sampleStaticQris, amount: 10000, merchant: 'Abydos Mart' } },
            { path: '/v1/tools/maker/emojimix', body: { emoji1: 'smile', emoji2: 'fire' } },
            { path: '/v1/tools/maker/nulis', body: { text: 'Catatan harian Sensei di Abydos.', title: 'Tugas' } },
            { path: '/v1/tools/maker/textlogo', body: { text: 'SHIROKO', subtitle: 'API', style: 'gold' } },
            { path: '/v1/tools/maker/nokia', body: { text: 'Misi selesai!', sender: 'Shiroko' } },
            { path: '/v1/tools/maker/board', body: { text: 'Cek mutasi sebelum ACC.', style: 'chalkboard' } },
            { path: '/v1/tools/maker/fakengl', body: { text: 'Gateway mantap!', theme: 'ocean' } },
            { path: '/v1/tools/maker/iqcpink', body: { text: 'Semangat coding!', time: '15:00' } },
            { path: '/v1/tools/maker/gamecard', body: { name: 'ShirokoPro', game: 'mlbb', rank: 'Mythic', level: 80, winrate: '65%' } }
        ];
        for (const vc of visualCalls) {
            const r = await fetch(`${baseUrl}${vc.path}`, {
                method: 'POST',
                headers: { ...authHeader, 'Content-Type': 'application/json' },
                body: JSON.stringify(vc.body)
            });
            assert.equal(r.status, 200, `${vc.path} failed`);
            assert.equal(r.headers.get('content-type'), 'image/png', `${vc.path} expected PNG`);
            const buf = Buffer.from(await r.arrayBuffer());
            assert.ok(buf.length > 80, `${vc.path} empty PNG`);
            assert.equal(buf[0], 0x89, `${vc.path} invalid PNG signature`);
            assert.equal(buf[1], 0x50, `${vc.path} invalid PNG signature`);
        }

        // 6. Email validator & Security Header audit (+ SSRF guard)
        const emailOk = await fetch(`${baseUrl}/v1/tools/net/email?email=sensei@gmail.com`, { headers: authHeader });
        assert.equal(emailOk.status, 200);
        const emailOkJson = await emailOk.json();
        assert.equal(emailOkJson.data.deliverable_likely, true);
        assert.equal(emailOkJson.data.is_disposable, false);

        const emailDisp = await fetch(`${baseUrl}/v1/tools/net/email?email=bot@mailinator.com`, { headers: authHeader });
        assert.equal(emailDisp.status, 200);
        assert.equal((await emailDisp.json()).data.is_disposable, true);

        const secRes = await fetch(`${baseUrl}/v1/tools/net/security?url=${encodeURIComponent('https://secure.example.com/')}`, { headers: authHeader });
        assert.equal(secRes.status, 200);
        const secJson = await secRes.json();
        assert.equal(secJson.data.score, 100);
        assert.equal(secJson.data.grade, 'A+');

        const ssrfRes = await fetch(`${baseUrl}/v1/tools/net/security?url=${encodeURIComponent('http://127.0.0.1:3100/health')}`, { headers: authHeader });
        assert.equal(ssrfRes.status, 400);

        // 7. News RSS, Blue Archive DB, Komiku, MyInstants, Chess Stalker, GitHub & GDrive Downloader
        const newsRes = await fetch(`${baseUrl}/v1/tools/news/cnn?q=AI`, { headers: authHeader });
        assert.equal(newsRes.status, 200);
        const newsJson = await newsRes.json();
        assert.equal(newsJson.data.items.length, 1);
        assert.match(newsJson.data.items[0].title, /Teknologi AI/);

        const baRes = await fetch(`${baseUrl}/v1/tools/anime/bluearchive?q=shiroko`, { headers: authHeader });
        assert.equal(baRes.status, 200);
        const baJson = await baRes.json();
        assert.equal(baJson.data.character.school, 'Abydos High School');
        assert.match(baJson.data.character.img, /^https:\/\/images\.dotgg\.gg\/bluearchive\/characters\//);

        const komikuRes = await fetch(`${baseUrl}/v1/tools/anime/komiku?q=frieren`, { headers: authHeader });
        assert.equal(komikuRes.status, 200);
        assert.equal((await komikuRes.json()).data.items[0].title, 'Sousou no Frieren');

        const sfxRes = await fetch(`${baseUrl}/v1/tools/search/myinstants?q=bruh`, { headers: authHeader });
        assert.equal(sfxRes.status, 200);
        assert.equal((await sfxRes.json()).data.results[0].mp3_url, 'https://www.myinstants.com/media/sounds/bruh.mp3');

        const chessRes = await fetch(`${baseUrl}/v1/tools/stalk/chess?username=hikaru`, { headers: authHeader });
        assert.equal(chessRes.status, 200);
        const chessJson = await chessRes.json();
        assert.equal(chessJson.data.title, 'GM');
        assert.equal(chessJson.data.ratings.blitz.rating, 3250);

        const ghRes = await fetch(`${baseUrl}/v1/tools/dl/github?url=${encodeURIComponent('https://github.com/expressjs/express')}`, { headers: authHeader });
        assert.equal(ghRes.status, 200);
        assert.equal((await ghRes.json()).data.zip_url, 'https://github.com/expressjs/express/archive/refs/heads/master.zip');

        const gdRes = await fetch(`${baseUrl}/v1/tools/dl/gdrive?url=${encodeURIComponent('https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQrStUvWxYz/view')}`, { headers: authHeader });
        assert.equal(gdRes.status, 200);
        const gdJson = await gdRes.json();
        assert.equal(gdJson.data.filename, 'shiroko-guide.pdf');
        assert.equal(gdJson.data.download_url, 'https://drive.google.com/uc?export=download&id=1AbCdEfGhIjKlMnOpQrStUvWxYz');

        // 8. Verify tiered balance was deducted
        const remaining = verifyApiKey(apiKey.api_key).balance_idr;
        assert.ok(remaining < 500 && remaining > 450, `Expected balance between 450 and 500, got ${remaining}`);
    } finally {
        setBatch4FetcherForTest(null);
        setStalkerFetcherForTest(null);
        setDownloaderFetcherForTest(null);
        flushDb();
        await new Promise(resolve => server.close(resolve));
        closeDb();
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});
