const { Router } = require('express');
const multer = require('multer');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const alist = require('../utils/alist');
const { getCompressionPolicy } = require('../utils/settings');
const { sniff } = require('../utils/mediaSniff');
const { splitMotionPhoto } = require('../utils/motionPhoto');
const transcode = require('../utils/transcode');
const { requireScope } = require('../middleware/scope');
const { resolveBaseUrl, buildImageLinks } = require('../utils/publicUrl');

const MAX_FILE_SIZE = 50 * 1024 * 1024;
const MAX_THUMB_SIZE = 2 * 1024 * 1024;
const PART_NAMES = ['image', 'thumb', 'original', 'live_video'];

function requestError(message, status = 400) {
    return Object.assign(new Error(message), { status });
}

function isSchemaError(err) {
    return err.code === 'ER_NO_SUCH_TABLE' || err.code === 'ER_BAD_FIELD_ERROR';
}

function schemaWarning(warnings) {
    console.warn('[Upload] 压缩相关数据库结构尚未升级，仅保存展示图片；请执行 migrate-compression.sql');
    warnings.push('compression_schema_unavailable');
}

async function cleanupFiles(req) {
    const files = Object.values(req.files || {}).flat();
    await Promise.all(files.map(file => fs.unlink(file.path).catch(err => {
        if (err.code !== 'ENOENT') console.warn('[Upload] 清理临时文件失败:', err.message);
    })));
}

function parseMeta(raw) {
    if (raw === undefined) return {};
    try {
        const meta = JSON.parse(raw);
        if (!meta || typeof meta !== 'object' || Array.isArray(meta)) throw new Error('invalid meta');
        return meta;
    } catch {
        throw requestError('meta 必须是有效的 JSON 对象');
    }
}

function positiveInteger(value, max = Number.MAX_SAFE_INTEGER) {
    return Number.isSafeInteger(value) && value > 0 && value <= max ? value : null;
}

function inputWarnings(meta) {
    return Array.isArray(meta.warnings)
        ? meta.warnings.filter(item => typeof item === 'string' && /^[a-z0-9_]{1,100}$/.test(item)).slice(0, 32)
        : [];
}

async function readParts(req) {
    if (!req.files?.image?.[0]) throw requestError('未获取到图片，请通过 image 字段上传图片');
    const parts = {};
    for (const name of PART_NAMES) {
        const file = req.files[name]?.[0];
        if (!file) continue;
        const limit = name === 'thumb' ? MAX_THUMB_SIZE : MAX_FILE_SIZE;
        if (file.size > limit) throw requestError(name === 'thumb' ? '缩略图不能超过 2MB' : `${name} 文件不能超过 50MB`);
        const buffer = await fs.readFile(file.path);
        const sniffed = sniff(buffer);
        const allowed = name === 'thumb' ? sniffed.kind === 'image' && sniffed.format === 'webp'
            : name === 'live_video' ? sniffed.kind === 'video' && ['mp4', 'mov'].includes(sniffed.format)
                : sniffed.kind === 'image';
        if (!allowed) {
            const messages = {
                image: '图片格式不支持，请上传 JPG、PNG、GIF、WebP、AVIF、HEIC、JXL、SVG 或 BMP',
                thumb: '缩略图必须是 WebP 图片',
                original: '存档原件必须是有效图片',
                live_video: '动态照片视频必须是 MP4 或 MOV',
            };
            throw requestError(messages[name]);
        }
        parts[name] = { buffer, sniffed, file };
    }
    return parts;
}

function objectPath(mount, isPrivate, userId, name) {
    const root = mount.mount_path.replace(/\/+$/, '');
    return `${root}/${isPrivate ? `users/${userId}` : 'public'}/${name}`;
}

function providerFor(mount) {
    return {
        api_host: mount.api_host, api_token: mount.api_token,
        alist_username: mount.alist_username, alist_password: mount.alist_password,
        mount_path: mount.mount_path,
    };
}

