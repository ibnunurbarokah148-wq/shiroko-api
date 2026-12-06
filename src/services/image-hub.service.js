const crypto = require('crypto');
const { getConfig } = require('../config/env');
const { roundIdr, roundUsd } = require('./pricing.service');

const ANONYMOUS_HORDE_KEY = '0000000000';
const HORDE_CLIENT_AGENT = 'ShirokoGateway:2.0:shiroko-api';

const DEFAULT_ANIME_NEG =
    'nsfw, nude, lewd, explicit, lowres, bad anatomy, bad hands, text, error, missing fingers, extra digit, fewer digits, cropped, worst quality, low quality, normal quality, jpeg artifacts, signature, watermark, username, blurry';
const DEFAULT_REAL_NEG =
    'nsfw, nude, explicit, deformed, blurry, bad anatomy, disfigured, poorly drawn face, mutation, mutated, extra limb, ugly, watermark, signature, text, low quality, worst quality';

const CIVITAI_PRESETS = {
    animagine: {
        key: 'animagine',
        label: 'Animagine XL 4.0',
        air: 'urn:air:sdxl:checkpoint:civitai:1188071@1408658',
        estimatedBuzz: 4,
        width: 832,
        height: 1216,
        steps: 24,
        cfgScale: 5,
        scheduler: 'EulerA',
        negative: DEFAULT_ANIME_NEG,
        qualityPrefix: 'masterpiece, high score, great score, absurdres'
    },
    nova: {
        key: 'nova',
        label: 'Nova Anime XL',
        air: 'urn:air:illustrious:checkpoint:civitai:376130@2940478',
        estimatedBuzz: 5,
        width: 832,
        height: 1216,
        steps: 24,
        cfgScale: 6,
        scheduler: 'EulerA',
        negative: DEFAULT_ANIME_NEG,
        qualityPrefix: 'masterpiece, best quality, amazing quality, very aesthetic'
    },
    noob: {
        key: 'noob',
        label: 'NoobAI-XL',
        air: 'urn:air:noobai:checkpoint:civitai:833294@1190596',
        estimatedBuzz: 5,
        width: 832,
        height: 1216,
        steps: 24,
        cfgScale: 5.5,
        scheduler: 'EulerA',
        negative: DEFAULT_ANIME_NEG,
        qualityPrefix: 'masterpiece, best quality, newest, absurdres'
    },
    fabricated: {
        key: 'fabricated',
        label: 'Fabricated XL v7.0',
        air: 'urn:air:illustrious:checkpoint:civitai:1203050@2565333',
        estimatedBuzz: 5,
        width: 832,
        height: 1216,
        steps: 24,
        cfgScale: 6,
        scheduler: 'EulerA',
        negative: DEFAULT_ANIME_NEG,
        qualityPrefix: 'masterpiece, best quality, very aesthetic'
    },
    real: {
        key: 'real',
        label: 'Juggernaut XL',
        air: 'urn:air:sdxl:checkpoint:civitai:133005@782002',
        estimatedBuzz: 4,
        width: 832,
        height: 1216,
        steps: 24,
        cfgScale: 6,
        scheduler: 'EulerA',
        negative: DEFAULT_REAL_NEG,
        qualityPrefix: 'photorealistic, ultra detailed, 8k uhd, sharp focus'
    }
};

const HORDE_PROFILES = {
    'Anima-Turbo-v1.1': {
        width: 832,
        height: 1216,
        steps: 8,
        cfg_scale: 1,
        sampler_name: 'k_euler',
        karras: false,
        defaultNegative: DEFAULT_ANIME_NEG
    },
    'Animagine XL': {
        width: 832,
        height: 1216,
        steps: 22,
        cfg_scale: 7,
        sampler_name: 'k_euler_a',
        karras: true,
        defaultNegative: DEFAULT_ANIME_NEG
    }
};

