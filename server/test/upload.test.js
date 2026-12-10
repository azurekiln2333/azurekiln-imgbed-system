const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const express = require('express');
const { createUploadRouter, createUploadRateLimiter } = require('../routes/upload');
const { DEFAULT_COMPRESSION_POLICY } = require('../utils/settings');
const { splitMotionPhoto } = require('../utils/motionPhoto');

const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
const webp = Buffer.from('5249464610000000574542505650382000000000', 'hex');
const avif = Buffer.from('00000018667479706176696600000000617669666d696631', 'hex');
const video = Buffer.from('000000186674797069736f6d0000000069736f6d6d703432', 'hex');
const main = { mount_key: 'main', mount_path: '/main/', api_host: 'https://alist.test', api_token: 'main-token' };
const backup = { mount_key: 'backup', mount_path: '/backup', api_host: 'https://backup.test', api_token: 'backup-token' };
const config = { defaultAlist: { url: 'https://fallback.test', mountPath: '/default', token: 'fallback-token' } };
const md5 = buffer => crypto.createHash('md5').update(buffer).digest('hex');

function motionPhoto() {
    const xmp = Buffer.from(`http://ns.adobe.com/xap/1.0/\0<rdf:Description GCamera:MicroVideo="1" GCamera:MicroVideoOffset="${video.length}"/>`, 'latin1');
    const header = Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0, 0]);
    header.writeUInt16BE(xmp.length + 2, 4);
    return Buffer.concat([header, xmp, Buffer.from([0xff, 0xda, 0, 2, 1, 0xff, 0xd9]), video]);
}

function mockDb({ oldColumns = false, missingVariants = false, backups = [backup], mount = main, failInsert = false, existing = [] } = {}) {
    const statements = [];
    return {
        statements,
        query: async (sql, params = []) => {
            statements.push({ sql, params });
            if (/FROM image_mounts/.test(sql)) {
                if (/m\.is_backup = 1/.test(sql)) return [backups];
                if (/m\.mount_key = \?/.test(sql) && (!mount || params[0] !== mount.mount_key)) return [[]];
                return [mount ? [mount] : []];
            }
            if (/SELECT .* FROM image_images/.test(sql)) return [existing];
            if (/INSERT INTO image_images/.test(sql)) {
                if (failInsert) throw new Error('database unavailable');
                if (oldColumns && sql.includes('original_size')) throw Object.assign(new Error('unknown column'), { code: 'ER_BAD_FIELD_ERROR' });
                return [{ insertId: 1 }];
            }
            if (/UPDATE image_images/.test(sql) && oldColumns && sql.includes('original_size')) {
                throw Object.assign(new Error('unknown column'), { code: 'ER_BAD_FIELD_ERROR' });
            }
            if (/INSERT INTO image_variants/.test(sql) && missingVariants) {
                throw Object.assign(new Error('no variants table'), { code: 'ER_NO_SUCH_TABLE' });
            }
            return [{ affectedRows: 1 }];
        },
    };
}

function mergedPolicy(overrides = {}) {
    const policy = structuredClone(DEFAULT_COMPRESSION_POLICY);
    for (const [key, value] of Object.entries(overrides)) {
        policy[key] = value && typeof value === 'object' ? { ...policy[key], ...value } : value;
    }
    return policy;
}

