const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const express = require('express');
const jwt = require('jsonwebtoken');
const { readFile } = require('node:fs/promises');
const { join } = require('node:path');
const { createTokenRouter } = require('../routes/tokens');
const { authMiddleware, parseTokenScopes } = require('../middleware/auth');
const { requireScope } = require('../middleware/scope');

const CONFIG = { jwtSecret: 'test_secret', jwtExpires: '1h' };
const ALL_SCOPES = ['read', 'upload', 'write'];
const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');
const jwtToken = (id = 'uid_1', role = 'user') => jwt.sign({ id, username: 'alice', role }, CONFIG.jwtSecret, { expiresIn: '1h' });
const headers = (token = jwtToken()) => ({ 'Content-Type': 'application/json', Authorization: `Bearer ${token}` });

function storedToken(id = 1, scopes = 'upload,read,write', userId = 'uid_1') {
    return {
        id, user_id: userId, name: `token ${id}`, token_hash: sha256(`img_token_${id}`),
        token_prefix: 'img_toke', scopes, status: 1, last_used_at: null, created_at: '2024-01-01T00:00:00.000Z',
    };
}

function createDb({ tokens = [], users = [{ id: 'uid_1', username: 'alice', role: 'user', status: 1 }], legacy = false, fail = null } = {}) {
    const db = { tokens: tokens.map(row => ({ ...row })), users, statements: [], legacy, fail };
    let autoId = Math.max(0, ...tokens.map(row => Number(row.id)));
    db.query = async (sql, params = []) => {
        db.statements.push({ sql, params });
        if (/SELECT id, username, role, status FROM users WHERE id/.test(sql)) return [db.users.filter(user => user.id === params[0])];
        if (db.fail) { const error = db.fail(sql, params); if (error) throw error; }
        if (db.legacy && /\bscopes\b/.test(sql)) throw Object.assign(new Error('Unknown column scopes'), { code: 'ER_BAD_FIELD_ERROR' });
        if (/^\s*INSERT INTO user_api_tokens/i.test(sql)) {
            const [userId, name, hash, prefix, scopes] = params;
            const row = { ...storedToken(++autoId, scopes, userId), name, token_hash: hash, token_prefix: prefix };
            db.tokens.push(row);
            return [{ insertId: row.id, affectedRows: 1 }];
        }
        if (/^\s*UPDATE user_api_tokens SET last_used_at/.test(sql)) {
            const row = db.tokens.find(token => String(token.id) === String(params[0]));
            if (row) row.last_used_at = '2024-01-02T00:00:00.000Z';
            return [{ affectedRows: row ? 1 : 0 }];
        }
        if (/^\s*UPDATE user_api_tokens SET/.test(sql)) {
            assert.match(sql, /WHERE id = \? AND user_id = \?/);
            const [id, userId] = params.slice(-2);
            const row = db.tokens.find(token => String(token.id) === String(id) && token.user_id === userId);
            if (!row) return [{ affectedRows: 0 }];
            const fields = sql.match(/SET (.*?) WHERE/)[1].split(',').map(field => field.split('=')[0].trim());
            fields.forEach((field, index) => { assert.ok(['status', 'scopes'].includes(field)); row[field] = params[index]; });
            return [{ affectedRows: 1 }];
        }
        if (/^\s*DELETE FROM user_api_tokens/.test(sql)) {
            assert.match(sql, /WHERE id = \? AND user_id = \?/);
            const index = db.tokens.findIndex(row => String(row.id) === String(params[0]) && row.user_id === params[1]);
            if (index === -1) return [{ affectedRows: 0 }];
            db.tokens.splice(index, 1);
            return [{ affectedRows: 1 }];
        }
        if (/FROM user_api_tokens/.test(sql) && /token_hash = \?/.test(sql)) {
            const token = db.tokens.find(row => row.token_hash === params[0] && Number(row.status) === 1);
            if (!token) return [[]];
            const user = db.users.find(row => row.id === token.user_id);
            if (!user) return [[]];
            const row = { id: token.id, user_id: token.user_id, username: user.username, role: user.role, status: user.status };
            if (/t\.scopes/.test(sql)) row.scopes = token.scopes;
            return [[row]];
        }
        if (/FROM user_api_tokens/.test(sql) && /WHERE id = \?/.test(sql)) {
            assert.match(sql, /AND user_id = \?/);
            return [db.tokens.filter(row => String(row.id) === String(params[0]) && row.user_id === params[1])];
        }
        if (/FROM user_api_tokens/.test(sql) && /WHERE user_id = \?/.test(sql)) {
            return [db.tokens.filter(row => row.user_id === params[0]).map(row => ({ ...row }))];
        }
        throw new Error(`Unexpected SQL: ${sql}`);
    };
    return db;
}

