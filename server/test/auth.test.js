const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { createConfig, createApp } = require('../app');
const { authMiddleware } = require('../middleware/auth');
const { createAuthRouter, bootstrapAdmin } = require('../routes/auth');
const { createUserRouter } = require('../routes/users');
const { createRateLimiter } = require('../middleware/rateLimit');
const { validPassword, safeLog, withUserLock } = require('../middleware/security');

const CONFIG = { jwtSecret: 'test-only-strong-secret-with-entropy-1234567890', jwtExpires: '1h', defaultAlist: {} };

async function listen(t, app) {
    const server = await new Promise(resolve => {
        const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
    });
    t.after(() => new Promise(resolve => server.close(resolve)));
    return `http://127.0.0.1:${server.address().port}`;
}

function userDb(users = []) {
    const db = { users: users.map(user => ({ ...user })), statements: [], released: 0 };
    db.query = async (sql, params = []) => {
        db.statements.push({ sql, params });
        if (/GET_LOCK/.test(sql)) return [[{ acquired: 1 }]];
        if (/RELEASE_LOCK/.test(sql)) return [[{ released: 1 }]];
        if (/COUNT\(\*\)/.test(sql)) return [[{ total: /role = 'admin'/.test(sql)
            ? db.users.filter(user => user.role === 'admin' && user.status === 1).length : db.users.length }]];
        if (/INSERT INTO users/.test(sql)) {
            if (db.users.some(user => user.username === params[1])) throw Object.assign(new Error('secret duplicate'), { code: 'ER_DUP_ENTRY' });
            db.users.push({ id: params[0], username: params[1], password_hash: params[2], role: params[3], status: 1 });
            return [{ affectedRows: 1 }];
        }
        if (/WHERE username =/.test(sql)) return [db.users.filter(user => user.username === params[0])];
        if (/^SELECT .*FROM users WHERE id/.test(sql)) return [db.users.filter(user => user.id === params[0]).map(user => ({ ...user }))];
        if (/^SELECT .*FROM user_api_tokens/.test(sql)) return [[]];
        if (/FROM users ORDER BY/.test(sql)) return [db.users.map(({ id, username, status }) => ({ id, username, status }))];
        if (/UPDATE users SET status/.test(sql)) { db.users.find(user => user.id === params[1]).status = params[0]; return [{ affectedRows: 1 }]; }
        if (/DELETE FROM user_api_tokens/.test(sql)) return [{ affectedRows: 1 }];
        if (/DELETE FROM users/.test(sql)) { db.users = db.users.filter(user => user.id !== params[0]); return [{ affectedRows: 1 }]; }
        throw new Error(`Unexpected SQL: ${sql}`);
    };
    db.getConnection = async () => ({ query: db.query, release: () => { db.released++; } });
    return db;
}

const json = (body, token) => ({
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
});

test('production rejects weak/default/missing JWT secrets and invalid expiry/base/CORS configuration', () => {
    for (const secret of [undefined, '', 'change_this_secret', 'a'.repeat(64), 'your_secret_replace_me_012345678901234567890']) {
        assert.throws(() => createConfig({ NODE_ENV: 'production', JWT_SECRET: secret }), /JWT_SECRET/);
    }
    const env = { NODE_ENV: 'production', JWT_SECRET: CONFIG.jwtSecret };
    assert.equal(createConfig(env).allowRegister, false);
    assert.equal(createConfig({ ...env, ALLOW_REGISTER: 'true' }).allowRegister, true);
    assert.equal(createConfig({ ...env, ALLOW_REGISTER: '1' }).allowRegister, false);
    assert.notEqual(createConfig({}).jwtSecret, createConfig({}).jwtSecret);
    for (const expires of ['0s', '-1s', '31d', 'nonsense', '100']) assert.throws(() => createConfig({ ...env, JWT_EXPIRES: expires }));
    for (const base of ['file:///etc/passwd', 'https://user:secret@host', 'https://host/?token=secret', 'https://host/#fragment']) {
        assert.throws(() => createConfig({ ...env, PUBLIC_BASE_URL: base }));
    }
    for (const origin of ['https://host/path', 'javascript:alert(1)', 'https://user:secret@host']) assert.throws(() => createConfig({ ...env, CORS_ORIGINS: origin }));
    assert.deepEqual(createConfig({ ...env, CORS_ORIGINS: 'https://one.example,https://two.example' }).corsOrigins, ['https://one.example', 'https://two.example']);
    const secure = createConfig({ ...env, DB_SSL: 'true', DB_CONNECTION_LIMIT: '999999' }).db;
    assert.deepEqual(secure.ssl, { rejectUnauthorized: true, verifyIdentity: true, minVersion: 'TLSv1.2' });
    assert.equal(secure.allowPublicKeyRetrieval, false); assert.deepEqual(secure.flags, ['-LOCAL_FILES']);
    assert.equal(secure.connectionLimit, 100); assert.equal(secure.queueLimit, 100);
    assert.equal(createConfig({ DB_SOCKET_PATH: '/run/mysqld/mysqld.sock' }).db.socketPath, '/run/mysqld/mysqld.sock');
    assert.throws(() => createConfig({ DB_SSL: 'yes' }), /DB_SSL/);
});