const IMAGE_HUB_MODELS = [
    {
        id: 'animagine-xl-4',
        display_name: 'Animagine XL 4.0',
        description: 'Curated fast HD anime image generation with automatic community GPU failover (est. 4 Buzz / image).',
        owned_by: 'shiroko-image-hub',
        aliases: ['animagine', 'animagine4'],
        civitaiPreset: 'animagine',
        hordeModel: 'Animagine XL',
        estimatedBuzz: 4
    },
    {
        id: 'nova-anime-xl',
        display_name: 'Nova Anime XL',
        description: 'Sharp aesthetic Illustrious anime illustrations with automatic failover (est. 5 Buzz / image).',
        owned_by: 'shiroko-image-hub',
        aliases: ['nova', 'nova-anime'],
        civitaiPreset: 'nova',
        hordeModel: null,
        estimatedBuzz: 5
    },
    {
        id: 'noobai-xl',
        display_name: 'NoobAI-XL',
        description: 'Character-accurate anime and game illustration model (est. 5 Buzz / image).',
        owned_by: 'shiroko-image-hub',
        aliases: ['noob', 'noobai'],
        civitaiPreset: 'noob',
        hordeModel: null,
        estimatedBuzz: 5
    },
    {
        id: 'fabricated-xl',
        display_name: 'Fabricated XL v7.0',
        description: 'High-detail stylized Illustrious anime illustration checkpoint (est. 5 Buzz / image).',
        owned_by: 'shiroko-image-hub',
        aliases: ['fabricated', 'fab'],
        civitaiPreset: 'fabricated',
        hordeModel: null,
        estimatedBuzz: 5
    },
    {
        id: 'juggernaut-xl',
        display_name: 'Juggernaut XL Realism',
        description: 'Photorealistic high-resolution SDXL image checkpoint (est. 4 Buzz / image).',
        owned_by: 'shiroko-image-hub',
        aliases: ['juggernaut', 'realism'],
        civitaiPreset: 'real',
        hordeModel: null,
        estimatedBuzz: 4
    },
    {
        id: 'anima-turbo:free',
        display_name: 'Anima-Turbo (Community Free)',
        description: 'Fast 8-step community anime generation queue (Rp0).',
        owned_by: 'shiroko-image-hub',
        aliases: ['aihorde', 'horde', 'anima-turbo'],
        civitaiPreset: null,
        hordeModel: 'Anima-Turbo-v1.1',
        estimatedBuzz: 0
    }
];

let customImageHubFetcher = null;
let customPollDelayMs = null;

function setImageHubFetcherForTest(fn) {
    customImageHubFetcher = typeof fn === 'function' ? fn : null;
}

function setImageHubPollDelayForTest(ms) {
    customPollDelayMs = ms === null || ms === undefined ? null : Math.max(1, Number(ms));
}

function getHubFetch() {
    return customImageHubFetcher || fetch;
}

function findImageHubModel(requestedId) {
    const clean = String(requestedId || '').trim().toLowerCase().replace(/\s+/g, '-');
    if (!clean) return null;
    for (const m of IMAGE_HUB_MODELS) {
        if (m.id.toLowerCase() === clean) return m;
        if (m.aliases.some(a => a.toLowerCase() === clean)) return m;
    }
    return null;
}