async function startApp(t, db) {
    const app = express();
    app.use(express.json({ strict: false }));
    const auth = authMiddleware(CONFIG, db);
    app.use('/api', createTokenRouter(db, auth));
    app.get('/probe', auth, (req, res) => res.json({ user: req.user, type: req.authType, scopes: [...req.scopes].sort() }));
    for (const scope of ['upload', 'read', 'write']) app.get(`/probe/${scope}`, auth, requireScope(scope), (_req, res) => res.json({ ok: true }));
    const server = await new Promise(resolve => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
    t.after(() => new Promise(resolve => server.close(resolve)));
    return `http://127.0.0.1:${server.address().port}`;
}

test('creating defaults to upload only, returns plaintext once and stores only its sha256 hash', async t => {
    const db = createDb();
    const base = await startApp(t, db);
    const response = await fetch(`${base}/api/tokens`, { method: 'POST', headers: headers(), body: JSON.stringify({ name: ' CI 上传 ' }) });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.match(body.token, /^img_[a-f0-9]{48}$/);
    assert.equal(body.data.name, 'CI 上传');
    assert.equal(body.data.status, 1);
    assert.deepEqual(body.data.scopes, ['upload']);
    assert.equal(body.token_hash, undefined);
    assert.equal(db.tokens[0].token_hash, sha256(body.token));
    assert.notEqual(db.tokens[0].token_hash, body.token);
    assert.equal(db.tokens[0].token_prefix, body.token.slice(0, 8));
    assert.equal(db.tokens[0].scopes, 'upload');
    const list = await (await fetch(`${base}/api/tokens`, { headers: headers() })).json();
    assert.equal(list.data.length, 1);
    assert.deepEqual(list.data[0].scopes, ['upload']);
    assert.equal(list.data[0].token, undefined);
    assert.equal(list.data[0].token_hash, undefined);
    assert.equal((await fetch(`${base}/probe/upload`, { headers: headers(body.token) })).status, 200);
    assert.equal((await fetch(`${base}/probe/read`, { headers: headers(body.token) })).status, 403);
    assert.equal((await fetch(`${base}/probe/write`, { headers: headers(body.token) })).status, 403);
});

test('create scopes are validated, deduplicated, sorted and returned as an array', async t => {
    const db = createDb();
    const base = await startApp(t, db);
    const response = await fetch(`${base}/api/tokens`, { method: 'POST', headers: headers(), body: JSON.stringify({ name: 'all', scopes: ['write', 'upload', 'read', 'write'] }) });
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).data.scopes, ALL_SCOPES);
    assert.equal(db.tokens[0].scopes, 'read,upload,write');
    for (const scope of ['read', 'write', 'upload']) {
        const single = await fetch(`${base}/api/tokens`, { method: 'POST', headers: headers(), body: JSON.stringify({ name: scope, scopes: [scope] }) });
        assert.equal(single.status, 200);
        assert.deepEqual((await single.json()).data.scopes, [scope]);
    }
});

test('invalid create scopes and names never reach storage', async t => {
    const db = createDb();
    const base = await startApp(t, db);
    for (const body of [
        { name: ' ' }, { name: 'x'.repeat(51) },
        ...[[], null, '', 'upload', {}, true, [null], [1], ['UPLOAD'], ['admin'], ['upload', 'bad']].map(scopes => ({ name: 'bad', scopes })),
    ]) {
        const response = await fetch(`${base}/api/tokens`, { method: 'POST', headers: headers(), body: JSON.stringify(body) });
        assert.equal(response.status, 400, JSON.stringify(body));
        assert.match((await response.json()).error, /[\u4e00-\u9fff]/);
    }
    assert.equal(db.tokens.length, 0);
    assert.equal(db.statements.filter(row => !/FROM users WHERE id/.test(row.sql)).length, 0);
});

