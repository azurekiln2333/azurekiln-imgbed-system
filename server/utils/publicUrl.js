const net = require('node:net');

function normalizeBaseUrl(value) {
    const raw = String(value || '').trim();
    if (!raw) throw new Error('公开访问地址不能为空');
    let parsed;
    try { parsed = new URL(raw); } catch { throw new Error('公开访问地址必须是有效的 HTTP(S) 地址'); }
    if (!/^https?:\/\//i.test(raw) || /[\s\\?#\u0000-\u001f\u007f]/.test(raw)
        || !['http:', 'https:'].includes(parsed.protocol) || !parsed.hostname || parsed.username || parsed.password) {
        throw new Error('公开访问地址必须是有效的 HTTP(S) 地址');
    }
    const pathname = parsed.pathname.replace(/\/{2,}/g, '/').replace(/\/+$/, '')
        .replace(/[()[\]']/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
    return parsed.origin + pathname;
}

function normalizeAuthority(value) {
    if (typeof value !== 'string' || !/^(?:\[[a-f0-9:.]+\]|[a-z0-9.-]+)(?::\d{1,5})?$/i.test(value)) {
        throw new Error('无法确定有效的公开访问地址');
    }
    let parsed;
    try { parsed = new URL(`http://${value}`); } catch { throw new Error('无法确定有效的公开访问地址'); }
    return parsed.host.toLowerCase();
}

function resolveBaseUrl(req, CONFIG = {}) {
    if (String(CONFIG.publicBaseUrl || '').trim()) return normalizeBaseUrl(CONFIG.publicBaseUrl);
    if (!req || typeof req.get !== 'function') throw new Error('无法确定有效的公开访问地址');
    const remoteAddress = req.socket?.remoteAddress || '';
    const trust = req.app?.get('trust proxy fn');
    const trusted = typeof trust === 'function' && trust(remoteAddress, 0);
    const forwarded = req.get('x-forwarded-host');
    if (forwarded && !trusted) throw new Error('无法信任公开访问地址');
    const host = normalizeAuthority(forwarded ? forwarded.split(',')[0].trim() : req.get('host'));
    const allowed = String(CONFIG.publicHosts || '').split(',').map(value => value.trim()).filter(Boolean).map(normalizeAuthority);
    const hostname = new URL(`http://${host}`).hostname.replace(/^\[|\]$/g, '');
    const local = hostname === 'localhost' || hostname === '::1'
        || (net.isIP(hostname) === 4 && hostname.startsWith('127.'));
    // Even a trusted loopback proxy forwards a client-controlled Host. Trust
    // grants header parsing, never authority selection; use a fixed base or an
    // exact allowlist. Loopback names remain convenient for local development.
    if (!allowed.includes(host) && !(allowed.length === 0 && local)) throw new Error('无法信任公开访问地址，请配置 PUBLIC_BASE_URL 或 PUBLIC_HOSTS');
    if (!['http', 'https'].includes(req.protocol)) throw new Error('无法确定有效的公开访问地址');
    return normalizeBaseUrl(`${req.protocol}://${host}`);
}

function escapeHtml(value) {
    return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function buildImageLinks(baseUrl, imageKey, variantNames = [], name = imageKey) {
    const root = normalizeBaseUrl(baseUrl);
    if (!root) throw new Error('公开访问地址不能为空');
    const encodedKey = encodeURIComponent(String(imageKey)).replace(/[!'()*]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
    const url = `${root}/img/${encodedKey}`;
    const variants = new Set(Array.isArray(variantNames) ? variantNames : []);
    const variantUrl = variant => variants.has(variant) ? `${url}?variant=${variant}` : null;
    const label = String(name ?? imageKey);
    const markdownName = escapeHtml(label.replace(/\\/g, '\\\\').replace(/([\[\]])/g, '\\$1'))
        .replace(/[\r\n]/g, ' ');

    return {
        url,
        // The image route falls back to display when a thumb row is absent.
        thumb: `${url}?variant=thumb`,
        archive: variantUrl('archive'),
        live: variantUrl('live'),
        markdown: `![${markdownName}](${url})`,
        html: `<img src="${escapeHtml(url)}" alt="${escapeHtml(label)}">`,
        bbcode: `[img]${url}[/img]`,
    };
}

module.exports = { resolveBaseUrl, buildImageLinks, normalizeBaseUrl };
