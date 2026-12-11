const { getConfig } = require('../config/env');
const { getFreeUsageSince, getFreeToolsUsageSince } = require('../db/database');

const inFlightRequests = new Map();
const inFlightTokens = new Map();
const freeRpmBuckets = new Map();
const inFlightToolRequests = new Map();
const freeToolsRpmBuckets = new Map();

const cleanupTimer = setInterval(() => {
    const cutoff = Date.now() - 120_000;
    for (const buckets of [freeRpmBuckets, freeToolsRpmBuckets]) {
        for (const [key, list] of buckets.entries()) {
            const fresh = list.filter(ts => ts > cutoff);
            if (!fresh.length) buckets.delete(key);
            else buckets.set(key, fresh);
        }
    }
}, 300_000);
if (cleanupTimer.unref) cleanupTimer.unref();

function getUtcDayWindow(now = new Date()) {
    const year = now.getUTCFullYear();
    const month = now.getUTCMonth();
    const day = now.getUTCDate();
    const startMs = Date.UTC(year, month, day, 0, 0, 0, 0);
    const resetMs = Date.UTC(year, month, day + 1, 0, 0, 0, 0);
    return {
        dayStartIso: new Date(startMs).toISOString(),
        resetsAt: new Date(resetMs).toISOString(),
        resetEpochSec: Math.ceil(resetMs / 1000),
        retryAfterSec: Math.max(1, Math.ceil((resetMs - now.getTime()) / 1000))
    };
}

function getFreeSubjectIdentity(subject) {
    if (!subject) return { bucketId: null, userId: null, keyId: null };
    // Support both apiKeyRecord ({ id, user_id }) and user object ({ id, email })
    if (subject.user_id) {
        return { bucketId: `user:${subject.user_id}`, userId: subject.user_id, keyId: subject.id || null };
    }
    if (subject.email && subject.id) {
        return { bucketId: `user:${subject.id}`, userId: subject.id, keyId: null };
    }
    if (subject.id) {
        return { bucketId: `key:${subject.id}`, userId: null, keyId: subject.id };
    }
    return { bucketId: null, userId: null, keyId: null };
}

function getEffectiveFreeLimits(subject, config = getConfig()) {
    const reqLimit = subject?.free_daily_request_limit !== null && subject?.free_daily_request_limit !== undefined
        ? Math.max(0, Math.floor(Number(subject.free_daily_request_limit)))
        : Math.max(0, Math.floor(Number(config.freeAiDailyRequestLimit ?? 30)));
    const tokLimit = subject?.free_daily_token_limit !== null && subject?.free_daily_token_limit !== undefined
        ? Math.max(0, Math.floor(Number(subject.free_daily_token_limit)))
        : Math.max(0, Math.floor(Number(config.freeAiDailyTokenLimit ?? 50000)));
    const rpmLimit = Math.max(0, Math.floor(Number(config.freeAiRpmLimit ?? 5)));
    return { requestLimit: reqLimit, tokenLimit: tokLimit, rpmLimit };
}

function getFreeQuotaStatus(subject, config = getConfig(), now = new Date()) {
    const window = getUtcDayWindow(now);
    const limits = getEffectiveFreeLimits(subject, config);
    const { bucketId, userId, keyId } = getFreeSubjectIdentity(subject);
    const unlimited = Boolean(!subject || subject.unlimited);

    const dbUsage = bucketId
        ? getFreeUsageSince({ userId, keyId, sinceIso: window.dayStartIso })
        : { requestsUsed: 0, tokensUsed: 0 };

    const activeReqs = bucketId ? Number(inFlightRequests.get(bucketId) || 0) : 0;
    const activeToks = bucketId ? Number(inFlightTokens.get(bucketId) || 0) : 0;

    const requestsUsed = dbUsage.requestsUsed;
    const tokensUsed = dbUsage.tokensUsed;
    const effectiveReqs = requestsUsed + activeReqs;
    const effectiveToks = tokensUsed + activeToks;

    const requestsRemaining = unlimited || limits.requestLimit <= 0
        ? null
        : Math.max(0, limits.requestLimit - effectiveReqs);
    const tokensRemaining = unlimited || limits.tokenLimit <= 0
        ? null
        : Math.max(0, limits.tokenLimit - effectiveToks);

    return {
        unlimited,
        requests_used: requestsUsed,
        requests_in_flight: activeReqs,
        requests_limit: unlimited ? null : (limits.requestLimit > 0 ? limits.requestLimit : null),
        requests_remaining: requestsRemaining,
        tokens_used: tokensUsed,
        tokens_in_flight: activeToks,
        tokens_limit: unlimited ? null : (limits.tokenLimit > 0 ? limits.tokenLimit : null),
        tokens_remaining: tokensRemaining,
        rpm_limit: unlimited ? null : (limits.rpmLimit > 0 ? limits.rpmLimit : null),
        resets_at: window.resetsAt,
        reset_epoch_sec: window.resetEpochSec,
        window: 'daily_utc'
    };
}

