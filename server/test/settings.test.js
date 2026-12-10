const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const jwt = require('jsonwebtoken');
const { authMiddleware, hashToken } = require('../middleware/auth');
const { createSettingsRouter } = require('../routes/settings');
const {
    DEFAULT_COMPRESSION_POLICY,
    getCompressionPolicy,
    validateCompressionPolicy,
    saveCompressionPolicy,
} = require('../utils/settings');

const CONFIG = { jwtSecret: 'compression_test_secret' };
const API_TOKEN = 'img_settings_test';

function createDb({ policy, missing = false, error = null, scopes = 'upload,read,write', legacyScopes = false } = {}) {
    const db = { policy, missing, statements: [] };
    db.query = async (sql, params = []) => {
        db.statements.push({ sql, params });
        if (/SELECT id, username, role, status FROM users WHERE id/.test(sql)) {
            return [[{ id: params[0], username: params[0], role: params[0] === 'uid_admin' ? 'admin' : 'user', status: 1 }]];
        }
        if (/FROM user_api_tokens/.test(sql)) {
            if (legacyScopes && /t\.scopes/.test(sql)) throw Object.assign(new Error('unknown scopes column'), { code: 'ER_BAD_FIELD_ERROR' });
            return [params[0] === hashToken(API_TOKEN)
                ? [{ id: 7, user_id: 'uid_admin', username: 'admin', role: 'admin', status: 1, scopes }]
                : []];
        }
        if (/UPDATE user_api_tokens/.test(sql)) return [{ affectedRows: 1 }];
        if (error) throw error;
        if (db.missing) throw Object.assign(new Error('missing schema'), { code: 'ER_NO_SUCH_TABLE' });
        if (/SELECT setting_value/.test(sql)) {
            return [db.policy === undefined ? [] : [{ setting_value: db.policy }]];
        }
        if (/INSERT INTO image_settings/.test(sql)) {
            db.policy = params[1];
            return [{ affectedRows: 1 }];
        }
        throw new Error(`Unexpected SQL: ${sql}`);
    };
    return db;
}

async function startApp(t, db) {
    const app = express();
    app.use(express.json({ strict: false }));
    app.use('/api', createSettingsRouter(db, authMiddleware(CONFIG, db)));
    const server = await new Promise(resolve => {
        const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
    });
    t.after(() => new Promise(resolve => server.close(resolve)));
    return `http://127.0.0.1:${server.address().port}/api/settings/compression`;
}