function computeImageHubPricing(modelDef, config = getConfig()) {
    const hasCivitai = Array.isArray(config.civitaiKeys) && config.civitaiKeys.length > 0;
    const isPaidCivitai = Boolean(modelDef?.civitaiPreset && hasCivitai);

    if (!isPaidCivitai) {
        return {
            currency: 'IDR',
            chargeType: 'per_request',
            isFree: true,
            estimatedBuzz: 0,
            upstreamPerImageIdr: 0,
            inputUsdPer1M: 0,
            outputUsdPer1M: 0,
            perRequestUsd: 0,
            inputIdrPer1M: 0,
            outputIdrPer1M: 0,
            cacheReadIdrPer1M: 0,
            cacheWriteIdrPer1M: 0,
            perRequestIdr: 0,
            providers: {
                civitai: null,
                aihorde: { chargeType: 'per_request', isFree: true, perRequestIdr: 0 }
            }
        };
    }

    const buzz = Number(modelDef.estimatedBuzz || CIVITAI_PRESETS[modelDef.civitaiPreset]?.estimatedBuzz || 4);
    const buzzToUsd = Math.max(0.0001, Number(config.civitaiBuzzToUsd || 0.001));
    const usdToIdr = Math.max(1, Number(config.usdToIdr || 18000));
    const markup = Math.max(1, Number(config.priceMarkup || 1.15));

    const upstreamPerImageIdr = roundIdr(buzz * buzzToUsd * usdToIdr, 2);
    const perRequestIdr = Math.ceil(upstreamPerImageIdr * markup);
    const perRequestUsd = roundUsd(perRequestIdr / usdToIdr);

    return {
        currency: 'IDR',
        chargeType: 'per_request',
        isFree: false,
        estimatedBuzz: buzz,
        upstreamPerImageIdr,
        inputUsdPer1M: 0,
        outputUsdPer1M: 0,
        perRequestUsd,
        inputIdrPer1M: 0,
        outputIdrPer1M: 0,
        cacheReadIdrPer1M: 0,
        cacheWriteIdrPer1M: 0,
        perRequestIdr,
        providers: {
            civitai: {
                chargeType: 'per_request',
                isFree: false,
                perRequestIdr: upstreamPerImageIdr,
                estimatedBuzz: buzz
            },
            aihorde: {
                chargeType: 'per_request',
                isFree: true,
                perRequestIdr: 0
            }
        }
    };
}

function buildImageHubCatalogEntries(config = getConfig()) {
    const hasCivitai = Array.isArray(config.civitaiKeys) && config.civitaiKeys.length > 0;
    const hasHorde = Boolean(config.aiHordeEnabled);
    if (!hasCivitai && !hasHorde) return [];

    const created = Math.floor(Date.now() / 1000);
    return IMAGE_HUB_MODELS
        .filter(m => {
            if (m.civitaiPreset && hasCivitai) return true;
            if (hasHorde && (m.hordeModel || m.civitaiPreset)) return true;
            return false;
        })
        .map(m => {
            const hasPrimaryAndFallback = Boolean(m.civitaiPreset && hasCivitai && hasHorde);
            const pricing = computeImageHubPricing(m, config);
            return {
                id: m.id,
                object: 'model',
                created,
                owned_by: m.owned_by,
                display_name: m.display_name,
                description: m.description,
                category: 'image',
                context_length: 4096,
                max_completion_tokens: 4096,
                capabilities: {
                    supportsTools: false,
                    supportsVision: false,
                    supportsReasoning: false,
                    supportsImg2Img: false,
                    inputModalities: ['text'],
                    outputModalities: ['image']
                },
                aliases: [...m.aliases],
                passthrough: false,
                providers: {
                    unorouter: null,
                    tokenmurah: null,
                    imageHub: {
                        id: m.id,
                        civitaiPreset: m.civitaiPreset,
                        hordeModel: m.hordeModel || 'Animagine XL',
                        hasCivitai: Boolean(m.civitaiPreset && hasCivitai),
                        hasHorde
                    }
                },
                pricing,
                high_availability: hasPrimaryAndFallback
            };
        });
}

function parseDimensions(sizeRaw, defaultWidth = 832, defaultHeight = 1216) {
    const raw = String(sizeRaw || '').trim().toLowerCase();
    if (!raw) return { width: defaultWidth, height: defaultHeight };
    if (raw === '1024x1024' || raw === 'square') return { width: 1024, height: 1024 };
    if (raw === '1024x1536' || raw === 'portrait' || raw === '832x1216') return { width: 832, height: 1216 };
    if (raw === '1536x1024' || raw === 'landscape' || raw === '1216x832') return { width: 1216, height: 832 };

    const m = raw.match(/^(\d{3,4})x(\d{3,4})$/);
    if (m) {
        const w = Math.min(1536, Math.max(512, Math.round(Number(m[1]) / 64) * 64));
        const h = Math.min(1536, Math.max(512, Math.round(Number(m[2]) / 64) * 64));
        return { width: w, height: h };
    }
    return { width: defaultWidth, height: defaultHeight };
}