function createUploadRouter(db, CONFIG, authMiddleware, deps = {}) {
    const router = Router();
    const storage = deps.alist || alist;
    const encoder = deps.transcode || transcode;
    const loadPolicy = deps.getCompressionPolicy || getCompressionPolicy;
    const schedule = deps.schedule || (work => setImmediate(work));
    const multipart = multer({
        dest: deps.uploadDir || 'uploads/',
        limits: { fileSize: MAX_FILE_SIZE, files: 4, fields: 8, parts: 12, fieldSize: 64 * 1024 },
    }).fields(PART_NAMES.map(name => ({ name, maxCount: 1 })));

    router.post('/upload', authMiddleware, requireScope('upload'), (req, res, next) => {
        // Multer enforces the 50MB global cap. Validate each part's actual bytes
        // below rather than trusting browser-provided names or MIME headers.
        multipart(req, res, err => {
            if (!err) return next();
            cleanupFiles(req).then(() => {
                const message = err.code === 'LIMIT_FILE_SIZE' ? '文件不能超过 50MB'
                    : err.code === 'LIMIT_UNEXPECTED_FILE' ? '上传字段无效或同一字段包含多个文件'
                        : '上传数据无效或超过限制';
                console.warn('[Upload] 接收文件失败:', err.message);
                res.status(400).json({ error: message });
            });
        });
    }, async (req, res) => {
        try {
            const parts = await readParts(req);
            const meta = parseMeta(req.body.meta);
            const clientProcessed = meta.client_processed === true;
            const isPrivate = req.body.is_private === '1';
            const userId = req.user.id;
            const mountKey = req.body.mount_key;
            if (mountKey !== undefined && typeof mountKey !== 'string') throw requestError('挂载点参数无效');
            const mount = mountKey
                ? await getMountByKey(db, mountKey, userId)
                : await getDefaultMount(db, CONFIG, userId);
            if (!mount) throw requestError('挂载点不存在或无权访问');

            const policy = await loadPolicy(db);
            const warnings = inputWarnings(meta);
            let source = parts.image.buffer;
            let display = {
                ...parts.image.sniffed, buffer: source,
                width: clientProcessed ? positiveInteger(meta.width, 0xffffffff) : null,
                height: clientProcessed ? positiveInteger(meta.height, 0xffffffff) : null,
            };
            let thumb = clientProcessed && parts.thumb ? { buffer: parts.thumb.buffer, width: null, height: null } : null;
            let live = policy.live.mode === 'keep' ? parts.live_video : null;
            let isLive = meta.is_live === true || Boolean(parts.live_video);
            let processMode = clientProcessed ? 'client' : 'none';

            if (!clientProcessed) {
                const motion = parts.image.sniffed.format === 'jpeg' ? splitMotionPhoto(source) : null;
                if (motion) {
                    source = motion.still;
                    display.buffer = source;
                    isLive = true;
                    processMode = 'server';
                    if (policy.live.mode === 'keep') live = { buffer: motion.video, sniffed: sniff(motion.video) };
                }
                if (policy.api_upload_policy === 'server_transcode') {
                    const result = await encoder.transcodeForServer(source, parts.image.sniffed, policy);
                    display = result.display;
                    thumb = result.thumb;
                    warnings.push(...result.warnings);
                    if (thumb || !display.buffer.equals(parts.image.buffer)) processMode = 'server';
                }
            }

            // Re-sniff the actual display output; hash and extension never come
            // from the multipart filename, meta, or a client-provided hash.
            const displayType = sniff(display.buffer);
            if (displayType.kind !== 'image') throw new Error('展示图片处理结果无效');
            const hash = crypto.createHash('md5').update(display.buffer).digest('hex');
            const key = `${hash}${displayType.ext}`;
            const uploadPath = objectPath(mount, isPrivate, userId, key);
            // Browser fallback uploads can already be live-stripped even when
            // client_processed is false. Preserve the validated source size.
            const originalSize = positiveInteger(meta.original_size)
                || parts.original?.buffer.length || parts.image.buffer.length;
            const originalName = (clientProcessed && typeof meta.original_name === 'string' && meta.original_name.trim()
                ? meta.original_name : parts.image.file.originalname).slice(0, 255);
            let variants = [];
            if (thumb) variants.push({ variant: 'thumb', name: `${hash}.thumb.webp`, mime: 'image/webp', ...thumb });

            let archiveSource = parts.original;
            if (!archiveSource && !clientProcessed && policy.archive.mode === 'always') {
                archiveSource = { buffer: source, sniffed: parts.image.sniffed };
            }
            if (parts.original && policy.archive.mode === 'off') warnings.push('archive_disabled');
            if (archiveSource && policy.archive.mode !== 'off') {
                // API originals can themselves be motion photos. Archive the
                // still, never a second copy of an embedded video trailer.
                const split = !clientProcessed && archiveSource.sniffed.format === 'jpeg'
                    ? splitMotionPhoto(archiveSource.buffer) : null;
                const archive = await encoder.makeArchive(split ? split.still : archiveSource.buffer,
                    archiveSource.sniffed, { runCjxl: deps.runCjxl });
                warnings.push(...archive.warnings);
                variants.push({ variant: 'archive', name: `${hash}${archive.ext}`, buffer: archive.buffer, mime: archive.mime });
            }
            if (live) variants.push({ variant: 'live', name: `${hash}.live${live.sniffed.ext}`, buffer: live.buffer, mime: live.sniffed.mime });
            variants = variants.map(item => ({ ...item, uploadPath: objectPath(mount, isPrivate, userId, item.name) }));

            const supportsVariants = await saveImageRecord(db, {
                key, mount, uploadPath, isPrivate, originalName, originalSize, isLive, processMode,
                display: { ...display, ...displayType }, userId,
            }, warnings);
            if (supportsVariants && variants.length) {
                variants = await saveVariantRecords(db, key, variants, warnings);
            } else if (!supportsVariants) {
                variants = [];
            }
            const backupMounts = await getBackupMountsForMount(db, mount.mount_key, userId);
            const objects = [{ name: key, uploadPath, buffer: display.buffer }, ...variants];
            const urls = { thumb: null, archive: null, live: null };
            for (const variant of variants) urls[variant.variant] = `/img/${key}?variant=${variant.variant}`;

            const links = buildImageLinks(resolveBaseUrl(req, CONFIG), key, variants.map(item => item.variant), originalName);
            res.json({
                success: true, image_key: key, url: `/img/${key}`,
                direct_url: links.url, links,
                upload_path: uploadPath, backup_count: backupMounts.length, variants: urls,
                original_size: originalSize,
                stored_size: objects.reduce((sum, object) => sum + object.buffer.length, 0),
                process_mode: processMode, warnings: [...new Set(warnings)],
            });
            schedule(() => processUploadAsync(db, CONFIG, storage, key, mount, objects, backupMounts, isPrivate, userId)
                .catch(err => console.error('[Upload] 后台处理错误:', err.message)));
        } catch (err) {
            console.error('[Upload] 上传处理失败:', err.message);
            if (!res.headersSent) res.status(err.status || 500).json({ error: err.status ? err.message : '上传处理失败' });
        } finally {
            // All background transfers use buffers, so files can be removed on
            // every response path, even while AList is offline or very slow.
            await cleanupFiles(req);
        }
    });
    return router;
}

