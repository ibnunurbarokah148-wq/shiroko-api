const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');
const { getConfig } = require('../config/env');

let db = null;
let currentDbPath = null;

function hashApiKey(rawKey) {
    return crypto.createHash('sha256').update(String(rawKey || '')).digest('hex');
}

function getKeyPrefix(rawKey) {
    const str = String(rawKey || '');
    return str.length > 14 ? `${str.slice(0, 12)}...${str.slice(-4)}` : str.slice(0, 8);
}

function generateRawApiKey(prefix = 'sk-shiroko-') {
    return `${prefix}${crypto.randomBytes(24).toString('hex')}`;
}

function cloneRow(row) {
    return row ? { ...row } : null;
}

function cloneRows(rows) {
    return Array.isArray(rows) ? rows.map(r => ({ ...r })) : [];
}

function queryAll(sql, params = []) {
    if (!db) return [];
    const stmt = db.prepare(sql);
    return cloneRows(stmt.all(...params));
}

function queryOne(sql, params = []) {
    if (!db) return null;
    const stmt = db.prepare(sql);
    return cloneRow(stmt.get(...params));
}

function runStmt(sql, params = []) {
    if (!db) return { changes: 0, lastInsertRowid: 0 };
    const stmt = db.prepare(sql);
    return stmt.run(...params);
}

function closeDb() {
    if (!db) return;
    try {
        db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    } catch {}
    try {
        db.close();
    } catch {}
    db = null;
}

function flushDb() {
    closeDb();
}

function ensureColumn(tableName, columnName, columnDef) {
    const cols = queryAll(`PRAGMA table_info(${tableName})`);
    const exists = cols.some(c => c.name === columnName);
    if (!exists) {
        db.exec(`ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${columnDef};`);
    }
}

function createTables() {
    db.exec(`
        CREATE TABLE IF NOT EXISTS users (
            id TEXT PRIMARY KEY,
            email TEXT UNIQUE NOT NULL,
            name TEXT NOT NULL,
            avatar_url TEXT,
            password_hash TEXT,
            google_id TEXT UNIQUE,
            role TEXT NOT NULL DEFAULT 'user',
            email_verified INTEGER NOT NULL DEFAULT 0,
            balance_idr REAL NOT NULL DEFAULT 0,
            unlimited INTEGER NOT NULL DEFAULT 0,
            active INTEGER NOT NULL DEFAULT 1,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS email_verifications (
            id TEXT PRIMARY KEY,
            email TEXT NOT NULL,
            purpose TEXT NOT NULL,
            code_hash TEXT NOT NULL,
            attempts INTEGER NOT NULL DEFAULT 0,
            expires_at TEXT NOT NULL,
            consumed_at TEXT,
            created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS sessions (
            id TEXT PRIMARY KEY,
            user_id TEXT NOT NULL,
            token_hash TEXT UNIQUE NOT NULL,
            user_agent TEXT,
            ip_address TEXT,
            expires_at TEXT NOT NULL,
            created_at TEXT NOT NULL,
            FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS api_keys (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            key_hash TEXT UNIQUE NOT NULL,
            key_prefix TEXT NOT NULL,
            balance_idr REAL DEFAULT 0,
            unlimited INTEGER DEFAULT 0,
            active INTEGER DEFAULT 1,
            rate_limit_rpm INTEGER DEFAULT 120,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS usage_logs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            key_id TEXT,
            endpoint TEXT NOT NULL,
            requested_model TEXT,
            canonical_model TEXT,
            provider TEXT,
            upstream_model TEXT,
            fallback_used INTEGER DEFAULT 0,
            stream INTEGER DEFAULT 0,
            prompt_tokens INTEGER DEFAULT 0,
            completion_tokens INTEGER DEFAULT 0,
            cached_tokens INTEGER DEFAULT 0,
            total_tokens INTEGER DEFAULT 0,
            upstream_cost_idr REAL DEFAULT 0,
            billed_cost_idr REAL DEFAULT 0,
            status_code INTEGER DEFAULT 200,
            latency_ms INTEGER DEFAULT 0,
            error_message TEXT,
            created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS topup_invoices (
            id TEXT PRIMARY KEY,
            user_id TEXT NOT NULL,
            user_email TEXT NOT NULL,
            user_name TEXT NOT NULL,
            base_amount_idr REAL NOT NULL,
            unique_code INTEGER NOT NULL DEFAULT 0,
            total_amount_idr REAL NOT NULL,
            qris_string TEXT NOT NULL DEFAULT '',
            status TEXT NOT NULL DEFAULT 'pending',
            proof_mime TEXT,
            proof_data_url TEXT,
            note TEXT,
            approved_by TEXT,
            rejection_reason TEXT,
            bot_notified INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL,
            expires_at TEXT NOT NULL,
            paid_at TEXT,
            FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
        );
    `);

    ensureColumn('users', 'free_daily_request_limit', 'INTEGER');
    ensureColumn('users', 'free_daily_token_limit', 'INTEGER');
    ensureColumn('users', 'free_tools_daily_request_limit', 'INTEGER');

    ensureColumn('api_keys', 'user_id', 'TEXT');
    ensureColumn('api_keys', 'credit_limit_idr', 'REAL');
    ensureColumn('api_keys', 'usage_idr', 'REAL DEFAULT 0');
    ensureColumn('api_keys', 'last_used_at', 'TEXT');

    ensureColumn('usage_logs', 'request_id', 'TEXT');
    ensureColumn('usage_logs', 'user_id', 'TEXT');
    ensureColumn('usage_logs', 'cache_write_tokens', 'INTEGER DEFAULT 0');
    ensureColumn('usage_logs', 'is_free', 'INTEGER DEFAULT 0');

    ensureColumn('topup_invoices', 'provider', "TEXT DEFAULT 'static_qris'");
    ensureColumn('topup_invoices', 'external_tx_id', 'TEXT');
    ensureColumn('topup_invoices', 'qr_url', 'TEXT');
    ensureColumn('topup_invoices', 'qris_image', 'TEXT');
    ensureColumn('topup_invoices', 'payment_url', 'TEXT');
    ensureColumn('topup_invoices', 'admin_fee_idr', 'REAL DEFAULT 0');
    ensureColumn('topup_invoices', 'credit_amount_idr', 'REAL DEFAULT 0');
    ensureColumn('topup_invoices', 'fee_by', 'TEXT');
    ensureColumn('topup_invoices', 'qris_method', 'TEXT');
    ensureColumn('topup_invoices', 'is_test', 'INTEGER DEFAULT 0');

    db.exec(`
        CREATE INDEX IF NOT EXISTS idx_email_verif_lookup ON email_verifications(email, purpose, created_at);
        CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id);
        CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at);
        CREATE INDEX IF NOT EXISTS idx_api_keys_user_id ON api_keys(user_id);
        CREATE INDEX IF NOT EXISTS idx_usage_logs_key_id ON usage_logs(key_id);
        CREATE INDEX IF NOT EXISTS idx_usage_logs_user_id ON usage_logs(user_id);
        CREATE INDEX IF NOT EXISTS idx_usage_logs_request_id ON usage_logs(request_id);
        CREATE INDEX IF NOT EXISTS idx_usage_logs_created_at ON usage_logs(created_at);
        CREATE INDEX IF NOT EXISTS idx_usage_logs_user_free_date ON usage_logs(user_id, is_free, created_at);
        CREATE INDEX IF NOT EXISTS idx_usage_logs_key_free_date ON usage_logs(key_id, is_free, created_at);
        CREATE INDEX IF NOT EXISTS idx_topup_user_created ON topup_invoices(user_id, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_topup_status ON topup_invoices(status, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_topup_external_tx ON topup_invoices(external_tx_id);
    `);
}

