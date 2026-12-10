const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { createProviderRouter } = require('../routes/providers');

test('provider and mount lists omit storage credentials', async () => {
    const db = {
        query: async sql => [sql.includes('FROM image_providers')
            ? [{ id: 1, provider_name: 'AList', api_token: 'secret', alist_password: 'secret' }]
            : [{ id: 2, mount_name: 'Main', api_token: 'secret', alist_password: 'secret' }]]
    };
    const app = express();
    app.use('/api', createProviderRouter(db, (req, _res, next) => {
        req.user = { id: 'u1', role: 'admin' }; req.authType = 'jwt'; next();
    }));
    const server = await new Promise(resolve => {
        const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
    });
    try {
        const base = `http://127.0.0.1:${server.address().port}/api`;
        for (const path of ['/providers', '/mounts']) {
            const response = await fetch(base + path);
            assert.equal(response.status, 200);
            const data = await response.json();
            assert.equal(data.data[0].api_token, undefined);
            assert.equal(data.data[0].alist_password, undefined);
        }
    } finally {
        await new Promise(resolve => server.close(resolve));
    }
});

async function startScopedApp(t, db, identity) {
    const app = express();
    app.use(express.json());
    app.use('/api', createProviderRouter(db, (req, _res, next) => {
        req.user = { id: 'u1', role: 'admin', ...identity.user };
        req.authType = identity.authType || 'jwt';
        req.scopes = new Set(identity.scopes || []);
        next();
    }));
    const server = await new Promise(resolve => {
        const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
    });
    t.after(() => new Promise(resolve => server.close(resolve)));
    return `http://127.0.0.1:${server.address().port}/api`;
}

test('all provider routes and mount mutations reject even full-scope admin tokens before database access', async t => {
    const statements = [];
    const db = { query: async sql => { statements.push(sql); return [[]]; } };
    const base = await startScopedApp(t, db, { authType: 'token', scopes: ['upload', 'read', 'write'] });
    for (const [method, path] of [
        ['GET', '/providers'], ['POST', '/providers'], ['PUT', '/providers/1'], ['DELETE', '/providers/1'],
        ['POST', '/mounts'], ['PUT', '/mounts/1'], ['DELETE', '/mounts/1'],
    ]) {
        const response = await fetch(base + path, { method });
        assert.equal(response.status, 403, `${method} ${path}`);
        assert.deepEqual(await response.json(), { error: '该接口仅限登录会话调用', code: 'token_not_allowed' });
    }
    assert.equal(statements.length, 0);
});

test('mount list permits upload or read scopes and never gives admin tokens global visibility', async t => {
    for (const [scopes, expected] of [[['upload'], 200], [['read'], 200], [['write'], 403], [[], 403]]) {
        const statements = [];
        const db = { query: async (sql, params) => { statements.push({ sql, params }); return [[]]; } };
        const base = await startScopedApp(t, db, { authType: 'token', scopes });
        const response = await fetch(`${base}/mounts`);
        assert.equal(response.status, expected, scopes.join(','));
        const body = await response.json();
        if (expected === 200) {
            assert.match(statements[0].sql, /WHERE \(m.is_public = 1 OR m.owner_id = \?\) AND m.status = 1 AND p.status = 1/);
            assert.deepEqual(statements[0].params, ['u1']);
        } else {
            assert.equal(body.code, 'insufficient_scope');
            assert.equal(statements.length, 0);
        }
    }
});

test('admin JWT retains global mount visibility and non-admin provider mutations stay forbidden', async t => {
    const statements = [];
    const db = { query: async (sql, params) => { statements.push({ sql, params }); return [[]]; } };
    const base = await startScopedApp(t, db, {});
    assert.equal((await fetch(`${base}/mounts`)).status, 200);
    assert.doesNotMatch(statements[0].sql, /m.owner_id = \?/);
    assert.deepEqual(statements[0].params, []);

    const userBase = await startScopedApp(t, db, { user: { role: 'user' } });
    for (const [method, path, body] of [
        ['POST', '/providers', { provider_name: 'main', api_host: 'https://alist.example' }],
        ['PUT', '/providers/1', {}], ['DELETE', '/providers/1', null],
    ]) {
        const response = await fetch(userBase + path, {
            method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body),
        });
        assert.equal(response.status, 403);
    }
    assert.equal(statements.length, 1);
});

test('editing a provider preserves credentials when omitted', async () => {
    let update;
    const db = { query: async (sql, params) => { update = { sql, params }; return [{ affectedRows: 1 }]; } };
    const app = express();
    app.use(express.json());
    app.use('/api', createProviderRouter(db, (req, _res, next) => {
        req.user = { id: 'u1', role: 'admin' }; req.authType = 'jwt'; next();
    }));
    const server = await new Promise(resolve => {
        const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
    });
    try {
        const response = await fetch(`http://127.0.0.1:${server.address().port}/api/providers/4`, {
            method: 'PUT', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ provider_name: 'AList', api_host: 'http://localhost:5244', alist_username: 'admin', status: 0 })
        });
        assert.equal(response.status, 200);
        assert.match(update.sql, /api_token=COALESCE\(\?, api_token\)/);
        assert.match(update.sql, /alist_password=COALESCE\(\?, alist_password\)/);
        assert.deepEqual(update.params, ['AList', 'http://localhost:5244', null, 'admin', null, 0, '4']);
    } finally {
        await new Promise(resolve => server.close(resolve));
    }
});
