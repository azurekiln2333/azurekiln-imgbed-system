const test = require('node:test');
const assert = require('node:assert/strict');
const { requireScope, denyToken, isAdminSession } = require('../middleware/scope');

function invoke(middleware, req) {
    const result = { next: false, status: null, body: null };
    const res = {
        status(value) { result.status = value; return this; },
        json(value) { result.body = value; return this; },
    };
    middleware(req, res, () => { result.next = true; });
    return result;
}

test('JWT sessions always pass scope checks without a scopes dependency', () => {
    assert.equal(invoke(requireScope('upload'), { authType: 'jwt' }).next, true);
    assert.equal(invoke(requireScope('write'), { authType: 'jwt', scopes: new Set() }).next, true);
});

test('token scopes use any-of semantics for the upload/read shared endpoints', () => {
    for (const scope of ['upload', 'read']) {
        assert.equal(invoke(requireScope('upload', 'read'), { authType: 'token', scopes: new Set([scope]) }).next, true);
    }
    const denied = invoke(requireScope('upload', 'read'), { authType: 'token', scopes: new Set(['write']) });
    assert.equal(denied.next, false);
    assert.equal(denied.status, 403);
    assert.deepEqual(denied.body, { error: '令牌缺少 upload 或 read 权限', code: 'insufficient_scope' });
});

test('upload/read/write permissions are independent and admin-owned tokens get no bypass', () => {
    for (const granted of ['upload', 'read', 'write']) {
        for (const required of ['upload', 'read', 'write']) {
            const result = invoke(requireScope(required), { authType: 'token', user: { role: 'admin' }, scopes: new Set([granted]) });
            assert.equal(result.next, granted === required);
            if (granted !== required) assert.deepEqual(result.body, { error: `令牌缺少 ${required} 权限`, code: 'insufficient_scope' });
        }
    }
});

test('missing or malformed scope context fails closed', () => {
    for (const req of [{}, { authType: 'token' }, { authType: 'token', scopes: ['upload'] }, { authType: 'token', scopes: 'upload' }, { authType: 'token', scopes: new Set() }]) {
        const result = invoke(requireScope('upload'), req);
        assert.equal(result.next, false);
        assert.equal(result.status, 403);
        assert.equal(result.body.code, 'insufficient_scope');
    }
});

test('denyToken rejects tokens regardless of roles/scopes with the shared error contract', () => {
    const result = invoke(denyToken, { authType: 'token', user: { role: 'admin' }, scopes: new Set(['upload', 'read', 'write']) });
    assert.equal(result.next, false);
    assert.equal(result.status, 403);
    assert.deepEqual(result.body, { error: '该接口仅限登录会话调用', code: 'token_not_allowed' });
    assert.equal(invoke(denyToken, { authType: 'jwt' }).next, true);
});

test('only a JWT admin is an admin session', () => {
    assert.equal(isAdminSession({ authType: 'jwt', user: { role: 'admin' } }), true);
    for (const req of [{}, { authType: 'jwt' }, { authType: 'jwt', user: { role: 'user' } }, { authType: 'token', user: { role: 'admin' } }, { user: { role: 'admin' } }]) {
        assert.equal(isAdminSession(req), false);
    }
});