function seedMasterKey(masterApiKey) {
    if (!masterApiKey) return;
    const keyHash = hashApiKey(masterApiKey);
    const existing = queryOne('SELECT id FROM api_keys WHERE key_hash = ?', [keyHash]);
    if (existing) return;

    const now = new Date().toISOString();
    const id = 'key_master';
    const existingId = queryOne('SELECT id FROM api_keys WHERE id = ?', [id]);
    if (existingId) {
        runStmt(
            'UPDATE api_keys SET key_hash = ?, key_prefix = ?, unlimited = 1, active = 1, updated_at = ? WHERE id = ?',
            [keyHash, getKeyPrefix(masterApiKey), now, id]
        );
    } else {
        runStmt(
            `INSERT INTO api_keys (id, name, key_hash, key_prefix, balance_idr, unlimited, active, rate_limit_rpm, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [id, 'Master Key', keyHash, getKeyPrefix(masterApiKey), 0, 1, 1, 600, now, now]
        );
    }
}

async function initDb(customPath = null) {
    const cfg = getConfig();
    const targetPath = path.resolve(customPath || cfg.dbPath);

    closeDb();

    currentDbPath = targetPath;
    const dir = path.dirname(targetPath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

    db = new DatabaseSync(targetPath);
    db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        PRAGMA busy_timeout = 5000;
        PRAGMA foreign_keys = ON;
    `);

    createTables();
    if (cfg.masterApiKey) {
        seedMasterKey(cfg.masterApiKey);
    }
    return db;
}

/* ==================== USERS ==================== */

function formatUserRow(row) {
    if (!row) return null;
    return {
        ...row,
        email_verified: Boolean(row.email_verified),
        balance_idr: Number(row.balance_idr || 0),
        unlimited: Boolean(row.unlimited),
        active: Boolean(row.active),
        free_daily_request_limit: row.free_daily_request_limit === null || row.free_daily_request_limit === undefined
            ? null
            : Number(row.free_daily_request_limit),
        free_daily_token_limit: row.free_daily_token_limit === null || row.free_daily_token_limit === undefined
            ? null
            : Number(row.free_daily_token_limit),
        free_tools_daily_request_limit: row.free_tools_daily_request_limit === null || row.free_tools_daily_request_limit === undefined
            ? null
            : Number(row.free_tools_daily_request_limit)
    };
}

function createUser({
    email,
    name,
    avatarUrl = null,
    passwordHash = null,
    googleId = null,
    role = 'user',
    emailVerified = false,
    balanceIdr = 0,
    unlimited = false,
    active = true
}) {
    if (!db) throw new Error('Database has not been initialized.');
    const normalizedEmail = String(email || '').trim().toLowerCase();
    const id = `usr_${crypto.randomBytes(8).toString('hex')}`;
    const now = new Date().toISOString();

    runStmt(
        `INSERT INTO users (
            id, email, name, avatar_url, password_hash, google_id, role,
            email_verified, balance_idr, unlimited, active, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
            id,
            normalizedEmail,
            String(name || normalizedEmail.split('@')[0]),
            avatarUrl || null,
            passwordHash || null,
            googleId || null,
            String(role || 'user'),
            emailVerified ? 1 : 0,
            Number(balanceIdr || 0),
            unlimited ? 1 : 0,
            active ? 1 : 0,
            now,
            now
        ]
    );
    return getUserById(id);
}

function getUserById(id) {
    if (!db || !id) return null;
    return formatUserRow(queryOne('SELECT * FROM users WHERE id = ?', [id]));
}

function getUserByEmail(email) {
    if (!db || !email) return null;
    const normalized = String(email).trim().toLowerCase();
    return formatUserRow(queryOne('SELECT * FROM users WHERE email = ?', [normalized]));
}

function getUserByGoogleId(googleId) {
    if (!db || !googleId) return null;
    return formatUserRow(queryOne('SELECT * FROM users WHERE google_id = ?', [String(googleId)]));
}

function updateUser(id, updates = {}) {
    if (!db || !id) return null;
    const existing = queryOne('SELECT * FROM users WHERE id = ?', [id]);
    if (!existing) return null;

    const nextName = updates.name !== undefined ? String(updates.name) : existing.name;
    const nextAvatar = updates.avatar_url !== undefined ? updates.avatar_url : existing.avatar_url;
    const nextPasswordHash = updates.password_hash !== undefined ? updates.password_hash : existing.password_hash;
    const nextGoogleId = updates.google_id !== undefined ? updates.google_id : existing.google_id;
    const nextRole = updates.role !== undefined ? String(updates.role) : existing.role;
    const nextVerified = updates.email_verified !== undefined ? (updates.email_verified ? 1 : 0) : existing.email_verified;
    const nextUnlimited = updates.unlimited !== undefined ? (updates.unlimited ? 1 : 0) : existing.unlimited;
    const nextActive = updates.active !== undefined ? (updates.active ? 1 : 0) : existing.active;
    const nextFreeReqLimit = updates.free_daily_request_limit !== undefined
        ? (updates.free_daily_request_limit === null || updates.free_daily_request_limit === ''
            ? null
            : Math.max(0, Math.floor(Number(updates.free_daily_request_limit))))
        : existing.free_daily_request_limit;
    const nextFreeTokLimit = updates.free_daily_token_limit !== undefined
        ? (updates.free_daily_token_limit === null || updates.free_daily_token_limit === ''
            ? null
            : Math.max(0, Math.floor(Number(updates.free_daily_token_limit))))
        : existing.free_daily_token_limit;
    const nextFreeToolsReqLimit = updates.free_tools_daily_request_limit !== undefined
        ? (updates.free_tools_daily_request_limit === null || updates.free_tools_daily_request_limit === ''
            ? null
            : Math.max(0, Math.floor(Number(updates.free_tools_daily_request_limit))))
        : existing.free_tools_daily_request_limit;

    let nextBalance = Number(existing.balance_idr || 0);
    if (updates.add_balance_idr !== undefined) {
        nextBalance = Math.max(0, nextBalance + Number(updates.add_balance_idr || 0));
    } else if (updates.balance_idr !== undefined) {
        nextBalance = Math.max(0, Number(updates.balance_idr || 0));
    }

    const now = new Date().toISOString();
    runStmt(
        `UPDATE users SET
            name = ?, avatar_url = ?, password_hash = ?, google_id = ?, role = ?,
            email_verified = ?, balance_idr = ?, unlimited = ?, active = ?,
            free_daily_request_limit = ?, free_daily_token_limit = ?, free_tools_daily_request_limit = ?, updated_at = ?
         WHERE id = ?`,
        [
            nextName,
            nextAvatar,
            nextPasswordHash,
            nextGoogleId,
            nextRole,
            nextVerified,
            nextBalance,
            nextUnlimited,
            nextActive,
            nextFreeReqLimit,
            nextFreeTokLimit,
            nextFreeToolsReqLimit,
            now,
            id
        ]
    );
    return getUserById(id);
}

function listUsers() {
    if (!db) return [];
    const rows = queryAll(
        `SELECT
            u.id, u.email, u.name, u.avatar_url, u.google_id, u.role,
            u.email_verified, u.balance_idr, u.unlimited, u.active,
            u.free_daily_request_limit, u.free_daily_token_limit, u.free_tools_daily_request_limit,
            u.created_at, u.updated_at,
            (SELECT COUNT(*) FROM api_keys k WHERE k.user_id = u.id) AS key_count,
            (SELECT COALESCE(SUM(l.billed_cost_idr), 0) FROM usage_logs l WHERE l.user_id = u.id) AS total_billed_idr,
            (SELECT COUNT(*) FROM usage_logs l WHERE l.user_id = u.id) AS total_requests
         FROM users u
         ORDER BY u.created_at DESC`
    );
    return rows.map(r => ({
        ...formatUserRow(r),
        has_google: Boolean(r.google_id),
        key_count: Number(r.key_count || 0),
        total_billed_idr: Number(r.total_billed_idr || 0),
        total_requests: Number(r.total_requests || 0)
    }));
}

/* ==================== EMAIL OTP VERIFICATIONS ==================== */

function invalidateUnconsumedOtps(email, purpose) {
    if (!db) return;
    const now = new Date().toISOString();
    runStmt(
        `UPDATE email_verifications SET consumed_at = ? WHERE email = ? AND purpose = ? AND consumed_at IS NULL`,
        [now, String(email).trim().toLowerCase(), String(purpose)]
    );
}

function createEmailVerification({ email, purpose, codeHash, expiresAt }) {
    if (!db) throw new Error('Database has not been initialized.');
    const normalizedEmail = String(email).trim().toLowerCase();
    invalidateUnconsumedOtps(normalizedEmail, purpose);

    const id = `otp_${crypto.randomBytes(8).toString('hex')}`;
    const now = new Date().toISOString();
    runStmt(
        `INSERT INTO email_verifications (id, email, purpose, code_hash, attempts, expires_at, consumed_at, created_at)
         VALUES (?, ?, ?, ?, 0, ?, NULL, ?)`,
        [id, normalizedEmail, String(purpose), String(codeHash), String(expiresAt), now]
    );
    return queryOne('SELECT * FROM email_verifications WHERE id = ?', [id]);
}

function getLatestEmailVerification(email, purpose) {
    if (!db) return null;
    return queryOne(
        `SELECT * FROM email_verifications
         WHERE email = ? AND purpose = ?
         ORDER BY created_at DESC LIMIT 1`,
        [String(email).trim().toLowerCase(), String(purpose)]
    );
}

function incrementOtpAttempt(id) {
    if (!db) return;
    runStmt('UPDATE email_verifications SET attempts = attempts + 1 WHERE id = ?', [id]);
}

function consumeEmailVerification(id) {
    if (!db) return;
    runStmt('UPDATE email_verifications SET consumed_at = ? WHERE id = ?', [new Date().toISOString(), id]);
}

/* ==================== SESSIONS ==================== */

function createSession({ userId, tokenHash, userAgent = null, ipAddress = null, expiresAt }) {
    if (!db) throw new Error('Database has not been initialized.');
    const id = `ses_${crypto.randomBytes(8).toString('hex')}`;
    const now = new Date().toISOString();
    runStmt(
        `INSERT INTO sessions (id, user_id, token_hash, user_agent, ip_address, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [id, userId, tokenHash, userAgent ? String(userAgent).slice(0, 240) : null, ipAddress || null, expiresAt, now]
    );
    return queryOne('SELECT * FROM sessions WHERE id = ?', [id]);
}

function getSessionWithUser(tokenHash) {
    if (!db || !tokenHash) return null;
    const row = queryOne(
        `SELECT
            s.id AS session_id, s.user_id AS session_user_id, s.expires_at AS session_expires_at, s.created_at AS session_created_at,
            u.id, u.email, u.name, u.avatar_url, u.google_id, u.role, u.email_verified, u.balance_idr, u.unlimited, u.active,
            u.free_daily_request_limit, u.free_daily_token_limit, u.free_tools_daily_request_limit,
            u.created_at, u.updated_at
         FROM sessions s
         INNER JOIN users u ON u.id = s.user_id
         WHERE s.token_hash = ?`,
        [tokenHash]
    );
    if (!row) return null;
    if (new Date(row.session_expires_at).getTime() <= Date.now()) {
        deleteSessionByTokenHash(tokenHash);
        return null;
    }
    return {
        session: {
            id: row.session_id,
            user_id: row.session_user_id,
            expires_at: row.session_expires_at,
            created_at: row.session_created_at
        },
        user: formatUserRow({
            id: row.id,
            email: row.email,
            name: row.name,
            avatar_url: row.avatar_url,
            google_id: row.google_id,
            role: row.role,
            email_verified: row.email_verified,
            balance_idr: row.balance_idr,
            unlimited: row.unlimited,
            active: row.active,
            free_daily_request_limit: row.free_daily_request_limit,
            free_daily_token_limit: row.free_daily_token_limit,
            free_tools_daily_request_limit: row.free_tools_daily_request_limit,
            created_at: row.created_at,
            updated_at: row.updated_at
        })
    };
}

function deleteSessionByTokenHash(tokenHash) {
    if (!db || !tokenHash) return;
    runStmt('DELETE FROM sessions WHERE token_hash = ?', [tokenHash]);
}

function deleteUserSessions(userId) {
    if (!db || !userId) return;
    runStmt('DELETE FROM sessions WHERE user_id = ?', [userId]);
}

function pruneExpiredSessions() {
    if (!db) return;
    runStmt('DELETE FROM sessions WHERE expires_at <= ?', [new Date().toISOString()]);
}

/* ==================== API KEYS ==================== */

function formatApiKeyRow(row) {
    if (!row) return null;
    return {
        ...row,
        balance_idr: Number(row.balance_idr || 0),
        credit_limit_idr: row.credit_limit_idr === null || row.credit_limit_idr === undefined ? null : Number(row.credit_limit_idr),
        usage_idr: Number(row.usage_idr || 0),
        unlimited: Boolean(row.unlimited),
        active: Boolean(row.active),
        rate_limit_rpm: Number(row.rate_limit_rpm || 120)
    };
}

function createApiKey({
    name = 'API Key',
    balanceIdr = 0,
    unlimited = false,
    rateLimitRpm = 120,
    rawKey = null,
    userId = null,
    creditLimitIdr = null
} = {}) {
    if (!db) throw new Error('Database has not been initialized.');
    const key = rawKey || generateRawApiKey();
    const keyHash = hashApiKey(key);
    const keyPrefix = getKeyPrefix(key);
    const id = `key_${crypto.randomBytes(8).toString('hex')}`;
    const now = new Date().toISOString();
    const limitVal = creditLimitIdr === null || creditLimitIdr === undefined || creditLimitIdr === ''
        ? null
        : Math.max(0, Number(creditLimitIdr));

    runStmt(
        `INSERT INTO api_keys (
            id, name, key_hash, key_prefix, balance_idr, unlimited, active, rate_limit_rpm,
            user_id, credit_limit_idr, usage_idr, last_used_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, 0, NULL, ?, ?)`,
        [
            id,
            String(name),
            keyHash,
            keyPrefix,
            Number(balanceIdr || 0),
            unlimited ? 1 : 0,
            Number(rateLimitRpm || 120),
            userId || null,
            limitVal,
            now,
            now
        ]
    );

    return {
        id,
        name: String(name),
        api_key: key,
        key_prefix: keyPrefix,
        user_id: userId || null,
        balance_idr: Number(balanceIdr || 0),
        credit_limit_idr: limitVal,
        usage_idr: 0,
        unlimited: Boolean(unlimited),
        active: true,
        rate_limit_rpm: Number(rateLimitRpm || 120),
        created_at: now
    };
}

function verifyApiKey(rawKey) {
    if (!db || !rawKey) return null;
    const keyHash = hashApiKey(rawKey);
    const row = queryOne(
        `SELECT
            k.*,
            u.email AS user_email,
            u.name AS user_name,
            u.balance_idr AS user_balance_idr,
            u.unlimited AS user_unlimited,
            u.active AS user_active,
            u.email_verified AS user_email_verified,
            u.free_daily_request_limit AS user_free_daily_request_limit,
            u.free_daily_token_limit AS user_free_daily_token_limit,
            u.free_tools_daily_request_limit AS user_free_tools_daily_request_limit
         FROM api_keys k
         LEFT JOIN users u ON u.id = k.user_id
         WHERE k.key_hash = ?`,
        [keyHash]
    );
    if (!row) return null;

    const hasUser = Boolean(row.user_id);
    const effectiveBalance = hasUser ? Number(row.user_balance_idr || 0) : Number(row.balance_idr || 0);
    const effectiveUnlimited = hasUser ? Boolean(row.user_unlimited || row.unlimited) : Boolean(row.unlimited);
    const userActive = hasUser ? Boolean(row.user_active) : true;
    const userVerified = hasUser ? Boolean(row.user_email_verified) : true;

    return {
        id: row.id,
        name: row.name,
        key_prefix: row.key_prefix,
        user_id: row.user_id || null,
        user_email: row.user_email || null,
        user_name: row.user_name || null,
        user_active: userActive,
        user_email_verified: userVerified,
        free_daily_request_limit: row.user_free_daily_request_limit === null || row.user_free_daily_request_limit === undefined
            ? null
            : Number(row.user_free_daily_request_limit),
        free_daily_token_limit: row.user_free_daily_token_limit === null || row.user_free_daily_token_limit === undefined
            ? null
            : Number(row.user_free_daily_token_limit),
        free_tools_daily_request_limit: row.user_free_tools_daily_request_limit === null || row.user_free_tools_daily_request_limit === undefined
            ? null
            : Number(row.user_free_tools_daily_request_limit),
        balance_idr: effectiveBalance,
        key_balance_idr: Number(row.balance_idr || 0),
        credit_limit_idr: row.credit_limit_idr === null || row.credit_limit_idr === undefined ? null : Number(row.credit_limit_idr),
        usage_idr: Number(row.usage_idr || 0),
        unlimited: effectiveUnlimited,
        active: Boolean(row.active),
        rate_limit_rpm: Number(row.rate_limit_rpm || 120),
        last_used_at: row.last_used_at || null,
        created_at: row.created_at,
        updated_at: row.updated_at
    };
}

function getApiKeyById(id) {
    if (!db) return null;
    const row = queryOne(
        `SELECT id, name, key_prefix, user_id, balance_idr, credit_limit_idr, usage_idr, unlimited, active, rate_limit_rpm, last_used_at, created_at, updated_at
         FROM api_keys WHERE id = ?`,
        [id]
    );
    return formatApiKeyRow(row);
}

function listApiKeys() {
    if (!db) return [];
    const rows = queryAll(
        `SELECT k.id, k.name, k.key_prefix, k.user_id, u.email AS user_email,
                k.balance_idr, k.credit_limit_idr, k.usage_idr, k.unlimited, k.active, k.rate_limit_rpm,
                k.last_used_at, k.created_at, k.updated_at
         FROM api_keys k
         LEFT JOIN users u ON u.id = k.user_id
         ORDER BY k.created_at DESC`
    );
    return rows.map(formatApiKeyRow);
}

function listUserApiKeys(userId) {
    if (!db || !userId) return [];
    const rows = queryAll(
        `SELECT id, name, key_prefix, user_id, balance_idr, credit_limit_idr, usage_idr, unlimited, active, rate_limit_rpm, last_used_at, created_at, updated_at
         FROM api_keys WHERE user_id = ? ORDER BY created_at DESC`,
        [userId]
    );
    return rows.map(formatApiKeyRow);
}

function getUserApiKeyById(userId, keyId) {
    if (!db || !userId || !keyId) return null;
    const row = queryOne(
        `SELECT id, name, key_prefix, user_id, balance_idr, credit_limit_idr, usage_idr, unlimited, active, rate_limit_rpm, last_used_at, created_at, updated_at
         FROM api_keys WHERE id = ? AND user_id = ?`,
        [keyId, userId]
    );
    return formatApiKeyRow(row);
}

function updateApiKey(id, updates = {}) {
    if (!db) return null;
    const existing = queryOne('SELECT * FROM api_keys WHERE id = ?', [id]);
    if (!existing) return null;

    const nextName = updates.name !== undefined ? String(updates.name) : existing.name;
    let nextBalance = Number(existing.balance_idr || 0);
    if (updates.add_balance_idr !== undefined) {
        nextBalance = Math.max(0, nextBalance + Number(updates.add_balance_idr || 0));
    } else if (updates.balance_idr !== undefined) {
        nextBalance = Math.max(0, Number(updates.balance_idr || 0));
    }
    const nextCreditLimit = updates.credit_limit_idr !== undefined
        ? (updates.credit_limit_idr === null || updates.credit_limit_idr === '' ? null : Math.max(0, Number(updates.credit_limit_idr)))
        : existing.credit_limit_idr;
    const nextUnlimited = updates.unlimited !== undefined ? (updates.unlimited ? 1 : 0) : existing.unlimited;
    const nextActive = updates.active !== undefined ? (updates.active ? 1 : 0) : existing.active;
    const nextRpm = updates.rate_limit_rpm !== undefined ? Number(updates.rate_limit_rpm) : existing.rate_limit_rpm;
    const now = new Date().toISOString();

    runStmt(
        `UPDATE api_keys SET name = ?, balance_idr = ?, credit_limit_idr = ?, unlimited = ?, active = ?, rate_limit_rpm = ?, updated_at = ? WHERE id = ?`,
        [nextName, nextBalance, nextCreditLimit, nextUnlimited, nextActive, nextRpm, now, id]
    );
    return getApiKeyById(id);
}

function updateUserApiKey(userId, keyId, updates = {}) {
    if (!db || !userId || !keyId) return null;
    const existing = queryOne('SELECT * FROM api_keys WHERE id = ? AND user_id = ?', [keyId, userId]);
    if (!existing) return null;

    const nextName = updates.name !== undefined ? String(updates.name) : existing.name;
    const nextActive = updates.active !== undefined ? (updates.active ? 1 : 0) : existing.active;
    const nextCreditLimit = updates.credit_limit_idr !== undefined
        ? (updates.credit_limit_idr === null || updates.credit_limit_idr === '' ? null : Math.max(0, Number(updates.credit_limit_idr)))
        : existing.credit_limit_idr;
    const now = new Date().toISOString();

    runStmt(
        `UPDATE api_keys SET name = ?, active = ?, credit_limit_idr = ?, updated_at = ? WHERE id = ? AND user_id = ?`,
        [nextName, nextActive, nextCreditLimit, now, keyId, userId]
    );
    return getUserApiKeyById(userId, keyId);
}

function deleteApiKey(id) {
    if (!db) return false;
    const existing = queryOne('SELECT id FROM api_keys WHERE id = ?', [id]);
    if (!existing) return false;
    runStmt('DELETE FROM api_keys WHERE id = ?', [id]);
    return true;
}

function deleteUserApiKey(userId, keyId) {
    if (!db || !userId || !keyId) return false;
    const existing = queryOne('SELECT id FROM api_keys WHERE id = ? AND user_id = ?', [keyId, userId]);
    if (!existing) return false;
    runStmt('DELETE FROM api_keys WHERE id = ? AND user_id = ?', [keyId, userId]);
    return true;
}

function deductBalance(keyId, amountIdr) {
    if (!db || !keyId) return null;
    const cost = Math.max(0, Number(amountIdr || 0));
    const now = new Date().toISOString();

    db.exec('BEGIN IMMEDIATE;');
    try {
        const keyRow = queryOne('SELECT id, user_id, balance_idr, unlimited, usage_idr FROM api_keys WHERE id = ?', [keyId]);
        if (!keyRow) {
            db.exec('COMMIT;');
            return null;
        }

        const nextUsageIdr = Number(keyRow.usage_idr || 0) + cost;
        runStmt('UPDATE api_keys SET usage_idr = ?, last_used_at = ?, updated_at = ? WHERE id = ?', [
            nextUsageIdr,
            now,
            now,
            keyId
        ]);

        if (keyRow.user_id) {
            const userRow = queryOne('SELECT id, balance_idr, unlimited FROM users WHERE id = ?', [keyRow.user_id]);
            if (!userRow) {
                db.exec('COMMIT;');
                return null;
            }
            if (userRow.unlimited || keyRow.unlimited || cost === 0) {
                db.exec('COMMIT;');
                return Number(userRow.balance_idr || 0);
            }
            const nextBalance = Math.max(0, Number(userRow.balance_idr || 0) - cost);
            runStmt('UPDATE users SET balance_idr = ?, updated_at = ? WHERE id = ?', [nextBalance, now, userRow.id]);
            db.exec('COMMIT;');
            return nextBalance;
        }

        if (keyRow.unlimited || cost === 0) {
            db.exec('COMMIT;');
            return Number(keyRow.balance_idr || 0);
        }

        const nextBalance = Math.max(0, Number(keyRow.balance_idr || 0) - cost);
        runStmt('UPDATE api_keys SET balance_idr = ?, updated_at = ? WHERE id = ?', [nextBalance, now, keyId]);
        db.exec('COMMIT;');
        return nextBalance;
    } catch (err) {
        try {
            db.exec('ROLLBACK;');
        } catch {}
        throw err;
    }
}

/* ==================== USAGE LOGS & GENERATION LOOKUP ==================== */

function logUsage(entry = {}) {
    if (!db) return;
    const now = new Date().toISOString();
    runStmt(
        `INSERT INTO usage_logs (
            request_id, key_id, user_id, endpoint, requested_model, canonical_model, provider, upstream_model,
            fallback_used, stream, prompt_tokens, completion_tokens, cached_tokens, cache_write_tokens, total_tokens,
            upstream_cost_idr, billed_cost_idr, is_free, status_code, latency_ms, error_message, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
            entry.requestId || null,
            entry.keyId || null,
            entry.userId || null,
            entry.endpoint || '/v1/chat/completions',
            entry.requestedModel || null,
            entry.canonicalModel || null,
            entry.provider || null,
            entry.upstreamModel || null,
            entry.fallbackUsed ? 1 : 0,
            entry.stream ? 1 : 0,
            Number(entry.promptTokens || 0),
            Number(entry.completionTokens || 0),
            Number(entry.cachedTokens || 0),
            Number(entry.cacheWriteTokens || 0),
            Number(entry.totalTokens || 0),
            Number(entry.upstreamCostIdr || 0),
            Number(entry.billedCostIdr || 0),
            entry.isFree ? 1 : 0,
            Number(entry.statusCode || 200),
            Number(entry.latencyMs || 0),
            entry.errorMessage ? String(entry.errorMessage).slice(0, 500) : null,
            now
        ]
    );
}

function getFreeUsageSince({ userId = null, keyId = null, sinceIso } = {}) {
    if (!db || !sinceIso) return { requestsUsed: 0, tokensUsed: 0 };
    if (userId) {
        const row = queryOne(
            `SELECT
                COUNT(*) AS requests_used,
                COALESCE(SUM(l.total_tokens), 0) AS tokens_used
             FROM usage_logs l
             LEFT JOIN api_keys k ON k.id = l.key_id
             WHERE (l.user_id = ? OR k.user_id = ?)
               AND l.is_free = 1
               AND COALESCE(l.provider, '') != 'tools'
               AND l.status_code >= 200 AND l.status_code < 400
               AND l.created_at >= ?`,
            [userId, userId, sinceIso]
        );
        return {
            requestsUsed: Number(row?.requests_used || 0),
            tokensUsed: Number(row?.tokens_used || 0)
        };
    }
    if (keyId) {
        const row = queryOne(
            `SELECT
                COUNT(*) AS requests_used,
                COALESCE(SUM(total_tokens), 0) AS tokens_used
             FROM usage_logs
             WHERE key_id = ?
               AND is_free = 1
               AND COALESCE(provider, '') != 'tools'
               AND status_code >= 200 AND status_code < 400
               AND created_at >= ?`,
            [keyId, sinceIso]
        );
        return {
            requestsUsed: Number(row?.requests_used || 0),
            tokensUsed: Number(row?.tokens_used || 0)
        };
    }
    return { requestsUsed: 0, tokensUsed: 0 };
}

function getFreeToolsUsageSince({ userId = null, keyId = null, sinceIso } = {}) {
    if (!db || !sinceIso) return { requestsUsed: 0 };
    if (userId) {
        const row = queryOne(
            `SELECT
                COUNT(*) AS requests_used
             FROM usage_logs l
             LEFT JOIN api_keys k ON k.id = l.key_id
             WHERE (l.user_id = ? OR k.user_id = ?)
               AND l.is_free = 1
               AND l.provider = 'tools'
               AND l.status_code >= 200 AND l.status_code < 400
               AND l.created_at >= ?`,
            [userId, userId, sinceIso]
        );
        return {
            requestsUsed: Number(row?.requests_used || 0)
        };
    }
    if (keyId) {
        const row = queryOne(
            `SELECT
                COUNT(*) AS requests_used
             FROM usage_logs
             WHERE key_id = ?
               AND is_free = 1
               AND provider = 'tools'
               AND status_code >= 200 AND status_code < 400
               AND created_at >= ?`,
            [keyId, sinceIso]
        );
        return {
            requestsUsed: Number(row?.requests_used || 0)
        };
    }
    return { requestsUsed: 0 };
}

function getUsageByRequestId(requestId, keyId = null) {
    if (!db || !requestId) return null;
    if (keyId) {
        return queryOne('SELECT * FROM usage_logs WHERE request_id = ? AND key_id = ? LIMIT 1', [requestId, keyId]);
    }
    return queryOne('SELECT * FROM usage_logs WHERE request_id = ? LIMIT 1', [requestId]);
}

function buildUsageOverviewStats({ userId = null, keyId = null, filterKeyId = null } = {}) {
    if (!db || (!userId && !keyId)) {
        return {
            spend_30d_idr: 0,
            prev_spend_30d_idr: 0,
            requests_30d: 0,
            tokens_30d: 0,
            prev_requests_30d: 0,
            spend_7d_idr: 0,
            avg_spend_day_7d_idr: 0,
            spend_month_idr: 0,
            month_start_iso: new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1)).toISOString(),
            top_models_30d: []
        };
    }

    const now = new Date();
    const day30Iso = new Date(now.getTime() - 30 * 86_400_000).toISOString();
    const day60Iso = new Date(now.getTime() - 60 * 86_400_000).toISOString();
    const day7Iso = new Date(now.getTime() - 7 * 86_400_000).toISOString();
    const monthStartIso = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0, 0)).toISOString();

    let fromClause;
    let whereClause;
    let baseParams;

    if (userId) {
        fromClause = 'FROM usage_logs l LEFT JOIN api_keys k ON k.id = l.key_id';
        whereClause = `(l.user_id = ? OR k.user_id = ?)${filterKeyId ? ' AND l.key_id = ?' : ''}`;
        baseParams = filterKeyId ? [userId, userId, filterKeyId] : [userId, userId];
    } else {
        fromClause = 'FROM usage_logs l';
        whereClause = 'l.key_id = ?';
        baseParams = [keyId];
    }

    const agg = queryOne(
        `SELECT
            COALESCE(SUM(CASE WHEN l.created_at >= ? THEN l.billed_cost_idr ELSE 0 END), 0) AS spend_30d_idr,
            COALESCE(SUM(CASE WHEN l.created_at >= ? AND l.created_at < ? THEN l.billed_cost_idr ELSE 0 END), 0) AS prev_spend_30d_idr,
            SUM(CASE WHEN l.created_at >= ? THEN 1 ELSE 0 END) AS requests_30d,
            COALESCE(SUM(CASE WHEN l.created_at >= ? THEN l.total_tokens ELSE 0 END), 0) AS tokens_30d,
            SUM(CASE WHEN l.created_at >= ? AND l.created_at < ? THEN 1 ELSE 0 END) AS prev_requests_30d,
            COALESCE(SUM(CASE WHEN l.created_at >= ? THEN l.billed_cost_idr ELSE 0 END), 0) AS spend_7d_idr,
            COALESCE(SUM(CASE WHEN l.created_at >= ? THEN l.billed_cost_idr ELSE 0 END), 0) AS spend_month_idr
         ${fromClause}
         WHERE ${whereClause}`,
        [
            day30Iso,
            day60Iso, day30Iso,
            day30Iso,
            day30Iso,
            day60Iso, day30Iso,
            day7Iso,
            monthStartIso,
            ...baseParams
        ]
    );

    const topRows = queryAll(
        `SELECT
            COALESCE(NULLIF(l.canonical_model, ''), NULLIF(l.requested_model, ''), l.endpoint) AS model,
            COUNT(*) AS requests,
            COALESCE(SUM(l.total_tokens), 0) AS total_tokens,
            COALESCE(SUM(l.billed_cost_idr), 0) AS billed_idr
         ${fromClause}
         WHERE ${whereClause}
           AND l.created_at >= ?
         GROUP BY COALESCE(NULLIF(l.canonical_model, ''), NULLIF(l.requested_model, ''), l.endpoint)
         ORDER BY billed_idr DESC, requests DESC
         LIMIT 5`,
        [...baseParams, day30Iso]
    );

    const spend7d = Number(agg?.spend_7d_idr || 0);
    return {
        spend_30d_idr: Number(agg?.spend_30d_idr || 0),
        prev_spend_30d_idr: Number(agg?.prev_spend_30d_idr || 0),
        requests_30d: Number(agg?.requests_30d || 0),
        tokens_30d: Number(agg?.tokens_30d || 0),
        prev_requests_30d: Number(agg?.prev_requests_30d || 0),
        spend_7d_idr: spend7d,
        avg_spend_day_7d_idr: spend7d / 7,
        spend_month_idr: Number(agg?.spend_month_idr || 0),
        month_start_iso: monthStartIso,
        top_models_30d: topRows.map(r => ({
            model: r.model || '-',
            requests: Number(r.requests || 0),
            total_tokens: Number(r.total_tokens || 0),
            billed_idr: Number(r.billed_idr || 0)
        }))
    };
}

function getKeyUsageSummary(keyId, limit = 50) {
    if (!db) return { totals: {}, recent: [], overview: buildUsageOverviewStats() };
    const totals = queryOne(
        `SELECT
            COUNT(*) as total_requests,
            SUM(CASE WHEN status_code >= 200 AND status_code < 400 THEN 1 ELSE 0 END) as success_requests,
            SUM(CASE WHEN fallback_used = 1 THEN 1 ELSE 0 END) as fallback_requests,
            COALESCE(SUM(prompt_tokens), 0) as prompt_tokens,
            COALESCE(SUM(completion_tokens), 0) as completion_tokens,
            COALESCE(SUM(total_tokens), 0) as total_tokens,
            COALESCE(SUM(billed_cost_idr), 0) as total_billed_idr
         FROM usage_logs WHERE key_id = ?`,
        [keyId]
    );
    const recent = queryAll(
        `SELECT id, request_id, endpoint, requested_model, canonical_model, provider, upstream_model, fallback_used, stream,
                prompt_tokens, completion_tokens, cached_tokens, cache_write_tokens, total_tokens, billed_cost_idr, is_free, status_code, latency_ms, error_message, created_at
         FROM usage_logs WHERE key_id = ? ORDER BY id DESC LIMIT ?`,
        [keyId, Math.min(200, Math.max(1, Number(limit || 50)))]
    );
    return {
        totals: totals || {},
        recent,
        overview: buildUsageOverviewStats({ keyId })
    };
}

function getKeyUsageByDay(keyId, startDateIso = null, endDateIso = null) {
    if (!db || !keyId) return [];
    let sql = `SELECT substr(created_at, 1, 10) AS date,
                      COUNT(*) AS requests,
                      COALESCE(SUM(total_tokens), 0) AS total_tokens,
                      COALESCE(SUM(billed_cost_idr), 0) AS billed_idr
               FROM usage_logs WHERE key_id = ?`;
    const params = [keyId];
    if (startDateIso) {
        sql += ' AND created_at >= ?';
        params.push(startDateIso);
    }
    if (endDateIso) {
        sql += ' AND created_at <= ?';
        params.push(endDateIso);
    }
    sql += ' GROUP BY substr(created_at, 1, 10) ORDER BY date ASC';
    return queryAll(sql, params);
}

function getUserUsageSummary(userId, limit = 50, keyId = null) {
    if (!db || !userId) return { totals: {}, recent: [], overview: buildUsageOverviewStats() };
    const safeLimit = Math.min(200, Math.max(1, Number(limit || 50)));
    const filterKey = keyId ? ' AND l.key_id = ?' : '';
    const baseParams = keyId ? [userId, userId, keyId] : [userId, userId];

    const totals = queryOne(
        `SELECT
            COUNT(*) as total_requests,
            SUM(CASE WHEN l.status_code >= 200 AND l.status_code < 400 THEN 1 ELSE 0 END) as success_requests,
            SUM(CASE WHEN l.fallback_used = 1 THEN 1 ELSE 0 END) as fallback_requests,
            COALESCE(SUM(l.prompt_tokens), 0) as prompt_tokens,
            COALESCE(SUM(l.completion_tokens), 0) as completion_tokens,
            COALESCE(SUM(l.total_tokens), 0) as total_tokens,
            COALESCE(SUM(l.billed_cost_idr), 0) as total_billed_idr
         FROM usage_logs l
         LEFT JOIN api_keys k ON k.id = l.key_id
         WHERE (l.user_id = ? OR k.user_id = ?)${filterKey}`,
        baseParams
    );

    const recent = queryAll(
        `SELECT l.id, l.request_id, l.key_id, k.name AS key_name, k.key_prefix,
                l.endpoint, l.requested_model, l.canonical_model, l.provider, l.upstream_model, l.fallback_used, l.stream,
                l.prompt_tokens, l.completion_tokens, l.cached_tokens, l.cache_write_tokens, l.total_tokens,
                l.billed_cost_idr, l.is_free, l.status_code, l.latency_ms, l.error_message, l.created_at
         FROM usage_logs l
         LEFT JOIN api_keys k ON k.id = l.key_id
         WHERE (l.user_id = ? OR k.user_id = ?)${filterKey}
         ORDER BY l.id DESC LIMIT ?`,
        [...baseParams, safeLimit]
    );
    return {
        totals: totals || {},
        recent,
        overview: buildUsageOverviewStats({ userId, filterKeyId: keyId })
    };
}

function getGlobalStats() {
    if (!db) return {};
    const totals = queryOne(
        `SELECT
            COUNT(*) as total_requests,
            SUM(CASE WHEN status_code >= 200 AND status_code < 400 THEN 1 ELSE 0 END) as success_requests,
            SUM(CASE WHEN fallback_used = 1 THEN 1 ELSE 0 END) as fallback_requests,
            COALESCE(SUM(total_tokens), 0) as total_tokens,
            COALESCE(SUM(upstream_cost_idr), 0) as total_upstream_cost_idr,
            COALESCE(SUM(billed_cost_idr), 0) as total_billed_cost_idr
         FROM usage_logs`
    );
    const byProvider = queryAll(
        `SELECT provider, COUNT(*) as requests, COALESCE(SUM(total_tokens), 0) as tokens,
                COALESCE(SUM(upstream_cost_idr), 0) as upstream_idr, COALESCE(SUM(billed_cost_idr), 0) as billed_idr
         FROM usage_logs GROUP BY provider`
    );
    const topModels = queryAll(
        `SELECT canonical_model, COUNT(*) as requests, COALESCE(SUM(total_tokens), 0) as tokens,
                COALESCE(SUM(billed_cost_idr), 0) as billed_idr
         FROM usage_logs GROUP BY canonical_model ORDER BY requests DESC LIMIT 15`
    );
    const keyCount = queryOne('SELECT COUNT(*) as total, SUM(CASE WHEN active = 1 THEN 1 ELSE 0 END) as active FROM api_keys');
    const userCount = queryOne('SELECT COUNT(*) as total, SUM(CASE WHEN active = 1 THEN 1 ELSE 0 END) as active FROM users');
    return {
        keys: keyCount || { total: 0, active: 0 },
        users: userCount || { total: 0, active: 0 },
        totals: totals || {},
        byProvider,
        topModels
    };
}

/* ==================== PAYG QRIS TOP-UP INVOICES ==================== */

const TOPUP_LIST_COLS = `
    id, user_id, user_email, user_name, base_amount_idr, unique_code, total_amount_idr,
    qris_string, provider, external_tx_id, qr_url, payment_url, admin_fee_idr, credit_amount_idr,
    fee_by, qris_method, is_test, status, proof_mime,
    (proof_data_url IS NOT NULL AND proof_data_url != '') AS has_proof,
    note, approved_by, rejection_reason, bot_notified, created_at, expires_at, paid_at
`;

function formatTopupInvoiceRow(row, { includeProof = false, includeQrisImage = false } = {}) {
    if (!row) return null;
    const formatted = {
        id: row.id,
        user_id: row.user_id,
        user_email: row.user_email,
        user_name: row.user_name,
        base_amount_idr: Number(row.base_amount_idr || 0),
        unique_code: Number(row.unique_code || 0),
        total_amount_idr: Number(row.total_amount_idr || 0),
        qris_string: row.qris_string || '',
        provider: row.provider || 'static_qris',
        external_tx_id: row.external_tx_id || null,
        qr_url: row.qr_url || '',
        payment_url: row.payment_url || '',
        admin_fee_idr: Number(row.admin_fee_idr || 0),
        credit_amount_idr: Number(row.credit_amount_idr || 0),
        fee_by: row.fee_by || null,
        qris_method: row.qris_method || null,
        is_test: Boolean(row.is_test),
        status: row.status,
        proof_mime: row.proof_mime || null,
        has_proof: Boolean(row.has_proof !== undefined ? row.has_proof : row.proof_data_url),
        note: row.note || '',
        approved_by: row.approved_by || null,
        rejection_reason: row.rejection_reason || null,
        bot_notified: Boolean(row.bot_notified),
        created_at: row.created_at,
        expires_at: row.expires_at,
        paid_at: row.paid_at || null
    };
    if (includeProof) {
        formatted.proof_data_url = row.proof_data_url || null;
    }
    if (includeQrisImage) {
        formatted.qris_image = row.qris_image || '';
    }
    return formatted;
}

function expireOverdueTopupInvoices() {
    if (!db) return 0;
    const now = new Date().toISOString();
    const res = runStmt(
        `UPDATE topup_invoices SET status = 'expired' WHERE status = 'pending' AND expires_at <= ?`,
        [now]
    );
    return res.changes || 0;
}

function pickUniqueTopupCode(baseAmountIdr) {
    if (!db) return Math.floor(Math.random() * 299) + 1;
    expireOverdueTopupInvoices();
    const activeRows = queryAll(
        `SELECT total_amount_idr FROM topup_invoices WHERE status IN ('pending', 'waiting_approval')`
    );
    const activeTotals = new Set(activeRows.map(r => Math.round(Number(r.total_amount_idr || 0))));
    const base = Math.round(Number(baseAmountIdr || 0));
    const candidates = [];
    for (let code = 1; code <= 299; code++) {
        if (!activeTotals.has(base + code)) candidates.push(code);
    }
    if (!candidates.length) return Math.floor(Math.random() * 299) + 1;
    return candidates[Math.floor(Math.random() * candidates.length)];
}

function createTopupInvoice({
    userId,
    userEmail,
    userName,
    baseAmountIdr,
    uniqueCode = 0,
    totalAmountIdr,
    qrisString = '',
    expiresAt,
    provider = 'static_qris',
    externalTxId = null,
    qrUrl = '',
    qrisImage = '',
    paymentUrl = '',
    adminFeeIdr = 0,
    creditAmountIdr = 0,
    feeBy = null,
    qrisMethod = null,
    isTest = false
}) {
    if (!db) throw new Error('Database has not been initialized.');
    const id = `INV-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
    const now = new Date().toISOString();
    runStmt(
        `INSERT INTO topup_invoices (
            id, user_id, user_email, user_name, base_amount_idr, unique_code, total_amount_idr,
            qris_string, provider, external_tx_id, qr_url, qris_image, payment_url,
            admin_fee_idr, credit_amount_idr, fee_by, qris_method, is_test,
            status, bot_notified, created_at, expires_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?)`,
        [
            id,
            userId,
            String(userEmail || '').trim(),
            String(userName || 'Sensei').trim(),
            Math.round(Number(baseAmountIdr || 0)),
            Math.max(0, Math.round(Number(uniqueCode || 0))),
            Math.round(Number(totalAmountIdr || 0)),
            String(qrisString || ''),
            String(provider || 'static_qris'),
            externalTxId ? String(externalTxId).trim() : null,
            String(qrUrl || ''),
            String(qrisImage || ''),
            String(paymentUrl || ''),
            Math.max(0, Math.round(Number(adminFeeIdr || 0))),
            Math.max(0, Math.round(Number(creditAmountIdr || 0))),
            feeBy ? String(feeBy) : null,
            qrisMethod ? String(qrisMethod) : null,
            isTest ? 1 : 0,
            now,
            expiresAt
        ]
    );
    return getTopupInvoiceById(id, { includeQrisImage: true });
}

function getTopupInvoiceById(id, { includeProof = false, includeQrisImage = false } = {}) {
    if (!db || !id) return null;
    expireOverdueTopupInvoices();
    const cols = includeProof
        ? `*`
        : includeQrisImage
            ? `${TOPUP_LIST_COLS}, qris_image`
            : TOPUP_LIST_COLS;
    const row = queryOne(`SELECT ${cols} FROM topup_invoices WHERE id = ?`, [String(id).trim()]);
    return formatTopupInvoiceRow(row, { includeProof, includeQrisImage });
}

function getTopupInvoiceByExternalTxId(externalTxId, { includeQrisImage = false } = {}) {
    if (!db || !externalTxId) return null;
    expireOverdueTopupInvoices();
    const cols = includeQrisImage ? `${TOPUP_LIST_COLS}, qris_image` : TOPUP_LIST_COLS;
    const row = queryOne(`SELECT ${cols} FROM topup_invoices WHERE external_tx_id = ?`, [String(externalTxId).trim()]);
    return formatTopupInvoiceRow(row, { includeQrisImage });
}

function listUserTopupInvoices(userId, limit = 25) {
    if (!db || !userId) return [];
    expireOverdueTopupInvoices();
    const rows = queryAll(
        `SELECT ${TOPUP_LIST_COLS}
         FROM topup_invoices
         WHERE user_id = ?
         ORDER BY created_at DESC
         LIMIT ?`,
        [userId, Math.max(1, Math.min(100, Number(limit || 25)))]
    );
    return rows.map(r => formatTopupInvoiceRow(r));
}

function listAllTopupInvoices({ status = '', limit = 60 } = {}) {
    if (!db) return [];
    expireOverdueTopupInvoices();
    const cleanStatus = String(status || '').trim();
    const safeLimit = Math.max(1, Math.min(200, Number(limit || 60)));
    const rows = cleanStatus
        ? queryAll(
            `SELECT ${TOPUP_LIST_COLS}
             FROM topup_invoices
             WHERE status = ?
             ORDER BY created_at DESC
             LIMIT ?`,
            [cleanStatus, safeLimit]
        )
        : queryAll(
            `SELECT ${TOPUP_LIST_COLS}
             FROM topup_invoices
             ORDER BY created_at DESC
             LIMIT ?`,
            [safeLimit]
        );
    return rows.map(r => formatTopupInvoiceRow(r));
}

function submitTopupInvoiceProof(id, userId, { proofMime = null, proofDataUrl = null, note = '', botNotified = false } = {}) {
    if (!db || !id || !userId) return null;
    expireOverdueTopupInvoices();
    const existing = queryOne('SELECT * FROM topup_invoices WHERE id = ? AND user_id = ?', [String(id).trim(), userId]);
    if (!existing) return { ok: false, reason: 'not_found' };
    if (!['pending', 'waiting_approval'].includes(existing.status)) {
        return { ok: false, reason: `already_${existing.status}`, invoice: formatTopupInvoiceRow(existing) };
    }

    runStmt(
        `UPDATE topup_invoices
         SET status = 'waiting_approval',
             proof_mime = COALESCE(?, proof_mime),
             proof_data_url = COALESCE(?, proof_data_url),
             note = ?,
             bot_notified = CASE WHEN ? = 1 THEN 1 ELSE bot_notified END
         WHERE id = ? AND user_id = ?`,
        [
            proofMime || null,
            proofDataUrl || null,
            String(note || '').trim(),
            botNotified ? 1 : 0,
            existing.id,
            userId
        ]
    );
    return { ok: true, invoice: getTopupInvoiceById(existing.id) };
}

function updateTopupBotNotified(id, notified) {
    if (!db || !id) return;
    runStmt(`UPDATE topup_invoices SET bot_notified = ? WHERE id = ?`, [notified ? 1 : 0, String(id).trim()]);
}

function approveTopupInvoice(id, { approvedBy = 'owner_wa', creditBalance = true } = {}) {
    if (!db || !id) return { ok: false, reason: 'not_found' };
    const now = new Date().toISOString();

    db.exec('BEGIN IMMEDIATE;');
    try {
        const inv = queryOne('SELECT * FROM topup_invoices WHERE id = ?', [String(id).trim()]);
        if (!inv) {
            db.exec('COMMIT;');
            return { ok: false, reason: 'not_found' };
        }
        if (inv.status !== 'pending' && inv.status !== 'waiting_approval') {
            db.exec('COMMIT;');
            return { ok: false, reason: `already_${inv.status}`, invoice: formatTopupInvoiceRow(inv) };
        }

        runStmt(
            `UPDATE topup_invoices
             SET status = 'paid', paid_at = ?, approved_by = ?
             WHERE id = ?`,
            [now, String(approvedBy || 'owner_wa'), inv.id]
        );
        if (creditBalance !== false) {
            runStmt(
                `UPDATE users
                 SET balance_idr = ROUND(COALESCE(balance_idr, 0) + ?, 4), updated_at = ?
                 WHERE id = ?`,
                [Number(inv.base_amount_idr || 0), now, inv.user_id]
            );
        }
        const updatedInv = queryOne('SELECT * FROM topup_invoices WHERE id = ?', [inv.id]);
        const updatedUser = queryOne(
            `SELECT id, email, name, avatar_url, google_id, role, email_verified, balance_idr, unlimited, active, created_at, updated_at
             FROM users WHERE id = ?`,
            [inv.user_id]
        );
        db.exec('COMMIT;');
        return {
            ok: true,
            credited: creditBalance !== false,
            invoice: formatTopupInvoiceRow(updatedInv),
            user: formatUserRow(updatedUser)
        };
    } catch (err) {
        try { db.exec('ROLLBACK;'); } catch {}
        throw err;
    }
}

function markTopupInvoiceStatus(id, { status, reason = '', approvedBy = null } = {}) {
    if (!db || !id) return { ok: false, reason: 'not_found' };
    const targetStatus = String(status || '').trim().toLowerCase();
    if (!['expired', 'failed'].includes(targetStatus)) {
        return { ok: false, reason: 'invalid_status' };
    }

    db.exec('BEGIN IMMEDIATE;');
    try {
        const inv = queryOne('SELECT * FROM topup_invoices WHERE id = ?', [String(id).trim()]);
        if (!inv) {
            db.exec('COMMIT;');
            return { ok: false, reason: 'not_found' };
        }
        if (inv.status !== 'pending' && inv.status !== 'waiting_approval') {
            db.exec('COMMIT;');
            return { ok: false, reason: `already_${inv.status}`, invoice: formatTopupInvoiceRow(inv) };
        }

        runStmt(
            `UPDATE topup_invoices
             SET status = ?,
                 approved_by = COALESCE(?, approved_by),
                 rejection_reason = CASE WHEN ? != '' THEN ? ELSE rejection_reason END
             WHERE id = ?`,
            [
                targetStatus,
                approvedBy ? String(approvedBy) : null,
                String(reason || '').trim(),
                String(reason || '').trim(),
                inv.id
            ]
        );
        const updatedInv = queryOne('SELECT * FROM topup_invoices WHERE id = ?', [inv.id]);
        db.exec('COMMIT;');
        return {
            ok: true,
            invoice: formatTopupInvoiceRow(updatedInv)
        };
    } catch (err) {
        try { db.exec('ROLLBACK;'); } catch {}
        throw err;
    }
}

function rejectTopupInvoice(id, { rejectedBy = 'owner_wa', reason = '' } = {}) {
    if (!db || !id) return { ok: false, reason: 'not_found' };

    db.exec('BEGIN IMMEDIATE;');
    try {
        const inv = queryOne('SELECT * FROM topup_invoices WHERE id = ?', [String(id).trim()]);
        if (!inv) {
            db.exec('COMMIT;');
            return { ok: false, reason: 'not_found' };
        }
        if (inv.status !== 'pending' && inv.status !== 'waiting_approval') {
            db.exec('COMMIT;');
            return { ok: false, reason: `already_${inv.status}`, invoice: formatTopupInvoiceRow(inv) };
        }

        runStmt(
            `UPDATE topup_invoices
             SET status = 'rejected', approved_by = ?, rejection_reason = ?
             WHERE id = ?`,
            [
                String(rejectedBy || 'owner_wa'),
                String(reason || 'Dana tidak masuk / ditolak admin.').trim(),
                inv.id
            ]
        );
        const updatedInv = queryOne('SELECT * FROM topup_invoices WHERE id = ?', [inv.id]);
        db.exec('COMMIT;');
        return {
            ok: true,
            invoice: formatTopupInvoiceRow(updatedInv)
        };
    } catch (err) {
        try { db.exec('ROLLBACK;'); } catch {}
        throw err;
    }
}

module.exports = {
    initDb,
    closeDb,
    flushDb,
    hashApiKey,
    createUser,
    getUserById,
    getUserByEmail,
    getUserByGoogleId,
    updateUser,
    listUsers,
    createEmailVerification,
    getLatestEmailVerification,
    incrementOtpAttempt,
    consumeEmailVerification,
    invalidateUnconsumedOtps,
    createSession,
    getSessionWithUser,
    deleteSessionByTokenHash,
    deleteUserSessions,
    pruneExpiredSessions,
    createApiKey,
    verifyApiKey,
    getApiKeyById,
    listApiKeys,
    listUserApiKeys,
    getUserApiKeyById,
    updateApiKey,
    updateUserApiKey,
    deleteApiKey,
    deleteUserApiKey,
    deductBalance,
    logUsage,
    getFreeUsageSince,
    getFreeToolsUsageSince,
    getUsageByRequestId,
    getKeyUsageSummary,
    getKeyUsageByDay,
    getUserUsageSummary,
    getGlobalStats,
    expireOverdueTopupInvoices,
    pickUniqueTopupCode,
    createTopupInvoice,
    getTopupInvoiceById,
    getTopupInvoiceByExternalTxId,
    listUserTopupInvoices,
    listAllTopupInvoices,
    submitTopupInvoiceProof,
    updateTopupBotNotified,
    approveTopupInvoice,
    rejectTopupInvoice,
    markTopupInvoiceStatus
};
