const test = require('node:test');
const assert = require('node:assert/strict');
const dns = require('node:dns');
const { MAX_OBJECT_BYTES, publicAddress, checkedUrl, downloadUrl, downloadOptions } = require('../middleware/upstream');
const { safeStoragePath, httpUrl } = require('../middleware/security');

const PROVIDER = 'http://127.0.0.1:5244';

test('storage path and URL validators reject traversal, separators, controls and credential URLs', () => {
    for (const path of [undefined, '', 'relative', '/a/../private', '/./a', '/a\\private', '/a?b', '/a#b', '/a\0b', '/%2e%2e/private', '/%252fprivate', '/%2fprivate']) {
        assert.equal(safeStoragePath(path), false, String(path));
        assert.throws(() => downloadUrl(PROVIDER, path));
    }
    for (const url of ['file:///etc/passwd', 'ftp://host/file', 'http://user:password@host/file', 'https://host/#fragment', 'https://host/\nsecret', '//host/file']) assert.throws(() => httpUrl(url));
    assert.equal(downloadUrl(PROVIDER, '/folder name/image.svg'), `${PROVIDER}/d/folder%20name/image.svg`);
    assert.equal(downloadUrl('https://provider.example/', '/image.avif'), 'https://provider.example/d/image.avif');
});

test('untrusted signed URLs cannot target metadata/private networks or alternate provider ports', () => {
    for (const url of [
        'http://169.254.169.254/latest/meta-data', 'http://168.63.129.16/metadata', 'http://10.1.2.3/file', 'http://192.168.1.2/file',
        'http://172.16.0.1/file', 'http://100.64.0.1/file', 'http://2130706433/file',
        'http://127.0.0.1:8080/private', 'http://localhost/file', 'http://[::1]/file',
        'http://[::ffff:127.0.0.1]/file', 'http://[fe80::1]/file', 'http://[fc00::1]/file',
        'file:///etc/passwd', 'https://user:secret@cdn.example/file', 'https://cdn.example/file#fragment',
    ]) assert.throws(() => checkedUrl(url, PROVIDER), url);
    assert.equal(checkedUrl(`${PROVIDER}/d/image.avif`, PROVIDER).origin, PROVIDER);
    assert.equal(checkedUrl('https://cdn.example/image?sign=secret', PROVIDER).hostname, 'cdn.example');
    assert.equal(checkedUrl('https://8.8.8.8/image', PROVIDER).hostname, '8.8.8.8');
    for (const address of ['127.0.0.1', '0.0.0.0', '224.1.1.1', '198.18.0.1', '::1', '::ffff:8.8.8.8', '2002:a00:1::']) assert.equal(publicAddress(address), false);
    assert.equal(publicAddress('2606:4700:4700::1111'), true);
});

test('redirects are bounded and validated, never forwarding provider authorization to another origin', () => {
    const options = downloadOptions(`${PROVIDER}/d/file`, PROVIDER, 'stream', 'provider-secret');
    assert.equal(options.maxContentLength, MAX_OBJECT_BYTES); assert.equal(options.maxRedirects, 3);
    assert.equal(options.timeout, 15000); assert.equal(options.proxy, false);
    assert.equal(options.headers.Authorization, 'provider-secret');
    const next = { protocol: 'https:', hostname: 'cdn.example', path: '/file?sign=x', headers: { Authorization: 'provider-secret', Cookie: 'session=secret', 'Proxy-Authorization': 'proxy', Accept: '*/*' } };
    options.beforeRedirect(next);
    assert.deepEqual(next.headers, { Accept: '*/*' });
    for (const redirect of [
        { protocol: 'file:', hostname: 'cdn.example', path: '/etc/passwd' },
        { protocol: 'http:', hostname: '169.254.169.254', path: '/metadata' },
        { protocol: 'http:', hostname: '127.0.0.1', port: '8080', path: '/private' },
        { protocol: 'https:', hostname: 'cdn.example', auth: 'user:secret', path: '/file' },
    ]) assert.throws(() => options.beforeRedirect(redirect));
    assert.equal(downloadOptions('https://cdn.example/file', PROVIDER, 'arraybuffer', 'secret').headers, undefined);
});

test('DNS validation is performed during connection, rejects mixed/private answers and permits the configured LAN provider', async t => {
    t.mock.method(dns, 'lookup', (host, options, callback) => {
        assert.equal(options.all, true);
        callback(null, host === 'cdn.example' ? [{ address: '8.8.8.8', family: 4 }, { address: '10.0.0.1', family: 4 }]
            : host === 'safe.example' ? [{ address: '8.8.8.8', family: 4 }] : [{ address: '127.0.0.1', family: 4 }]);
    });
    const options = downloadOptions('https://cdn.example/file', 'http://provider.local:5244', 'stream');
    const lookup = (host, all = false) => new Promise((resolve, reject) => options.httpAgent.options.lookup(host, { all }, (err, address, family) => err ? reject(err) : resolve({ address, family })));
    await assert.rejects(lookup('cdn.example'), /unsafe storage address/);
    await assert.rejects(lookup('rebinding.example'), /unsafe storage address/);
    assert.deepEqual(await lookup('safe.example'), { address: '8.8.8.8', family: 4 });
    assert.deepEqual(await lookup('provider.local', true), { address: [{ address: '127.0.0.1', family: 4 }], family: undefined });
});
