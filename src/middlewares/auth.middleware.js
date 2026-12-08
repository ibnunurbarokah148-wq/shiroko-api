const crypto = require('crypto');
const { getConfig } = require('../config/env');
const { verifyApiKey, getSessionWithUser } = require('../db/database');
const { resolveModel } = require('../services/model-catalog.service');
const { SESSION_COOKIE_NAME, parseCookies, hashToken } = require('../services/auth.service');

const adminFailBuckets = new Map();
const ADMIN_FAIL_MAX = 10;
const ADMIN_FAIL_WINDOW_MS = 15 * 60_000;

function checkAdminFailBlocked(ip) {
    const now = Date.now();
    const list = (adminFailBuckets.get(ip) || []).filter(ts => now - ts < ADMIN_FAIL_WINDOW_MS);
    if (!list.length) {
        adminFailBuckets.delete(ip);
        return { blocked: false, retryAfterSec: 0 };
    }
    adminFailBuckets.set(ip, list);
    if (list.length >= ADMIN_FAIL_MAX) {
        const retryAfterSec = Math.max(1, Math.ceil((ADMIN_FAIL_WINDOW_MS - (now - list[0])) / 1000));
        return { blocked: true, retryAfterSec };
    }
    return { blocked: false, retryAfterSec: 0 };
}

function recordAdminFailure(ip) {
    const now = Date.now();
    const list = (adminFailBuckets.get(ip) || []).filter(ts => now - ts < ADMIN_FAIL_WINDOW_MS);
    list.push(now);
    adminFailBuckets.set(ip, list);
}

function extractBearerOrHeaderKey(req) {
    const auth = String(req.headers.authorization || '').trim();
    if (auth.toLowerCase().startsWith('bearer ')) {
        return auth.slice(7).trim();
    }
    const xKey = String(req.headers['x-api-key'] || '').trim();
    if (xKey) return xKey;
    return '';
}