test('list, scope edit, status toggle and delete stay scoped to the owner', async t => {
    const db = createDb({ tokens: [storedToken(1), storedToken(2, 'read', 'uid_2')], users: [
        { id: 'uid_1', username: 'alice', role: 'user', status: 1 }, { id: 'uid_admin', username: 'admin', role: 'admin', status: 1 },
    ] });
    const base = await startApp(t, db);
    const list = await (await fetch(`${base}/api/tokens`, { headers: headers() })).json();
    assert.deepEqual(list.data.map(row => row.id), [1]);
    assert.deepEqual(list.data[0].scopes, ALL_SCOPES);
    for (const body of [{ status: 0 }, { scopes: ['read'] }, { status: 0, scopes: ['read'] }]) {
        assert.equal((await fetch(`${base}/api/tokens/2`, { method: 'PUT', headers: headers(), body: JSON.stringify(body) })).status, 404);
    }
    const edit = await fetch(`${base}/api/tokens/1`, { method: 'PUT', headers: headers(), body: JSON.stringify({ scopes: ['write', 'read', 'write'] }) });
    assert.equal(edit.status, 200);
    assert.equal(db.tokens[0].scopes, 'read,write');
    assert.equal(db.tokens[0].status, 1);
    assert.equal((await fetch(`${base}/api/tokens/1`, { method: 'PUT', headers: headers(), body: JSON.stringify({ status: 0 }) })).status, 200);
    assert.equal(db.tokens[0].status, 0);
    assert.equal(db.tokens[0].scopes, 'read,write');
    assert.equal((await fetch(`${base}/api/tokens/1`, { method: 'PUT', headers: headers(), body: JSON.stringify({ status: '1', scopes: ['upload'] }) })).status, 200);
    assert.equal(db.tokens[0].status, 1);
    assert.equal(db.tokens[0].scopes, 'upload');
    assert.equal((await fetch(`${base}/api/tokens/2`, { method: 'DELETE', headers: headers() })).status, 404);
    assert.equal((await fetch(`${base}/api/tokens/1`, { method: 'DELETE', headers: headers() })).status, 200);
    assert.deepEqual(db.tokens.map(row => row.id), [2]);
    // An admin login still cannot edit another user's API tokens.
    assert.equal((await fetch(`${base}/api/tokens/2`, { method: 'PUT', headers: headers(jwtToken('uid_admin', 'admin')), body: '{"scopes":["write"]}' })).status, 404);
});

test('PUT requires a valid status or nonempty scope subset, without partial updates on invalid input', async t => {
    const db = createDb({ tokens: [storedToken()] });
    const base = await startApp(t, db);
    for (const body of [null, [], {}, { unknown: true }, { status: 5 }, { status: null }, { status: false }, { status: { toString: null } }, { status: { valueOf: 0, toString: {} } }, { status: '' }, { scopes: [] }, { scopes: 'read' }, { scopes: ['read', 'bad'] }, { status: 0, scopes: [] }]) {
        assert.equal((await fetch(`${base}/api/tokens/1`, { method: 'PUT', headers: headers(), body: JSON.stringify(body) })).status, 400, JSON.stringify(body));
    }
    assert.equal(db.tokens[0].status, 1);
    assert.equal(db.tokens[0].scopes, 'upload,read,write');
    assert.equal(db.statements.filter(row => !/FROM users WHERE id/.test(row.sql)).length, 0);
});

