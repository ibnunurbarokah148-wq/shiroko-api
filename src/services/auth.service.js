const crypto = require('crypto');
const { getConfig } = require('../config/env');

const SESSION_COOKIE_NAME = 'shiroko_session';
const OAUTH_STATE_COOKIE_NAME = 'shiroko_oauth_state';

let googleFetcherForTest = null;

function setGoogleOAuthFetcherForTest(fn) {
    googleFetcherForTest = typeof fn === 'function' ? fn : null;
}

function hashPassword(password) {
    const salt = crypto.randomBytes(16).toString('hex');
    const derived = crypto.scryptSync(String(password), salt, 64).toString('hex');
    return `scrypt:${salt}:${derived}`;
}

function verifyPassword(password, storedHash) {
    const raw = String(storedHash || '');
    const parts = raw.split(':');
    if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
    const [, salt, hexDigest] = parts;
    if (!salt || !hexDigest) return false;
    try {
        const expected = Buffer.from(hexDigest, 'hex');
        const actual = crypto.scryptSync(String(password || ''), salt, expected.length);
        if (actual.length !== expected.length) return false;
        return crypto.timingSafeEqual(actual, expected);
    } catch {
        return false;
    }
}

function isValidEmail(email) {
    const s = String(email || '').trim().toLowerCase();
    if (!s || s.length > 254) return false;
    return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(s);
}

function validatePassword(password) {
    const s = String(password || '');
    if (s.length < 8) {
        return 'Password minimal 8 karakter.';
    }
    if (s.length > 128) {
        return 'Password maksimal 128 karakter.';
    }
    if (!/[A-Za-z]/.test(s) || !/\d/.test(s)) {
        return 'Password harus mengandung minimal 1 huruf dan 1 angka.';
    }
    return null;
}

function validateDisplayName(name) {
    const s = String(name || '').trim();
    if (!s) return 'Nama tidak boleh kosong.';
    if (s.length > 80) return 'Nama maksimal 80 karakter.';
    return null;
}

function generateOtpCode() {
    return crypto.randomInt(100000, 1000000).toString();
}

function hashOtp(email, purpose, code) {
    const normalized = `${String(email || '').trim().toLowerCase()}|${String(purpose || '')}|${String(code || '').trim()}`;
    return crypto.createHash('sha256').update(normalized).digest('hex');
}

function generateSessionToken() {
    return crypto.randomBytes(32).toString('hex');
}

function hashToken(rawToken) {
    return crypto.createHash('sha256').update(String(rawToken || '')).digest('hex');
}

function parseCookies(cookieHeader) {
    const out = {};
    const raw = String(cookieHeader || '');
    if (!raw) return out;
    for (const part of raw.split(';')) {
        const eqIdx = part.indexOf('=');
        if (eqIdx === -1) continue;
        const name = part.slice(0, eqIdx).trim();
        const val = part.slice(eqIdx + 1).trim();
        if (!name) continue;
        try {
            out[name] = decodeURIComponent(val);
        } catch {
            out[name] = val;
        }
    }
    return out;
}

function buildCookie(name, value, options = {}) {
    const parts = [`${name}=${encodeURIComponent(String(value || ''))}`];
    parts.push(`Path=${options.path || '/'}`);
    if (options.maxAge !== undefined) {
        parts.push(`Max-Age=${Math.max(0, Math.floor(options.maxAge))}`);
    }
    if (options.httpOnly !== false) {
        parts.push('HttpOnly');
    }
    parts.push(`SameSite=${options.sameSite || 'Lax'}`);
    if (options.secure) {
        parts.push('Secure');
    }
    return parts.join('; ');
}

function resolvePublicOrigin(req, config = getConfig()) {
    if (config.publicBaseUrl) return config.publicBaseUrl;
    const protoHeader = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
    const protocol = protoHeader || req.protocol || 'http';
    const hostHeader = String(req.headers['x-forwarded-host'] || '').split(',')[0].trim();
    const host = hostHeader || req.headers.host || `localhost:${config.port}`;
    return `${protocol}://${host}`;
}

function resolveGoogleRedirectUri(req, config = getConfig()) {
    if (config.googleRedirectUri) return config.googleRedirectUri;
    return `${resolvePublicOrigin(req, config)}/api/auth/google/callback`;
}

function generatePkcePair() {
    const codeVerifier = crypto.randomBytes(32).toString('base64url');
    const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
    return { codeVerifier, codeChallenge };
}

function buildGoogleAuthUrl({ state, codeChallenge, redirectUri, clientId }) {
    const params = new URLSearchParams({
        client_id: clientId,
        redirect_uri: redirectUri,
        response_type: 'code',
        scope: 'openid email profile',
        state,
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
        access_type: 'online',
        prompt: 'select_account'
    });
    return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
}

async function doGoogleFetch(url, options) {
    if (googleFetcherForTest) {
        return googleFetcherForTest(url, options);
    }
    return fetch(url, options);
}

async function exchangeGoogleCode({ code, codeVerifier, redirectUri, clientId, clientSecret }) {
    const body = new URLSearchParams({
        code,
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: redirectUri,
        grant_type: 'authorization_code',
        code_verifier: codeVerifier
    });

    const res = await doGoogleFetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString()
    });
    const data = await res.json();
    if (!res.ok || !data?.access_token) {
        throw new Error(data?.error_description || data?.error || `Google token exchange failed (${res.status})`);
    }
    return data;
}

async function fetchGoogleUserInfo(accessToken) {
    const res = await doGoogleFetch('https://openidconnect.googleapis.com/v1/userinfo', {
        method: 'GET',
        headers: { Authorization: `Bearer ${accessToken}` }
    });
    const data = await res.json();
    if (!res.ok || !data?.sub || !data?.email) {
        throw new Error(data?.error_description || 'Failed to retrieve Google user profile');
    }
    return {
        sub: String(data.sub),
        email: String(data.email).trim().toLowerCase(),
        email_verified: Boolean(data.email_verified),
        name: String(data.name || data.email.split('@')[0]),
        picture: data.picture ? String(data.picture) : null
    };
}

function serializePublicUser(user) {
    if (!user) return null;
    return {
        id: user.id,
        email: user.email,
        name: user.name,
        avatar_url: user.avatar_url || null,
        role: user.role || 'user',
        email_verified: Boolean(user.email_verified),
        has_google: Boolean(user.google_id),
        balance_idr: Number(user.balance_idr || 0),
        unlimited: Boolean(user.unlimited),
        active: Boolean(user.active),
        created_at: user.created_at
    };
}

module.exports = {
    SESSION_COOKIE_NAME,
    OAUTH_STATE_COOKIE_NAME,
    hashPassword,
    verifyPassword,
    isValidEmail,
    validatePassword,
    validateDisplayName,
    generateOtpCode,
    hashOtp,
    generateSessionToken,
    hashToken,
    parseCookies,
    buildCookie,
    resolvePublicOrigin,
    resolveGoogleRedirectUri,
    generatePkcePair,
    buildGoogleAuthUrl,
    exchangeGoogleCode,
    fetchGoogleUserInfo,
    serializePublicUser,
    setGoogleOAuthFetcherForTest
};
