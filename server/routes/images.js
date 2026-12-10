const { Router } = require('express');
const axios = require('axios');
const alist = require('../utils/alist');
const { buildImageLinks, resolveBaseUrl } = require('../utils/publicUrl');
const { Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { requireScope, isAdminSession } = require('../middleware/scope');
const { isObject, validId, validNumericId, safeLog, safeStoragePath, httpUrl } = require('../middleware/security');
const { createRateLimiter } = require('../middleware/rateLimit');
const { MAX_OBJECT_BYTES, checkedUrl, downloadUrl, downloadOptions } = require('../middleware/upstream');

const VARIANTS = ['thumb', 'archive', 'live'];
const warnedSchema = new Set();

function isMissingSchema(err) {
    return err.code === 'ER_NO_SUCH_TABLE' || err.code === 'ER_BAD_FIELD_ERROR';
}

function warnMissingSchema(feature) {
    if (warnedSchema.has(feature)) return;
    warnedSchema.add(feature);
    console.warn(`[Images] ${feature} 尚未升级，使用兼容模式；请执行 migrate-compression.sql`);
}

function isOwnerFilter(req) {
    return !isAdminSession(req);
}

function imageOwnerClause(req, alias = 'i') {
    return isOwnerFilter(req) ? ` AND ${alias}.uploader_id = ?` : '';
}

function imageOwnerParams(req) {
    return isOwnerFilter(req) ? [req.user.id] : [];
}

async function getManualVariants(db, imageKey) {
    try {
        const [rows] = await db.query(
            'SELECT variant, object_name, upload_path FROM image_variants WHERE image_key = ?',
            [imageKey]
        );
        return rows;
    } catch (err) {
        if (!isMissingSchema(err)) throw err;
        warnMissingSchema('image_variants');
        return [];
    }
}

async function downloadStoredObject(apiUrl, token, remotePath) {
    let rawUrl;
    try {
        const info = await alist.getFileInfo(apiUrl, token, remotePath, false);
        rawUrl = info?.raw_url;
    } catch (err) {
        safeLog('[Backup] 获取源文件直链失败', err);
    }
    const url = rawUrl ? checkedUrl(rawUrl, apiUrl).href : downloadUrl(apiUrl, remotePath);
    const response = await axios.get(url, downloadOptions(url, apiUrl, 'arraybuffer', rawUrl ? null : token));
    if (response.data.byteLength > MAX_OBJECT_BYTES) throw new Error('storage object too large');
    return Buffer.from(response.data);
}

async function getOwnedImage(db, req, imageKey) {
    const owner = imageOwnerClause(req);
    const params = [imageKey, ...imageOwnerParams(req)];
    const [rows] = await db.query(
        `SELECT mount_key FROM image_images i WHERE i.image_key = ? AND i.status = 1${owner} LIMIT 1`,
        params
    );
    return rows[0] || null;
}

function validateVariant(req, res) {
    if (req.query.variant === undefined || VARIANTS.includes(req.query.variant)) return true;
    res.status(400).json({ error: '不支持的图片变体，仅支持 thumb、archive、live' });
    return false;
}

async function findVariant(db, key, variant) {
    if (variant === undefined) return null;
    try {
        const [rows] = await db.query(
            `SELECT v.upload_path, v.mime_type
             FROM image_variants v
             JOIN image_images i ON i.image_key = v.image_key
             WHERE v.image_key = ? AND v.variant = ? AND i.status = 1 LIMIT 1`,
            [key, variant]
        );
        return rows[0] || null;
    } catch (err) {
        if (!isMissingSchema(err)) throw err;
        warnMissingSchema('image_variants');
        return null;
    }
}

function validImageKey(key) {
    return typeof key === 'string' && key.length <= 255 && /^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(key) && !key.includes('..');
}

function missingImage() {
    return Object.assign(new Error('image not found'), { publicStatus: 404 });
}

const IMAGE_MIMES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/avif', 'image/bmp', 'image/heic', 'image/heif', 'image/jxl', 'image/svg+xml']);
const LIVE_MIMES = new Set(['video/mp4', 'video/quicktime']);

function storedMime(mime, variant) {
    const allowed = variant === 'live' ? LIVE_MIMES : IMAGE_MIMES;
    return typeof mime === 'string' && allowed.has(mime.toLowerCase()) ? mime.toLowerCase() : 'application/octet-stream';
}

async function getStoredObject(db, CONFIG, key, variantName) {
    // DB membership and the stored path are the capability boundary. Never
    // manufacture a path from the request key, even for an old/deleted row.
    const [rows] = await db.query(
        `SELECT i.image_key, i.upload_path, i.mime_type, i.mount_key, p.id AS provider_id,
                p.api_host, p.api_token, p.alist_username, p.alist_password
         FROM image_images i
         LEFT JOIN image_mounts m ON i.mount_key = m.mount_key
         LEFT JOIN image_providers p ON m.provider_id = p.id
         WHERE i.image_key = ? AND i.status = 1 LIMIT 1`,
        [key]
    );
    const image = rows[0];
    if (!image || (!image.api_host && image.mount_key !== 'default')) throw missingImage();
    const variant = await findVariant(db, key, variantName);
    if (variantName && variantName !== 'thumb' && !variant) throw missingImage();
    const remotePath = variant ? variant.upload_path : image.upload_path;
    if (!safeStoragePath(remotePath)) throw missingImage();
    const apiUrl = httpUrl(image.api_host || CONFIG.defaultAlist.url).href.replace(/\/+$/, '');
    const provider = image.api_host ? {
        api_host: apiUrl, api_token: image.api_token,
        alist_username: image.alist_username, alist_password: image.alist_password,
    } : {
        api_host: apiUrl, api_token: CONFIG.defaultAlist.token,
        alist_username: CONFIG.defaultAlist.username, alist_password: CONFIG.defaultAlist.password,
    };
    // Provider credentials must never fall through to default-provider secrets.
    const token = provider.api_token || (provider.alist_username && provider.alist_password
        ? await alist.getToken(provider, {}) : null);
    let rawUrl;
    if (token) {
        try { rawUrl = (await alist.getFileInfo(apiUrl, token, remotePath, false))?.raw_url; }
        catch (err) { safeLog('[Images] 获取直链失败', err); }
    }
    const url = rawUrl ? checkedUrl(rawUrl, apiUrl).href : downloadUrl(apiUrl, remotePath);
    await db.query('UPDATE image_images SET last_accessed_at = NOW() WHERE image_key = ? AND status = 1', [key]);
    return { url, apiUrl, token: rawUrl ? null : token, mime: storedMime(variant ? variant.mime_type : image.mime_type, variant ? variantName : undefined) };
}

function createImageRouter(db, CONFIG, authMiddleware) {
    const router = Router();
    const backupLimit = createRateLimiter({ windowMs: 15 * 60000, max: 5, key: req => req.user.id });
    const activeBackups = new Set();

    const serve = direct => async (req, res) => {
        if (!validateVariant(req, res)) return;
        const key = req.params.image_key;
        if (!validImageKey(key)) return res.status(404).json({ error: '图片不存在' });
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox");
        try {
            const object = await getStoredObject(db, CONFIG, key, req.query.variant);
            if (direct) return res.json({ success: true, url: object.url });
            const controller = new AbortController();
            const abort = () => controller.abort();
            const timer = setTimeout(abort, 30000);
            res.once('close', abort);
            try {
                const response = await axios.get(object.url, {
                    ...downloadOptions(object.url, object.apiUrl, 'stream', object.token), signal: controller.signal,
                });
                if (Number(response.headers?.['content-length']) > MAX_OBJECT_BYTES) {
                    response.data.destroy();
                    throw new Error('storage object too large');
                }
                res.setHeader('Content-Type', object.mime);
                if (object.mime === 'application/octet-stream' || object.mime === 'image/svg+xml' || req.query.variant === 'archive') {
                    res.setHeader('Content-Disposition', 'attachment');
                }
                let received = 0;
                const bounded = new Transform({
                    transform(chunk, _encoding, done) {
                        received += chunk.length;
                        done(received > MAX_OBJECT_BYTES ? new Error('storage object too large') : null, chunk);
                    },
                });
                await pipeline(response.data, bounded, res);
            } finally {
                clearTimeout(timer);
                res.removeListener('close', abort);
                controller.abort();
            }
        } catch (err) {
            safeLog('[Images] 读取失败', err);
            if (res.destroyed) return;
            if (res.headersSent) return res.destroy();
            res.removeHeader('Content-Type');
            res.removeHeader('Content-Disposition');
            res.status(err.publicStatus === 404 ? 404 : 500).json({ error: err.publicStatus === 404 ? '图片不存在' : '图片读取失败' });
        }
    };
    router.get('/direct/:image_key', serve(true));
    router.get('/img/:image_key', serve(false));

    router.get('/images', authMiddleware, requireScope('read'), async (req, res) => {
        for (const name of ['page', 'limit']) {
            if (req.query[name] !== undefined && (typeof req.query[name] !== 'string' || !/^\d{1,15}$/.test(req.query[name]))) {
                return res.status(400).json({ error: '分页参数无效' });
            }
        }
        const page = Math.min(1000000, Math.max(1, parseInt(req.query.page, 10) || 1));
        const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 20));
        if (req.query.q !== undefined && (typeof req.query.q !== 'string' || req.query.q.length > 255)) return res.status(400).json({ error: '搜索条件无效' });
        const q = req.query.q ? `%${req.query.q}%` : null;
        const offset = (page - 1) * limit;

        try {
            const ownerOnly = isOwnerFilter(req) || req.query.mine === '1';
            const where = `WHERE i.status = 1${q ? ' AND (i.image_key LIKE ? OR i.original_name LIKE ?)' : ''}${ownerOnly ? ' AND i.uploader_id = ?' : ''}`;
            const filterParams = [...(q ? [q, q] : []), ...(ownerOnly ? [req.user.id] : [])];
            const params = [...filterParams, limit, offset];

            const queryPage = withCompression => db.query(
                `SELECT i.id, i.image_key, i.mount_key, i.upload_path, i.is_private, i.original_name, i.description, i.file_size, i.mime_type,
                        i.uploaded_at, i.last_accessed_at, u.username as uploader
                        ${withCompression ? ', i.original_size, i.is_live, i.process_mode, i.width, i.height' : ''}
                 FROM image_images i
                 LEFT JOIN users u ON i.uploader_id = u.id
                 ${where}
                 ORDER BY i.uploaded_at DESC
                 LIMIT ? OFFSET ?`,
                params
            );

            let rows;
            try {
                [rows] = await queryPage(true);
            } catch (err) {
                if (!isMissingSchema(err)) throw err;
                warnMissingSchema('image_images 压缩字段');
                [rows] = await queryPage(false);
            }

            const [[{ total }]] = await db.query(
                `SELECT COUNT(*) as total FROM image_images i ${where}`,
                filterParams
            );

            const variantsByKey = new Map();
            if (rows.length) {
                try {
                    const [variants] = await db.query(
                        'SELECT image_key, variant FROM image_variants WHERE image_key IN (?)',
                        [rows.map(row => row.image_key)]
                    );
                    for (const variant of variants) {
                        if (!variantsByKey.has(variant.image_key)) variantsByKey.set(variant.image_key, new Set());
                        variantsByKey.get(variant.image_key).add(variant.variant);
                    }
                } catch (err) {
                    if (!isMissingSchema(err)) throw err;
                    warnMissingSchema('image_variants');
                }
            }

            const baseUrl = resolveBaseUrl(req, CONFIG);
            const data = rows.map(row => {
                const variants = VARIANTS.filter(variant => variantsByKey.get(row.image_key)?.has(variant));
                return {
                    ...row,
                    variants,
                    links: buildImageLinks(baseUrl, row.image_key, variants, row.original_name || row.image_key),
                    is_live: Number(row.is_live) === 1 ? 1 : 0,
                    original_size: row.original_size ?? null,
                    process_mode: row.process_mode ?? null,
                    width: row.width ?? null,
                    height: row.height ?? null,
                };
            });
            res.json({ data, total, page, limit, pages: Math.ceil(total / limit) });
        } catch (err) {
            safeLog('[Images] 查询失败', err);
            res.status(500).json({ error: '查询失败' });
        }
    });

    router.delete('/images/:id', authMiddleware, requireScope('write'), async (req, res) => {
        if (!validNumericId(req.params.id)) return res.status(404).json({ error: '图片不存在' });
        try {
            const [result] = await db.query(
                `UPDATE image_images SET status = 0 WHERE id = ? AND status = 1${imageOwnerClause(req, 'image_images')}`,
                [req.params.id, ...imageOwnerParams(req)]
            );

            if (result.affectedRows === 0) {
                return res.status(404).json({ error: '图片不存在' });
            }

            res.json({ success: true });
        } catch (err) {
            safeLog('[Images] 删除失败', err);
            res.status(500).json({ error: '删除失败' });
        }
    });

    router.patch('/images/:image_key', authMiddleware, requireScope('write'), async (req, res) => {
        const { description } = req.body || {};
        const imageKey = req.params.image_key;
        if (!validImageKey(imageKey)) return res.status(404).json({ error: '图片不存在' });
        if (req.body !== undefined && (!isObject(req.body) || (description !== undefined && description !== null
            && (typeof description !== 'string' || description.length > 500 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(description))))) {
            return res.status(400).json({ error: '图片描述必须是不超过 500 字的文本' });
        }

        try {
            const [result] = await db.query(
                `UPDATE image_images SET description = ? WHERE image_key = ? AND status = 1${imageOwnerClause(req, 'image_images')}`,
                [description || null, imageKey, ...imageOwnerParams(req)]
            );

            if (result.affectedRows === 0) {
                return res.status(404).json({ error: '图片不存在' });
            }

            res.json({ success: true });
        } catch (err) {
            safeLog('[Images] 更新失败', err);
            res.status(500).json({ error: '更新失败' });
        }
    });

    router.get('/stats', authMiddleware, requireScope('read'), async (req, res) => {
        try {
            const owner = imageOwnerClause(req);
            const ownerParams = imageOwnerParams(req);
            const queryStats = withOriginalSize => db.query(`
                SELECT
                    COUNT(*) AS total_images,
                    SUM(file_size) AS total_size,
                    ${withOriginalSize ? 'SUM(COALESCE(original_size, file_size)) AS total_original_size,' : ''}
                    SUM(CASE WHEN DATE(uploaded_at) = CURDATE() THEN 1 ELSE 0 END) AS today_uploads
                FROM image_images i WHERE i.status = 1${owner}
            `, ownerParams);

            let stats;
            try {
                [[stats]] = await queryStats(true);
            } catch (err) {
                if (!isMissingSchema(err)) throw err;
                warnMissingSchema('image_images.original_size');
                [[stats]] = await queryStats(false);
                stats.total_original_size = stats.total_size;
            }

            const [[backupStats]] = await db.query(`
                SELECT
                    SUM(CASE WHEN b.status = 2 THEN 1 ELSE 0 END) AS backup_success,
                    SUM(CASE WHEN b.status = 3 THEN 1 ELSE 0 END) AS backup_failed,
                    SUM(CASE WHEN b.status = 0 THEN 1 ELSE 0 END) AS backup_pending
                FROM image_backups b
                JOIN image_images i ON b.image_key = i.image_key
                WHERE i.status = 1${owner}
            `, ownerParams);

            const counts = { total_users: 0, total_providers: 0, total_mounts: 0, backup_mounts: 0 };
            if (isAdminSession(req)) {
                [[{ total_users: counts.total_users }]] = await db.query(
                    'SELECT COUNT(*) as total_users FROM users WHERE status = 1'
                );
                [[{ total_providers: counts.total_providers }]] = await db.query(
                    'SELECT COUNT(*) as total_providers FROM image_providers WHERE status = 1'
                );
                [[{ total_mounts: counts.total_mounts }]] = await db.query(
                    'SELECT COUNT(*) as total_mounts FROM image_mounts WHERE status = 1'
                );
                [[{ backup_mounts: counts.backup_mounts }]] = await db.query(
                    'SELECT COUNT(*) as backup_mounts FROM image_mounts WHERE status = 1 AND is_backup = 1'
                );
            }

            res.json({
                ...stats,
                backup_success: backupStats.backup_success || 0,
                backup_failed: backupStats.backup_failed || 0,
                backup_pending: backupStats.backup_pending || 0,
                ...counts
            });
        } catch (err) {
            safeLog('[Images] 统计失败', err);
            res.status(500).json({ error: '统计查询失败' });
        }
    });

    router.get('/images/:image_key/backups', authMiddleware, requireScope('read'), async (req, res) => {
        const imageKey = req.params.image_key;
        if (!validImageKey(imageKey)) return res.status(404).json({ error: '图片不存在' });

        try {
            const image = await getOwnedImage(db, req, imageKey);
            if (!image) return res.status(404).json({ error: '图片不存在' });
            const mainMountKey = image.mount_key;

            const [backups] = await db.query(
                `SELECT
                    m.mount_key, m.mount_name, m.mount_path, p.provider_name,
                    b.status, b.error_msg, b.created_at, b.completed_at
                 FROM image_mounts m
                 JOIN image_providers p ON m.provider_id = p.id
                 LEFT JOIN image_backups b ON m.mount_key = b.mount_key AND b.image_key = ?
                 WHERE m.status = 1 AND m.is_backup = 1 AND m.backup_for = ? AND p.status = 1
                 ${isAdminSession(req) ? '' : 'AND (m.is_public = 1 OR m.owner_id = ?)'}
                 ORDER BY m.id ASC`,
                [imageKey, mainMountKey, ...imageOwnerParams(req)]
            );

            res.json({ data: backups.map(row => ({ ...row, error_msg: row.error_msg ? '备份失败，请检查存储配置' : row.error_msg })) });
        } catch (err) {
            safeLog('[Backup] 查询失败', err);
            res.status(500).json({ error: '查询备份状态失败' });
        }
    });

    router.post('/images/:image_key/backup', authMiddleware, requireScope('write'), backupLimit, async (req, res) => {
        const imageKey = req.params.image_key;
        if (!validImageKey(imageKey)) return res.status(404).json({ error: '图片不存在' });
        if (activeBackups.size >= 2 || activeBackups.has(req.user.id)) return res.status(503).json({ error: '备份服务繁忙，请稍后重试' });
        activeBackups.add(req.user.id);

        try {
            const [images] = await db.query(
                `SELECT i.*, m.mount_path as main_mount_path, p.api_host, p.api_token, p.alist_username, p.alist_password
                 FROM image_images i
                 LEFT JOIN image_mounts m ON i.mount_key = m.mount_key
                 LEFT JOIN image_providers p ON m.provider_id = p.id
                 WHERE i.image_key = ? AND i.status = 1${imageOwnerClause(req)} LIMIT 1`,
                [imageKey, ...imageOwnerParams(req)]
            );
            if (!images.length) return res.status(404).json({ error: '图片不存在' });
            const image = images[0];

            const [backupMounts] = await db.query(
                `SELECT m.*, p.api_host, p.api_token, p.alist_username, p.alist_password
                 FROM image_mounts m
                 JOIN image_providers p ON m.provider_id = p.id
                 WHERE m.status = 1 AND m.is_backup = 1 AND m.backup_for = ? AND p.status = 1
                 ${isAdminSession(req) ? '' : 'AND (m.is_public = 1 OR m.owner_id = ?)'}
                 ORDER BY m.id ASC`,
                [image.mount_key, ...imageOwnerParams(req)]
            );
            if (!backupMounts.length) return res.status(400).json({ error: '没有可用的备份挂载点' });

            if (!image.api_host && image.mount_key !== 'default') throw missingImage();
            const mainProvider = image.api_host ? {
                api_host: httpUrl(image.api_host).href.replace(/\/+$/, ''), api_token: image.api_token,
                alist_username: image.alist_username, alist_password: image.alist_password,
            } : {
                api_host: httpUrl(CONFIG.defaultAlist.url).href.replace(/\/+$/, ''), api_token: CONFIG.defaultAlist.token,
                alist_username: CONFIG.defaultAlist.username, alist_password: CONFIG.defaultAlist.password,
            };
            const token = await alist.getToken(mainProvider, {});
            if (!token) return res.status(500).json({ error: '主存储认证失败' });

            const variants = await getManualVariants(db, imageKey);
            const objects = [
                { name: imageKey, upload_path: image.upload_path },
                ...variants.map(variant => ({ name: variant.object_name, upload_path: variant.upload_path })),
            ];
            if (objects.some(object => !validImageKey(object.name) || !safeStoragePath(object.upload_path))) throw missingImage();
            const buffers = new Map();
            const results = [];
            for (const backupMount of backupMounts) {
                // Use the uploader's directory even when an admin is doing the
                // backup on their behalf. Mirror upload.js's naming contract.
                if (!safeStoragePath(backupMount.mount_path) || (Number(image.is_private) === 1 && !validId(image.uploader_id))) throw missingImage();
                const root = backupMount.mount_path.replace(/\/+$/, '');
                const directory = Number(image.is_private) === 1 ? `users/${image.uploader_id}` : 'public';
                const backupPath = `${root}/${directory}/${imageKey}`;
                const backupProvider = {
                    api_host: backupMount.api_host,
                    api_token: backupMount.api_token,
                    alist_username: backupMount.alist_username,
                    alist_password: backupMount.alist_password,
                };
                await db.query(
                    `INSERT INTO image_backups (image_key, mount_key, upload_path, status)
                     VALUES (?, ?, ?, 1)
                     ON DUPLICATE KEY UPDATE status = 1, upload_path = VALUES(upload_path), error_msg = NULL, completed_at = NULL`,
                    [imageKey, backupMount.mount_key, backupPath]
                );

                // A previous status=2 may only cover an old display object.
                // A manual retry always copies all currently recorded variants.
                const errors = [];
                for (const object of objects) {
                    try {
                        let buffer = buffers.get(object.upload_path);
                        if (!buffer) {
                            buffer = await downloadStoredObject(mainProvider.api_host, token, object.upload_path);
                            buffers.set(object.upload_path, buffer);
                        }
                        const result = await alist.uploadToBackup(backupProvider, CONFIG.defaultAlist,
                            `${root}/${directory}/${object.name}`, buffer);
                        if (!result.success) errors.push('对象备份上传失败');
                    } catch (err) {
                        safeLog('[Backup] 对象复制失败', err);
                        errors.push('对象备份复制失败');
                    }
                }

                if (errors.length) {
                    const message = errors.join('; ').slice(0, 255);
                    await db.query(
                        'UPDATE image_backups SET status = 3, error_msg = ?, completed_at = NULL WHERE image_key = ? AND mount_key = ?',
                        [message, imageKey, backupMount.mount_key]
                    );
                    results.push({ mount_key: backupMount.mount_key, status: 'failed', message });
                } else {
                    await db.query(
                        'UPDATE image_backups SET status = 2, error_msg = NULL, completed_at = NOW() WHERE image_key = ? AND mount_key = ?',
                        [imageKey, backupMount.mount_key]
                    );
                    results.push({ mount_key: backupMount.mount_key, status: 'success' });
                }
            }

            res.json({ success: true, results });
        } catch (err) {
            safeLog('[Backup] 手动备份失败', err);
            res.status(err.publicStatus === 404 ? 404 : 500).json({ error: err.publicStatus === 404 ? '图片不存在' : '备份失败' });
        } finally {
            // Keep admission until work actually finishes, including after a
            // client disconnect; closing a socket must not free a live job.
            activeBackups.delete(req.user.id);
        }
    });

    return router;
}

module.exports = { createImageRouter };