async function harness(t, options = {}) {
    const db = options.db || mockDb();
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'imgbed-upload-test-'));
    const tasks = [];
    const primary = [];
    const copies = [];
    const archives = [];
    const storage = {
        getToken: async () => 'token',
        uploadFile: async (url, token, remotePath, buffer) => {
            primary.push({ url, token, remotePath, buffer });
            if (options.primaryFails) throw new Error('primary offline');
        },
        uploadToBackup: async (provider, defaults, remotePath, buffer) => {
            copies.push({ provider, defaults, remotePath, buffer });
            if (options.backupThrows && remotePath.endsWith('.thumb.webp')) throw new Error('network error');
            return { success: !(options.backupFails && remotePath.endsWith('.thumb.webp')), message: 'thumb failed' };
        },
    };
    const encoder = {
        transcodeForServer: async () => { throw new Error('transcode should not run'); },
        makeArchive: async (buffer, sniffed) => {
            archives.push({ buffer, sniffed });
            return { buffer: Buffer.from([0xff, 0x0a, 1]), ext: '.jxl', mime: 'image/jxl', warnings: [] };
        },
        ...options.transcode,
    };
    const app = express();
    app.use('/api', createUploadRouter(db, config, (req, res, next) => {
        if (options.unauthenticated) return res.status(401).json({ error: '未提供 Token' });
        req.user = { id: 'u1' };
        req.authType = options.authType || 'jwt';
        req.scopes = new Set(options.scopes || ['upload', 'read', 'write']);
        next();
    }, {
        alist: storage, transcode: encoder,
        getCompressionPolicy: async () => mergedPolicy(options.policy),
        uploadDir: directory, schedule: work => tasks.push(work),
        rateLimit: options.rateLimit, maxRequestSize: options.maxRequestSize,
    }));
    const server = await new Promise(resolve => {
        const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
    });
    const flush = async () => { while (tasks.length) await tasks.shift()(); };
    t.after(async () => {
        await flush();
        await new Promise(resolve => server.close(resolve));
        await fs.rm(directory, { recursive: true, force: true });
    });
    return {
        db, primary, copies, archives, flush, tasks,
        clean: async () => {
            for (let i = 0; i < 100; i += 1) {
                if (!(await fs.readdir(directory)).length) return;
                await new Promise(resolve => setTimeout(resolve, 5));
            }
            assert.deepEqual(await fs.readdir(directory), []);
        },
        abortUpload: async () => {
            const outgoing = http.request(`http://127.0.0.1:${server.address().port}/api/upload`, { method: 'POST', headers: {
                'Content-Type': 'multipart/form-data; boundary=aborted-upload',
            } });
            outgoing.on('error', () => {});
            try {
                outgoing.write(Buffer.concat([Buffer.from('--aborted-upload\r\nContent-Disposition: form-data; name="image"; filename="part.jpg"\r\nContent-Type: image/jpeg\r\n\r\n'), jpeg, Buffer.alloc(64 * 1024)]));
                for (let attempt = 0; attempt < 100; attempt += 1) {
                    const names = await fs.readdir(directory);
                    if (names.length) {
                        if (process.platform !== 'win32') assert.equal((await fs.stat(path.join(directory, names[0]))).mode & 0o777, 0o600);
                        return;
                    }
                    await new Promise(resolve => setTimeout(resolve, 5));
                }
                assert.fail('partial file was not created');
            } finally {
                outgoing.destroy();
                await new Promise(resolve => outgoing.once('close', resolve));
            }
        },
        upload: async (parts = { image: jpeg }, fields = {}, names = {}) => {
            const form = new FormData();
            const entries = Array.isArray(parts) ? parts : Object.entries(parts);
            for (const [name, buffer] of entries) {
                // Deliberately incorrect MIME/filename: only magic bytes count.
                form.append(name, new Blob([buffer], { type: 'application/octet-stream' }), names[name] || `${name}.exe`);
            }
            for (const [name, value] of Object.entries(fields)) form.append(name, typeof value === 'object' ? JSON.stringify(value) : value);
            const endpoint = `http://127.0.0.1:${server.address().port}/api/upload`;
            if (options.headers) {
                // fetch/Undici can rewrite Host. Use a raw HTTP request to test
                // attacker-supplied authority at the actual wire boundary.
                const request = new Request(endpoint, { method: 'POST', body: form });
                const bytes = Buffer.from(await request.arrayBuffer());
                return new Promise((resolve, reject) => {
                    const outgoing = http.request(endpoint, { method: 'POST', headers: {
                        'Content-Type': request.headers.get('content-type'), 'Content-Length': bytes.length, ...options.headers,
                    } }, incoming => {
                        const chunks = [];
                        incoming.on('data', chunk => chunks.push(chunk));
                        incoming.on('end', () => resolve({ status: incoming.statusCode, body: JSON.parse(Buffer.concat(chunks)), headers: new Headers(incoming.headers) }));
                    });
                    outgoing.on('error', reject);
                    outgoing.end(bytes);
                });
            }
            const response = await fetch(endpoint, { method: 'POST', body: form });
            return { status: response.status, body: await response.json(), headers: response.headers };
        },
    };
}

