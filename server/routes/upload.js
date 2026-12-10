const { Router } = require('express');
const multer = require('multer');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const path = require('node:path');
const { Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const alist = require('../utils/alist');
const { getCompressionPolicy } = require('../utils/settings');
const { sniff } = require('../utils/mediaSniff');
const { splitMotionPhoto } = require('../utils/motionPhoto');
const transcode = require('../utils/transcode');
const { requireScope } = require('../middleware/scope');
const { resolveBaseUrl, buildImageLinks } = require('../utils/publicUrl');

const MAX_FILE_SIZE = 50 * 1024 * 1024;
const MAX_THUMB_SIZE = 2 * 1024 * 1024;
const MAX_REQUEST_SIZE = 160 * 1024 * 1024;
const MAX_META_SIZE = 16 * 1024;
const PART_NAMES = ['image', 'thumb', 'original', 'live_video'];
const activeUsers = new Map();
let activeUploads = 0;

function boundedSetting(value, fallback, min, max) {
    const number = Number(value);
    return Number.isSafeInteger(number) && number >= min && number <= max ? number : fallback;
}

function createUploadRateLimiter(options = {}) {
    const max = boundedSetting(options.max ?? process.env.UPLOAD_RATE_LIMIT, 60, 1, 10000);
    const ipMax = boundedSetting(options.ipMax ?? process.env.UPLOAD_IP_RATE_LIMIT, 120, 1, 20000);
    const windowMs = boundedSetting(options.windowMs ?? process.env.UPLOAD_RATE_WINDOW_MS, 60000, 1000, 3600000);
    const now = options.now || Date.now;
    const buckets = new Map();
    return (req, res, next) => {
        const time = now();
        for (const [key, entry] of buckets) if (entry.resetAt <= time) buckets.delete(key);
        const keys = [[`user:${req.user.id}`, max], [`ip:${req.ip || req.socket?.remoteAddress || 'unknown'}`, ipMax]];
        for (const [key, limit] of keys) {
            let bucket = buckets.get(key);
            if (!bucket) {
                if (buckets.size >= 10000) {
                    res.setHeader('Retry-After', String(Math.ceil(windowMs / 1000)));
                    return res.status(429).json({ error: '上传请求过于频繁，请稍后再试', code: 'upload_rate_limited' });
                }
                bucket = { resetAt: time + windowMs, count: 0 };
                buckets.set(key, bucket);
            }
            bucket.count += 1;
            if (bucket.count > limit) {
                res.setHeader('Retry-After', String(Math.max(1, Math.ceil((bucket.resetAt - time) / 1000))));
                return res.status(429).json({ error: '上传请求过于频繁，请稍后再试', code: 'upload_rate_limited' });
            }
        }
        return next();
    };
}

function admitUpload(req, res, next) {
    const user = req.user.id;
    if (activeUploads >= 4 || (activeUsers.get(user) || 0) >= 2) {
        res.setHeader('Retry-After', '5');
        return res.status(503).json({ error: '上传处理繁忙，请稍后重试', code: 'upload_busy' });
    }
    activeUploads += 1;
    activeUsers.set(user, (activeUsers.get(user) || 0) + 1);
    let released = false;
    req.releaseUpload = () => {
        if (released) return;
        released = true;
        activeUploads -= 1;
        const count = activeUsers.get(user) - 1;
        if (count) activeUsers.set(user, count);
        else activeUsers.delete(user);
    };
    // Connection loss during reception must not leak an admission slot. During
    // encoding/background work the slot stays held until buffers are released.
    const aborted = () => { if (!req.uploadProcessing) req.releaseUpload(); };
    req.once('aborted', aborted);
    res.once('close', () => { if (!req.complete && !req.uploadProcessing) req.releaseUpload(); });
    next();
}

function requestError(message, status = 400) {
    return Object.assign(new Error(message), { status, uploadRequestError: true });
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
        if (err.code !== 'ENOENT') console.warn('[Upload] 清理临时文件失败');
    })));
}

function sanitizeOriginalName(value) {
    const cleaned = String(value || 'image')
        .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '_')
        .replace(/[\\/]/g, '_')
        .trim()
        .slice(0, 255);
    return cleaned || 'image';
}

