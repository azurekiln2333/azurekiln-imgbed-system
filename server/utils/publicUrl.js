function trimBaseUrl(value) {
    return String(value || '').replace(/\/+$/, '');
}

function resolveBaseUrl(req, CONFIG = {}) {
    const configured = trimBaseUrl(CONFIG.publicBaseUrl);
    if (configured) return configured;

    const protocol = req.protocol === 'https' ? 'https' : 'http';
    let host = req.get('host');
    // Express applies trust proxy to req.protocol/req.hostname, but req.get
    // ('host') is always the raw header. Read forwarded authority only from a
    // trusted immediate peer, retaining a public non-default port if supplied.
    const trust = req.app?.get('trust proxy fn');
    if (typeof trust === 'function' && req.socket?.remoteAddress && trust(req.socket.remoteAddress, 0)) {
        const forwarded = req.get('x-forwarded-host');
        if (forwarded) host = forwarded.split(',')[0].trim();
    }
    if (!host || /[\s\\/?#@<>"']/.test(host)) throw new Error('无法确定有效的公开访问地址');
    const parsed = new URL(`${protocol}://${host}`);
    return parsed.origin;
}

function escapeHtml(value) {
    return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function buildImageLinks(baseUrl, imageKey, variantNames = [], name = imageKey) {
    const root = trimBaseUrl(baseUrl);
    if (!root) throw new Error('公开访问地址不能为空');
    const url = `${root}/img/${encodeURIComponent(String(imageKey))}`;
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

module.exports = { resolveBaseUrl, buildImageLinks };