function enhancePrompt(rawPrompt, qualityPrefix) {
    const clean = String(rawPrompt || '').trim();
    if (/(masterpiece|best quality|photorealistic|absurdres)/i.test(clean)) return clean;
    return qualityPrefix ? `${clean}, ${qualityPrefix}` : clean;
}

async function fetchJson(url, options = {}, timeoutMs = 15000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const res = await getHubFetch()(url, { ...options, signal: controller.signal });
        const text = await res.text().catch(() => '');
        let json = null;
        try { json = text ? JSON.parse(text) : null; } catch {}
        return { ok: res.ok, status: res.status, json, text };
    } finally {
        clearTimeout(timer);
    }
}

async function fetchBuffer(url, options = {}, timeoutMs = 30000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const res = await getHubFetch()(url, { ...options, signal: controller.signal });
        if (!res.ok) throw new Error(`Failed downloading rendered image: HTTP ${res.status}`);
        return Buffer.from(await res.arrayBuffer());
    } finally {
        clearTimeout(timer);
    }
}

async function generateWithCivitai({
    presetKey,
    prompt,
    negativePrompt,
    size,
    steps,
    cfgScale,
    config = getConfig(),
    timeoutMs = 90000
}) {
    const keys = Array.isArray(config.civitaiKeys) ? config.civitaiKeys : [];
    if (!keys.length) throw new Error('Civitai API key is not configured.');

    const preset = CIVITAI_PRESETS[presetKey] || CIVITAI_PRESETS.animagine;
    const apiKey = keys[crypto.randomInt(0, keys.length)];
    const { width, height } = parseDimensions(size, preset.width, preset.height);
    const baseUrl = String(config.civitaiBaseUrl || 'https://orchestration.civitai.com/v2/consumer').replace(/\/+$/, '');
    const headers = {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        Accept: 'application/json'
    };

    const payload = {
        steps: [{
            $type: 'textToImage',
            input: {
                model: preset.air,
                prompt: enhancePrompt(prompt, preset.qualityPrefix),
                negativePrompt: String(negativePrompt || preset.negative || DEFAULT_ANIME_NEG).trim(),
                scheduler: preset.scheduler,
                steps: Number(steps) || preset.steps,
                cfgScale: Number(cfgScale) || preset.cfgScale,
                width,
                height,
                quantity: 1
            }
        }]
    };

    const submit = await fetchJson(`${baseUrl}/workflows`, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload)
    }, 15000);

    if (!submit.ok || !submit.json?.id) {
        const msg = submit.json?.detail || submit.json?.title || submit.json?.message || `HTTP ${submit.status}`;
        throw new Error(`Civitai submit failed (${msg})`);
    }
    if (submit.json?.transactions?.insufficientBuzz) {
        throw new Error('Civitai buzz balance insufficient.');
    }

    const workflowId = submit.json.id;
    const startedAt = Date.now();
    let finalData = submit.json;
    const pollDelay = customPollDelayMs ?? 2000;

    while (Date.now() - startedAt < timeoutMs) {
        const st = String(finalData?.status || '').toLowerCase();
        if (['succeeded', 'failed', 'expired', 'canceled'].includes(st)) break;
        if ((st === 'preparing' || st === 'unassigned') && Date.now() - startedAt > 45000) break;

        await new Promise(r => setTimeout(r, pollDelay));
        const poll = await fetchJson(`${baseUrl}/workflows/${workflowId}`, { headers }, 12000);
        if (poll.ok && poll.json) finalData = poll.json;
    }

    const finalStatus = String(finalData?.status || '').toLowerCase();
    if (finalStatus !== 'succeeded') {
        fetchJson(`${baseUrl}/workflows/${workflowId}`, { method: 'DELETE', headers }, 5000).catch(() => {});
        throw new Error(`Civitai render did not complete (status: ${finalStatus || 'timeout'}).`);
    }

    const imgEntry = finalData?.steps?.[0]?.output?.images?.[0];
    if (!imgEntry?.url) throw new Error('Civitai did not return an image URL.');
    if (imgEntry.blockedReason) throw new Error(`Image blocked by safety filter (${imgEntry.blockedReason}).`);

    const rawCost = Number(finalData?.cost?.total ?? submit.json?.cost?.total ?? 0);
    const buzzCost = Number.isFinite(rawCost) && rawCost > 0 ? rawCost : (preset.estimatedBuzz || 4);

    const imgBuf = await fetchBuffer(imgEntry.url, { headers: { Authorization: `Bearer ${apiKey}` } }, 30000);
    return {
        b64_json: imgBuf.toString('base64'),
        url: imgEntry.url,
        provider: 'civitai',
        model: preset.label,
        buzzCost
    };
}