test('authentication parses stored scopes, ignores unknown values and updates last_used_at', async t => {
    const db = createDb({ tokens: [storedToken(7, 'write, read,unknown,write')] });
    const base = await startApp(t, db);
    const response = await fetch(`${base}/probe`, { headers: headers('img_token_7') });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.deepEqual(body, { user: { id: 'uid_1', username: 'alice', role: 'user', tokenId: 7 }, type: 'token', scopes: ['read', 'write'] });
    assert.equal(db.tokens[0].last_used_at, '2024-01-02T00:00:00.000Z');
    assert.equal((await fetch(`${base}/probe/upload`, { headers: headers('img_token_7') })).status, 403);
    assert.equal((await fetch(`${base}/probe/read`, { headers: headers('img_token_7') })).status, 200);
    assert.equal((await fetch(`${base}/probe/write`, { headers: headers('img_token_7') })).status, 200);
});

test('missing or malformed stored scopes never grant compatibility permissions without a schema error', async t => {
    for (const value of [undefined, null, '', 'unknown', ['upload'], 1]) {
        assert.deepEqual(parseTokenScopes(value), []);
    }
    const db = createDb({ tokens: [storedToken(1, undefined)] });
    db.tokens[0].scopes = undefined;
    const base = await startApp(t, db);
    const response = await fetch(`${base}/probe/upload`, { headers: headers('img_token_1') });
    assert.equal(response.status, 403);
    assert.deepEqual(await response.json(), { error: '令牌缺少 upload 权限', code: 'insufficient_scope' });
    assert.equal(db.statements.filter(row => /FROM user_api_tokens/.test(row.sql)).length, 1);
});

test('JWT sessions receive all scopes after a fresh user lookup, without querying API tokens', async t => {
    const db = createDb({ fail: () => new Error('must not query token table') });
    const base = await startApp(t, db);
    const body = await (await fetch(`${base}/probe`, { headers: headers() })).json();
    assert.equal(body.type, 'jwt');
    assert.deepEqual(body.scopes, ALL_SCOPES);
    for (const scope of ALL_SCOPES) assert.equal((await fetch(`${base}/probe/${scope}`, { headers: headers() })).status, 200);
    assert.equal(db.statements.length, 4);
    assert.ok(db.statements.every(row => /FROM users WHERE id/.test(row.sql)));
});

test('disabled tokens, disabled users, missing users and invalid credentials are rejected', async t => {
    const disabled = storedToken(1); disabled.status = 0;
    const db = createDb({ tokens: [disabled, storedToken(2, 'read', 'uid_off'), storedToken(3, 'upload', 'uid_missing')], users: [{ id: 'uid_off', status: 0 }] });
    const base = await startApp(t, db);
    for (const raw of ['img_token_1', 'img_token_2', 'img_token_3', 'img_unknown', 'not-a-jwt']) {
        assert.equal((await fetch(`${base}/probe`, { headers: headers(raw) })).status, 401);
    }
    assert.equal((await fetch(`${base}/probe`)).status, 401);
    assert.equal(db.statements.some(row => /UPDATE/.test(row.sql)), false);
});

test('API tokens including admin-owned full-scope tokens cannot manage tokens', async t => {
    const db = createDb({ tokens: [storedToken(9)], users: [{ id: 'uid_1', username: 'admin', role: 'admin', status: 1 }] });
    const base = await startApp(t, db);
    for (const [method, path, body] of [['GET', '/tokens'], ['POST', '/tokens', { name: 'x', scopes: ALL_SCOPES }], ['PUT', '/tokens/9', { scopes: ['upload'] }], ['DELETE', '/tokens/9']]) {
        const response = await fetch(`${base}/api${path}`, { method, headers: headers('img_token_9'), ...(body ? { body: JSON.stringify(body) } : {}) });
        assert.equal(response.status, 403);
    }
    assert.equal(db.tokens[0].scopes, 'upload,read,write');
    assert.equal(db.statements.some(row => /INSERT|DELETE|SET scopes/.test(row.sql)), false);
});

