const test = require('node:test');
const assert = require('node:assert/strict');
const axios = require('axios');
const alist = require('../utils/alist');

function stub(t, methods) {
    for (const [name, fn] of Object.entries(methods)) {
        const original = axios[name];
        axios[name] = fn;
        t.after(() => { axios[name] = original; });
    }
}

test('AList validates HTTP(S) endpoints and preserves safe subpaths', async t => {
    let requests = 0;
    stub(t, { post: async () => { requests += 1; return { status: 200, data: { code: 200, data: { token: 'token' } } }; } });
    for (const url of [
        'file:///etc/passwd', 'ftp://storage.test', 'https://user:secret@storage.test',
        'https://storage.test/?q=secret', 'https://storage.test/#secret', 'https://storage.test/\\host',
        'https:storage.test', 'https://storage.te\nst',
    ]) await assert.rejects(alist.login(url, 'user', 'password'), /AList 地址/);
    assert.equal(requests, 0);
    assert.equal(alist.assertHttpUrl('https://storage.test/alist/'), 'https://storage.test/alist');
});

test('AList login cache is scoped by endpoint, username AND password and is bounded', async t => {
    const requests = [];
    stub(t, { post: async (url, body, options) => {
        requests.push({ url, body, options });
        return { status: 200, data: { code: 200, data: { token: `token-${requests.length}` } } };
    } });
    const endpoint = 'https://cache-scope.test/subpath';
    assert.equal(await alist.login(endpoint, 'alice', 'first-password'), 'token-1');
    assert.equal(await alist.login(`${endpoint}/`, 'alice', 'first-password'), 'token-1');
    assert.equal(await alist.login(endpoint, 'alice', 'rotated-password'), 'token-2');
    assert.equal(await alist.login(endpoint, 'bob', 'rotated-password'), 'token-3');
    for (let i = 0; i < 260; i += 1) await alist.login(endpoint, `user-${i}`, 'password');
    await alist.login(endpoint, 'alice', 'first-password');
    assert.equal(requests.length, 264);
    assert.equal(requests[0].url, `${endpoint}/api/auth/login`);
    for (const { options } of requests) {
        assert.equal(options.maxRedirects, 0);
        assert.equal(options.timeout, 15000);
        assert.equal(options.maxContentLength, 2 * 1024 * 1024);
    }
});

test('default AList credentials are never sent to a different provider endpoint', async t => {
    const requests = [];
    stub(t, { post: async (url, body) => {
        requests.push({ url, body });
        return { status: 200, data: { code: 200, data: { token: 'login-token' } } };
    } });
    const defaults = { url: 'https://default-alist.test', username: 'admin', password: 'default-secret', token: 'default-token' };
    assert.equal(await alist.getToken({ api_host: 'https://other-alist.test' }, defaults), null);
    assert.equal(requests.length, 0);
    assert.equal(await alist.getToken({}, defaults), 'default-token');
    assert.equal(await alist.getToken({ api_host: defaults.url, api_token: 'explicit-token' }, defaults), 'explicit-token');
    assert.equal(await alist.getToken({ api_host: 'https://other-alist.test', alist_username: 'other', alist_password: 'own-secret' }, defaults), 'login-token');
    assert.deepEqual(requests[0], { url: 'https://other-alist.test/api/auth/login', body: { username: 'other', password: 'own-secret' } });
});

test('all upstream operations disable redirects and bound time/response sizes', async t => {
    const requests = [];
    const response = { status: 200, data: { code: 200, data: { raw_url: 'https://signed.test/secret' } } };
    stub(t, {
        post: async (url, body, options) => { requests.push({ url, body, options }); return response; },
        put: async (url, body, options) => { requests.push({ url, body, options }); return response; },
    });
    await alist.uploadFile('https://operations.test', 'secret-token', '/private/file.jpg', Buffer.from('bytes'));
    await alist.getFileInfo('https://operations.test', 'secret-token', '/private/file.jpg');
    await alist.getFileList('https://operations.test', 'secret-token', '/private');
    const url = await alist.uploadAndGetUrl({ api_host: 'https://operations.test', api_token: 'secret-token' }, {}, '/a/b #?.jpg', Buffer.from('bytes'));
    assert.equal(url, 'https://operations.test/d/a/b%20%23%3F.jpg');
    for (const { options } of requests) {
        assert.equal(options.maxRedirects, 0);
        assert.ok(options.timeout > 0 && options.timeout <= 60000);
        assert.equal(options.maxContentLength, 2 * 1024 * 1024);
        assert.ok(options.signal instanceof AbortSignal);
    }
    assert.equal(requests[0].options.maxBodyLength, 160 * 1024 * 1024);
});

test('upstream response bodies, secrets and Axios messages never reach logs or backup errors', async t => {
    const logged = [];
    const warn = console.warn;
    console.warn = (...args) => logged.push(args.join(' '));
    t.after(() => { console.warn = warn; });
    stub(t, {
        post: async () => { throw new Error('https://user:password@storage.test secret-token signed-url'); },
        put: async () => { throw new Error('https://user:password@storage.test secret-token signed-url'); },
    });
    assert.equal(await alist.login('https://error-alist.test', 'admin', 'secret-password'), null);
    assert.equal(await alist.getFileInfo('https://error-alist.test', 'secret-token', '/private'), null);
    assert.equal(await alist.getFileList('https://error-alist.test', 'secret-token', '/private'), null);
    const result = await alist.uploadToBackup({ api_host: 'https://error-alist.test', api_token: 'secret-token' }, {}, '/private', Buffer.from('bytes'));
    assert.deepEqual(result, { success: false, message: '备份上传失败' });
    assert.doesNotMatch(logged.join(' '), /password|secret-token|signed-url|storage\.test/);
});

test('redirects/malformed JSON and invalid tokens cannot succeed as AList authentication', async t => {
    let response;
    stub(t, { post: async () => response, put: async () => response });
    for (const value of [
        { status: 302, data: { code: 200, data: { token: 'token' } } },
        { status: 200, data: null }, { status: 200, data: { code: 200, data: { token: 'bad\r\nheader' } } },
    ]) {
        response = value;
        assert.equal(await alist.login('https://malformed-alist.test', 'user', 'password'), null);
    }
    response = { status: 200, data: { code: 500, message: 'secret upstream error' } };
    await assert.rejects(alist.uploadFile('https://malformed-alist.test', 'token', '/file', Buffer.alloc(0)), { message: 'AList 上传失败' });
});
