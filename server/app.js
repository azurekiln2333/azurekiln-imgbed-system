require('dotenv').config();
const express = require('express');
const cors = require('cors');
const mysql = require('mysql2/promise');
const fs = require('node:fs');
const crypto = require('node:crypto');
const jwt = require('jsonwebtoken');
const { normalizeBaseUrl } = require('./utils/publicUrl');
const { authMiddleware } = require('./middleware/auth');
const { safeLog } = require('./middleware/security');
const { createRateLimiter } = require('./middleware/rateLimit');
const { createAuthRouter, bootstrapAdmin } = require('./routes/auth');
const { createUploadRouter } = require('./routes/upload');
const { createImageRouter } = require('./routes/images');
const { createProviderRouter } = require('./routes/providers');
const { createUserRouter } = require('./routes/users');
const { createTokenRouter } = require('./routes/tokens');
const { createSettingsRouter } = require('./routes/settings');

function createConfig(env = process.env) {
    const configuredSecret = env.JWT_SECRET || '';
    const weak = Buffer.byteLength(configuredSecret) < 32 || new Set(configuredSecret).size < 10
        || /change.?this|change.?me|example|replace.?me|your.?secret/i.test(configuredSecret);
    if (env.NODE_ENV === 'production' && weak) throw new Error('生产环境必须设置至少 32 字节的随机 JWT_SECRET');
    const jwtSecret = configuredSecret || crypto.randomBytes(48).toString('hex');
    const jwtExpires = env.JWT_EXPIRES || '7d';
    const probe = jwt.decode(jwt.sign({ id: 'config-check' }, jwtSecret, { algorithm: 'HS256', expiresIn: jwtExpires }));
    if (!probe || probe.exp <= probe.iat || probe.exp - probe.iat > 30 * 86400) throw new Error('JWT_EXPIRES 必须在 1 秒到 30 天之间');
    const corsOrigins = (env.CORS_ORIGINS || '*').split(',').map(value => value.trim()).filter(Boolean);
    for (const origin of corsOrigins) {
        if (origin !== '*' && new URL(origin).origin !== origin) throw new Error('CORS_ORIGINS 必须包含有效的完整来源');
        if (origin !== '*' && !/^https?:\/\//.test(origin)) throw new Error('CORS_ORIGINS 仅支持 HTTP(S)');
    }
    const publicBaseUrl = env.PUBLIC_BASE_URL ? normalizeBaseUrl(env.PUBLIC_BASE_URL) : '';
    if (env.DB_SSL && !['true', 'false'].includes(env.DB_SSL)) throw new Error('DB_SSL 必须为 true 或 false');
    const dbTls = env.DB_SSL === 'true' ? {
        rejectUnauthorized: true, verifyIdentity: true, minVersion: 'TLSv1.2',
        ...(env.DB_SSL_CA_FILE ? { ca: fs.readFileSync(env.DB_SSL_CA_FILE, 'utf8') } : {}),
    } : undefined;
    const serverPublicKey = env.DB_SERVER_PUBLIC_KEY_FILE ? fs.readFileSync(env.DB_SERVER_PUBLIC_KEY_FILE, 'utf8') : undefined;
    return {
        port: Number(env.PORT) || 4000,
        publicBaseUrl,
        // publicUrl.js consumes the explicit allowlist when no fixed base exists.
        publicHosts: env.PUBLIC_HOSTS || '',
        jwtSecret, jwtExpires, corsOrigins,
        allowRegister: env.ALLOW_REGISTER === 'true',
        bootstrapAdminUsername: env.BOOTSTRAP_ADMIN_USERNAME || '',
        bootstrapAdminPassword: env.BOOTSTRAP_ADMIN_PASSWORD || '',
        db: {
            host: env.DB_HOST || 'localhost', port: Number(env.DB_PORT) || 3306,
            user: env.DB_USER || 'root', password: env.DB_PASSWORD || '', database: env.DB_NAME || 'imagehost',
            waitForConnections: true, connectionLimit: Math.min(100, Math.max(1, Number(env.DB_CONNECTION_LIMIT) || 10)), queueLimit: 100,
            charset: 'utf8mb4', flags: ['-LOCAL_FILES'],
            // mysql2 deliberately refuses unauthenticated RSA-key retrieval.
            // Use verified TLS, a pinned public key, or a local Unix socket.
            allowPublicKeyRetrieval: false, ssl: dbTls, serverPublicKey,
            ...(env.DB_SOCKET_PATH ? { socketPath: env.DB_SOCKET_PATH } : {}),
        },
        defaultAlist: {
            url: env.ALIST_URL || 'http://localhost:5244', token: env.ALIST_TOKEN || '',
            username: env.ALIST_USERNAME || '', password: env.ALIST_PASSWORD || '', mountPath: env.ALIST_MOUNT_PATH || '/hi168',
        },
    };
}

function createApp(db, CONFIG) {
    const app = express();
    app.disable('x-powered-by');
    app.set('trust proxy', 'loopback');
    app.use((_req, res, next) => {
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Referrer-Policy', 'no-referrer');
        res.setHeader('X-Frame-Options', 'DENY');
        res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox");
        res.setHeader('Cache-Control', 'no-store');
        next();
    });
    // Bound unauthenticated parser/auth/database work as well as route-specific
    // budgets. Multi-process deployments still need an aggregate edge limit.
    app.use(createRateLimiter({ windowMs: 60000, max: 300 }));
    const origins = CONFIG.corsOrigins || ['*'];
    // Bearer-only API: no ambient cookie authentication and no credentialed
    // CORS. A wildcard is intentional for third-party upload clients.
    app.use(cors({ origin: origins.includes('*') ? '*' : (origin, done) => done(null, !origin || origins.includes(origin)), credentials: false }));
    app.use(express.json({ limit: '64kb', strict: true }));
    const auth = authMiddleware(CONFIG, db);
    app.use('/api/auth', createAuthRouter(db, CONFIG));
    app.use('/api', createImageRouter(db, CONFIG, auth));
    app.use('/api', createUploadRouter(db, CONFIG, auth));
    app.use('/api', createProviderRouter(db, auth));
    app.use('/api', createUserRouter(db, auth));
    app.use('/api', createTokenRouter(db, auth));
    app.use('/api', createSettingsRouter(db, auth));
    app.use((_req, res) => res.status(404).json({ error: '接口不存在' }));
    app.use((err, _req, res, _next) => {
        safeLog('[API] 请求失败', err);
        if (res.headersSent) return res.destroy();
        if (err.type === 'entity.too.large') return res.status(413).json({ error: '请求体过大' });
        if (err instanceof SyntaxError || err instanceof URIError) return res.status(400).json({ error: '请求格式无效' });
        res.status(500).json({ error: '服务器错误' });
    });
    return app;
}

async function start() {
    const CONFIG = createConfig();
    const db = mysql.createPool(CONFIG.db);
    try {
        await db.query('SELECT 1');
        await bootstrapAdmin(db, CONFIG);
        fs.mkdirSync('uploads', { recursive: true, mode: 0o700 });
        const app = createApp(db, CONFIG);
        return app.listen(CONFIG.port, '127.0.0.1', () => console.log('图床服务已启动'));
    } catch (err) {
        await db.end();
        throw err;
    }
}

if (require.main === module) start().catch(err => { safeLog('[Startup] 启动失败', err); process.exitCode = 1; });
module.exports = { createConfig, createApp, start };
