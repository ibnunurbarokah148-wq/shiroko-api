const walletReservedIdr = new Map();
const keyReservedIdr = new Map();
const walletInFlight = new Map();

function getWalletBucket(rec) {
    if (!rec) return null;
    return rec.user_id ? `user:${rec.user_id}` : `key:${rec.id}`;
}

function getKeyBucket(rec) {
    if (!rec?.id) return null;
    return `key:${rec.id}`;
}

function getReservedForWallet(rec) {
    const bucket = getWalletBucket(rec);
    return bucket ? Number(walletReservedIdr.get(bucket) || 0) : 0;
}

function getReservedForKey(rec) {
    const bucket = getKeyBucket(rec);
    return bucket ? Number(keyReservedIdr.get(bucket) || 0) : 0;
}

function getAvailableBalanceIdr(rec) {
    if (!rec) return Infinity;
    if (rec.unlimited) return Infinity;
    const balance = Number(rec.balance_idr || 0);
    const reserved = getReservedForWallet(rec);
    return Math.max(0, balance - reserved);
}

function canAffordModel(rec, resolvedModel, { count = 1, minEstimatedIdr = 0, alreadyReservedIdr = 0 } = {}) {
    if (!rec || rec.unlimited) return { ok: true };
    if (resolvedModel?.pricing?.isFree) return { ok: true };

    const perReq = Number(resolvedModel?.pricing?.perRequestIdr || 0);
    const requiredIdr = Math.max(
        Number(minEstimatedIdr || 0),
        perReq > 0 ? perReq * Math.max(1, Number(count || 1)) : 0
    );

    const selfReserved = Math.max(0, Number(alreadyReservedIdr || 0));
    const available = getAvailableBalanceIdr(rec) + selfReserved;
    if (available <= 0 || (requiredIdr > 0 && available < requiredIdr)) {
        return {
            ok: false,
            status: 402,
            code: 'insufficient_balance',
            message: requiredIdr > 0
                ? `Insufficient IDR balance (requires at least Rp${Math.ceil(requiredIdr)}).`
                : 'Insufficient IDR balance. Top up your account or use a :free model.'
        };
    }

    if (rec.credit_limit_idr !== null && rec.credit_limit_idr !== undefined) {
        const keyReserved = Math.max(0, getReservedForKey(rec) - selfReserved);
        if (Number(rec.usage_idr || 0) + keyReserved >= Number(rec.credit_limit_idr)) {
            return {
                ok: false,
                status: 402,
                code: 'key_credit_limit_exceeded',
                message: 'API key credit limit exceeded.'
            };
        }
    }

    return { ok: true, requiredIdr };
}

function acquireBudgetSlot(rec, { estimatedCostIdr = 0, maxConcurrent = 6, requirePositive = false } = {}) {
    if (!rec || rec.unlimited) {
        return { ok: true, expand: () => ({ ok: true }), release: () => {} };
    }

    const walletBucket = getWalletBucket(rec);
    const keyBucket = getKeyBucket(rec);
    let reservedCost = Math.max(0, Number(estimatedCostIdr || 0));

    const currentInFlight = Number(walletInFlight.get(walletBucket) || 0);
    if (maxConcurrent > 0 && currentInFlight >= maxConcurrent) {
        return {
            ok: false,
            status: 429,
            code: 'too_many_concurrent_requests',
            message: `Too many concurrent requests (max ${maxConcurrent} in-flight). Please wait for previous requests to finish.`
        };
    }

    if (requirePositive || reservedCost > 0) {
        const available = getAvailableBalanceIdr(rec);
        if (available <= 0 || (reservedCost > 0 && available < reservedCost)) {
            return {
                ok: false,
                status: 402,
                code: 'insufficient_balance',
                message: reservedCost > 0
                    ? `Insufficient IDR balance (requires at least Rp${Math.ceil(reservedCost)}).`
                    : 'Insufficient IDR balance. Top up your account or use a :free model.'
            };
        }

        if (rec.credit_limit_idr !== null && rec.credit_limit_idr !== undefined) {
            const keyReserved = getReservedForKey(rec);
            const limit = Number(rec.credit_limit_idr);
            const currentUsage = Number(rec.usage_idr || 0) + keyReserved;
            if (currentUsage >= limit) {
                return {
                    ok: false,
                    status: 402,
                    code: 'key_credit_limit_exceeded',
                    message: 'API key credit limit exceeded.'
                };
            }
        }
    }

    walletInFlight.set(walletBucket, currentInFlight + 1);
    if (reservedCost > 0) {
        walletReservedIdr.set(walletBucket, Number(walletReservedIdr.get(walletBucket) || 0) + reservedCost);
        if (keyBucket) {
            keyReservedIdr.set(keyBucket, Number(keyReservedIdr.get(keyBucket) || 0) + reservedCost);
        }
    }

    let released = false;
    const expand = (newEstimatedCostIdr) => {
        const nextCost = Math.max(0, Number(newEstimatedCostIdr || 0));
        if (released || nextCost <= reservedCost) return { ok: true };
        const delta = nextCost - reservedCost;
        const available = getAvailableBalanceIdr(rec);
        if (available < delta) {
            return {
                ok: false,
                status: 402,
                code: 'insufficient_balance',
                message: `Insufficient IDR balance (requires at least Rp${Math.ceil(nextCost)}).`
            };
        }
        walletReservedIdr.set(walletBucket, Number(walletReservedIdr.get(walletBucket) || 0) + delta);
        if (keyBucket) {
            keyReservedIdr.set(keyBucket, Number(keyReservedIdr.get(keyBucket) || 0) + delta);
        }
        reservedCost = nextCost;
        return { ok: true };
    };

    const release = () => {
        if (released) return;
        released = true;

        const curFlights = Number(walletInFlight.get(walletBucket) || 0) - 1;
        if (curFlights <= 0) walletInFlight.delete(walletBucket);
        else walletInFlight.set(walletBucket, curFlights);

        if (reservedCost > 0) {
            const nextWalletRes = Math.max(0, Number(walletReservedIdr.get(walletBucket) || 0) - reservedCost);
            if (nextWalletRes <= 1e-9) walletReservedIdr.delete(walletBucket);
            else walletReservedIdr.set(walletBucket, nextWalletRes);

            if (keyBucket) {
                const nextKeyRes = Math.max(0, Number(keyReservedIdr.get(keyBucket) || 0) - reservedCost);
                if (nextKeyRes <= 1e-9) keyReservedIdr.delete(keyBucket);
                else keyReservedIdr.set(keyBucket, nextKeyRes);
            }
        }
    };

    return { ok: true, expand, release };
}

module.exports = {
    getAvailableBalanceIdr,
    canAffordModel,
    acquireBudgetSlot
};
