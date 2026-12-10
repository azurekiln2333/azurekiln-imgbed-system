const axios = require('axios');
const crypto = require('node:crypto');

const tokenCache = new Map();
const HTTP_OPTIONS = Object.freeze({ timeout: 15000, maxRedirects: 0, maxContentLength: 2 * 1024 * 1024, validateStatus: () => true });
const MAX_TOKEN_CACHE = 256;

function assertHttpUrl(value) {
    const raw = typeof value === 'string' ? value.trim() : '';
    let parsed;
    try { parsed = new URL(raw); } catch { throw new Error('AList 地址无效'); }
    if (!/^https?:\/\//i.test(raw) || /[\s\\?#\u0000-\u001f\u007f]/.test(raw)
        || !['http:', 'https:'].includes(parsed.protocol) || !parsed.hostname || parsed.username || parsed.password) {
        throw new Error('AList 地址必须是无凭据的 HTTP(S) 地址');
    }
    return parsed.origin + parsed.pathname.replace(/\/+$/, '');
}

function succeeded(response) {
    return (!response.status || (response.status >= 200 && response.status < 300)) && response.data?.code === 200;
}

async function login(apiUrl, username, password) {
    const safeApiUrl = assertHttpUrl(apiUrl);
    // Password rotation and different credentials at the same endpoint must
    // never reuse another provider's cached session. Store only the digest.
    const cacheKey = crypto.createHash('sha256').update(JSON.stringify([safeApiUrl, username, password])).digest('hex');
    const now = Date.now();
    for (const [key, value] of tokenCache) if (value.expiresAt <= now) tokenCache.delete(key);
    const cached = tokenCache.get(cacheKey);
    if (cached && cached.expiresAt > now + 5 * 60 * 1000) return cached.token;
    try {
        const response = await axios.post(`${safeApiUrl}/api/auth/login`, { username, password }, { ...HTTP_OPTIONS, signal: AbortSignal.timeout(15000) });
        const token = response.data?.data?.token;
        if (succeeded(response) && typeof token === 'string' && token.length > 0 && token.length <= 8192 && !/[\r\n]/.test(token)) {
            if (tokenCache.size >= MAX_TOKEN_CACHE) tokenCache.delete(tokenCache.keys().next().value);
            tokenCache.set(cacheKey, { token, expiresAt: now + 2 * 60 * 60 * 1000 });
            return token;
        }
        console.warn('[AList] 登录失败');
    } catch {
        // Axios errors may embed credentials, signed URLs or upstream bodies.
        console.warn('[AList] 登录请求失败');
    }
    return null;
}

async function getToken(provider = {}, defaultConfig = {}) {
    const apiUrl = assertHttpUrl(provider.api_host || defaultConfig.url);
    if (provider.api_token) return provider.api_token;
    const usesDefault = !provider.api_host || (defaultConfig.url && apiUrl === assertHttpUrl(defaultConfig.url));
    if (usesDefault && !provider.alist_username && !provider.alist_password && defaultConfig.token) return defaultConfig.token;
    const username = provider.alist_username || (usesDefault ? defaultConfig.username : '');
    const password = provider.alist_password || (usesDefault ? defaultConfig.password : '');
    if (!username || !password) return null;
    return login(apiUrl, username, password);
}

async function uploadFile(apiUrl, token, remotePath, fileStream) {
    const safeApiUrl = assertHttpUrl(apiUrl);
    const response = await axios.put(`${safeApiUrl}/api/fs/put`, fileStream, {
        ...HTTP_OPTIONS, timeout: 60000, signal: AbortSignal.timeout(60000), maxBodyLength: 160 * 1024 * 1024,
        headers: { Authorization: token, 'File-Path': encodeURIComponent(remotePath), 'Content-Type': 'application/octet-stream' },
    });
    if (!succeeded(response)) throw new Error('AList 上传失败');
    return response.data;
}

async function getFileInfo(apiUrl, token, remotePath, refresh = true) {
    const safeApiUrl = assertHttpUrl(apiUrl);
    try {
        const response = await axios.post(`${safeApiUrl}/api/fs/get`, { path: remotePath, refresh }, {
            ...HTTP_OPTIONS, signal: AbortSignal.timeout(15000), headers: { Authorization: token, 'Content-Type': 'application/json' },
        });
        if (!succeeded(response)) return null;
        return response.data.data;
    } catch {
        console.warn('[AList] 获取文件信息失败');
        return null;
    }
}

async function getFileList(apiUrl, token, dirPath, refresh = true) {
    const safeApiUrl = assertHttpUrl(apiUrl);
    try {
        const response = await axios.post(`${safeApiUrl}/api/fs/list`, {
            path: dirPath, page: 1, per_page: 100, password: '', refresh,
        }, { ...HTTP_OPTIONS, signal: AbortSignal.timeout(15000), headers: { Authorization: token, 'Content-Type': 'application/json' } });
        if (!succeeded(response)) return null;
        return response.data.data;
    } catch {
        console.warn('[AList] 获取文件列表失败');
        return null;
    }
}

async function uploadAndGetUrl(provider, defaultConfig, remotePath, fileStream) {
    const token = await getToken(provider, defaultConfig);
    if (!token) throw new Error('未配置有效的认证方式');
    const apiUrl = assertHttpUrl(provider.api_host || defaultConfig.url);
    await uploadFile(apiUrl, token, remotePath, fileStream);
    return `${apiUrl}/d/${String(remotePath).replace(/^\/+/, '').split('/').map(encodeURIComponent).join('/')}`;
}

async function uploadToBackup(backupProvider, defaultConfig, backupPath, fileBuffer) {
    if (!backupProvider) return { success: false, message: '无备份存储配置' };
    try {
        const token = await getToken(backupProvider, defaultConfig);
        if (!token) return { success: false, message: '备份存储认证失败' };
        const apiUrl = assertHttpUrl(backupProvider.api_host || defaultConfig.url);
        await uploadFile(apiUrl, token, backupPath, fileBuffer);
        return { success: true, provider: backupProvider.provider_key };
    } catch {
        console.warn('[AList] 备份上传失败');
        return { success: false, message: '备份上传失败' };
    }
}

module.exports = { login, getToken, uploadFile, getFileInfo, getFileList, uploadAndGetUrl, uploadToBackup, assertHttpUrl };
