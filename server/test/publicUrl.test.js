const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { resolveBaseUrl, buildImageLinks } = require('../utils/publicUrl');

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

test('fallback uses the request protocol and host, preserving non-default port', () => {
    assert.equal(resolveBaseUrl(request({ host: 'localhost:8080' })), 'http://localhost:8080');
    assert.equal(resolveBaseUrl(request({ host: 'img.example.com' }, { protocol: 'https' }), {}), 'https://img.example.com');
    assert.equal(resolveBaseUrl(request({ host: '[::1]:4000' })), 'http://[::1]:4000');
});

test('forwarded host is accepted only from the trusted immediate peer', () => {
    const headers = { host: 'internal:4000', 'x-forwarded-host': 'img.example.com:8443, proxy.internal' };
    assert.equal(resolveBaseUrl(request(headers, { protocol: 'https', trusted: true })), 'https://img.example.com:8443');
    assert.equal(resolveBaseUrl(request(headers, { trusted: false })), 'http://internal:4000');
    for (const host of ['', 'bad.test/path', 'user@bad.test', 'bad.test?x=1', 'bad.test" onload="x', 'bad.test\\evil']) {
        assert.throws(() => resolveBaseUrl(request({ host })), /公开访问地址/);
    }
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

test('Express loopback trust applies forwarded protocol and host together', async t => {
    const app = express();
    app.set('trust proxy', 'loopback');
    app.get('/probe', (req, res) => res.json({ base: resolveBaseUrl(req, {}), links: buildImageLinks(resolveBaseUrl(req, {}), 'key.jpg') }));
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
});
