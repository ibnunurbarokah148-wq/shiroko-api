const http = require('node:http');
const assert = require('node:assert/strict');
const { getConfig } = require('../src/config/env');
const { initDb, flushDb } = require('../src/db/database');
const { syncCatalog } = require('../src/services/model-catalog.service');
const { createApp } = require('../src/server');

async function main() {
    const config = getConfig();
    await initDb();

    console.log('[VERIFY] Syncing live model catalogs from UnoRouter & TokenMurah...');
    const catalog = await syncCatalog({ force: true });
    console.log('[VERIFY] Catalog stats:', catalog.stats);

    assert.ok(catalog.stats.unorouterCount >= 200, `Expected 200+ UnoRouter models, got ${catalog.stats.unorouterCount}`);
    assert.ok(catalog.stats.tokenmurahCount >= 10, `Expected 10+ TokenMurah models, got ${catalog.stats.tokenmurahCount}`);
    assert.ok(catalog.stats.mappedCrossProvider >= 1, 'Expected at least 1 cross-provider mapped model');

    const mappedSamples = catalog.models
        .filter(m => m.providers.unorouter && m.providers.tokenmurah)
        .slice(0, 8)
        .map(m => ({
            canonical: m.id,
            unorouter: m.providers.unorouter.id,
            tokenmurah: m.providers.tokenmurah.id,
            chargeType: m.pricing.chargeType,
            inputIdrPer1M: m.pricing.inputIdrPer1M,
            outputIdrPer1M: m.pricing.outputIdrPer1M,
            perRequestIdr: m.pricing.perRequestIdr
        }));
    console.log('[VERIFY] Sample cross-provider mapped models:', JSON.stringify(mappedSamples, null, 2));

    const app = createApp();
    const server = http.createServer(app);
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const headers = {
        Authorization: `Bearer ${config.masterApiKey}`,
        'Content-Type': 'application/json'
    };

    try {
        // 1. GET /v1/models
        const modelsRes = await fetch(`${base}/v1/models`, { headers });
        assert.equal(modelsRes.status, 200);
        const modelsJson = await modelsRes.json();
        console.log(`[VERIFY] GET /v1/models => HTTP ${modelsRes.status}, count=${modelsJson.data.length}`);

        // 2. GET /api/pricing
        const pricingRes = await fetch(`${base}/api/pricing?provider=both`);
        assert.equal(pricingRes.status, 200);
        const pricingJson = await pricingRes.json();
        console.log(`[VERIFY] GET /api/pricing?provider=both => HTTP ${pricingRes.status}, count=${pricingJson.count}`);

        // 3. GET /api/opencode-config
        const ocRes = await fetch(`${base}/api/opencode-config`, { headers });
        assert.equal(ocRes.status, 200);
        const ocJson = await ocRes.json();
        const ocModelCount = Object.keys(ocJson?.provider?.shiroko?.models || {}).length;
        console.log(`[VERIFY] GET /api/opencode-config => HTTP ${ocRes.status}, chatModels=${ocModelCount}`);

        // 4. Pick :free chat models for zero-cost live completion + streaming + tools verification
        const freeCandidates = catalog.models.filter(
            m => m.category === 'chat' && m.pricing?.isFree && /(gemini|deepseek|gpt|qwen|glm|grok|minimax)/i.test(m.id)
        );
        const preferredFreeOrder = [
            'gemini-3.8-flash:free',
            'deepseek-v4.1-flash:free',
            'gemini-3-flash:free',
            'gpt-4o-mini:free',
            'qwen3.8-27b:free',
            'glm-5.3-flash:free',
            'gpt-6-luna:free'
        ];
        const orderedCandidates = [];
        for (const pref of preferredFreeOrder) {
            const found = freeCandidates.find(m => m.id === pref);
            if (found) orderedCandidates.push(found);
        }
        for (const m of freeCandidates) {
            if (!orderedCandidates.includes(m)) orderedCandidates.push(m);
        }
        assert.ok(orderedCandidates.length > 0, 'No :free chat model available for zero-cost live check');

        let nonStreamOk = null;
        for (const candidate of orderedCandidates.slice(0, 6)) {
            console.log(`[VERIFY] Testing live /v1/chat/completions (non-stream + tools) using free model: ${candidate.id}`);
            const chatRes = await fetch(`${base}/v1/chat/completions`, {
                method: 'POST',
                headers,
                body: JSON.stringify({
                    model: candidate.id,
                    max_tokens: 120,
                    messages: [{ role: 'user', content: 'Call the ping tool with message "ok".' }],
                    tools: [{
                        type: 'function',
                        function: {
                            name: 'ping',
                            description: 'Ping health tool',
                            parameters: {
                                type: 'object',
                                properties: { message: { type: 'string' } },
                                required: ['message']
                            }
                        }
                    }],
                    tool_choice: 'auto'
                })
            });
            const chatText = await chatRes.text();
            console.log(`[VERIFY] Non-stream chat (${candidate.id}) => HTTP ${chatRes.status}, provider=${chatRes.headers.get('x-shiroko-provider')}, body=${chatText.slice(0, 260)}`);
            if (chatRes.status === 200) {
                nonStreamOk = candidate.id;
                break;
            }
        }
        assert.ok(nonStreamOk, 'Expected at least one :free model to succeed for non-stream + tools');

        let streamOk = null;
        for (const candidate of orderedCandidates.filter(m => m.id !== nonStreamOk).slice(0, 6)) {
            console.log(`[VERIFY] Testing live /v1/chat/completions (stream=true) using free model: ${candidate.id}`);
            const streamRes = await fetch(`${base}/v1/chat/completions`, {
                method: 'POST',
                headers,
                body: JSON.stringify({
                    model: candidate.id,
                    max_tokens: 50,
                    stream: true,
                    messages: [{ role: 'user', content: 'Reply with one word: pong' }]
                })
            });
            const sseBody = await streamRes.text();
            console.log(`[VERIFY] Stream chat (${candidate.id}) => HTTP ${streamRes.status}, bytes=${sseBody.length}, hasData=${sseBody.includes('data:')}`);
            if (streamRes.status === 200 && sseBody.includes('data:')) {
                streamOk = candidate.id;
                break;
            }
        }
        assert.ok(streamOk, 'Expected at least one :free model to succeed for streaming SSE');

        console.log('[VERIFY] ALL LIVE CHECKS PASSED!');
    } finally {
        flushDb();
        await new Promise(r => server.close(r));
    }
}

main().catch(err => {
    console.error('[VERIFY] FAILED:', err);
    process.exit(1);
});