test('client multipart stores named variants before response and backs up every object afterwards', async t => {
    const h = await harness(t, { policy: { live: { mode: 'keep' } } });
    const result = await h.upload({ image: avif, thumb: webp, original: jpeg, live_video: video }, {
        mount_key: 'main', is_private: '1', meta: {
            client_processed: true, original_name: 'IMG_1.jpg', original_size: 10485760,
            width: 4032, height: 3024, is_live: true, archive_requested: true,
        },
    });
    assert.equal(result.status, 200);
    const key = `${md5(avif)}.avif`;
    const hash = md5(avif);
    assert.equal(result.body.image_key, key);
    assert.equal(result.body.upload_path, `/main/users/u1/${key}`);
    assert.equal(result.body.direct_url, result.body.links.url);
    assert.equal(result.body.direct_url.includes('alist.test'), false);
    assert.match(result.body.links.url, new RegExp(`/img/${encodeURIComponent(key)}$`));
    assert.equal(result.body.links.thumb, `${result.body.links.url}?variant=thumb`);
    assert.equal(result.body.links.archive, `${result.body.links.url}?variant=archive`);
    assert.equal(result.body.links.live, `${result.body.links.url}?variant=live`);
    assert.match(result.body.links.markdown, new RegExp(`!\\[IMG_1\\.jpg\\]`));
    assert.match(result.body.links.html, /<img src="http:\/\/127\.0\.0\.1:/);
    assert.equal(result.body.process_mode, 'client');
    assert.equal(result.body.original_size, 10485760);
    assert.equal(result.body.stored_size, avif.length + webp.length + 3 + video.length);
    assert.deepEqual(result.body.variants, {
        thumb: `/img/${key}?variant=thumb`, archive: `/img/${key}?variant=archive`, live: `/img/${key}?variant=live`,
    });
    const imageInsert = h.db.statements.find(item => /INSERT INTO image_images/.test(item.sql));
    assert.deepEqual(imageInsert.params, [key, 'main', `/main/users/u1/${key}`, 1, 'IMG_1.jpg', avif.length,
        'image/avif', 'u1', 10485760, 1, 'client', 4032, 3024]);
    const variantRows = h.db.statements.find(item => /INSERT INTO image_variants/.test(item.sql)).params[0];
    assert.deepEqual(variantRows.map(row => row.slice(0, 3)), [
        [key, 'thumb', `${hash}.thumb.webp`], [key, 'archive', `${hash}.jxl`], [key, 'live', `${hash}.live.mp4`],
    ]);
    assert.equal(h.primary.length, 0);
    assert.equal(h.copies.length, 0);
    assert.equal(h.tasks.length, 1);
    await h.clean();
    await h.flush();
    assert.deepEqual(h.primary.map(item => item.remotePath), [key, `${hash}.thumb.webp`, `${hash}.jxl`, `${hash}.live.mp4`].map(name => `/main/users/u1/${name}`));
    assert.deepEqual(h.copies.map(item => item.remotePath), [key, `${hash}.thumb.webp`, `${hash}.jxl`, `${hash}.live.mp4`].map(name => `/backup/users/u1/${name}`));
    for (const item of h.copies) assert.equal(item.defaults, config.defaultAlist);
    assert.equal(h.db.statements.filter(item => /INSERT INTO image_backups/.test(item.sql)).length, 1);
    assert.ok(h.db.statements.some(item => /SET status = 2/.test(item.sql)));
});

test('token without upload scope is rejected before multer writes temporary files', async t => {
    const h = await harness(t, { authType: 'token', scopes: ['read', 'write'] });
    const { status, body } = await h.upload({ image: jpeg });
    assert.equal(status, 403);
    assert.equal(body.code, 'insufficient_scope');
    assert.match(body.error, /upload/);
    await h.clean();
});

test('legacy single-image upload keeps bytes and uses sniffed extension, not filename', async t => {
    const h = await harness(t);
    const { status, body } = await h.upload({ image: jpeg }, {}, { image: 'malicious.png' });
    assert.equal(status, 200);
    assert.equal(body.image_key, `${md5(jpeg)}.jpg`);
    assert.equal(body.upload_path, `/main/public/${body.image_key}`);
    assert.equal(body.process_mode, 'none');
    assert.equal(body.stored_size, jpeg.length);
    assert.deepEqual(body.variants, { thumb: null, archive: null, live: null });
    await h.flush();
    assert.deepEqual(h.primary[0].buffer, jpeg);
    await h.clean();
});

test('API-token keep policy strips a motion photo by default and records original bytes count', async t => {
    const h = await harness(t, { authType: 'token' });
    const source = motionPhoto();
    const still = splitMotionPhoto(source).still;
    const { status, body } = await h.upload({ image: source });
    assert.equal(status, 200);
    assert.equal(body.image_key, `${md5(still)}.jpg`);
    assert.equal(body.original_size, source.length);
    assert.equal(body.process_mode, 'server');
    assert.equal(body.variants.live, null);
    const row = h.db.statements.find(item => /INSERT INTO image_images/.test(item.sql));
    assert.equal(row.params[9], 1);
    await h.flush();
    assert.deepEqual(h.primary[0].buffer, still);
    assert.match(h.primary[0].buffer.toString('latin1'), /MicroVideo="0"/);
    await h.clean();
});

test('API-token motion keep stores the video and archive.mode always archives stripped source', async t => {
    const h = await harness(t, { authType: 'token', policy: { live: { mode: 'keep' }, archive: { mode: 'always' } } });
    const source = motionPhoto();
    const { body } = await h.upload({ image: source });
    assert.ok(body.variants.live);
    assert.ok(body.variants.archive);
    assert.deepEqual(h.archives[0].buffer, splitMotionPhoto(source).still);
    await h.flush();
    assert.deepEqual(h.primary.at(-1).buffer, video);
    assert.equal(h.copies.length, 3);
});

test('browser encoder fallback preserves original size and supplied live video under keep policy', async t => {
    const h = await harness(t, { policy: { live: { mode: 'keep' } } });
    const still = splitMotionPhoto(motionPhoto()).still;
    const { status, body } = await h.upload({ image: still, live_video: video }, {
        meta: { client_processed: false, original_size: 10485760, is_live: true, warnings: ['encode_failed_passthrough'] },
    });
    assert.equal(status, 200);
    assert.equal(body.original_size, 10485760);
    assert.ok(body.variants.live);
    assert.deepEqual(body.warnings, ['encode_failed_passthrough']);
    await h.flush();
    assert.deepEqual(h.primary[0].buffer, still);
    assert.deepEqual(h.primary[1].buffer, video);
});

test('server_transcode uses policy for legacy clients while client_processed bypasses it', async t => {
    let calls = 0;
    const h = await harness(t, {
        policy: { api_upload_policy: 'server_transcode' },
        transcode: { transcodeForServer: async (buffer, sniffed, policy) => {
            calls += 1;
            assert.deepEqual(buffer, jpeg);
            assert.equal(sniffed.format, 'jpeg');
            assert.equal(policy.api_upload_policy, 'server_transcode');
            return { display: { buffer: avif, width: 640, height: 480 }, thumb: { buffer: webp, width: 480, height: 360 }, warnings: ['test_warning'] };
        } },
    });
    const api = await h.upload();
    assert.equal(api.status, 200);
    assert.equal(api.body.process_mode, 'server');
    assert.equal(api.body.image_key, `${md5(avif)}.avif`);
    assert.deepEqual(api.body.warnings, ['test_warning']);
    const client = await h.upload({ image: avif, thumb: webp }, { meta: { client_processed: true } });
    assert.equal(client.status, 200);
    assert.equal(client.body.process_mode, 'client');
    assert.equal(calls, 1);
    await h.clean();
});

test('archive off and live strip ignore optional parts with the required warning', async t => {
    const h = await harness(t, { policy: { archive: { mode: 'off' }, live: { mode: 'strip' } } });
    const { body } = await h.upload({ image: avif, original: jpeg, live_video: video }, { meta: { client_processed: true } });
    assert.deepEqual(body.variants, { thumb: null, archive: null, live: null });
    assert.deepEqual(body.warnings, ['archive_disabled']);
    assert.equal(h.archives.length, 0);
    await h.flush();
    assert.equal(h.primary.length, 1);
    await h.clean();
});

test('cjxl fallback stores the original under hash.orig.ext and exposes warning', async t => {
    const h = await harness(t, { transcode: { makeArchive: async buffer => ({ buffer, ext: '.orig.jpg', mime: 'image/jpeg', warnings: ['archive_stored_original'] }) } });
    const { body } = await h.upload({ image: avif, original: jpeg }, { meta: { client_processed: true } });
    assert.deepEqual(body.warnings, ['archive_stored_original']);
    await h.flush();
    assert.equal(h.primary[1].remotePath, `/main/public/${md5(avif)}.orig.jpg`);
    assert.deepEqual(h.primary[1].buffer, jpeg);
});

test('QuickTime live parts get .live.mov and video/quicktime MIME', async t => {
    const h = await harness(t, { policy: { live: { mode: 'keep' } } });
    const mov = Buffer.from(video);
    mov.write('qt  ', 8);
    const { body } = await h.upload({ image: avif, live_video: mov }, { meta: { client_processed: true } });
    assert.ok(body.variants.live);
    const rows = h.db.statements.find(item => /INSERT INTO image_variants/.test(item.sql)).params[0];
    assert.equal(rows[0][2], `${md5(avif)}.live.mov`);
    assert.equal(rows[0][4], 'video/quicktime');
});

test('wrong image, thumb, original and live bytes each return Chinese 400 and remove temp files', async t => {
    const h = await harness(t);
    for (const parts of [
        { image: video }, { image: Buffer.from('not an image') },
        { image: jpeg, thumb: jpeg }, { image: jpeg, original: video }, { image: jpeg, live_video: webp },
    ]) {
        const { status, body } = await h.upload(parts);
        assert.equal(status, 400);
        assert.match(body.error, /图片|缩略图|视频/);
        await h.clean();
    }
    assert.equal(h.tasks.length, 0);
});

test('invalid JSON, missing image, unknown fields and duplicate fields are rejected cleanly', async t => {
    const h = await harness(t);
    for (const [parts, fields] of [
        [{ image: jpeg }, { meta: '{invalid' }], [{ image: jpeg }, { meta: '[]' }],
        [{ thumb: webp }, {}], [{ image: jpeg, unknown: jpeg }, {}],
        [[['image', jpeg], ['image', jpeg]], {}],
        [{ image: jpeg }, { mount_key: { invalid: true } }],
        [{ image: jpeg }, { 'meta[999999999]': '1' }],
        [{ image: jpeg }, { 'meta[nested][deeper]': '1' }],
    ]) {
        const { status } = await h.upload(parts, fields);
        assert.equal(status, 400);
        await h.clean();
    }
});

test('per-field thumb and global file-size limits reject oversized requests', async t => {
    const h = await harness(t);
    const thumb = Buffer.concat([webp, Buffer.alloc(2 * 1024 * 1024)]);
    assert.equal((await h.upload({ image: jpeg, thumb })).status, 400);
    await h.clean();
    const tooLarge = Buffer.alloc(50 * 1024 * 1024 + 1, 0);
    tooLarge.set(jpeg);
    assert.equal((await h.upload({ image: tooLarge })).status, 400);
    await h.clean();
    assert.equal(h.tasks.length, 0);
});

test('missing compression columns or variants table gracefully stores display only', async t => {
    for (const db of [mockDb({ oldColumns: true }), mockDb({ missingVariants: true })]) {
        const h = await harness(t, { db });
        const { status, body } = await h.upload({ image: avif, thumb: webp, original: jpeg }, { meta: { client_processed: true } });
        assert.equal(status, 200);
        assert.deepEqual(body.variants, { thumb: null, archive: null, live: null });
        assert.equal(body.stored_size, avif.length);
        assert.ok(body.warnings.includes('compression_schema_unavailable'));
        await h.flush();
        assert.equal(h.primary.length, 1);
        assert.equal(h.copies.length, 1);
        await h.clean();
    }
});

test('backup success covers all variants and a failed object cannot mark the image successful', async t => {
    for (const option of ['backupFails', 'backupThrows']) {
        const h = await harness(t, { [option]: true, policy: { live: { mode: 'keep' } } });
        const { body } = await h.upload({ image: avif, thumb: webp, live_video: video }, { meta: { client_processed: true } });
        assert.equal(body.backup_count, 1);
        await h.flush();
        assert.equal(h.copies.length, 3);
        assert.ok(h.db.statements.some(item => /SET status = 3/.test(item.sql) && item.params[0].includes('.thumb.webp')));
        assert.equal(h.db.statements.some(item => /SET status = 2/.test(item.sql)), false);
    }
});

test('primary outage still attempts every variant and all backup mounts', async t => {
    const h = await harness(t, { primaryFails: true, db: mockDb({ backups: [backup, { ...backup, mount_key: 'second', mount_path: '/second' }] }) });
    await h.upload({ image: avif, thumb: webp }, { meta: { client_processed: true } });
    await h.flush();
    assert.equal(h.primary.length, 2);
    assert.equal(h.copies.length, 4);
    assert.equal(h.db.statements.filter(item => /SET status = 2/.test(item.sql)).length, 2);
    await h.clean();
});

test('invalid mount and database errors clean files; absent default mount uses config', async t => {
    const unavailable = await harness(t, { db: mockDb({ mount: null }) });
    assert.equal((await unavailable.upload({ image: jpeg }, { mount_key: 'no-access' })).status, 400);
    await unavailable.clean();
    const defaults = await unavailable.upload();
    assert.equal(defaults.status, 200);
    assert.equal(defaults.body.upload_path, `/default/public/${md5(jpeg)}.jpg`);
    const failed = await harness(t, { db: mockDb({ failInsert: true }) });
    assert.equal((await failed.upload()).status, 500);
    await failed.clean();
    assert.equal(failed.tasks.length, 0);
});

test('existing images in the same directory update compression metadata and tolerate old columns', async t => {
    const key = `${md5(avif)}.avif`;
    for (const oldColumns of [false, true]) {
        const db = mockDb({ oldColumns, existing: [{ id: 1, mount_key: 'main', upload_path: `/main/public/${key}`, uploader_id: 'u1', status: 1 }] });
        const h = await harness(t, { db });
        const { status, body } = await h.upload({ image: avif, thumb: webp }, { meta: { client_processed: true, is_live: true } });
        assert.equal(status, 200);
        assert.equal(Boolean(body.variants.thumb), !oldColumns);
        assert.ok(db.statements.some(item => /UPDATE image_images SET original_size/.test(item.sql)));
        assert.equal(db.statements.some(item => /INSERT INTO image_images/.test(item.sql)), false);
        await h.clean();
    }
});

test('authentication runs before disk upload and existing keys never cross mount variant paths', async t => {
    const denied = await harness(t, { unauthenticated: true });
    assert.equal((await denied.upload()).status, 401);
    await denied.clean();
    const existing = [{ id: 1, mount_key: 'other', upload_path: '/other/public/file.jpg' }];
    const conflict = await harness(t, { db: mockDb({ existing }) });
    const { status, body } = await conflict.upload({ image: jpeg, thumb: webp }, { meta: { client_processed: true } });
    assert.equal(status, 409);
    assert.equal(body.code, 'image_conflict');
    assert.deepEqual(Object.keys(body).sort(), ['code', 'error']);
    assert.equal(conflict.db.statements.some(item => /INSERT INTO image_variants|UPDATE image_images/.test(item.sql)), false);
    assert.equal(conflict.tasks.length, 0);
    await conflict.clean();
});

test('other owners, deleted images and insert races never mutate metadata, variants or backup work', async t => {
    const key = `${md5(avif)}.avif`;
    for (const row of [
        { image_key: `${md5(avif)}.jpg`, uploader_id: 'u1', status: 1 },
        { uploader_id: 'u2', status: 1 }, { uploader_id: 'u1', status: 0 },
        { uploader_id: 'u2', status: 0 }, { uploader_id: null, status: 1 },
    ]) {
        const db = mockDb({ existing: [{ id: 1, mount_key: 'main', upload_path: `/main/public/${key}`, ...row }] });
        const h = await harness(t, { db });
        const { status, body } = await h.upload({ image: avif, thumb: webp, original: jpeg }, { meta: { client_processed: true } });
        assert.equal(status, 409);
        assert.equal(body.code, 'image_conflict');
        assert.equal(db.statements.some(item => /INSERT INTO|UPDATE /.test(item.sql)), false);
        assert.equal(h.archives.length, 0);
        assert.equal(h.tasks.length, 0);
        await h.clean();
    }
    const db = mockDb();
    const query = db.query;
    db.query = async (sql, params) => {
        if (/INSERT INTO image_images/.test(sql)) throw Object.assign(new Error('duplicate SQL with credentials'), { code: 'ER_DUP_ENTRY' });
        return query(sql, params);
    };
    const h = await harness(t, { db });
    const result = await h.upload();
    assert.equal(result.status, 409);
    assert.equal(JSON.stringify(result.body).includes('SQL'), false);
    assert.equal(h.tasks.length, 0);
    await h.clean();
});

test('metadata shape, range, warning and field validation rejects attacker-controlled values', async t => {
    const h = await harness(t);
    for (const meta of [
        { client_processed: 'true' }, { is_live: 1 }, { archive_requested: [] },
        { original_size: -1 }, { original_size: 50 * 1024 * 1024 + 1 },
        { width: 0x100000000 }, { height: 1.2 }, { original_name: 'a\u0000b.jpg' },
        { original_name: 'x'.repeat(256) }, { original_mime: 'text/html' },
        { display_format: 'html' }, { live_source: 'anything' },
        { warnings: ['<script>'] }, { warnings: Array(33).fill('warning') },
        { warnings: [1] }, { warnings: {} },
    ]) {
        const result = await h.upload({ image: avif }, { meta });
        assert.equal(result.status, 400, JSON.stringify(meta));
        await h.clean();
    }
    assert.equal((await h.upload({ image: avif }, { is_private: 'true' })).status, 400);
    assert.equal((await h.upload({ image: avif }, { unexpected: '1' })).status, 400);
    assert.equal((await h.upload({ image: avif }, { meta: ' '.repeat(16 * 1024 + 1) })).status, 400);
    assert.equal(h.db.statements.some(item => /INSERT INTO image_images/.test(item.sql)), false);
    await h.clean();
});

test('nullable browser metadata remains compatible and original names cannot contain paths or controls', async t => {
    const h = await harness(t);
    const { status } = await h.upload({ image: avif }, { meta: {
        client_processed: true, original_name: '../folder\\photo\u202E.jpg',
        original_mime: 'image/jpeg', display_format: 'avif', width: null, height: null,
        live_source: null, warnings: [], original_size: 1024,
        '__proto__': { client_processed: false },
    } });
    assert.equal(status, 200);
    const params = h.db.statements.find(item => /INSERT INTO image_images/.test(item.sql)).params;
    assert.equal(params[4], '.._folder_photo_.jpg');
    assert.equal(params[11], null);
    assert.equal(params[12], null);
    await h.clean();
});

test('upload rate limits run before disk work, reset, and return Retry-After', async t => {
    let clock = 1000;
    const h = await harness(t, { rateLimit: { max: 1, windowMs: 1000, now: () => clock } });
    assert.equal((await h.upload({ image: Buffer.from('invalid') })).status, 400);
    const blocked = await h.upload();
    assert.equal(blocked.status, 429);
    assert.equal(blocked.body.code, 'upload_rate_limited');
    assert.equal(blocked.headers.get('retry-after'), '1');
    assert.equal(h.tasks.length, 0);
    await h.clean();
    clock += 1001;
    assert.equal((await h.upload()).status, 200);
});

test('IP budgets cannot be bypassed with separate user identities and invalid config does not disable limits', () => {
    const middleware = createUploadRateLimiter({ max: Number.NaN, ipMax: 1 });
    let passed = 0;
    const response = { setHeader() {}, status(value) { this.statusCode = value; return this; }, json(body) { this.body = body; return this; } };
    middleware({ user: { id: 'one' }, ip: '203.0.113.1' }, response, () => { passed += 1; });
    middleware({ user: { id: 'two' }, ip: '203.0.113.1' }, response, () => { passed += 1; });
    assert.equal(passed, 1);
    assert.equal(response.statusCode, 429);
});

test('bounded multipart storage rejects aggregate bytes and cleans partial files', async t => {
    const h = await harness(t, { maxRequestSize: avif.length + webp.length - 1 });
    const result = await h.upload({ image: avif, thumb: webp });
    assert.equal(result.status, 413);
    assert.equal(h.tasks.length, 0);
    await h.clean();
});

test('concurrent admission includes queued background storage and releases after completion', async t => {
    const h = await harness(t);
    assert.equal((await h.upload()).status, 200);
    assert.equal((await h.upload()).status, 200);
    const busy = await h.upload();
    assert.equal(busy.status, 503);
    assert.equal(busy.body.code, 'upload_busy');
    assert.equal(busy.headers.get('retry-after'), '5');
    await h.flush();
    assert.equal((await h.upload()).status, 200);
    await h.clean();
});

test('aborted multipart streams remove private partial files and free admission slots', async t => {
    const h = await harness(t);
    await h.abortUpload();
    await h.clean();
    assert.equal(h.db.statements.length, 0);
    assert.equal((await h.upload()).status, 200);
    assert.equal((await h.upload()).status, 200);
});

test('invalid public authority and internal errors never leak details or create orphan image rows', async t => {
    const poisoned = await harness(t, { headers: { Host: 'evil.example' } });
    assert.equal((await poisoned.upload()).status, 500);
    assert.equal(poisoned.db.statements.length, 0);
    await poisoned.clean();
    const db = mockDb();
    const query = db.query;
    db.query = async (sql, params) => {
        if (/INSERT INTO image_images/.test(sql)) throw Object.assign(new Error('secret database password'), { status: 502 });
        return query(sql, params);
    };
    const h = await harness(t, { db });
    const result = await h.upload();
    assert.equal(result.status, 500);
    assert.deepEqual(result.body, { error: '上传处理失败' });
    await h.clean();
});