async function processUploadAsync(db, CONFIG, storage, key, mount, objects, backupMounts, isPrivate, userId) {
    const provider = providerFor(mount);
    try {
        const token = await storage.getToken(provider, CONFIG.defaultAlist);
        if (!token) throw new Error('主存储认证失败');
        for (const object of objects) {
            try {
                await storage.uploadFile(provider.api_host || CONFIG.defaultAlist.url, token, object.uploadPath, object.buffer);
            } catch (err) {
                console.error(`[Upload] AList 上传失败 ${object.name}:`, err.message);
            }
        }
    } catch (err) {
        console.error('[Upload] AList 认证失败:', err.message);
    }
    // A primary outage must not prevent independently configured backups.
    for (const backupMount of backupMounts) {
        await backupObjects(db, CONFIG, storage, key, backupMount, objects, isPrivate, userId);
    }
}

async function updateBackup(db, sql, params) {
    try { await db.query(sql, params); } catch (err) { console.error('[Backup] 更新备份记录失败:', err.message); }
}

async function backupObjects(db, CONFIG, storage, key, mount, objects, isPrivate, userId) {
    const displayPath = objectPath(mount, isPrivate, userId, key);
    await updateBackup(db,
        `INSERT INTO image_backups (image_key, mount_key, upload_path, status)
         VALUES (?, ?, ?, 0)
         ON DUPLICATE KEY UPDATE status = 0, upload_path = VALUES(upload_path), error_msg = NULL, completed_at = NULL`,
        [key, mount.mount_key, displayPath]);
    await updateBackup(db, 'UPDATE image_backups SET status = 1 WHERE image_key = ? AND mount_key = ?', [key, mount.mount_key]);
    const errors = [];
    for (const object of objects) {
        try {
            const result = await storage.uploadToBackup(providerFor(mount), CONFIG.defaultAlist,
                objectPath(mount, isPrivate, userId, object.name), object.buffer);
            if (!result.success) errors.push(`${object.name}: ${result.message || '上传失败'}`);
        } catch (err) {
            errors.push(`${object.name}: ${err.message}`);
        }
    }
    if (errors.length) {
        const message = errors.join('; ').slice(0, 255);
        await updateBackup(db, 'UPDATE image_backups SET status = 3, error_msg = ? WHERE image_key = ? AND mount_key = ?',
            [message, key, mount.mount_key]);
        console.error(`[Backup] 图片 ${key} 备份到 ${mount.mount_key} 失败:`, message);
    } else {
        await updateBackup(db, 'UPDATE image_backups SET status = 2, error_msg = NULL, completed_at = NOW() WHERE image_key = ? AND mount_key = ?',
            [key, mount.mount_key]);
    }
}

