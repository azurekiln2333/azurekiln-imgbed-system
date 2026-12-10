const dns = require('node:dns');
const net = require('node:net');
const http = require('node:http');
const https = require('node:https');
const { httpUrl, safeStoragePath } = require('./security');

const MAX_OBJECT_BYTES = 64 * 1024 * 1024;

function publicAddress(address) {
    if (net.isIP(address) === 4) {
        if (address === '168.63.129.16') return false; // Azure platform/metadata virtual IP
        const [a, b] = address.split('.').map(Number);
        return a !== 0 && a !== 10 && a !== 127 && a < 224
            && !(a === 169 && b === 254) && !(a === 172 && b >= 16 && b <= 31)
            && !(a === 192 && (b === 168 || b === 0)) && !(a === 100 && b >= 64 && b <= 127)
            && !(a === 198 && (b === 18 || b === 19));
    }
    // Only globally routed IPv6 unicast. In particular, mapped IPv4, ULA,
    // link-local, multicast and loopback must not bypass the IPv4 checks.
    return net.isIP(address) === 6 && /^[23][0-9a-f]{3}:/i.test(address)
        && !/^2002:/i.test(address) && !/^2001:(?:0{1,4}:|:)/i.test(address);
}

function checkedUrl(value, providerUrl) {
    const url = httpUrl(value);
    const provider = httpUrl(providerUrl);
    if (url.hostname === provider.hostname && url.origin !== provider.origin) throw new Error('unsafe storage origin');
    if (url.origin !== provider.origin) {
        const host = url.hostname.replace(/^\[|\]$/g, '');
        if (host.toLowerCase() === 'localhost' || (net.isIP(host) && !publicAddress(host))) {
            throw new Error('unsafe storage URL');
        }
    }
    return url;
}

function downloadUrl(apiUrl, path) {
    const provider = httpUrl(apiUrl);
    if (!safeStoragePath(path)) throw new Error('invalid storage path');
    provider.search = '';
    provider.pathname = `${provider.pathname.replace(/\/+$/, '')}/d${path.split('/').map(encodeURIComponent).join('/')}`;
    return provider.href;
}

function downloadOptions(value, providerUrl, responseType, token = null) {
    const target = checkedUrl(value, providerUrl);
    const provider = httpUrl(providerUrl);
    // Resolve at connect time, not as a separate preflight (DNS rebinding).
    // The operator-configured provider may legitimately live on the LAN.
    const lookup = (hostname, options, callback) => dns.lookup(hostname, { ...(typeof options === 'object' ? options : { family: options }), all: true }, (err, addresses) => {
        if (err) return callback(err);
        const isProvider = hostname === provider.hostname.replace(/^\[|\]$/g, '');
        if (!addresses.length || (!isProvider && addresses.some(item => !publicAddress(item.address)))) return callback(new Error('unsafe storage address'));
        if (options?.all) return callback(null, addresses);
        callback(null, addresses[0].address, addresses[0].family);
    });
    return {
        responseType, timeout: 15000, signal: AbortSignal.timeout(30000), maxContentLength: MAX_OBJECT_BYTES,
        maxRedirects: 3, proxy: false,
        httpAgent: new http.Agent({ lookup }), httpsAgent: new https.Agent({ lookup }),
        ...(token && target.origin === provider.origin ? { headers: { Authorization: token } } : {}),
        beforeRedirect(options) {
            if (options.auth) throw new Error('unsafe storage credentials');
            const host = options.hostname.includes(':') && !options.hostname.startsWith('[') ? `[${options.hostname}]` : options.hostname;
            const next = checkedUrl(`${options.protocol}//${host}${options.port ? `:${options.port}` : ''}${options.path}`, providerUrl);
            // Never forward storage credentials to a signed/CDN URL, or allow
            // a TLS downgrade to expose them.
            if (next.origin !== provider.origin || next.protocol !== target.protocol) {
                for (const key of Object.keys(options.headers || {})) if (/^(authorization|cookie|proxy-authorization)$/i.test(key)) delete options.headers[key];
            }
        },
    };
}

module.exports = { MAX_OBJECT_BYTES, publicAddress, checkedUrl, downloadUrl, downloadOptions };