function headers(role = 'admin', token = null) {
    return {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token || jwt.sign({ id: `uid_${role}`, role }, CONFIG.jwtSecret, { expiresIn: '1h' })}`,
    };
}

test('policy validation merges nested defaults and drops unknown keys', () => {
    const input = JSON.parse('{"display":{"quality":80,"extra":true},"unknown":1,"__proto__":{"polluted":true}}');
    const result = validateCompressionPolicy(input);
    assert.equal(result.ok, true);
    assert.deepEqual(result.value.display, { format: 'avif', quality: 80, effort: 4, max_edge: 0 });
    assert.deepEqual(result.value.thumb, DEFAULT_COMPRESSION_POLICY.thumb);
    assert.equal(Object.prototype.hasOwnProperty.call(result.value, '__proto__'), false);
    assert.equal(result.value.unknown, undefined);
    assert.equal({}.polluted, undefined);
    assert.equal(input.display.extra, true);
});

test('policy validation merges partial edits over the current policy', () => {
    const current = validateCompressionPolicy({ display: { format: 'webp', effort: 9 }, live: { mode: 'keep' } }).value;
    const result = validateCompressionPolicy({ display: { quality: 50 } }, current);
    assert.equal(result.ok, true);
    assert.deepEqual(result.value.display, { format: 'webp', quality: 50, effort: 9, max_edge: 0 });
    assert.equal(result.value.live.mode, 'keep');
    assert.equal(current.display.quality, 62);
});

test('policy validation accepts all numeric boundaries and supported options', () => {
    for (const patch of [
        { display: { quality: 1, effort: 0, max_edge: 0 }, thumb: { quality: 1, max_edge: 64 } },
        { display: { quality: 100, effort: 9, max_edge: 320 }, thumb: { quality: 100, max_edge: 1024 } },
        { display: { max_edge: 16384 } },
        { enabled: false, allow_user_override: false, strip_metadata: false },
        { archive: { mode: 'off', default_on: true } },
        { archive: { mode: 'always' }, live: { mode: 'keep' }, api_upload_policy: 'server_transcode' },
    ]) {
        assert.equal(validateCompressionPolicy(patch).ok, true, JSON.stringify(patch));
    }
});

test('policy validation rejects wrong types, enums and out-of-range numbers', () => {
    for (const input of [
        null, [], 'policy', 1,
        { display: null }, { thumb: [] }, { archive: false }, { live: 'keep' },
        { enabled: 1 }, { allow_user_override: 'true' }, { strip_metadata: null },
        { archive: { default_on: 0 } },
        { display: { format: 'jpeg' } }, { fallback_format: 'avif' }, { thumb: { format: 'png' } },
        { archive: { mode: 'invalid' } }, { live: { mode: 'off' } }, { api_upload_policy: 'transcode' },
        { display: { quality: 0 } }, { display: { quality: 101 } }, { display: { quality: '62' } },
        { display: { effort: -1 } }, { display: { effort: 10 } }, { display: { effort: 4.5 } },
        { display: { max_edge: -1 } }, { display: { max_edge: 319 } }, { display: { max_edge: 16385 } },
        { display: { max_edge: NaN } }, { display: { max_edge: Infinity } },
        { thumb: { quality: 0 } }, { thumb: { quality: 101 } },
        { thumb: { max_edge: 63 } }, { thumb: { max_edge: 1025 } }, { thumb: { max_edge: '480' } },
    ]) {
        const result = validateCompressionPolicy(input);
        assert.equal(result.ok, false, JSON.stringify(input));
        assert.match(result.error, /[\u4e00-\u9fff]/);
    }
});

test('policy reads return defaults for empty, missing or invalid settings', async () => {
    for (const options of [
        {}, { missing: true }, { policy: '{bad json' }, { policy: 'null' },
        { policy: JSON.stringify({ enabled: 'yes' }) },
        { error: Object.assign(new Error('missing column'), { code: 'ER_BAD_FIELD_ERROR' }) },
    ]) {
        const value = await getCompressionPolicy(createDb(options));
        assert.deepEqual(value, DEFAULT_COMPRESSION_POLICY);
        assert.notEqual(value, DEFAULT_COMPRESSION_POLICY);
    }
});

test('policy reads use a 30-second cache scoped to the database and defensive copies', async t => {
    let now = 100000;
    t.mock.method(Date, 'now', () => now);
    const db = createDb({ policy: JSON.stringify({ display: { quality: 70 } }) });
    const first = await getCompressionPolicy(db);
    first.display.quality = 5;
    db.policy = JSON.stringify({ display: { quality: 80 } });
    now += 29999;
    assert.equal((await getCompressionPolicy(db)).display.quality, 70);
    assert.equal(db.statements.length, 1);
    now += 1;
    assert.equal((await getCompressionPolicy(db)).display.quality, 80);
    assert.equal(db.statements.length, 2);
    assert.equal((await getCompressionPolicy(createDb())).display.quality, 62);
});

test('saving upserts the validated policy, records the admin and invalidates the cache', async () => {
    const db = createDb({ policy: JSON.stringify({ live: { mode: 'keep' } }) });
    await getCompressionPolicy(db);
    const saved = await saveCompressionPolicy(db, { display: { quality: 88 }, unknown: true }, 'uid_admin');
    assert.equal(saved.live.mode, 'keep');
    assert.equal(saved.display.quality, 88);
    const statement = db.statements.find(item => /INSERT INTO/.test(item.sql));
    assert.match(statement.sql, /ON DUPLICATE KEY UPDATE/);
    assert.deepEqual(statement.params, ['compression', JSON.stringify(saved), 'uid_admin']);
    assert.deepEqual(await getCompressionPolicy(db), saved);
    assert.equal(db.statements.filter(item => /SELECT/.test(item.sql)).length, 2);
    await assert.rejects(saveCompressionPolicy(db, { enabled: 'yes' }, 'uid_admin'), /布尔值/);
});

test('non-schema database errors are not silently converted into defaults', async () => {
    const error = Object.assign(new Error('offline'), { code: 'ECONNREFUSED' });
    await assert.rejects(getCompressionPolicy(createDb({ error })), error);
});

test('GET requires authentication but accepts JWT and API tokens including on legacy databases', async t => {
    const url = await startApp(t, createDb({ missing: true }));
    assert.equal((await fetch(url)).status, 401);
    for (const auth of [headers('user'), headers('admin', API_TOKEN)]) {
        const response = await fetch(url, { headers: auth });
        assert.equal(response.status, 200);
        assert.deepEqual((await response.json()).data, DEFAULT_COMPRESSION_POLICY);
    }
});

test('PUT rejects non-admin JWTs and even admin-owned API tokens before reading settings', async t => {
    const db = createDb();
    const url = await startApp(t, db);
    for (const auth of [headers('user'), headers('admin', API_TOKEN)]) {
        const response = await fetch(url, { method: 'PUT', headers: auth, body: JSON.stringify({ enabled: false }) });
        assert.equal(response.status, 403);
    }
    assert.equal(db.statements.some(item => /image_settings/.test(item.sql)), false);
    assert.equal(db.policy, undefined);
});

test('admin PUT merges partial fields, drops unknown keys and subsequent GET sees the update', async t => {
    const db = createDb({ policy: JSON.stringify({ display: { format: 'webp' }, live: { mode: 'keep' } }) });
    const url = await startApp(t, db);
    const response = await fetch(url, {
        method: 'PUT', headers: headers(),
        body: JSON.stringify({ display: { quality: 77, extra: true }, unknown: 1 }),
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.success, true);
    assert.deepEqual(body.data.display, { format: 'webp', quality: 77, effort: 4, max_edge: 0 });
    assert.equal(body.data.live.mode, 'keep');
    assert.equal(body.data.unknown, undefined);
    const read = await fetch(url, { headers: headers('user') });
    assert.deepEqual((await read.json()).data, body.data);
});

test('admin PUT returns Chinese validation errors and never persists invalid values', async t => {
    const db = createDb();
    const url = await startApp(t, db);
    for (const input of [{ display: { quality: 0 } }, { enabled: 'false' }, null, []]) {
        const response = await fetch(url, { method: 'PUT', headers: headers(), body: JSON.stringify(input) });
        assert.equal(response.status, 400);
        assert.match((await response.json()).error, /[\u4e00-\u9fff]/);
    }
    assert.equal(db.statements.some(item => /INSERT/.test(item.sql)), false);
});

test('saving without a migration reports unavailable instead of pretending to persist', async t => {
    const url = await startApp(t, createDb({ missing: true }));
    const response = await fetch(url, { method: 'PUT', headers: headers(), body: '{}' });
    assert.equal(response.status, 503);
    assert.match((await response.json()).error, /迁移/);
});

test('compression GET accepts upload or read scopes and legacy tokens but refuses write-only tokens', async t => {
    for (const [scopes, expected] of [['upload', 200], ['read', 200], ['write', 403], ['', 403]]) {
        const db = createDb({ scopes });
        const url = await startApp(t, db);
        const response = await fetch(url, { headers: headers('admin', API_TOKEN) });
        assert.equal(response.status, expected, scopes);
        const body = await response.json();
        if (expected === 403) {
            assert.equal(body.code, 'insufficient_scope');
            assert.equal(db.statements.some(item => /image_settings/.test(item.sql)), false);
        }
    }
    const db = createDb({ legacyScopes: true });
    const url = await startApp(t, db);
    assert.equal((await fetch(url, { headers: headers('admin', API_TOKEN) })).status, 200);
    assert.equal(db.statements.filter(item => /FROM user_api_tokens/.test(item.sql)).length, 2);
});

test('compression PUT returns the token-only denial code for an admin API token', async t => {
    const db = createDb();
    const url = await startApp(t, db);
    const response = await fetch(url, { method: 'PUT', headers: headers('admin', API_TOKEN), body: '{}' });
    assert.equal(response.status, 403);
    assert.deepEqual(await response.json(), { error: '该接口仅限登录会话调用', code: 'token_not_allowed' });
    assert.equal(db.statements.some(item => /image_settings/.test(item.sql)), false);
});

test('settings routes report real database failures', async t => {
    const url = await startApp(t, createDb({ error: new Error('offline') }));
    assert.equal((await fetch(url, { headers: headers() })).status, 500);
    assert.equal((await fetch(url, { method: 'PUT', headers: headers(), body: '{}' })).status, 500);
});