async function getMountByKey(db, mountKey, userId) {
    const [mounts] = await db.query(
        `SELECT m.*, p.api_host, p.api_token, p.alist_username, p.alist_password
         FROM image_mounts m JOIN image_providers p ON m.provider_id = p.id
         WHERE m.mount_key = ? AND m.status = 1 AND m.is_backup = 0 AND p.status = 1
         AND (m.is_public = 1 OR m.owner_id = ?) LIMIT 1`, [mountKey, userId]);
    return mounts[0] || null;
}

async function getDefaultMount(db, CONFIG, userId) {
    const [mounts] = await db.query(
        `SELECT m.*, p.api_host, p.api_token, p.alist_username, p.alist_password
         FROM image_mounts m JOIN image_providers p ON m.provider_id = p.id
         WHERE m.status = 1 AND m.is_backup = 0 AND p.status = 1
         AND (m.is_public = 1 OR m.owner_id = ?)
         ORDER BY m.is_public DESC, m.id ASC LIMIT 1`, [userId]);
    return mounts[0] || {
        mount_key: 'default', mount_path: CONFIG.defaultAlist.mountPath,
        api_host: CONFIG.defaultAlist.url, api_token: CONFIG.defaultAlist.token,
        alist_username: CONFIG.defaultAlist.username, alist_password: CONFIG.defaultAlist.password,
    };
}

async function getBackupMountsForMount(db, mountKey, userId) {
    const [mounts] = await db.query(
        `SELECT m.*, p.api_host, p.api_token, p.alist_username, p.alist_password
         FROM image_mounts m JOIN image_providers p ON m.provider_id = p.id
         WHERE m.status = 1 AND m.is_backup = 1 AND m.backup_for = ? AND p.status = 1
         AND (m.is_public = 1 OR m.owner_id = ?)
         ORDER BY m.is_public DESC, m.id ASC`, [mountKey, userId]);
    return mounts;
}

async function saveImageRecord(db, image, warnings) {
    const { key, mount, uploadPath, isPrivate, originalName, originalSize, isLive, processMode, display, userId } = image;
    const [existing] = await db.query('SELECT id, mount_key, upload_path FROM image_images WHERE image_key = ? LIMIT 1', [key]);
    if (existing.length) {
        // Variants use the display mount's provider when served. Keep legacy
        // duplicate uploads successful, but never point variants at a different
        // mount/provider than the existing display record.
        if (existing[0].mount_key !== mount.mount_key || (existing[0].upload_path && existing[0].upload_path !== uploadPath)) {
            warnings.push('duplicate_variant_location_mismatch');
            return false;
        }
        try {
            await db.query(
                `UPDATE image_images SET original_size = GREATEST(COALESCE(original_size, 0), ?),
                 is_live = GREATEST(is_live, ?), process_mode = ?, width = COALESCE(?, width), height = COALESCE(?, height)
                 WHERE image_key = ?`,
                [originalSize, isLive ? 1 : 0, processMode, display.width || null, display.height || null, key]);
            return true;
        } catch (err) {
            if (!isSchemaError(err)) throw err;
            schemaWarning(warnings);
            return false;
        }
    }
    const params = [key, mount.mount_key, uploadPath, isPrivate ? 1 : 0, originalName, display.buffer.length, display.mime, userId];
    try {
        await db.query(
            `INSERT INTO image_images (image_key, mount_key, upload_path, is_private, original_name, file_size, mime_type, uploader_id,
             original_size, is_live, process_mode, width, height) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [...params, originalSize, isLive ? 1 : 0, processMode, display.width || null, display.height || null]);
        return true;
    } catch (err) {
        if (!isSchemaError(err)) throw err;
        schemaWarning(warnings);
        await db.query(
            `INSERT INTO image_images (image_key, mount_key, upload_path, is_private, original_name, file_size, mime_type, uploader_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, params);
        return false;
    }
}

async function saveVariantRecords(db, key, variants, warnings) {
    try {
        await db.query(
            `INSERT INTO image_variants (image_key, variant, object_name, upload_path, mime_type, file_size, width, height)
             VALUES ? ON DUPLICATE KEY UPDATE object_name = VALUES(object_name), upload_path = VALUES(upload_path),
             mime_type = VALUES(mime_type), file_size = VALUES(file_size), width = VALUES(width), height = VALUES(height)`,
            [variants.map(item => [key, item.variant, item.name, item.uploadPath, item.mime, item.buffer.length, item.width || null, item.height || null])]);
        return variants;
    } catch (err) {
        if (!isSchemaError(err)) throw err;
        schemaWarning(warnings);
        return [];
    }
}

module.exports = { createUploadRouter };
