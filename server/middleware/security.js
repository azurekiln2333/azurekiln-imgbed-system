const crypto = require('node:crypto');

function isObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validUsername(value) {
    return typeof value === 'string' && /^[\p{L}\p{N}._-]{3,20}$/u.test(value);
}

function validPassword(value, creating = true) {
    return typeof value === 'string' && !value.includes('\0')
        && value.length >= (creating ? 12 : 1) && Buffer.byteLength(value, 'utf8') <= 72;
}

function newUserId() {
    return `uid_${crypto.randomBytes(12).toString('hex')}`;
}

function validId(value) {
    return typeof value === 'string' && /^[A-Za-z0-9_-]{1,32}$/.test(value);
}

function validNumericId(value) {
    return typeof value === 'string' && /^[1-9]\d{0,9}$/.test(value) && Number(value) <= 4294967295;
}

function safeLog(label, err) {
    // Error messages from SQL/HTTP clients may contain passwords, tokens or
    // signed URLs. Keep the operation and a bounded code, never the raw object.
    const code = typeof err?.code === 'string' && /^[A-Z0-9_]{1,64}$/.test(err.code) ? err.code : 'INTERNAL_ERROR';
    console.error(`${label}: ${code}`);
}

async function withUserLock(db, work) {
    // Use one dedicated connection: GET_LOCK belongs to a MySQL session, not
    // the pool. Shared by bootstrap and user mutations across API processes.
    const connection = await db.getConnection();
    let locked = false;
    try {
        const [[row]] = await connection.query("SELECT GET_LOCK('imgbed_users_admin_guard', 5) AS acquired");
        if (Number(row.acquired) !== 1) throw new Error('user lock unavailable');
        locked = true;
        return await work(connection);
    } finally {
        if (locked) {
            try { await connection.query("SELECT RELEASE_LOCK('imgbed_users_admin_guard')"); } catch (err) { safeLog('[Users] 释放保护锁失败', err); }
        }
        connection.release();
    }
}

function httpUrl(value) {
    if (typeof value !== 'string' || value.length > 2048 || /[\u0000-\u0020\u007f\\]/.test(value)) throw new Error('invalid upstream URL');
    const parsed = new URL(value);
    if (!['http:', 'https:'].includes(parsed.protocol) || !parsed.hostname || parsed.username || parsed.password || parsed.hash) {
        throw new Error('invalid upstream URL');
    }
    return parsed;
}

function safeStoragePath(value) {
    if (typeof value !== 'string' || !value.startsWith('/') || value.length > 512 || /[\u0000-\u001f\u007f\\?#]/.test(value)) return false;
    // Reject encoded traversal/separators as well, rather than relying on how
    // many times each proxy/AList backend happens to URL-decode a path.
    if (/%(?:2e|2f|5c|00|25)/i.test(value)) return false;
    return !value.split('/').some(part => part === '.' || part === '..');
}

module.exports = { isObject, validUsername, validPassword, newUserId, validId, validNumericId, safeLog, withUserLock, httpUrl, safeStoragePath };