function parseMeta(raw) {
    if (raw === undefined) return {};
    if (typeof raw !== 'string' || Buffer.byteLength(raw, 'utf8') > MAX_META_SIZE) {
        throw requestError('meta 不能超过 16KB', 413);
    }
    try {
        const input = JSON.parse(raw);
        if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('invalid meta');
        const meta = {};
        for (const key of ['client_processed', 'is_live', 'archive_requested']) {
            if (input[key] !== undefined) {
                if (typeof input[key] !== 'boolean') throw new Error(key);
                meta[key] = input[key];
            }
        }
        for (const key of ['original_name', 'original_mime', 'display_format']) {
            if (input[key] !== undefined) {
                if (typeof input[key] !== 'string' || input[key].length > 255 || /[\u0000-\u001f\u007f-\u009f]/.test(input[key])) throw new Error(key);
                meta[key] = input[key];
            }
        }
        if (input.live_source !== undefined) {
            if (![null, 'android_xmp', 'samsung_sef'].includes(input.live_source)) throw new Error('live_source');
            meta.live_source = input.live_source;
        }
        if (input.display_format !== undefined && !['jpeg', 'png', 'gif', 'webp', 'avif', 'heic', 'heif', 'jxl', 'svg', 'bmp'].includes(input.display_format)) throw new Error('display_format');
        if (input.original_mime !== undefined && !/^(?:image\/[a-z0-9.+-]+|application\/octet-stream)?$/i.test(input.original_mime)) throw new Error('original_mime');
        for (const key of ['original_size', 'width', 'height']) {
            const value = input[key];
            if (value === undefined) continue;
            if (key !== 'original_size' && value === null) { meta[key] = null; continue; }
            const max = key === 'original_size' ? MAX_FILE_SIZE : 0xffffffff;
            if (!Number.isSafeInteger(value) || value < 0 || value > max) throw new Error(key);
            meta[key] = value;
        }
        if (input.warnings !== undefined) {
            if (!Array.isArray(input.warnings) || input.warnings.length > 32
                || input.warnings.some(item => typeof item !== 'string' || !/^[a-z0-9_]{1,100}$/.test(item))) throw new Error('warnings');
            meta.warnings = input.warnings;
        }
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

function createBoundedStorage(uploadDir, maxRequestSize = MAX_REQUEST_SIZE) {
    return {
        _handleFile(req, file, callback) {
            const filename = crypto.randomBytes(16).toString('hex');
            const target = path.join(uploadDir, filename);
            let size = 0;
            req._uploadBytes = req._uploadBytes || 0;
            const limiter = new Transform({
                transform(chunk, encoding, done) {
                    size += chunk.length;
                    req._uploadBytes += chunk.length;
                    if (file.fieldname === 'thumb' && size > MAX_THUMB_SIZE) {
                        done(requestError('缩略图不能超过 2MB'));
                    } else if (req._uploadBytes > maxRequestSize) {
                        const err = requestError('单次上传请求不能超过 160MB', 413);
                        err.code = 'LIMIT_REQUEST_SIZE';
                        done(err);
                    } else done(null, chunk);
                },
            });
            let output;
            const aborted = () => { output?.destroy(); };
            req.once('aborted', aborted);
            fs.mkdir(uploadDir, { recursive: true, mode: 0o700 }).then(() => {
                if (req.aborted) throw new Error('上传已中断');
                output = fsSync.createWriteStream(target, { flags: 'wx', mode: 0o600 });
                return pipeline(file.stream, limiter, output);
            }).then(() => {
                req.removeListener('aborted', aborted);
                callback(null, { destination: uploadDir, filename, path: target, size });
            }).catch(async err => {
                req.removeListener('aborted', aborted);
                await fs.unlink(target).catch(() => {});
                callback(err);
            });
        },
        _removeFile(_req, file, callback) {
            fs.unlink(file.path).then(() => callback(null), err => callback(err.code === 'ENOENT' ? null : err));
        },
    };
}

function createUploadRouter(db, CONFIG, authMiddleware, deps = {}) {
    const router = Router();
    const storage = deps.alist || alist;
    const encoder = deps.transcode || transcode;
    const loadPolicy = deps.getCompressionPolicy || getCompressionPolicy;
    const schedule = deps.schedule || (work => setImmediate(work));
    const rateLimit = createUploadRateLimiter(deps.rateLimit);
    const multipart = multer({
        storage: createBoundedStorage(deps.uploadDir || 'uploads/', deps.maxRequestSize || MAX_REQUEST_SIZE),
        limits: { fileSize: MAX_FILE_SIZE, files: 4, fields: 8, parts: 12, fieldSize: MAX_META_SIZE, fieldNameSize: 64, fieldNestingDepth: 0, fieldArrayIndexLimit: 0 },
    }).fields(PART_NAMES.map(name => ({ name, maxCount: 1 })));

    router.post('/upload', authMiddleware, requireScope('upload'), rateLimit, admitUpload, (req, res, next) => {
        const contentLength = Number(req.headers['content-length']);
        if (Number.isSafeInteger(contentLength) && contentLength > MAX_REQUEST_SIZE) {
            req.releaseUpload();
            return res.status(413).json({ error: '单次上传请求不能超过 160MB' });
        }
        const expireUpload = () => req.destroy();
        req.setTimeout(120000, expireUpload);
        const deadline = setTimeout(expireUpload, 120000);
        const clearDeadline = () => clearTimeout(deadline);
        req.once('aborted', clearDeadline);
        multipart(req, res, err => {
            clearDeadline();
            req.removeListener('aborted', clearDeadline);
            req.setTimeout(0);
            req.removeListener('timeout', expireUpload);
            if (err) {
                return cleanupFiles(req).then(() => {
                    const message = err.code === 'LIMIT_FILE_SIZE' ? '文件不能超过 50MB'
                        : err.code === 'LIMIT_REQUEST_SIZE' ? '单次上传请求不能超过 160MB'
                            : err.code === 'LIMIT_UNEXPECTED_FILE' ? '上传字段无效或同一字段包含多个文件'
                                : '上传数据无效或超过限制';
                    const status = err.code === 'LIMIT_REQUEST_SIZE' ? 413 : 400;
                    req.releaseUpload();
                    console.warn('[Upload] 接收文件失败');
                    if (!req.aborted) res.status(status).json({ error: message });
                });
            }
            const totalSize = Object.values(req.files || {}).flat().reduce((sum, file) => sum + file.size, 0);
            if (totalSize > MAX_REQUEST_SIZE) {
                return cleanupFiles(req).then(() => {
                    req.releaseUpload();
                    res.status(413).json({ error: '单次上传请求不能超过 160MB' });
                });
            }
            req.uploadProcessing = true;
            return next();
        });
    }, async (req, res) => {
        let background = false;
        try {
            const baseUrl = resolveBaseUrl(req, CONFIG);
            const meta = parseMeta(req.body?.meta);
            const parts = await readParts(req);
            // On tmpfs the files and Buffers otherwise double peak memory while
            // queued encoders run. Background uploads only need the Buffers.
            await cleanupFiles(req);
            const clientProcessed = meta.client_processed === true;
            const isPrivate = req.body.is_private === '1';
            const userId = req.user.id;
            const mountKey = req.body.mount_key;
            if (Object.keys(req.body).some(key => !['meta', 'mount_key', 'is_private'].includes(key))) throw requestError('上传字段无效');
            if (req.body.is_private !== undefined && !['0', '1'].includes(req.body.is_private)) throw requestError('私有目录参数无效');
            if (!/^[a-zA-Z0-9_-]{1,32}$/.test(String(userId))) throw new Error('用户标识无效');
            if (mountKey !== undefined && (typeof mountKey !== 'string' || !/^[a-zA-Z0-9_-]{1,32}$/.test(mountKey))) throw requestError('挂载点参数无效');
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
                    if (policy.live.mode === 'keep') {
                        const videoType = sniff(motion.video);
                        if (videoType.kind === 'video' && ['mp4', 'mov'].includes(videoType.format)) live = { buffer: motion.video, sniffed: videoType };
                        else warnings.push('live_video_invalid');
                    }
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
            const existing = await existingUpload(db, key, mount, uploadPath, userId);
            // Browser fallback uploads can already be live-stripped even when
            // client_processed is false. Preserve the validated source size.
            const originalSize = positiveInteger(meta.original_size, MAX_FILE_SIZE)
                || parts.original?.buffer.length || parts.image.buffer.length;
            const originalName = sanitizeOriginalName(clientProcessed && meta.original_name
                ? meta.original_name : parts.image.file.originalname);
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
                display: { ...display, ...displayType }, userId, existing,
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

            const links = buildImageLinks(baseUrl, key, variants.map(item => item.variant), originalName);
            res.json({
                success: true, image_key: key, url: `/img/${key}`,
                direct_url: links.url, links,
                upload_path: uploadPath, backup_count: backupMounts.length, variants: urls,
                original_size: originalSize,
                stored_size: objects.reduce((sum, object) => sum + object.buffer.length, 0),
                process_mode: processMode, warnings: [...new Set(warnings)],
            });
            background = true;
            try {
                schedule(() => processUploadAsync(db, CONFIG, storage, key, mount, objects, backupMounts, isPrivate, userId)
                    .catch(() => console.error('[Upload] 后台处理错误'))
                    .finally(req.releaseUpload));
            } catch (err) {
                background = false;
                throw err;
            }
        } catch (err) {
            const safe = err.uploadRequestError === true;
            console.error('[Upload] 上传处理失败');
            if (!res.headersSent) res.status(safe ? err.status : 500).json({ error: safe ? err.message : '上传处理失败', ...(safe && err.status === 409 ? { code: 'image_conflict' } : {}) });
        } finally {
            // All background transfers use buffers, so files can be removed on
            // every response path, even while AList is offline or very slow.
            await cleanupFiles(req);
            if (!background) req.releaseUpload();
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
                console.error(`[Upload] AList 对象上传失败: ${object.name}`);
            }
        }
    } catch (err) {
        console.error('[Upload] AList 认证失败');
    }
    // A primary outage must not prevent independently configured backups.
    for (const backupMount of backupMounts) {
        await backupObjects(db, CONFIG, storage, key, backupMount, objects, isPrivate, userId);
    }
}

async function updateBackup(db, sql, params) {
    try { await db.query(sql, params); } catch { console.error('[Backup] 更新备份记录失败'); }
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
            if (!result.success) errors.push(`${object.name}: 上传失败`);
        } catch {
            errors.push(`${object.name}: 上传失败`);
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

async function existingUpload(db, key, mount, uploadPath, userId) {
    const hash = key.slice(0, 32);
    // The historical contract uses MD5(display) for both display and variant
    // names. Treat a cross-extension digest collision as a conflict too, since
    // `${hash}.thumb.webp`/archives/live objects would otherwise share paths.
    const [rows] = await db.query('SELECT id, image_key, mount_key, upload_path, uploader_id, status FROM image_images WHERE image_key = ? OR image_key LIKE ? LIMIT 2', [key, `${hash}.%`]);
    if (rows.some(row => row.image_key && row.image_key !== key)) throw requestError('图片已存在且不能覆盖，请使用其他图片', 409);
    const row = rows[0];
    if (row && (row.uploader_id !== userId || Number(row.status) !== 1 || row.mount_key !== mount.mount_key || row.upload_path !== uploadPath)) {
        throw requestError('图片已存在且不能覆盖，请使用其他图片', 409);
    }
    return row || null;
}

async function saveImageRecord(db, image, warnings) {
    const { key, mount, uploadPath, isPrivate, originalName, originalSize, isLive, processMode, display, userId, existing } = image;
    if (existing) {
        try {
            const [result] = await db.query(
                `UPDATE image_images SET original_size = GREATEST(COALESCE(original_size, 0), ?),
                 is_live = GREATEST(is_live, ?), process_mode = ?, width = COALESCE(?, width), height = COALESCE(?, height)
                 WHERE image_key = ? AND uploader_id = ? AND status = 1`,
                [originalSize, isLive ? 1 : 0, processMode, display.width || null, display.height || null, key, userId]);
            if (result.affectedRows === 0) throw requestError('图片已存在且不能覆盖，请使用其他图片', 409);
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
        if (err.code === 'ER_DUP_ENTRY') throw requestError('图片已存在且不能覆盖，请使用其他图片', 409);
        if (!isSchemaError(err)) throw err;
        schemaWarning(warnings);
        try {
            await db.query(
                `INSERT INTO image_images (image_key, mount_key, upload_path, is_private, original_name, file_size, mime_type, uploader_id)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, params);
        } catch (insertError) {
            if (insertError.code === 'ER_DUP_ENTRY') throw requestError('图片已存在且不能覆盖，请使用其他图片', 409);
            throw insertError;
        }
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

module.exports = { createUploadRouter, createUploadRateLimiter };
