const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const express = require('express');
const axios = require('axios');
const alist = require('../utils/alist');
const { createImageRouter } = require('../routes/images');

const CONFIG = { publicBaseUrl: 'https://public.example', defaultAlist: { url: 'http://127.0.0.1:5244', token: 'default-secret', mountPath: '/private' } };

async function startApp(t, options = {}) {
    const statements = []; const external = { downloads: [], fileInfo: [] };
    let active = options.active !== false;
    const image = { image_key: 'image.avif', mount_key: 'main', upload_path: '/main/public/image.avif', api_host: 'https://provider.example', mime_type: 'image/avif', api_token: 'provider-token', ...options.image };
    const db = { query: async (sql, params = []) => {
        statements.push({ sql, params });
        if (/SET status = 0/.test(sql)) { active = false; return [{ affectedRows: 1 }]; }
        if (/UPDATE image_images SET last_accessed_at/.test(sql)) return [{ affectedRows: 1 }];
        if (/FROM image_variants/.test(sql)) return [options.variant ? [options.variant] : []];
        if (/FROM image_images/.test(sql)) return [active ? [image] : []];
        throw new Error(`Unexpected SQL: ${sql}`);
    } };
    t.mock.method(alist, 'getFileInfo', async (...args) => {
        external.fileInfo.push(args);
        return options.rawUrl ? { raw_url: options.rawUrl } : null;
    });
    t.mock.method(axios, 'get', async (url, request) => {
        external.downloads.push({ url, request });
        if (options.throwDownload) throw new Error('password=secret signed-url');
        return { headers: { 'content-type': 'text/html', ...options.headers }, data: options.stream ? options.stream() : Readable.from([Buffer.from('<html><script>evil()</script></html>')]) };
    });
    const app = express(); app.use(express.json({ strict: false }));
    app.use('/api', createImageRouter(db, CONFIG, (req, _res, next) => {
        req.authType = 'jwt'; req.user = { id: 'alice', role: 'admin' }; next();
    }));
    const server = await new Promise(resolve => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
    t.after(() => new Promise(resolve => server.close(resolve)));
    return { base: `http://127.0.0.1:${server.address().port}/api`, statements, external };
}

test('encoded traversal, slashes, query characters and malformed keys never reach DB or storage', async t => {
    const { base, statements, external } = await startApp(t);
    for (const endpoint of ['img', 'direct']) {
        for (const key of ['..%2Fsecret.txt', '%2Fetc%2Fpasswd', 'image%5Csecret', '%252e%252e%252fsecret', 'image%00.avif', 'image%3Fsecret', '.hidden', 'a'.repeat(256)]) {
            const response = await fetch(`${base}/${endpoint}/${key}`); assert.equal(response.status, 404, `${endpoint}/${key}`);
        }
    }
    assert.equal(statements.length, 0); assert.equal(external.downloads.length, 0); assert.equal(external.fileInfo.length, 0);
});

test('soft deletion revokes public display/direct/variant reads without storage fallback', async t => {
    const { base, external, statements } = await startApp(t, { variant: { upload_path: '/main/image.live.mp4', mime_type: 'video/mp4' } });
    assert.equal((await fetch(`${base}/direct/image.avif`)).status, 200);
    assert.equal((await fetch(`${base}/images/1`, { method: 'DELETE' })).status, 200);
    const previous = external.fileInfo.length;
    for (const endpoint of ['img', 'direct']) for (const query of ['', '?variant=thumb', '?variant=live']) {
        const response = await fetch(`${base}/${endpoint}/image.avif${query}`);
        assert.equal(response.status, 404); assert.deepEqual(await response.json(), { error: '图片不存在' });
    }
    assert.equal(external.downloads.length, 0); assert.equal(external.fileInfo.length, previous);
    assert.ok(statements.filter(row => /SELECT .*|FROM image_images/.test(row.sql)).every(row => !/FROM image_images/.test(row.sql) || /status = 1/.test(row.sql)));
});

for (const [mime, expected, attachment] of [
    ['image/avif', 'image/avif', false], ['image/jpeg', 'image/jpeg', false],
    ['image/svg+xml', 'image/svg+xml', true], ['text/html', 'application/octet-stream', true],
    [null, 'application/octet-stream', true], ['image/png; charset=utf-8', 'application/octet-stream', true],
]) {
    test(`stored MIME ${mime} ignores malicious upstream headers and protects document contexts`, async t => {
        const { base } = await startApp(t, { image: { mime_type: mime } });
        const response = await fetch(`${base}/img/image.avif`);
        assert.equal(response.status, 200); assert.equal(response.headers.get('content-type'), expected);
        assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
        assert.equal(response.headers.get('cache-control'), 'no-store');
        assert.equal(response.headers.get('content-security-policy'), "default-src 'none'; style-src 'unsafe-inline'; sandbox");
        assert.equal(response.headers.get('content-disposition'), attachment ? 'attachment' : null);
        await response.text();
    });
}

test('corrupt variant MIME/path never falls back to unsafe display/upstream content', async t => {
    const { base } = await startApp(t, { variant: { upload_path: '/main/image.live.mp4', mime_type: 'text/html' } });
    const response = await fetch(`${base}/img/image.avif?variant=live`);
    assert.equal(response.status, 200); assert.equal(response.headers.get('content-type'), 'application/octet-stream');
    assert.equal(response.headers.get('content-disposition'), 'attachment'); await response.text();
});

for (const image of [{ upload_path: null }, { upload_path: '/main/../secret' }, { api_host: null, mount_key: 'deleted-mount' }]) {
    test(`unusable stored paths/providers are 404: ${JSON.stringify(image)}`, async t => {
        const { base, external } = await startApp(t, { image });
        for (const endpoint of ['img', 'direct']) assert.equal((await fetch(`${base}/${endpoint}/image.avif`)).status, 404);
        assert.equal(external.downloads.length, 0); assert.equal(external.fileInfo.length, 0);
    });
}

for (const rawUrl of ['file:///etc/passwd', 'http://169.254.169.254/latest', 'http://127.0.0.1:9999/private', 'https://user:secret@cdn.example/file']) {
    test(`untrusted AList raw URL is rejected by both serving endpoints: ${rawUrl}`, async t => {
        const { base, external } = await startApp(t, { rawUrl });
        for (const endpoint of ['img', 'direct']) {
            const response = await fetch(`${base}/${endpoint}/image.avif`);
            assert.equal(response.status, 500); assert.deepEqual(await response.json(), { error: '图片读取失败' });
        }
        assert.equal(external.downloads.length, 0);
    });
}

test('bounded stream headers and upstream failures return generic errors', async t => {
    const { base } = await startApp(t, { headers: { 'content-length': 64 * 1024 * 1024 + 1 } });
    const response = await fetch(`${base}/img/image.avif`);
    assert.equal(response.status, 500); assert.deepEqual(await response.json(), { error: '图片读取失败' });
});

test('upstream stream errors terminate cleanly without an unhandled exception', async t => {
    const { base } = await startApp(t, { stream: () => new Readable({ read() { this.destroy(new Error('secret signed-url')); } }) });
    await assert.rejects(async () => { const response = await fetch(`${base}/img/image.avif`); await response.text(); });
});

test('image description objects cannot become mysql assignment expressions', async t => {
    const { base, statements } = await startApp(t);
    for (const description of [{ role: 'admin' }, [], 'x'.repeat(501), 'bad\0text']) {
        const response = await fetch(`${base}/images/image.avif`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ description }) });
        assert.equal(response.status, 400);
    }
    assert.equal(statements.length, 0);
});
