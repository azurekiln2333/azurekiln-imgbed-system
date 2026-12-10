const { Router } = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { createRateLimiter } = require('../middleware/rateLimit');
const { isObject, validUsername, validPassword, newUserId, safeLog, withUserLock } = require('../middleware/security');

// Cost-matched dummy comparison prevents a missing username from taking the
// cheap path. No usable account/password is associated with this constant.
const DUMMY_HASH = '$2a$12$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy';

async function bootstrapAdmin(db, CONFIG) {
    const username = CONFIG.bootstrapAdminUsername;
    const password = CONFIG.bootstrapAdminPassword;
    if (!username && !password) return;
    if (!validUsername(username) || !validPassword(password)) throw new Error('管理员引导用户名或密码不符合安全要求');
    const hash = await bcrypt.hash(password, 12);
    await withUserLock(db, async connection => {
        const [[{ total }]] = await connection.query('SELECT COUNT(*) AS total FROM users');
        if (Number(total) !== 0) return;
        await connection.query(
            'INSERT INTO users (id, username, password_hash, role, status) VALUES (?, ?, ?, ?, 1)',
            [newUserId(), username, hash, 'admin']
        );
    });
}

function createAuthRouter(db, CONFIG) {
    const router = Router();
    const ip = req => req.ip || req.socket?.remoteAddress || 'unknown';
    const loginIp = createRateLimiter({ windowMs: 15 * 60000, max: 30, key: ip });
    const loginAccount = createRateLimiter({
        windowMs: 15 * 60000, max: 10,
        key: req => `${ip(req)}:${typeof req.body?.username === 'string' ? req.body.username.normalize('NFKC').toLowerCase().slice(0, 100) : 'invalid'}`,
    });
    const registration = createRateLimiter({ windowMs: 60 * 60000, max: 5, key: ip });
    const allowRegister = CONFIG.allowRegister === true;
    const session = user => ({
        token: jwt.sign({ id: user.id }, CONFIG.jwtSecret, { algorithm: 'HS256', expiresIn: CONFIG.jwtExpires || '7d' }),
        user: { id: user.id, username: user.username, role: user.role },
    });
    router.use((_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });
    router.get('/config', (_req, res) => res.json({ allow_register: allowRegister }));

    router.post('/login', loginIp, loginAccount, async (req, res) => {
        const body = req.body;
        if (!isObject(body) || typeof body.username !== 'string' || body.username.length < 1 || body.username.length > 50
            || /[\u0000-\u001f\u007f]/.test(body.username) || !validPassword(body.password, false)) {
            return res.status(400).json({ error: '用户名或密码格式无效' });
        }
        try {
            const [rows] = await db.query(
                'SELECT id, username, password_hash, role, status FROM users WHERE username = ? LIMIT 1',
                [body.username]
            );
            const user = rows[0];
            const matches = await bcrypt.compare(body.password, user?.password_hash || DUMMY_HASH);
            if (!user || !matches || Number(user.status) !== 1) {
                return res.status(401).json({ error: '用户名或密码错误' });
            }
            res.json(session(user));
        } catch (err) {
            safeLog('[Auth] 登录失败', err);
            res.status(500).json({ error: '服务器错误' });
        }
    });

    router.post('/register', registration, async (req, res) => {
        if (!allowRegister) return res.status(403).json({ error: '公开注册已关闭，请联系管理员', code: 'registration_closed' });
        const body = req.body;
        if (!isObject(body) || !validUsername(body.username)) {
            return res.status(400).json({ error: '用户名须为 3–20 位字母、数字、点、下划线或连字符' });
        }
        if (!validPassword(body.password)) return res.status(400).json({ error: '密码至少 12 个字符且不超过 72 个 UTF-8 字节' });
        try {
            const user = { id: newUserId(), username: body.username, role: 'user' };
            const hash = await bcrypt.hash(body.password, 12);
            await withUserLock(db, connection => connection.query(
                'INSERT INTO users (id, username, password_hash, role) VALUES (?, ?, ?, ?)',
                [user.id, user.username, hash, user.role]
            ));
            res.json(session(user));
        } catch (err) {
            if (err.code === 'ER_DUP_ENTRY') return res.status(400).json({ error: '用户名不可用' });
            safeLog('[Auth] 注册失败', err);
            res.status(500).json({ error: '注册失败' });
        }
    });
    return router;
}

module.exports = { createAuthRouter, bootstrapAdmin };
