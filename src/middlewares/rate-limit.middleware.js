const { sendGatewayError } = require('./auth.middleware');

const buckets = new Map();

const cleanupTimer = setInterval(() => {
    const cutoff = Date.now() - 120_000;
    for (const [key, timestamps] of buckets.entries()) {
        const fresh = timestamps.filter(ts => ts > cutoff);
        if (!fresh.length) buckets.delete(key);
        else buckets.set(key, fresh);
    }
}, 300_000);
if (cleanupTimer.unref) cleanupTimer.unref();

function rateLimitByKey(defaultRpm = 120) {
    return (req, res, next) => {
        const keyRecord = req.apiKeyRecord;
        const limit = Math.max(1, Number(keyRecord?.rate_limit_rpm || defaultRpm));
        const bucketId = `key:${keyRecord?.id || req.ip || 'anonymous'}`;
        const now = Date.now();
        const windowMs = 60_000;

        let timestamps = buckets.get(bucketId) || [];
        timestamps = timestamps.filter(ts => now - ts < windowMs);

        if (timestamps.length >= limit) {
            const oldestTs = timestamps[0] || now;
            const retryAfterSec = Math.max(1, Math.ceil((windowMs - (now - oldestTs)) / 1000));
            const resetEpochSec = Math.ceil((oldestTs + windowMs) / 1000);
            res.setHeader('Retry-After', String(retryAfterSec));
            res.setHeader('X-RateLimit-Limit', String(limit));
            res.setHeader('X-RateLimit-Remaining', '0');
            res.setHeader('X-RateLimit-Reset', String(resetEpochSec));
            return sendGatewayError(req, res, 429, {
                message: `Rate limit exceeded (${limit} requests/min). Retry after ${retryAfterSec}s.`,
                type: 'rate_limit_error',
                code: 'rate_limit_exceeded'
            });
        }

        timestamps.push(now);
        buckets.set(bucketId, timestamps);
        const oldestTs = timestamps[0] || now;
        const resetEpochSec = Math.ceil((oldestTs + windowMs) / 1000);
        res.setHeader('X-RateLimit-Limit', String(limit));
        res.setHeader('X-RateLimit-Remaining', String(Math.max(0, limit - timestamps.length)));
        res.setHeader('X-RateLimit-Reset', String(resetEpochSec));
        return next();
    };
}

function rateLimitByIp({ maxRequests = 20, windowMs = 60_000, keyPrefix = 'ip' } = {}) {
    return (req, res, next) => {
        const ip = req.ip || req.socket?.remoteAddress || 'unknown';
        const bucketId = `${keyPrefix}:${ip}`;
        const now = Date.now();

        let timestamps = buckets.get(bucketId) || [];
        timestamps = timestamps.filter(ts => now - ts < windowMs);

        if (timestamps.length >= maxRequests) {
            const oldestTs = timestamps[0] || now;
            const retryAfterSec = Math.max(1, Math.ceil((windowMs - (now - oldestTs)) / 1000));
            const resetEpochSec = Math.ceil((oldestTs + windowMs) / 1000);
            res.setHeader('Retry-After', String(retryAfterSec));
            res.setHeader('X-RateLimit-Limit', String(maxRequests));
            res.setHeader('X-RateLimit-Remaining', '0');
            res.setHeader('X-RateLimit-Reset', String(resetEpochSec));
            return res.status(429).json({
                error: {
                    message: `Terlalu banyak percobaan. Coba lagi dalam ${retryAfterSec} detik.`,
                    type: 'rate_limit_error',
                    code: 'rate_limit_exceeded'
                }
            });
        }

        timestamps.push(now);
        buckets.set(bucketId, timestamps);
        return next();
    };
}

module.exports = { rateLimitByKey, rateLimitByIp };
