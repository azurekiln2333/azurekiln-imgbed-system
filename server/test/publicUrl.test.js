const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { resolveBaseUrl, buildImageLinks, normalizeBaseUrl } = require('../utils/publicUrl');

function request(headers = {}, { protocol = 'http', trusted = false } = {}) {
    return {
        protocol, get: key => headers[key.toLowerCase()],
        app: { get: key => key === 'trust proxy fn' ? () => trusted : undefined },
        socket: { remoteAddress: '127.0.0.1' },
    };
}

test('configured public base wins over request headers and loses trailing slashes', () => {
    const req = request({ host: 'internal:4000', 'x-forwarded-host': 'wrong.test' }, { trusted: true });
    assert.equal(resolveBaseUrl(req, { publicBaseUrl: 'https://img.example.com///' }), 'https://img.example.com');
    assert.equal(resolveBaseUrl(null, { publicBaseUrl: 'https://cdn.example.com/images/' }), 'https://cdn.example.com/images');
});

test('fallback allows loopback development hosts or exact configured authorities only', () => {
    assert.equal(resolveBaseUrl(request({ host: 'localhost:8080' })), 'http://localhost:8080');
    assert.equal(resolveBaseUrl(request({ host: '[::1]:4000' })), 'http://[::1]:4000');
    assert.equal(resolveBaseUrl(request({ host: '127.0.0.1:4321' })), 'http://127.0.0.1:4321');
    assert.equal(resolveBaseUrl(request({ host: 'img.example.com' }, { protocol: 'https' }), { publicHosts: 'img.example.com, cdn.example.com:8080' }), 'https://img.example.com');
    for (const host of ['evil.example', 'localhost.evil.example', '127.evil.example', 'img.example.com:8080']) {
        assert.throws(() => resolveBaseUrl(request({ host }), { publicHosts: 'img.example.com' }), /信任公开访问地址/);
    }
});

test('proxy trust permits parsing but never bypasses the public authority allowlist', () => {
    const headers = { host: 'internal:4000', 'x-forwarded-host': 'img.example.com:8443, proxy.internal' };
    const config = { publicHosts: 'img.example.com:8443' };
    assert.equal(resolveBaseUrl(request(headers, { protocol: 'https', trusted: true }), config), 'https://img.example.com:8443');
    assert.throws(() => resolveBaseUrl(request(headers, { trusted: false }), config), /信任公开访问地址/);
    assert.throws(() => resolveBaseUrl(request(headers, { trusted: true }), {}), /信任公开访问地址/);
    for (const host of ['', 'bad.test/path', 'user@bad.test', 'bad.test?x=1', 'bad.test" onload="x', 'bad.test\\evil', 'bad.test,good.test', 'bad.test:99999']) {
        assert.throws(() => resolveBaseUrl(request({ host })), /公开访问地址/);
    }
});

test('PUBLIC_BASE_URL rejects unsafe schemes, credentials, delimiters and control characters', () => {
    for (const publicBaseUrl of [
        'javascript:alert(1)', 'ftp://img.example', 'https://user:pass@img.example',
        'https://img.example/?redirect=http://evil', 'https://img.example/#fragment',
        'https://img.example/?', 'https://img.example/#', 'https://img.example/\\evil',
        'https://img.exa\nmple/', 'https:img.example',
    ]) {
        assert.throws(() => resolveBaseUrl(null, { publicBaseUrl }), /公开访问地址/);
    }
    assert.equal(normalizeBaseUrl('https://img.example/a(b)'), 'https://img.example/a%28b%29');
});

test('image links encode the key and always provide a fallback thumbnail', () => {
    const links = buildImageLinks('https://img.example.com/', '相片 #1/2?.jpg');
    const url = `https://img.example.com/img/${encodeURIComponent('相片 #1/2?.jpg')}`;
    assert.equal(links.url, url);
    assert.equal(links.thumb, `${url}?variant=thumb`);
    assert.equal(links.archive, null);
    assert.equal(links.live, null);
    assert.equal(links.markdown, `![相片 #1/2?.jpg](${url})`);
    assert.equal(links.html, `<img src="${url}" alt="相片 #1/2?.jpg">`);
    assert.equal(links.bbcode, `[img]${url}[/img]`);
    assert.equal(buildImageLinks('https://img.example.com', 'a)\'!*.jpg').url, 'https://img.example.com/img/a%29%27%21%2A.jpg');
});

test('only present archive/live variants produce links and ordinary names stay unchanged', () => {
    const links = buildImageLinks('https://img.example.com', 'abc.avif', ['thumb', 'archive', 'live', 'other'], 'IMG_1.jpg');
    const url = 'https://img.example.com/img/abc.avif';
    assert.deepEqual(links, {
        url, thumb: `${url}?variant=thumb`, archive: `${url}?variant=archive`, live: `${url}?variant=live`,
        markdown: `![IMG_1.jpg](${url})`, html: `<img src="${url}" alt="IMG_1.jpg">`, bbcode: `[img]${url}[/img]`,
    });
    assert.equal(buildImageLinks('https://img.example.com', 'abc.jpg', ['archive']).live, null);
    assert.equal(buildImageLinks('https://img.example.com', 'abc.jpg', ['live']).archive, null);
});

test('filenames cannot break out of Markdown labels or HTML attributes', () => {
    const name = 'a] [b\\ "<tag>&\'\n';
    const links = buildImageLinks('https://img.example.com', 'abc.jpg', [], name);
    assert.ok(links.markdown.startsWith('![a\\] \\[b\\\\ &quot;&lt;tag&gt;&amp;&#39; ]('));
    assert.equal(links.html, '<img src="https://img.example.com/img/abc.jpg" alt="a] [b\\ &quot;&lt;tag&gt;&amp;&#39;\n">');
    assert.equal(links.html.includes('<tag>'), false);
    assert.equal(links.markdown.includes('\n'), false);
    assert.throws(() => buildImageLinks('', 'abc.jpg'), /公开访问地址/);
});

test('Express loopback trust uses only allowlisted forwarded protocol/host together', async t => {
    const app = express();
    app.set('trust proxy', 'loopback');
    app.get('/probe', (req, res) => {
        try {
            const base = resolveBaseUrl(req, { publicHosts: 'photos.example.com:8443' });
            res.json({ base, links: buildImageLinks(base, 'key.jpg') });
        } catch { res.status(400).json({ error: 'invalid authority' }); }
    });
    const server = await new Promise(resolve => {
        const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
    });
    t.after(() => new Promise(resolve => server.close(resolve)));
    const endpoint = `http://127.0.0.1:${server.address().port}/probe`;
    const response = await fetch(endpoint, { headers: {
        'X-Forwarded-Host': 'photos.example.com:8443', 'X-Forwarded-Proto': 'https',
    } });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.base, 'https://photos.example.com:8443');
    assert.equal(body.links.url, 'https://photos.example.com:8443/img/key.jpg');
    assert.equal((await fetch(endpoint, { headers: { 'X-Forwarded-Host': 'evil.example' } })).status, 400);
});
