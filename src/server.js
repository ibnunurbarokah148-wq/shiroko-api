const crypto = require('crypto');
const express = require('express');
const path = require('path');
const cors = require('cors');
const { getConfig } = require('./config/env');
const { initDb, flushDb } = require('./db/database');
const { syncCatalog } = require('./services/model-catalog.service');
const { attachSession } = require('./middlewares/auth.middleware');
const openaiRoutes = require('./routes/openai.routes');
const infoRoutes = require('./routes/info.routes');
const adminRoutes = require('./routes/admin.routes');
const authRoutes = require('./routes/auth.routes');
const userRoutes = require('./routes/user.routes');
const toolsRoutes = require('./routes/tools.routes');
const { handleBuatQrisWebhook } = require('./routes/webhook.routes');

const EXPOSED_HEADERS = [
    'X-Request-Id',
    'X-RateLimit-Limit',
    'X-RateLimit-Remaining',
    'X-RateLimit-Reset',
    'X-FreeLimit-Requests-Limit',
    'X-FreeLimit-Requests-Remaining',
    'X-FreeLimit-Tokens-Limit',
    'X-FreeLimit-Tokens-Remaining',
    'X-FreeLimit-Reset',
    'Retry-After',
    'x-shiroko-route',
    'x-shiroko-model',
    'x-shiroko-fallback-used',
    'x-shiroko-cost-idr',
    'x-shiroko-generation-id'
];

function createApp() {
    const config = getConfig();
    const app = express();

    app.disable('x-powered-by');
    app.set('trust proxy', 1);

    app.use((req, res, next) => {
        const incomingId = String(req.headers['x-request-id'] || '').trim();
        const reqId = incomingId && /^[A-Za-z0-9_-]{8,64}$/.test(incomingId)
            ? incomingId
            : `gen_${crypto.randomBytes(12).toString('hex')}`;
        req.requestId = reqId;
        res.setHeader('X-Request-Id', reqId);
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('X-Frame-Options', 'SAMEORIGIN');
        res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
        res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
        next();
    });

    const trustedOrigins = new Set(config.corsOrigins);
    if (config.publicBaseUrl) {
        try {
            trustedOrigins.add(new URL(config.publicBaseUrl).origin);
        } catch {}
    }

    app.use((req, res, next) => {
        const isPublicApiPath = req.path.startsWith('/v1/') || req.path.startsWith('/api/v1/') || req.path === '/health' || req.path === '/openapi.json';
        const delegateOptions = (r, cb) => {
            const origin = r.headers.origin;
            if (!origin) return cb(null, { origin: false });
            if (trustedOrigins.has(origin)) {
                return cb(null, {
                    origin: true,
                    credentials: true,
                    exposedHeaders: EXPOSED_HEADERS
                });
            }
            if (isPublicApiPath) {
                // Endpoint API key (Bearer) tetap bisa diakses lintas origin tanpa cookie credentials
                return cb(null, {
                    origin: '*',
                    credentials: false,
                    exposedHeaders: EXPOSED_HEADERS
                });
            }
            if (!trustedOrigins.size && config.nodeEnv !== 'production') {
                return cb(null, {
                    origin: true,
                    credentials: true,
                    exposedHeaders: EXPOSED_HEADERS
                });
            }
            return cb(null, { origin: false });
        };
        return cors(delegateOptions)(req, res, next);
    });

    // Verifikasi HMAC BuatQris wajib memakai raw body sebelum express.json() berjalan.
    app.post('/api/webhooks/buatqris', express.raw({ type: '*/*', limit: '256kb' }), handleBuatQrisWebhook);

    app.use(express.json({ limit: config.bodyLimit }));
    app.use(express.urlencoded({ extended: true, limit: config.bodyLimit }));
    app.use(attachSession);
    app.use(express.static(path.join(__dirname, '..', 'public'), {
        etag: true,
        lastModified: true,
        setHeaders: (res) => {
            res.setHeader('Cache-Control', 'no-cache');
        }
    }));

    app.get('/api', (_req, res) => {
        res.json({
            name: 'Shiroko AI Gateway',
            openai_compatible: true,
            openrouter_compatible: true,
            anthropic_compatible: true,
            endpoints: {
                models: 'GET /v1/models',
                model_detail: 'GET /v1/models/:modelId',
                chat_completions: 'POST /v1/chat/completions',
                completions: 'POST /v1/completions',
                responses: 'POST /v1/responses',
                anthropic_messages: 'POST /v1/messages',
                anthropic_count_tokens: 'POST /v1/messages/count_tokens',
                embeddings: 'POST /v1/embeddings',
                images_generations: 'POST /v1/images/generations',
                images_edits: 'POST /v1/images/edits',
                audio_speech: 'POST /v1/audio/speech',
                audio_transcriptions: 'POST /v1/audio/transcriptions',
                openrouter_key: 'GET /v1/auth/key (or /api/v1/auth/key)',
                openrouter_credits: 'GET /v1/credits (or /api/v1/credits)',
                openrouter_generation: 'GET /v1/generation?id=...',
                billing_subscription: 'GET /v1/dashboard/billing/subscription',
                billing_usage: 'GET /v1/dashboard/billing/usage',
                tools: 'GET /v1/tools',
                openapi_spec: 'GET /openapi.json',
                auth: '/api/auth/*',
                user_console: '/api/user/*',
                pricing: 'GET /api/pricing',
                usage: 'GET /api/usage',
                opencode_config: 'GET /api/opencode-config',
                health: 'GET /health'
            }
        });
    });

    app.use('/', infoRoutes);
    app.use('/api/auth', authRoutes);
    app.use('/api/user', userRoutes);
    app.use('/api/v1/tools', toolsRoutes);
    app.use('/v1/tools', toolsRoutes);
    app.use('/api/v1', openaiRoutes);
    app.use('/v1', openaiRoutes);
    app.use('/admin', adminRoutes);

    app.use((req, res) => {
        res.status(404).json({
            error: {
                message: `Route not found: ${req.method} ${req.originalUrl}`,
                type: 'invalid_request_error',
                code: 'not_found'
            }
        });
    });

    app.use((err, _req, res, _next) => {
        const status = err.status || err.statusCode || 500;
        res.status(status).json({
            error: {
                message: err.message || 'Internal server error',
                type: 'server_error',
                code: err.code || 'internal_error'
            }
        });
    });

    return app;
}

async function startServer() {
    const config = getConfig();
    await initDb();

    try {
        const state = await syncCatalog({ force: true });
        console.log(
            `[CATALOG] Synced ${state.stats.totalCanonical} models (UnoRouter=${state.stats.unorouterCount}, TokenMurah=${state.stats.tokenmurahCount}, MappedBoth=${state.stats.mappedCrossProvider})`
        );
    } catch (err) {
        console.error('[CATALOG] Initial sync failed:', err.message);
    }

    const syncTimer = setInterval(() => {
        syncCatalog({ force: true }).catch(err => {
            console.error('[CATALOG] Periodic sync failed:', err.message);
        });
    }, config.modelSyncIntervalMs);
    if (syncTimer.unref) syncTimer.unref();

    const app = createApp();
    const server = app.listen(config.port, config.host, () => {
        console.log(`[SERVER] Shiroko AI Gateway listening at http://${config.host}:${config.port}`);
    });

    const shutdown = () => {
        clearInterval(syncTimer);
        flushDb();
        server.close(() => process.exit(0));
    };

    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);

    return { app, server };
}

if (require.main === module) {
    startServer().catch(err => {
        console.error('[FATAL] Failed to start server:', err);
        process.exit(1);
    });
}

module.exports = { createApp, startServer };