function timingSafeEqualStr(a, b) {
    const bufA = Buffer.from(String(a || ''), 'utf8');
    const bufB = Buffer.from(String(b || ''), 'utf8');
    if (!bufA.length || bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
}

function mapAnthropicErrorType(status, fallbackType) {
    if (status === 400) return 'invalid_request_error';
    if (status === 401) return 'authentication_error';
    if (status === 402 || status === 403) return 'permission_error';
    if (status === 404) return 'not_found_error';
    if (status === 429) return 'rate_limit_error';
    if (status === 503 || status === 529) return 'overloaded_error';
    if (status >= 500) return 'api_error';
    return fallbackType || 'invalid_request_error';
}

function isAnthropicRoute(req) {
    const url = String(req?.originalUrl || req?.url || '');
    return /^\/(?:api\/)?v1\/messages\b/i.test(url);
}

function sendGatewayError(req, res, status, { message, type = 'invalid_request_error', code = null } = {}) {
    if (isAnthropicRoute(req)) {
        return res.status(status).json({
            type: 'error',
            error: {
                type: mapAnthropicErrorType(status, type),
                message: String(message || 'Request failed')
            }
        });
    }

    const errObj = {
        message: String(message || 'Request failed'),
        type: type || 'invalid_request_error',
        param: null
    };
    if (code !== undefined && code !== null) {
        errObj.code = code;
    }
    return res.status(status).json({ error: errObj });
}

function assertModelBalance(req, res, resolvedModel) {
    const record = req.apiKeyRecord;
    if (!record) return true;
    if (record.unlimited) return true;

    const isFreeModel = Boolean(resolvedModel?.pricing?.isFree);
    if (isFreeModel) return true;

    if (record.balance_idr <= 0) {
        sendGatewayError(req, res, 402, {
            message: 'Insufficient IDR balance. Top up your account or use a :free model.',
            type: 'insufficient_quota',
            code: 'insufficient_balance'
        });
        return false;
    }

    if (
        record.credit_limit_idr !== null &&
        record.credit_limit_idr !== undefined &&
        record.usage_idr >= record.credit_limit_idr
    ) {
        sendGatewayError(req, res, 402, {
            message: 'API key credit limit exceeded.',
            type: 'insufficient_quota',
            code: 'key_credit_limit_exceeded'
        });
        return false;
    }

    return true;
}

function attachSession(req, _res, next) {
    req.user = null;
    req.session = null;
    try {
        const cookies = parseCookies(req.headers.cookie);
        const rawToken = cookies[SESSION_COOKIE_NAME] || String(req.headers['x-session-token'] || '').trim();
        if (!rawToken) return next();

        const found = getSessionWithUser(hashToken(rawToken));
        if (found && found.user && found.user.active) {
            req.user = found.user;
            req.session = found.session;
        }
    } catch {}
    return next();
}

function requireSession(req, res, next) {
    if (!req.user) {
        return sendGatewayError(req, res, 401, {
            message: 'Authentication required. Please sign in.',
            type: 'invalid_request_error',
            code: 'unauthenticated'
        });
    }
    if (!req.user.active) {
        return sendGatewayError(req, res, 403, {
            message: 'Your account has been disabled.',
            type: 'invalid_request_error',
            code: 'account_disabled'
        });
    }
    if (!req.user.email_verified) {
        return sendGatewayError(req, res, 403, {
            message: 'Email address has not been verified.',
            type: 'invalid_request_error',
            code: 'email_not_verified'
        });
    }
    return next();
}

function requireApiKey(options = {}) {
    const checkBalance = options.checkBalance !== false;

    return (req, res, next) => {
        const config = getConfig();
        const rawKey = extractBearerOrHeaderKey(req);

        if (!rawKey) {
            if (!config.requireApiKey) {
                req.apiKeyRecord = null;
                return next();
            }
            return sendGatewayError(req, res, 401, {
                message: 'Missing API key. Provide Authorization: Bearer <key> or x-api-key header.',
                type: 'invalid_request_error',
                code: 'missing_api_key'
            });
        }

        const record = verifyApiKey(rawKey);
        if (!record) {
            return sendGatewayError(req, res, 401, {
                message: 'Invalid API key provided.',
                type: 'invalid_request_error',
                code: 'invalid_api_key'
            });
        }

        if (!record.active || !record.user_active) {
            return sendGatewayError(req, res, 403, {
                message: 'This API key or its owner account is disabled.',
                type: 'invalid_request_error',
                code: 'disabled_api_key'
            });
        }

        if (!record.user_email_verified) {
            return sendGatewayError(req, res, 403, {
                message: 'Owner account email is not verified.',
                type: 'invalid_request_error',
                code: 'email_not_verified'
            });
        }

        req.apiKeyRecord = record;

        if (checkBalance && !record.unlimited) {
            const requestedModel = String(req.body?.model || '').trim();
            if (requestedModel) {
                const resolved = resolveModel(requestedModel);
                if (!assertModelBalance(req, res, resolved)) {
                    return;
                }
            }
        }

        return next();
    };
}

function requireAdmin(req, res, next) {
    const config = getConfig();
    if (!config.adminSecret) {
        return res.status(503).json({
            error: { message: 'ADMIN_SECRET is not configured on this server.', type: 'server_error' }
        });
    }

    const clientIp = req.ip || req.socket?.remoteAddress || 'unknown';
    const failCheck = checkAdminFailBlocked(clientIp);
    if (failCheck.blocked) {
        res.setHeader('Retry-After', String(failCheck.retryAfterSec));
        return res.status(429).json({
            error: {
                message: `Too many failed admin authentication attempts. Retry after ${failCheck.retryAfterSec}s.`,
                type: 'rate_limit_error',
                code: 'rate_limit_exceeded'
            }
        });
    }

    const headerSecret = String(req.headers['x-admin-secret'] || '').trim();
    const bearer = extractBearerOrHeaderKey(req);

    if (timingSafeEqualStr(headerSecret, config.adminSecret) || timingSafeEqualStr(bearer, config.adminSecret)) {
        adminFailBuckets.delete(clientIp);
        return next();
    }

    recordAdminFailure(clientIp);
    return res.status(401).json({
        error: { message: 'Unauthorized admin request.', type: 'invalid_request_error', code: 'unauthorized' }
    });
}

function requireUserOrAdmin(req, res, next) {
    const config = getConfig();
    const headerSecret = String(req.headers['x-admin-secret'] || '').trim();
    const rawKey = extractBearerOrHeaderKey(req);

    if (config.adminSecret && (timingSafeEqualStr(headerSecret, config.adminSecret) || timingSafeEqualStr(rawKey, config.adminSecret))) {
        req.isAdmin = true;
        return next();
    }

    if (req.user && req.user.active && req.user.email_verified) {
        return next();
    }

    return requireApiKey({ checkBalance: false })(req, res, next);
}

module.exports = {
    extractBearerOrHeaderKey,
    sendGatewayError,
    assertModelBalance,
    attachSession,
    requireSession,
    requireApiKey,
    requireAdmin,
    requireUserOrAdmin
};
