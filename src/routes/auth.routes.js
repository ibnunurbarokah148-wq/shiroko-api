const crypto = require('crypto');
const express = require('express');
const { getConfig } = require('../config/env');
const {
    createUser,
    getUserByEmail,
    getUserByGoogleId,
    updateUser,
    createSession,
    deleteSessionByTokenHash
} = require('../db/database');
const {
    SESSION_COOKIE_NAME,
    OAUTH_STATE_COOKIE_NAME,
    generateSessionToken,
    hashToken,
    parseCookies,
    buildCookie,
    resolveGoogleRedirectUri,
    generatePkcePair,
    buildGoogleAuthUrl,
    exchangeGoogleCode,
    fetchGoogleUserInfo,
    serializePublicUser
} = require('../services/auth.service');
const { rateLimitByIp } = require('../middlewares/rate-limit.middleware');

const router = express.Router();
const authRateLimit = rateLimitByIp({ maxRequests: 25, windowMs: 60_000, keyPrefix: 'auth' });
const ALLOWED_NEXT_VIEWS = new Set(['home', 'models', 'playground', 'console', 'keys', 'logs', 'wallet', 'docs', 'admin']);

function sanitizeNextView(raw) {
    const val = String(raw || '').trim().toLowerCase();
    return ALLOWED_NEXT_VIEWS.has(val) ? val : 'console';
}

function issueSessionCookie(req, res, user) {
    const config = getConfig();
    const rawToken = generateSessionToken();
    const maxAgeSec = config.sessionTtlDays * 24 * 60 * 60;
    const expiresAt = new Date(Date.now() + maxAgeSec * 1000).toISOString();

    createSession({
        userId: user.id,
        tokenHash: hashToken(rawToken),
        userAgent: req.headers['user-agent'] || null,
        ipAddress: req.ip || null,
        expiresAt
    });

    res.append(
        'Set-Cookie',
        buildCookie(SESSION_COOKIE_NAME, rawToken, {
            maxAge: maxAgeSec,
            httpOnly: true,
            sameSite: 'Lax',
            secure: config.cookieSecure
        })
    );
}

function clearSessionCookie(res, config = getConfig()) {
    res.append(
        'Set-Cookie',
        buildCookie(SESSION_COOKIE_NAME, '', {
            maxAge: 0,
            httpOnly: true,
            sameSite: 'Lax',
            secure: config.cookieSecure
        })
    );
}

router.get('/config', (_req, res) => {
    const config = getConfig();
    return res.json({
        authMode: 'google_only',
        googleEnabled: Boolean(config.googleClientId && config.googleClientSecret),
        newUserBonusIdr: config.newUserBonusIdr
    });
});

function rejectManualAuth(_req, res) {
    return res.status(403).json({
        error: {
            message: 'Login hanya menggunakan akun Google.',
            type: 'permission_error',
            code: 'google_only_auth'
        }
    });
}

router.post('/register', rejectManualAuth);
router.post('/login', rejectManualAuth);
router.post('/verify-email', rejectManualAuth);
router.post('/resend-code', rejectManualAuth);
router.post('/forgot-password', rejectManualAuth);
router.post('/reset-password', rejectManualAuth);

router.get('/google', authRateLimit, (req, res) => {
    const config = getConfig();
    if (!config.googleClientId || !config.googleClientSecret) {
        if (String(req.headers.accept || '').includes('application/json')) {
            return res.status(503).json({
                error: {
                    message: 'Google OAuth belum dikonfigurasi (GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET kosong).',
                    type: 'server_error',
                    code: 'google_not_configured'
                }
            });
        }
        return res.redirect('/?auth_error=google_not_configured#home');
    }

    const state = crypto.randomBytes(24).toString('hex');
    const { codeVerifier, codeChallenge } = generatePkcePair();
    const redirectUri = resolveGoogleRedirectUri(req, config);
    const nextView = sanitizeNextView(req.query.next);
    const statePayload = JSON.stringify({ state, codeVerifier, nextView });

    res.append(
        'Set-Cookie',
        buildCookie(OAUTH_STATE_COOKIE_NAME, statePayload, {
            maxAge: 600,
            httpOnly: true,
            sameSite: 'Lax',
            secure: config.cookieSecure
        })
    );

    const url = buildGoogleAuthUrl({
        state,
        codeChallenge,
        redirectUri,
        clientId: config.googleClientId
    });
    return res.redirect(url);
});

router.get('/google/callback', authRateLimit, async (req, res) => {
    const config = getConfig();
    const clearStateCookie = () => {
        res.append(
            'Set-Cookie',
            buildCookie(OAUTH_STATE_COOKIE_NAME, '', {
                maxAge: 0,
                httpOnly: true,
                sameSite: 'Lax',
                secure: config.cookieSecure
            })
        );
    };

    try {
        if (req.query.error) {
            clearStateCookie();
            return res.redirect('/?auth_error=google_denied#home');
        }

        const code = String(req.query.code || '').trim();
        const state = String(req.query.state || '').trim();
        const cookies = parseCookies(req.headers.cookie);
        let parsedState = null;
        try {
            parsedState = cookies[OAUTH_STATE_COOKIE_NAME] ? JSON.parse(cookies[OAUTH_STATE_COOKIE_NAME]) : null;
        } catch {}

        clearStateCookie();

        if (!code || !state || !parsedState?.state || !parsedState?.codeVerifier || parsedState.state !== state) {
            return res.redirect('/?auth_error=invalid_oauth_state#home');
        }

        const redirectUri = resolveGoogleRedirectUri(req, config);
        const tokenData = await exchangeGoogleCode({
            code,
            codeVerifier: parsedState.codeVerifier,
            redirectUri,
            clientId: config.googleClientId,
            clientSecret: config.googleClientSecret
        });

        const profile = await fetchGoogleUserInfo(tokenData.access_token);
        if (!profile.email_verified) {
            return res.redirect('/?auth_error=google_unverified_email#home');
        }

        let user = getUserByGoogleId(profile.sub) || getUserByEmail(profile.email);
        if (user) {
            if (!user.active) {
                return res.redirect('/?auth_error=account_disabled#home');
            }
            user = updateUser(user.id, {
                google_id: user.google_id || profile.sub,
                avatar_url: user.avatar_url || profile.picture,
                name: user.name || profile.name,
                email_verified: true
            });
        } else {
            user = createUser({
                email: profile.email,
                name: profile.name,
                avatarUrl: profile.picture,
                googleId: profile.sub,
                emailVerified: true,
                balanceIdr: config.newUserBonusIdr
            });
        }

        issueSessionCookie(req, res, user);
        const nextView = sanitizeNextView(parsedState?.nextView);
        return res.redirect(`/?auth_success=google#${nextView}`);
    } catch (err) {
        console.error('[AUTH] Google OAuth callback failed:', err.message);
        clearStateCookie();
        return res.redirect('/?auth_error=google_failed#home');
    }
});

router.post('/logout', (req, res) => {
    const config = getConfig();
    const cookies = parseCookies(req.headers.cookie);
    const rawToken = cookies[SESSION_COOKIE_NAME] || String(req.headers['x-session-token'] || '').trim();
    if (rawToken) {
        deleteSessionByTokenHash(hashToken(rawToken));
    }
    clearSessionCookie(res, config);
    return res.json({ ok: true });
});

router.get('/me', (req, res) => {
    return res.json({
        authenticated: Boolean(req.user),
        user: serializePublicUser(req.user)
    });
});

module.exports = router;