function setFreeQuotaHeaders(res, status) {
    if (!res || !status || status.unlimited) return;
    if (status.requests_limit !== null) {
        res.setHeader('X-FreeLimit-Requests-Limit', String(status.requests_limit));
        res.setHeader('X-FreeLimit-Requests-Remaining', String(status.requests_remaining ?? 0));
    }
    if (status.tokens_limit !== null) {
        res.setHeader('X-FreeLimit-Tokens-Limit', String(status.tokens_limit));
        res.setHeader('X-FreeLimit-Tokens-Remaining', String(status.tokens_remaining ?? 0));
    }
    if (status.reset_epoch_sec) {
        res.setHeader('X-FreeLimit-Reset', String(status.reset_epoch_sec));
    }
}

function acquireFreeQuotaSlot(apiKeyRecord, { estimatedPromptTokens = 0, config = getConfig(), now = new Date() } = {}) {
    if (!apiKeyRecord || apiKeyRecord.unlimited) {
        return {
            ok: true,
            unlimited: true,
            remainingTokens: Infinity,
            status: getFreeQuotaStatus(apiKeyRecord, config, now),
            release: () => {}
        };
    }

    const { bucketId, userId, keyId } = getFreeSubjectIdentity(apiKeyRecord);
    if (!bucketId) {
        return {
            ok: true,
            unlimited: true,
            remainingTokens: Infinity,
            status: getFreeQuotaStatus(null, config, now),
            release: () => {}
        };
    }

    const window = getUtcDayWindow(now);
    const limits = getEffectiveFreeLimits(apiKeyRecord, config);
    const nowMs = now.getTime();

    // 1. Free-model per-user RPM check
    if (limits.rpmLimit > 0) {
        const rpmWindowMs = 60_000;
        const fresh = (freeRpmBuckets.get(bucketId) || []).filter(ts => nowMs - ts < rpmWindowMs);
        if (fresh.length >= limits.rpmLimit) {
            const oldestTs = fresh[0] || nowMs;
            const retryAfterSec = Math.max(1, Math.ceil((rpmWindowMs - (nowMs - oldestTs)) / 1000));
            return {
                ok: false,
                status: 429,
                code: 'free_model_rate_limit_exceeded',
                retryAfterSec,
                message: `Free AI rate limit exceeded (${limits.rpmLimit} requests/min per user). Retry after ${retryAfterSec}s or use a paid model.`,
                quotaStatus: getFreeQuotaStatus(apiKeyRecord, config, now)
            };
        }
    }

    // 2. Daily persisted + in-flight quota check
    const dbUsage = getFreeUsageSince({ userId, keyId, sinceIso: window.dayStartIso });
    const activeReqs = Number(inFlightRequests.get(bucketId) || 0);
    const activeToks = Number(inFlightTokens.get(bucketId) || 0);
    const effectiveReqs = dbUsage.requestsUsed + activeReqs;
    const effectiveToks = dbUsage.tokensUsed + activeToks;

    if (limits.requestLimit > 0 && effectiveReqs >= limits.requestLimit) {
        return {
            ok: false,
            status: 429,
            code: 'free_daily_request_limit_exceeded',
            retryAfterSec: window.retryAfterSec,
            message: `Daily free AI request limit reached (${effectiveReqs}/${limits.requestLimit} requests). Quota resets at 00:00 UTC (07:00 WIB). Top up IDR balance to use paid models.`,
            quotaStatus: getFreeQuotaStatus(apiKeyRecord, config, now)
        };
    }

    if (limits.tokenLimit > 0 && effectiveToks >= limits.tokenLimit) {
        return {
            ok: false,
            status: 429,
            code: 'free_daily_token_limit_exceeded',
            retryAfterSec: window.retryAfterSec,
            message: `Daily free AI token limit reached (${effectiveToks.toLocaleString('en-US')}/${limits.tokenLimit.toLocaleString('en-US')} tokens). Quota resets at 00:00 UTC (07:00 WIB). Top up IDR balance to use paid models.`,
            quotaStatus: getFreeQuotaStatus(apiKeyRecord, config, now)
        };
    }

    // 3. Reserve slot
    const reservedToks = Math.max(0, Math.floor(Number(estimatedPromptTokens || 0)));
    if (limits.rpmLimit > 0) {
        const rpmWindowMs = 60_000;
        const fresh = (freeRpmBuckets.get(bucketId) || []).filter(ts => nowMs - ts < rpmWindowMs);
        fresh.push(nowMs);
        freeRpmBuckets.set(bucketId, fresh);
    }
    inFlightRequests.set(bucketId, activeReqs + 1);
    if (reservedToks > 0) {
        inFlightTokens.set(bucketId, activeToks + reservedToks);
    }

    const remainingTokens = limits.tokenLimit > 0
        ? Math.max(0, limits.tokenLimit - effectiveToks)
        : Infinity;

    let released = false;
    const release = () => {
        if (released) return;
        released = true;

        const nextReqs = Math.max(0, Number(inFlightRequests.get(bucketId) || 0) - 1);
        if (nextReqs <= 0) inFlightRequests.delete(bucketId);
        else inFlightRequests.set(bucketId, nextReqs);

        if (reservedToks > 0) {
            const nextToks = Math.max(0, Number(inFlightTokens.get(bucketId) || 0) - reservedToks);
            if (nextToks <= 0) inFlightTokens.delete(bucketId);
            else inFlightTokens.set(bucketId, nextToks);
        }
    };

    return {
        ok: true,
        unlimited: false,
        remainingTokens,
        limits,
        window,
        status: getFreeQuotaStatus(apiKeyRecord, config, now),
        release
    };
}