test('legacy schema retries old auth/list SELECTs and grants full scopes while status/delete still work', async t => {
    const db = createDb({ legacy: true, tokens: [storedToken()] });
    const base = await startApp(t, db);
    const response = await fetch(`${base}/probe`, { headers: headers('img_token_1') });
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).scopes, ALL_SCOPES);
    const authQueries = db.statements.filter(row => /token_hash = \?/.test(row.sql));
    assert.equal(authQueries.length, 2);
    assert.match(authQueries[0].sql, /t\.scopes/);
    assert.doesNotMatch(authQueries[1].sql, /scopes/);
    const list = await (await fetch(`${base}/api/tokens`, { headers: headers() })).json();
    assert.deepEqual(list.data[0].scopes, ALL_SCOPES);
    assert.equal((await fetch(`${base}/api/tokens/1`, { method: 'PUT', headers: headers(), body: '{"status":0}' })).status, 200);
    assert.equal((await fetch(`${base}/probe`, { headers: headers('img_token_1') })).status, 401);
    assert.equal((await fetch(`${base}/api/tokens/1`, { method: 'DELETE', headers: headers() })).status, 200);
});

test('legacy creation and scope changes require migration rather than silently issuing a full-scope token', async t => {
    const db = createDb({ legacy: true, tokens: [storedToken()] });
    const base = await startApp(t, db);
    for (const [method, path, body] of [['POST', '/tokens', { name: 'limited' }], ['POST', '/tokens', { name: 'limited', scopes: ['read'] }], ['PUT', '/tokens/1', { scopes: ['upload'], status: 0 }]]) {
        const response = await fetch(`${base}/api${path}`, { method, headers: headers(), body: JSON.stringify(body) });
        assert.equal(response.status, 503);
        const result = await response.json();
        assert.equal(result.code, 'migration_required');
        assert.match(result.error, /migrate-token-scopes\.sql/);
    }
    assert.equal(db.tokens.length, 1);
    assert.equal(db.tokens[0].status, 1);
    assert.equal(db.tokens[0].scopes, 'upload,read,write');
    assert.equal(db.statements.filter(row => /INSERT/.test(row.sql)).length, 2);
});

test('real database failures never grant fallback permissions or retry unsafe mutations', async t => {
    for (const code of ['ECONNREFUSED', 'ER_NO_SUCH_TABLE']) {
        const db = createDb({ fail: () => Object.assign(new Error('offline'), { code }) });
        const base = await startApp(t, db);
        assert.equal((await fetch(`${base}/probe`, { headers: headers('img_token_1') })).status, 401);
        assert.equal(db.statements.length, 1);
        for (const [method, path, body] of [['GET', '/tokens'], ['POST', '/tokens', { name: 'x' }], ['PUT', '/tokens/1', { scopes: ['read'] }], ['DELETE', '/tokens/1']]) {
            const response = await fetch(`${base}/api${path}`, { method, headers: headers(), ...(body ? { body: JSON.stringify(body) } : {}) });
            assert.equal(response.status, 500);
        }
        assert.equal(db.statements.filter(row => !/FROM users WHERE id/.test(row.sql)).length, 5);
    }
});

test('token creation rate limits are per user and run before invalid bodies can reach storage', async t => {
    const db = createDb();
    const base = await startApp(t, db);
    for (let i = 0; i < 30; i++) {
        assert.equal((await fetch(`${base}/api/tokens`, { method: 'POST', headers: headers(), body: '{}' })).status, 400);
    }
    const response = await fetch(`${base}/api/tokens`, { method: 'POST', headers: headers(), body: '{"name":"blocked"}' });
    assert.equal(response.status, 429);
    assert.equal((await response.json()).code, 'rate_limited');
    assert.ok(Number(response.headers.get('retry-after')) > 0);
    assert.equal(db.statements.some(row => /INSERT INTO/.test(row.sql)), false);
});

test('the incremental migration and fresh database use the same additive scope DDL', async () => {
    const [migration, schema] = await Promise.all([
        readFile(join(__dirname, '../migrate-token-scopes.sql'), 'utf8'),
        readFile(join(__dirname, '../database.sql'), 'utf8'),
    ]);
    const ddl = "ALTER TABLE user_api_tokens\n  ADD COLUMN scopes varchar(64) NOT NULL DEFAULT 'upload,read,write' COMMENT '逗号分隔: upload,read,write';";
    assert.ok(migration.includes(ddl));
    assert.ok(schema.includes(ddl));
    assert.match(migration, /USE image_azurekiln_cn;/);
});