async function generateWithAiHorde({
    modelName = 'Anima-Turbo-v1.1',
    prompt,
    negativePrompt,
    size,
    steps,
    config = getConfig(),
    timeoutMs = 150000
}) {
    if (!config.aiHordeEnabled) {
        throw new Error('Community image queue is disabled.');
    }

    const apiKey = String(config.aiHordeApiKey || '').trim() || ANONYMOUS_HORDE_KEY;
    const isRegistered = apiKey !== ANONYMOUS_HORDE_KEY;
    const profile = HORDE_PROFILES[modelName] || HORDE_PROFILES['Animagine XL'];
    const defaultW = isRegistered ? profile.width : 512;
    const defaultH = isRegistered ? profile.height : 768;
    let { width, height } = parseDimensions(size, defaultW, defaultH);
    let finalSteps = Number(steps) || profile.steps;

    const cleanPrompt = String(prompt || '').trim();
    const fullPrompt = cleanPrompt.includes('###')
        ? cleanPrompt
        : `${enhancePrompt(cleanPrompt, 'masterpiece, best quality, very aesthetic')} ### ${String(negativePrompt || profile.defaultNegative).trim()}`;

    const baseUrl = String(config.aiHordeBaseUrl || 'https://aihorde.net/api/v2').replace(/\/+$/, '');
    const headers = {
        apikey: apiKey,
        'Client-Agent': HORDE_CLIENT_AGENT,
        'Content-Type': 'application/json'
    };

    const makeBody = (w, h, st) => JSON.stringify({
        prompt: fullPrompt,
        params: {
            sampler_name: profile.sampler_name,
            cfg_scale: profile.cfg_scale,
            width: w,
            height: h,
            steps: st,
            karras: profile.karras,
            n: 1
        },
        nsfw: false,
        censor_nsfw: false,
        trusted_workers: false,
        slow_workers: true,
        r2: true,
        shared: false,
        models: [modelName]
    });

    let submit = await fetchJson(`${baseUrl}/generate/async`, {
        method: 'POST',
        headers,
        body: makeBody(width, height, finalSteps)
    }, 15000);

    if (submit.status === 403 && /kudos/i.test(String(submit.json?.rc || submit.json?.message || ''))) {
        width = 512;
        height = 512;
        finalSteps = Math.min(finalSteps, 20);
        submit = await fetchJson(`${baseUrl}/generate/async`, {
            method: 'POST',
            headers,
            body: makeBody(width, height, finalSteps)
        }, 15000);
    }

    if (!submit.ok || !submit.json?.id) {
        const msg = submit.json?.message || submit.json?.rc || `HTTP ${submit.status}`;
        throw new Error(`Community render submit failed (${msg})`);
    }

    const jobId = submit.json.id;
    const startedAt = Date.now();
    const pollDelay = customPollDelayMs ?? 3000;

    while (Date.now() - startedAt < timeoutMs) {
        await new Promise(r => setTimeout(r, pollDelay));
        const check = await fetchJson(`${baseUrl}/generate/check/${jobId}`, {
            headers: { 'Client-Agent': HORDE_CLIENT_AGENT }
        }, 10000).catch(() => null);

        const data = check?.json || {};
        if (data.faulted) throw new Error(`Worker ${modelName} faulted while rendering.`);
        if (data.is_possible === false || data.eligible_workers === 0) {
            fetchJson(`${baseUrl}/generate/status/${jobId}`, { method: 'DELETE', headers }, 5000).catch(() => {});
            throw new Error(`No workers currently online for ${modelName}.`);
        }
        if (data.done) break;
    }

    const statusRes = await fetchJson(`${baseUrl}/generate/status/${jobId}`, {
        headers: { 'Client-Agent': HORDE_CLIENT_AGENT }
    }, 15000);
    const gen = Array.isArray(statusRes.json?.generations) ? statusRes.json.generations[0] : null;
    if (!statusRes.ok || !statusRes.json?.done || !gen?.img) {
        fetchJson(`${baseUrl}/generate/status/${jobId}`, { method: 'DELETE', headers }, 5000).catch(() => {});
        throw new Error(`Render ${modelName} timed out.`);
    }
    if (gen.censored) throw new Error('Generated image was filtered by safety policy.');

    let b64;
    let url = null;
    if (/^https?:\/\//i.test(gen.img)) {
        url = gen.img;
        const buf = await fetchBuffer(gen.img, {}, 30000);
        b64 = buf.toString('base64');
    } else {
        b64 = gen.img;
    }

    return {
        b64_json: b64,
        ...(url ? { url } : {}),
        provider: 'aihorde',
        model: gen.model || modelName
    };
}