function getEffectiveFreeToolsLimits(subject, config = getConfig()) {
    const reqLimit = subject?.free_tools_daily_request_limit !== null && subject?.free_tools_daily_request_limit !== undefined
        ? Math.max(0, Math.floor(Number(subject.free_tools_daily_request_limit)))
        : Math.max(0, Math.floor(Number(config.freeToolsDailyRequestLimit ?? 50)));
    const rpmLimit = Math.max(0, Math.floor(Number(config.freeToolsRpmLimit ?? 10)));
    return { requestLimit: reqLimit, rpmLimit };
}

function getFreeToolsQuotaStatus(subject, config = getConfig(), now = new Date()) {
    const window = getUtcDayWindow(now);
    const limits = getEffectiveFreeToolsLimits(subject, config);
    const { bucketId, userId, keyId } = getFreeSubjectIdentity(subject);
    const unlimited = Boolean(!subject || subject.unlimited);

    const dbUsage = bucketId
        ? getFreeToolsUsageSince({ userId, keyId, sinceIso: window.dayStartIso })
        : { requestsUsed: 0 };

    const activeReqs = bucketId ? Number(inFlightToolRequests.get(bucketId) || 0) : 0;
    const requestsUsed = dbUsage.requestsUsed;
    const effectiveReqs = requestsUsed + activeReqs;
    const enabled = unlimited || limits.requestLimit > 0;

    const requestsRemaining = unlimited
        ? null
        : (limits.requestLimit > 0 ? Math.max(0, limits.requestLimit - effectiveReqs) : 0);

    return {
        enabled,
        unlimited,
        requests_used: requestsUsed,
        requests_in_flight: activeReqs,
        requests_limit: unlimited ? null : limits.requestLimit,
        requests_remaining: requestsRemaining,
        rpm_limit: unlimited ? null : (limits.rpmLimit > 0 ? limits.rpmLimit : null),
        resets_at: window.resetsAt,
        reset_epoch_sec: window.resetEpochSec,
        window: 'daily_utc'
    };
}

function setFreeToolsQuotaHeaders(res, status) {
    if (!res || !status || status.unlimited) return;
    if (status.requests_limit !== null && status.requests_limit > 0) {
        res.setHeader('X-FreeTools-Requests-Limit', String(status.requests_limit));
        res.setHeader('X-FreeTools-Requests-Remaining', String(status.requests_remaining ?? 0));
    }
    if (status.reset_epoch_sec && status.requests_limit !== null && status.requests_limit > 0) {
        res.setHeader('X-FreeTools-Reset', String(status.reset_epoch_sec));
    }
}

