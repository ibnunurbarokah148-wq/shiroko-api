const { sendGatewayError } = require('./auth.middleware');

const buckets = new Map();

const cleanupTimer = setInterval(() => {
    const cutoff = Date.now() - 15 * 60_000;
    for (const [key, timestamps] of buckets.entries()) {
        const fresh = timestamps.filter(ts => ts > cutoff);
        if (!fresh.length) buckets.delete(key);
        else buckets.set(key, fresh);
    }
}, 300_000);
if (cleanupTimer.unref) cleanupTimer.unref();

function checkAndRecordBucket(bucketId, limit, windowMs, now) {
    let timestamps = buckets.get(bucketId) || [];
    timestamps = timestamps.filter(ts => now - ts < windowMs);
    if (timestamps.length >= limit) {
        const oldestTs = timestamps[0] || now;
        const retryAfterSec = Math.max(1, Math.ceil((windowMs - (now - oldestTs)) / 1000));
        const resetEpochSec = Math.ceil((oldestTs + windowMs) / 1000);
        return { allowed: false, retryAfterSec, resetEpochSec, remaining: 0 };
    }
    timestamps.push(now);
    buckets.set(bucketId, timestamps);
    const oldestTs = timestamps[0] || now;
    const resetEpochSec = Math.ceil((oldestTs + windowMs) / 1000);
    return { allowed: true, retryAfterSec: 0, resetEpochSec, remaining: Math.max(0, limit - timestamps.length) };
}

function rateLimitByKey(defaultRpm = 120) {
    return (req, res, next) => {
        const keyRecord = req.apiKeyRecord;
        const limit = Math.max(1, Number(keyRecord?.rate_limit_rpm || defaultRpm));
        const bucketId = `key:${keyRecord?.id || req.ip || 'anonymous'}`;
        const now = Date.now();
        const windowMs = 60_000;

        // Cegah bypass rate limit dengan membuat banyak API key di satu akun user
        if (keyRecord?.user_id && !keyRecord.unlimited) {
            const userLimit = Math.max(limit, defaultRpm);
            const userCheck = checkAndRecordBucket(`user_rpm:${keyRecord.user_id}`, userLimit, windowMs, now);
            if (!userCheck.allowed) {
                res.setHeader('Retry-After', String(userCheck.retryAfterSec));
                res.setHeader('X-RateLimit-Limit', String(userLimit));
                res.setHeader('X-RateLimit-Remaining', '0');
                res.setHeader('X-RateLimit-Reset', String(userCheck.resetEpochSec));
                return sendGatewayError(req, res, 429, {
                    message: `Account rate limit exceeded (${userLimit} requests/min). Retry after ${userCheck.retryAfterSec}s.`,
                    type: 'rate_limit_error',
                    code: 'rate_limit_exceeded'
                });
            }
        }

        const keyCheck = checkAndRecordBucket(bucketId, limit, windowMs, now);
        if (!keyCheck.allowed) {
            res.setHeader('Retry-After', String(keyCheck.retryAfterSec));
            res.setHeader('X-RateLimit-Limit', String(limit));
            res.setHeader('X-RateLimit-Remaining', '0');
            res.setHeader('X-RateLimit-Reset', String(keyCheck.resetEpochSec));
            return sendGatewayError(req, res, 429, {
                message: `Rate limit exceeded (${limit} requests/min). Retry after ${keyCheck.retryAfterSec}s.`,
                type: 'rate_limit_error',
                code: 'rate_limit_exceeded'
            });
        }

        res.setHeader('X-RateLimit-Limit', String(limit));
        res.setHeader('X-RateLimit-Remaining', String(keyCheck.remaining));
        res.setHeader('X-RateLimit-Reset', String(keyCheck.resetEpochSec));
        return next();
    };
}

function rateLimitByUser({ maxRequests = 10, windowMs = 15 * 60_000, keyPrefix = 'user_action' } = {}) {
    return (req, res, next) => {
        const subject = req.user?.id || req.ip || req.socket?.remoteAddress || 'unknown';
        const now = Date.now();
        const check = checkAndRecordBucket(`${keyPrefix}:${subject}`, maxRequests, windowMs, now);
        res.setHeader('X-RateLimit-Limit', String(maxRequests));
        res.setHeader('X-RateLimit-Remaining', String(check.remaining));
        res.setHeader('X-RateLimit-Reset', String(check.resetEpochSec));
        if (!check.allowed) {
            res.setHeader('Retry-After', String(check.retryAfterSec));
            return res.status(429).json({
                error: {
                    message: `Terlalu banyak permintaan. Coba lagi dalam ${check.retryAfterSec} detik.`,
                    type: 'rate_limit_error',
                    code: 'rate_limit_exceeded'
                }
            });
        }
        return next();
    };
}

function isAuthFailureBlocked(ip, { maxFailures = 10, windowMs = 15 * 60_000, keyPrefix = 'admin_fail' } = {}) {
    const bucketId = `${keyPrefix}:${ip || 'unknown'}`;
    const now = Date.now();
    let timestamps = buckets.get(bucketId) || [];
    timestamps = timestamps.filter(ts => now - ts < windowMs);
    if (timestamps.length >= maxFailures) {
        const oldestTs = timestamps[0] || now;
        const retryAfterSec = Math.max(1, Math.ceil((windowMs - (now - oldestTs)) / 1000));
        return { blocked: true, retryAfterSec };
    }
    return { blocked: false, retryAfterSec: 0 };
}

function recordAuthFailure(ip, { windowMs = 15 * 60_000, keyPrefix = 'admin_fail' } = {}) {
    const bucketId = `${keyPrefix}:${ip || 'unknown'}`;
    const now = Date.now();
    let timestamps = buckets.get(bucketId) || [];
    timestamps = timestamps.filter(ts => now - ts < windowMs);
    timestamps.push(now);
    buckets.set(bucketId, timestamps);
}

function clearAuthFailures(ip, { keyPrefix = 'admin_fail' } = {}) {
    buckets.delete(`${keyPrefix}:${ip || 'unknown'}`);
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

module.exports = {
    rateLimitByKey,
    rateLimitByIp,
    rateLimitByUser,
    isAuthFailureBlocked,
    recordAuthFailure,
    clearAuthFailures
};
