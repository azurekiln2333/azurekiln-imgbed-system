const DEFAULT_COMPRESSION_POLICY = Object.freeze({
    enabled: true,
    display: Object.freeze({ format: 'avif', quality: 62, effort: 4, max_edge: 0 }),
    fallback_format: 'webp',
    thumb: Object.freeze({ format: 'webp', quality: 75, max_edge: 480 }),
    archive: Object.freeze({ mode: 'optional', default_on: false }),
    allow_user_override: true,
    strip_metadata: true,
    live: Object.freeze({ mode: 'strip' }),
    api_upload_policy: 'keep',
});

const CACHE_TTL_MS = 30 * 1000;
const warned = new Set();
let cache = { db: null, value: null, expiresAt: 0 };
let cacheVersion = 0;

function warnOnce(key, message) {
    if (warned.has(key)) return;
    warned.add(key);
    console.warn(`[Settings] ${message}`);
}

function isObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Only keys from the default policy may cross the settings boundary. This also
// keeps nested partial updates from replacing a whole section or its defaults.
function mergePolicy(input, base = DEFAULT_COMPRESSION_POLICY, shape = DEFAULT_COMPRESSION_POLICY) {
    const value = {};
    for (const key of Object.keys(shape)) {
        const previous = base[key] === undefined ? shape[key] : base[key];
        const supplied = Object.prototype.hasOwnProperty.call(input, key);
        if (isObject(shape[key])) {
            value[key] = supplied && !isObject(input[key])
                ? input[key]
                : mergePolicy(supplied ? input[key] : {}, previous, shape[key]);
        } else {
            value[key] = supplied ? input[key] : previous;
        }
    }
    return value;
}

function validateCompressionPolicy(input, base = DEFAULT_COMPRESSION_POLICY) {
    if (!isObject(input)) {
        return { ok: false, error: '压缩策略必须是 JSON 对象' };
    }

    const value = mergePolicy(input, base);
    for (const section of ['display', 'thumb', 'archive', 'live']) {
        if (!isObject(value[section])) {
            return { ok: false, error: `${section} 配置必须是对象` };
        }
    }

    for (const [label, item] of [
        ['enabled', value.enabled],
        ['allow_user_override', value.allow_user_override],
        ['strip_metadata', value.strip_metadata],
        ['archive.default_on', value.archive.default_on],
    ]) {
        if (typeof item !== 'boolean') {
            return { ok: false, error: `${label} 必须是布尔值` };
        }
    }

    for (const [label, item, allowed] of [
        ['display.format', value.display.format, ['avif', 'webp']],
        ['fallback_format', value.fallback_format, ['webp']],
        ['thumb.format', value.thumb.format, ['webp']],
        ['archive.mode', value.archive.mode, ['off', 'optional', 'always']],
        ['live.mode', value.live.mode, ['strip', 'keep']],
        ['api_upload_policy', value.api_upload_policy, ['keep', 'server_transcode']],
    ]) {
        if (!allowed.includes(item)) {
            return { ok: false, error: `${label} 只能是 ${allowed.join('、')}` };
        }
    }

    for (const [label, item, min, max] of [
        ['display.quality', value.display.quality, 1, 100],
        ['display.effort', value.display.effort, 0, 9],
        ['thumb.quality', value.thumb.quality, 1, 100],
        ['thumb.max_edge', value.thumb.max_edge, 64, 1024],
    ]) {
        if (!Number.isInteger(item) || item < min || item > max) {
            return { ok: false, error: `${label} 必须是 ${min}–${max} 之间的整数` };
        }
    }

    const maxEdge = value.display.max_edge;
    if (!Number.isInteger(maxEdge) || (maxEdge !== 0 && (maxEdge < 320 || maxEdge > 16384))) {
        return { ok: false, error: 'display.max_edge 必须是 0 或 320–16384 之间的整数' };
    }

    return { ok: true, value };
}

async function getCompressionPolicy(db) {
    if (cache.db === db && cache.value && cache.expiresAt > Date.now()) {
        return mergePolicy({}, cache.value);
    }

    const version = cacheVersion;
    let value = mergePolicy({});
    try {
        const [rows] = await db.query(
            'SELECT setting_value FROM image_settings WHERE setting_key = ? LIMIT 1',
            ['compression']
        );
        if (rows.length) {
            try {
                const stored = typeof rows[0].setting_value === 'string'
                    ? JSON.parse(rows[0].setting_value)
                    : rows[0].setting_value;
                const result = validateCompressionPolicy(stored);
                if (result.ok) {
                    value = result.value;
                } else {
                    warnOnce('invalid-policy', `压缩策略无效，使用默认值: ${result.error}`);
                }
            } catch (err) {
                warnOnce('invalid-json', `压缩策略 JSON 无效，使用默认值: ${err.message}`);
            }
        }
    } catch (err) {
        if (err.code !== 'ER_NO_SUCH_TABLE' && err.code !== 'ER_BAD_FIELD_ERROR') throw err;
        warnOnce('missing-schema', '压缩策略表尚未升级，使用默认值；请执行 migrate-compression.sql');
    }

    // A read that started before a save must not repopulate the invalidated cache.
    if (version === cacheVersion) {
        cache = { db, value, expiresAt: Date.now() + CACHE_TTL_MS };
    }
    return mergePolicy({}, value);
}

async function saveCompressionPolicy(db, value, userId) {
    const current = await getCompressionPolicy(db);
    const result = validateCompressionPolicy(value, current);
    if (!result.ok) throw new Error(result.error);

    await db.query(
        `INSERT INTO image_settings (setting_key, setting_value, updated_by)
         VALUES (?, ?, ?)
         ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value), updated_by = VALUES(updated_by)`,
        ['compression', JSON.stringify(result.value), userId || null]
    );
    cacheVersion += 1;
    cache = { db: null, value: null, expiresAt: 0 };
    return result.value;
}

module.exports = {
    DEFAULT_COMPRESSION_POLICY,
    getCompressionPolicy,
    validateCompressionPolicy,
    saveCompressionPolicy,
};