test('JWT authentication pins HS256, requires expiry and reloads bans/deletions/roles on every call', async t => {
    const db = userDb([{ id: 'alice', username: 'Alice', role: 'user', status: 1 }]);
    const app = express();
    app.get('/probe', authMiddleware(CONFIG, db), (req, res) => res.json(req.user));
    const base = await listen(t, app);
    const token = jwt.sign({ id: 'alice', role: 'admin', username: 'spoofed' }, CONFIG.jwtSecret, { expiresIn: '1h' });
    const request = value => fetch(`${base}/probe`, { headers: { Authorization: `Bearer ${value}` } });
    assert.deepEqual(await (await request(token)).json(), { id: 'alice', username: 'Alice', role: 'user' });
    db.users[0].role = 'admin';
    assert.equal((await (await request(token)).json()).role, 'admin');
    db.users[0].status = 0;
    assert.equal((await request(token)).status, 401);
    db.users = [];
    assert.equal((await request(token)).status, 401);
    for (const invalid of [
        jwt.sign({ id: 'alice' }, CONFIG.jwtSecret),
        jwt.sign({ id: 'alice' }, CONFIG.jwtSecret, { expiresIn: '-1s' }),
        jwt.sign({ id: { role: 'admin' } }, CONFIG.jwtSecret, { expiresIn: '1h' }),
        jwt.sign({ id: 'alice' }, CONFIG.jwtSecret, { expiresIn: '1h', algorithm: 'HS384' }),
        `${Buffer.from('{"alg":"none"}').toString('base64url')}.${Buffer.from('{"id":"alice","role":"admin"}').toString('base64url')}.`,
    ]) assert.equal((await request(invalid)).status, 401);
    assert.equal((await fetch(`${base}/probe`, { headers: { Authorization: `Basic ${token}` } })).status, 401);
});

test('JWT user lookup failure is closed with a generic 503 rather than falling through to API tokens', async t => {
    const db = { query: async () => { throw new Error('password=secret signed-url'); } };
    const app = express();
    app.get('/probe', authMiddleware(CONFIG, db), (_req, res) => res.json({ bypass: true }));
    const base = await listen(t, app);
    const response = await fetch(`${base}/probe`, { headers: { Authorization: `Bearer ${jwt.sign({ id: 'alice' }, CONFIG.jwtSecret, { expiresIn: '1h' })}` } });
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: '认证服务暂不可用' });
});

test('registration defaults closed and auth config discloses only the public boolean', async t => {
    const db = userDb();
    const app = express(); app.use(express.json()); app.use('/auth', createAuthRouter(db, CONFIG));
    const base = await listen(t, app);
    const config = await fetch(`${base}/auth/config`);
    assert.deepEqual(await config.json(), { allow_register: false });
    assert.equal(config.headers.get('cache-control'), 'no-store');
    for (let i = 0; i < 5; i++) {
        const response = await fetch(`${base}/auth/register`, { method: 'POST', ...json({ username: 'firstadmin', password: 'strong-password-123', role: 'admin' }) });
        assert.equal(response.status, 403);
        assert.equal((await response.json()).code, 'registration_closed');
    }
    const limited = await fetch(`${base}/auth/register`, { method: 'POST', ...json({}) });
    assert.equal(limited.status, 429);
    assert.equal((await limited.json()).code, 'rate_limited');
    assert.ok(Number(limited.headers.get('retry-after')) > 0);
    assert.equal(db.statements.length, 0);
});