async function generateSingleHubImage(hubModel, opts, config) {
    const errors = [];
    const hasCivitai = Boolean(hubModel.civitaiPreset && config.civitaiKeys?.length);

    if (hasCivitai) {
        try {
            const img = await generateWithCivitai({
                presetKey: hubModel.civitaiPreset,
                prompt: opts.prompt,
                negativePrompt: opts.negativePrompt,
                size: opts.size,
                steps: opts.steps,
                cfgScale: opts.cfgScale,
                config
            });
            return { ...img, fallbackUsed: false };
        } catch (err) {
            errors.push(err.message);
        }
    }

    if (config.aiHordeEnabled) {
        const hordeQueue = hubModel.hordeModel
            ? [hubModel.hordeModel, ...(hubModel.hordeModel === 'Anima-Turbo-v1.1' ? ['Animagine XL'] : ['Anima-Turbo-v1.1'])]
            : ['Animagine XL', 'Anima-Turbo-v1.1'];

        for (const candidate of hordeQueue) {
            try {
                const img = await generateWithAiHorde({
                    modelName: candidate,
                    prompt: opts.prompt,
                    negativePrompt: opts.negativePrompt,
                    size: opts.size,
                    steps: opts.steps,
                    config
                });
                return { ...img, fallbackUsed: hasCivitai };
            } catch (err) {
                errors.push(err.message);
            }
        }
    }

    throw new Error(`Image hub generation failed for "${hubModel.id}": ${errors.join(' | ') || 'no provider configured'}`);
}

async function generateImageHub({ modelId, prompt, negativePrompt = '', size = '1024x1536', steps = null, cfgScale = null, n = 1, config = getConfig() }) {
    const hubModel = findImageHubModel(modelId);
    if (!hubModel) throw new Error(`Unknown curated image model: ${modelId}`);

    const count = Math.min(4, Math.max(1, Number(n || 1)));
    const items = [];
    let anyFallback = false;
    let totalBuzzCost = 0;
    let anyCivitai = false;

    for (let i = 0; i < count; i++) {
        const res = await generateSingleHubImage(hubModel, { prompt, negativePrompt, size, steps, cfgScale }, config);
        if (res.fallbackUsed) anyFallback = true;
        if (res.provider === 'civitai') {
            anyCivitai = true;
            totalBuzzCost += Number(res.buzzCost || hubModel.estimatedBuzz || 4);
        }
        items.push({ b64_json: res.b64_json, ...(res.url ? { url: res.url } : {}) });
    }

    return {
        hubModel,
        provider: anyCivitai ? 'civitai' : 'aihorde',
        totalBuzzCost: anyCivitai ? totalBuzzCost : 0,
        fallbackUsed: anyFallback,
        items
    };
}

module.exports = {
    IMAGE_HUB_MODELS,
    CIVITAI_PRESETS,
    findImageHubModel,
    computeImageHubPricing,
    buildImageHubCatalogEntries,
    generateImageHub,
    generateWithCivitai,
    generateWithAiHorde,
    setImageHubFetcherForTest,
    setImageHubPollDelayForTest
};