function acquireFreeToolsQuotaSlot(apiKeyRecord, { config = getConfig(), now = new Date() } = {}) {
    if (!apiKeyRecord || apiKeyRecord.unlimited) {
        return {
            ok: true,
            unlimited: true,
            usedFreeQuota: false,
            status: getFreeToolsQuotaStatus(apiKeyRecord, config, now),
            release: () => {}
        };
    }

    const { bucketId, userId, keyId } = getFreeSubjectIdentity(apiKeyRecord);
    if (!bucketId) {
        return {
            ok: true,
            unlimited: true,
            usedFreeQuota: false,
            status: getFreeToolsQuotaStatus(null, config, now),
            release: () => {}
        };
    }

    const window = getUtcDayWindow(now);
    const limits = getEffectiveFreeToolsLimits(apiKeyRecord, config);
    const nowMs = now.getTime();

    if (limits.requestLimit <= 0) {
        return {
            ok: false,
            disabled: true,
            reason: 'disabled',
            status: 402,
            code: 'free_tools_disabled',
            message: 'Free tools quota is disabled for this account.',
            quotaStatus: getFreeToolsQuotaStatus(apiKeyRecord, config, now)
        };
    }

    // 1. Daily persisted + in-flight quota check (tools-only)
    const dbUsage = getFreeToolsUsageSince({ userId, keyId, sinceIso: window.dayStartIso });
    const activeReqs = Number(inFlightToolRequests.get(bucketId) || 0);
    const effectiveReqs = dbUsage.requestsUsed + activeReqs;

    if (effectiveReqs >= limits.requestLimit) {
        return {
            ok: false,
            reason: 'daily_limit',
            status: 429,
            code: 'free_tools_daily_limit_exceeded',
            retryAfterSec: window.retryAfterSec,
            message: `Daily free tools request limit reached (${effectiveReqs}/${limits.requestLimit} requests). Quota resets at 00:00 UTC (07:00 WIB). Top up IDR balance to continue using tools.`,
            quotaStatus: getFreeToolsQuotaStatus(apiKeyRecord, config, now)
        };
    }

    // 2. Per-user free tools RPM check
    if (limits.rpmLimit > 0) {
        const rpmWindowMs = 60_000;
        const fresh = (freeToolsRpmBuckets.get(bucketId) || []).filter(ts => nowMs - ts < rpmWindowMs);
        if (fresh.length >= limits.rpmLimit) {
            const oldestTs = fresh[0] || nowMs;
            const retryAfterSec = Math.max(1, Math.ceil((rpmWindowMs - (nowMs - oldestTs)) / 1000));
            return {
                ok: false,
                reason: 'rpm_limit',
                status: 429,
                code: 'free_tools_rate_limit_exceeded',
                retryAfterSec,
                message: `Free tools rate limit exceeded (${limits.rpmLimit} requests/min per user). Retry after ${retryAfterSec}s or top up IDR balance.`,
                quotaStatus: getFreeToolsQuotaStatus(apiKeyRecord, config, now)
            };
        }
    }

    // 3. Reserve slot
    if (limits.rpmLimit > 0) {
        const rpmWindowMs = 60_000;
        const fresh = (freeToolsRpmBuckets.get(bucketId) || []).filter(ts => nowMs - ts < rpmWindowMs);
        fresh.push(nowMs);
        freeToolsRpmBuckets.set(bucketId, fresh);
    }
    inFlightToolRequests.set(bucketId, activeReqs + 1);

    let released = false;
    const release = () => {
        if (released) return;
        released = true;

        const nextReqs = Math.max(0, Number(inFlightToolRequests.get(bucketId) || 0) - 1);
        if (nextReqs <= 0) inFlightToolRequests.delete(bucketId);
        else inFlightToolRequests.set(bucketId, nextReqs);
    };

    return {
        ok: true,
        unlimited: false,
        usedFreeQuota: true,
        limits,
        window,
        status: getFreeToolsQuotaStatus(apiKeyRecord, config, now),
        release
    };
}

function resetFreeQuotaStateForTest() {
    inFlightRequests.clear();
    inFlightTokens.clear();
    freeRpmBuckets.clear();
    inFlightToolRequests.clear();
    freeToolsRpmBuckets.clear();
}

module.exports = {
    getUtcDayWindow,
    getEffectiveFreeLimits,
    getFreeQuotaStatus,
    setFreeQuotaHeaders,
    acquireFreeQuotaSlot,
    getEffectiveFreeToolsLimits,
    getFreeToolsQuotaStatus,
    setFreeToolsQuotaHeaders,
    acquireFreeToolsQuotaSlot,
    resetFreeQuotaStateForTest
};