test('enabled registration never bootstraps an admin, validates bytes and hashes passwords', async t => {
    const db = userDb();
    const app = express(); app.use(express.json()); app.use('/auth', createAuthRouter(db, { ...CONFIG, allowRegister: true }));
    const base = await listen(t, app);
    for (const body of [
        { username: 'bad/name', password: 'strong-password-123' },
        { username: 'normal', password: 'short' },
        { username: 'normal', password: '界'.repeat(25) },
    ]) assert.equal((await fetch(`${base}/auth/register`, { method: 'POST', ...json(body) })).status, 400);
    const response = await fetch(`${base}/auth/register`, { method: 'POST', ...json({ username: 'normal', password: 'strong-password-123', role: 'admin', status: 0, id: 'admin' }) });
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.user.role, 'user');
    assert.match(result.user.id, /^uid_[0-9a-f]{24}$/);
    assert.equal(db.users[0].status, 1);
    assert.equal(await bcrypt.compare('strong-password-123', db.users[0].password_hash), true);
    const claims = jwt.verify(result.token, CONFIG.jwtSecret, { algorithms: ['HS256'] });
    assert.equal(claims.id, result.user.id); assert.equal(claims.role, undefined); assert.ok(claims.exp > claims.iat);
    assert.equal(validPassword('x'.repeat(72)), true);
    assert.equal(validPassword('x'.repeat(73)), false);
    assert.equal(validPassword('contains\0null'), false);
});

test('login has identical banned/missing/wrong-password errors and both account and IP limits', async t => {
    t.mock.method(bcrypt, 'compare', async (password, hash) => password === 'correct' && hash === 'stored');
    const db = userDb([{ id: 'alice', username: 'alice', password_hash: 'stored', role: 'user', status: 0 }]);
    const app = express(); app.use(express.json()); app.use('/auth', createAuthRouter(db, CONFIG));
    const base = await listen(t, app);
    for (const body of [{ username: 'alice', password: 'correct' }, { username: 'missing', password: 'correct' }, { username: 'alice', password: 'wrong' }]) {
        const response = await fetch(`${base}/auth/login`, { method: 'POST', ...json(body) });
        assert.equal(response.status, 401); assert.deepEqual(await response.json(), { error: '用户名或密码错误' });
    }
    for (let i = 0; i < 8; i++) assert.equal((await fetch(`${base}/auth/login`, { method: 'POST', ...json({ username: 'alice', password: 'wrong' }) })).status, 401);
    assert.equal((await fetch(`${base}/auth/login`, { method: 'POST', ...json({ username: 'ALICE', password: 'wrong' }) })).status, 429);
    for (let i = 0; i < 18; i++) assert.equal((await fetch(`${base}/auth/login`, { method: 'POST', ...json({ username: `other${i}`, password: 'wrong' }) })).status, 401);
    assert.equal((await fetch(`${base}/auth/login`, { method: 'POST', ...json({ username: 'rotated', password: 'wrong' }) })).status, 429);
});

test('startup bootstrap uses a dedicated advisory lock and only an empty users table', async () => {
    const db = userDb();
    const config = { ...CONFIG, bootstrapAdminUsername: 'rootadmin', bootstrapAdminPassword: 'bootstrap-secure-password' };
    await bootstrapAdmin(db, config);
    assert.equal(db.users.length, 1); assert.equal(db.users[0].role, 'admin');
    assert.equal(await bcrypt.compare(config.bootstrapAdminPassword, db.users[0].password_hash), true);
    await bootstrapAdmin(db, config);
    assert.equal(db.users.length, 1); assert.equal(db.released, 2);
    assert.equal(db.statements.filter(row => /GET_LOCK/.test(row.sql)).length, 2);
    assert.equal(db.statements.filter(row => /RELEASE_LOCK/.test(row.sql)).length, 2);
    await assert.rejects(bootstrapAdmin(db, { bootstrapAdminUsername: 'admin' }), /安全要求/);
});

