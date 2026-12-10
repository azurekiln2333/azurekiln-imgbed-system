const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { createProviderRouter } = require('../routes/providers');

async function startApp(t, db, role = 'admin') {
    const app = express(); app.use(express.json());
    app.use('/api', createProviderRouter(db, (req, _res, next) => {
        req.user = { id: 'admin', role }; req.authType = 'jwt'; next();
    }));
    const server = await new Promise(resolve => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
    t.after(() => new Promise(resolve => server.close(resolve)));
    return `http://127.0.0.1:${server.address().port}/api`;
}
const json = body => ({ headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

test('non-admin provider reads hide hosts and usernames; every mount mutation is admin-only', async t => {
    const statements = [];
    const db = { query: async (sql, params) => {
        statements.push({ sql, params });
        return [[{ id: 1, provider_name: 'Main', api_host: 'http://internal:5244', alist_username: 'secret-user', api_token: 'secret-token', alist_password: 'secret-password' }]];
    } };
    const base = await startApp(t, db, 'user');
    for (const path of ['/providers', '/mounts']) {
        const response = await fetch(base + path); assert.equal(response.status, 200);
        const encoded = JSON.stringify(await response.json());
        for (const secret of ['internal', 'secret-user', 'secret-token', 'secret-password']) assert.ok(!encoded.includes(secret));
    }
    for (const [method, path] of [['POST', '/mounts'], ['PUT', '/mounts/1'], ['DELETE', '/mounts/1']]) {
        assert.equal((await fetch(base + path, { method })).status, 403);
    }
    assert.equal(statements.length, 2);
});

test('provider writes reject unsafe URLs, object parameters and malformed status/credentials', async t => {
    const statements = [];
    const db = { query: async (sql, params) => { statements.push({ sql, params }); return [{ affectedRows: 1, insertId: 1 }]; } };
    const base = await startApp(t, db);
    const valid = { provider_name: 'Main', api_host: 'https://alist.example', status: 1 };
    for (const patch of [
        { api_host: 'file:///etc/passwd' }, { api_host: 'http://user:secret@internal' }, { api_host: 'https://host/%252fprivate' },
        { api_host: 'https://host/?token=secret' }, { api_host: 'https://host/#fragment' },
        { provider_name: { toString: 'name' } }, { api_token: {} }, { alist_password: [] }, { status: '1' },
    ]) {
        assert.equal((await fetch(`${base}/providers`, { method: 'POST', ...json({ ...valid, ...patch }) })).status, 400);
        assert.equal((await fetch(`${base}/providers/1`, { method: 'PUT', ...json({ ...valid, ...patch }) })).status, 400);
    }
    assert.equal(statements.length, 0);
    const created = await fetch(`${base}/providers`, { method: 'POST', ...json(valid) });
    assert.equal(created.status, 200); assert.match((await created.json()).provider_key, /^alist_[a-f0-9]{24}$/);
    assert.equal(statements[0].params[2], 'https://alist.example');
    for (const path of ['/providers/1%20OR%201=1', '/mounts/0']) assert.equal((await fetch(base + path, { method: 'DELETE' })).status, 404);
});

test('mount writes validate paths and flags; SQL/HTTP errors remain generic on mutations and reads', async t => {
    const statements = [];
    const db = { query: async (sql, params) => { statements.push({ sql, params }); throw new Error('password=secret signed-url'); } };
    const base = await startApp(t, db);
    const valid = { provider_id: 1, mount_name: 'Main', mount_path: '/images', is_backup: false, is_public: true };
    const send = body => fetch(`${base}/mounts`, { method: 'POST', ...json(body) });
    for (const patch of [
        { mount_path: '/a/../secret' }, { mount_path: '/%252e%252e/secret' }, { mount_path: 'relative' },
        { provider_id: {} }, { mount_name: [] }, { is_public: 'false' }, { is_backup: true, backup_for: null }, { status: {} },
    ]) assert.equal((await send({ ...valid, ...patch })).status, 400);
    assert.equal(statements.length, 0);
    for (const response of [await send(valid), await fetch(`${base}/providers`), await fetch(`${base}/mounts`)]) {
        assert.equal(response.status, 500);
        const body = await response.json(); assert.equal(body.detail, undefined); assert.ok(!JSON.stringify(body).includes('secret'));
    }
});