test('user routes require admin sessions and preserve the last active administrator', async t => {
    const db = userDb([
        { id: 'admin', username: 'admin', role: 'admin', status: 1 },
        { id: 'other', username: 'other', role: 'admin', status: 1 },
        { id: 'alice', username: 'alice', role: 'user', status: 1 },
    ]);
    const app = express(); app.use(express.json());
    app.use('/api', createUserRouter(db, (req, _res, next) => {
        req.user = db.users.find(user => user.id === (req.headers['x-user'] || 'admin'));
        req.authType = 'jwt'; next();
    }));
    const base = await listen(t, app);
    for (const [method, path] of [['GET', '/users'], ['POST', '/users'], ['PUT', '/users/admin/status'], ['DELETE', '/users/admin']]) {
        assert.equal((await fetch(`${base}/api${path}`, { method, headers: { 'x-user': 'alice' } })).status, 403);
    }
    assert.equal(db.statements.length, 0);
    assert.equal((await fetch(`${base}/api/users/other/status`, { method: 'PUT', ...json({ status: 0 }) })).status, 200);
    for (const [method, path, body] of [['PUT', '/users/admin/status', { status: 0 }], ['DELETE', '/users/admin']]) {
        const response = await fetch(`${base}/api${path}`, { method, ...(body ? json(body) : {}) });
        assert.equal(response.status, 409); assert.equal((await response.json()).code, 'last_admin');
    }
    for (const status of ['0', null, {}, 2]) assert.equal((await fetch(`${base}/api/users/alice/status`, { method: 'PUT', ...json({ status }) })).status, 400);
    assert.equal((await fetch(`${base}/api/users/alice`, { method: 'DELETE' })).status, 200);
    assert.ok(db.statements.find(row => /DELETE FROM user_api_tokens/.test(row.sql)));
    assert.ok(!db.users.find(user => user.id === 'alice'));
});

test('user locks release their dedicated connection on errors and never execute unlocked work', async () => {
    let released = 0; let executed = false;
    const db = { getConnection: async () => ({ query: async () => [[{ acquired: 0 }]], release: () => { released++; } }) };
    await assert.rejects(withUserLock(db, () => { executed = true; }));
    assert.equal(executed, false); assert.equal(released, 1);
});

test('limiter is bounded, hashes keys, fails closed at capacity and expires old buckets', () => {
    let now = 1; let calls = 0;
    const limiter = createRateLimiter({ windowMs: 1000, max: 2, maxEntries: 1, key: req => req.key, now: () => now });
    const statuses = [];
    const res = { setHeader() {}, status(value) { statuses.push(value); return this; }, json() {} };
    for (const key of ['first', 'first', 'first', 'rotated']) limiter({ key }, res, () => { calls++; });
    assert.equal(calls, 2); assert.deepEqual(statuses, [429, 429]);
    now += 1000; limiter({ key: 'rotated' }, res, () => { calls++; });
    assert.equal(calls, 3);
});

test('public parser/auth work is bounded by an IP-wide API budget', async t => {
    const db = userDb();
    const base = await listen(t, createApp(db, CONFIG));
    for (let i = 0; i < 300; i++) assert.equal((await fetch(`${base}/api/auth/config`)).status, 200);
    const response = await fetch(`${base}/api/auth/config`);
    assert.equal(response.status, 429); assert.equal((await response.json()).code, 'rate_limited');
    assert.ok(Number(response.headers.get('retry-after')) > 0);
    assert.equal(db.statements.length, 0);
});

test('API response headers, JSON limits, malformed bodies and errors never expose internals', async t => {
    const db = userDb();
    const app = createApp(db, { ...CONFIG, corsOrigins: ['https://allowed.example'] });
    const base = await listen(t, app);
    const config = await fetch(`${base}/api/auth/config`, { headers: { Origin: 'https://allowed.example' } });
    assert.equal(config.headers.get('x-powered-by'), null);
    assert.equal(config.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(config.headers.get('x-frame-options'), 'DENY');
    assert.equal(config.headers.get('access-control-allow-origin'), 'https://allowed.example');
    assert.equal(config.headers.get('access-control-allow-credentials'), null);
    assert.match(config.headers.get('content-security-policy'), /sandbox/);
    const forbidden = await fetch(`${base}/api/auth/config`, { headers: { Origin: 'https://evil.example' } });
    assert.equal(forbidden.headers.get('access-control-allow-origin'), null);
    assert.equal((await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{bad-json-secret' })).status, 400);
    const oversized = await fetch(`${base}/api/auth/login`, { method: 'POST', ...json({ value: 'x'.repeat(65536) }) });
    assert.equal(oversized.status, 413);
    assert.equal((await fetch(`${base}/api/img/%E0%A4%A`)).status, 400);
    const logs = []; t.mock.method(console, 'error', value => logs.push(value));
    safeLog('operation', Object.assign(new Error('password=secret'), { code: 'ER_TEST' }));
    safeLog('operation', { code: 'signed-url\npassword' });
    assert.deepEqual(logs, ['operation: ER_TEST', 'operation: INTERNAL_ERROR']);
});
