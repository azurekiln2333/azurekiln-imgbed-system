const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const express = require('express');
const axios = require('axios');
const alist = require('../utils/alist');
const { createImageRouter } = require('../routes/images');

const CONFIG = {
    publicBaseUrl: 'https://public.example',
    defaultAlist: { url: 'https://default.example', mountPath: '/default', username: '', password: '' },
};
const KEY = 'photo.avif';

function schemaError(code = 'ER_NO_SUCH_TABLE') {
    return Object.assign(new Error('schema not migrated'), { code });
}

function createDb(options = {}) {
    const db = { statements: [] };
    const image = options.image === undefined ? {
        upload_path: `/mount/users/uid_1/${KEY}`, mime_type: 'image/avif', mount_key: 'main',
        api_host: 'https://provider.example', mount_path: '/mount', api_token: null,
    } : options.image;
    db.query = async (sql, params = []) => {
        db.statements.push({ sql, params });
        if (options.error) throw options.error;
        if (/FROM image_variants/.test(sql)) {
            if (options.variantError) throw options.variantError;
            if (/WHERE image_key IN/.test(sql)) return [options.variantRows || []];
            const variant = options.variants?.[params[1]];
            return [variant ? [variant] : []];
        }
        if (/UPDATE image_images SET last_accessed_at/.test(sql)) return [{ affectedRows: 1 }];
        if (/LIMIT \? OFFSET \?/.test(sql)) {
            if (options.columnError && /i\.original_size/.test(sql)) throw options.columnError;
            return [(options.rows || []).map(row => {
                if (/i\.original_size/.test(sql)) return { ...row };
                const { original_size, is_live, process_mode, width, height, ...legacy } = row;
                return legacy;
            })];
        }
        if (/COUNT\(\*\) as total FROM image_images/.test(sql)) return [[{ total: options.total ?? options.rows?.length ?? 0 }]];
        if (/COUNT\(\*\) AS total_images/.test(sql)) {
            if (options.columnError && /COALESCE\(original_size/.test(sql)) throw options.columnError;
            const stats = { total_images: 3, total_size: 1000, today_uploads: 1 };
            if (/total_original_size/.test(sql)) stats.total_original_size = 5000;
            return [[stats]];
        }
        if (/FROM image_backups/.test(sql)) return [[{ backup_success: 2, backup_failed: 1, backup_pending: null }]];
        if (/as total_users/.test(sql)) return [[{ total_users: 4 }]];
        if (/as total_providers/.test(sql)) return [[{ total_providers: 2 }]];
        if (/as backup_mounts/.test(sql)) return [[{ backup_mounts: 1 }]];
        if (/as total_mounts/.test(sql)) return [[{ total_mounts: 3 }]];
        if (/FROM image_images i/.test(sql)) return [image ? [image] : []];
        throw new Error(`Unexpected SQL: ${sql}`);
    };
    return db;
}

async function startApp(t, db) {
    const external = { downloads: [], fileInfo: [], tokens: [] };
    t.mock.method(axios, 'get', async (url, options) => {
        external.downloads.push({ url, options });
        return { headers: { 'content-type': 'image/avif' }, data: Readable.from([Buffer.from('stored object')]) };
    });
    t.mock.method(alist, 'getFileInfo', async (...args) => {
        external.fileInfo.push(args);
        return null;
    });
    t.mock.method(alist, 'getToken', async (...args) => {
        external.tokens.push(args);
        return 'resolved-token';
    });
    const auth = (req, res, next) => {
        if (req.headers.authorization !== 'Bearer test') return res.status(401).json({ error: '未提供 Token' });
        req.user = { id: 'uid_1', role: 'admin' };
        req.authType = 'jwt';
        next();
    };
    const app = express();
    app.use(express.json());
    app.use('/api', createImageRouter(db, CONFIG, auth));
    const server = await new Promise(resolve => {
        const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
    });
    t.after(() => new Promise(resolve => server.close(resolve)));
    return { base: `http://127.0.0.1:${server.address().port}/api`, external };
}

const AUTH = { Authorization: 'Bearer test' };

test('display image and direct URLs keep their existing paths without a variant lookup', async t => {
    const db = createDb();
    const { base, external } = await startApp(t, db);
    const direct = await fetch(`${base}/direct/${KEY}`);
    assert.equal(direct.status, 200);
    assert.deepEqual(await direct.json(), { success: true, url: `https://provider.example/d/mount/users/uid_1/${KEY}` });
    const response = await fetch(`${base}/img/${KEY}`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'image/avif');
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(await response.text(), 'stored object');
    assert.equal(external.downloads[0].url, `https://provider.example/d/mount/users/uid_1/${KEY}`);
    const request = external.downloads[0].options;
    assert.equal(request.responseType, 'stream');
    assert.equal(request.timeout, 15000);
    assert.equal(request.maxContentLength, 64 * 1024 * 1024);
    assert.equal(request.maxRedirects, 3);
    assert.equal(request.proxy, false);
    assert.equal(typeof request.beforeRedirect, 'function');
    assert.equal(db.statements.some(item => /image_variants/.test(item.sql)), false);
    assert.equal(db.statements.filter(item => /last_accessed_at/.test(item.sql)).length, 2);
});

for (const [variant, path, mime] of [
    ['thumb', '/mount/users/uid_1/photo.thumb.webp', 'image/webp'],
    ['archive', '/mount/users/uid_1/photo.jxl', 'image/jxl'],
    ['live', '/mount/users/uid_1/photo.live.mp4', 'video/mp4'],
    ['live', '/mount/users/uid_1/photo.live.mov', 'video/quicktime'],
]) {
    test(`${variant} serves its stored path and MIME (${mime}) through the image provider`, async t => {
        const db = createDb({ variants: { [variant]: { upload_path: path, mime_type: mime } } });
        const { base, external } = await startApp(t, db);
        const response = await fetch(`${base}/img/${KEY}?variant=${variant}`);
        assert.equal(response.status, 200);
        assert.equal(response.headers.get('content-type'), mime);
        assert.equal(await response.text(), 'stored object');
        assert.equal(external.downloads[0].url, `https://provider.example/d${path}`);
        const lookup = db.statements.find(item => /FROM image_variants/.test(item.sql));
        assert.deepEqual(lookup.params, [KEY, variant]);
        assert.match(lookup.sql, /i.status = 1/);
        const direct = await fetch(`${base}/direct/${KEY}?variant=${variant}`);
        assert.deepEqual(await direct.json(), { success: true, url: `https://provider.example/d${path}` });
    });
}

test('variant URL resolution reuses provider API tokens and raw signed URLs', async t => {
    const path = '/private/photo.live.mp4';
    const db = createDb({
        image: { upload_path: '/private/photo.avif', api_host: 'https://provider.example', api_token: 'provider-token' },
        variants: { live: { upload_path: path, mime_type: 'video/mp4' } },
    });
    const { base } = await startApp(t, db);
    t.mock.method(alist, 'getFileInfo', async (...args) => {
        assert.deepEqual(args, ['https://provider.example', 'provider-token', path, false]);
        return { raw_url: 'https://signed.example/video?sign=123' };
    });
    const response = await fetch(`${base}/direct/${KEY}?variant=live`);
    assert.deepEqual(await response.json(), { success: true, url: 'https://signed.example/video?sign=123' });
});

test('variant URL resolution reuses provider login credentials', async t => {
    const db = createDb({
        image: { upload_path: '/mount/photo.avif', api_host: 'https://provider.example', alist_username: 'alice', alist_password: 'secret' },
        variants: { archive: { upload_path: '/mount/photo.orig.jpg', mime_type: 'image/jpeg' } },
    });
    const { base, external } = await startApp(t, db);
    const response = await fetch(`${base}/direct/${KEY}?variant=archive`);
    assert.deepEqual(await response.json(), { success: true, url: 'https://provider.example/d/mount/photo.orig.jpg' });
    assert.deepEqual(external.tokens[0], [
        { api_host: 'https://provider.example', api_token: undefined, alist_username: 'alice', alist_password: 'secret' },
        {},
    ]);
    assert.deepEqual(external.fileInfo[0], ['https://provider.example', 'resolved-token', '/mount/photo.orig.jpg', false]);
});

test('variant URLs retain the stored path when using the default provider', async t => {
    const db = createDb({
        image: { api_host: null, mount_key: 'default' },
        variants: { thumb: { upload_path: '/default/public/photo.thumb.webp', mime_type: 'image/webp' } },
    });
    const { base } = await startApp(t, db);
    const response = await fetch(`${base}/direct/${KEY}?variant=thumb`);
    assert.deepEqual(await response.json(), { success: true, url: 'https://default.example/d/default/public/photo.thumb.webp' });
});

test('missing thumbnails fall back to the display object on both endpoints', async t => {
    const db = createDb();
    const { base, external } = await startApp(t, db);
    const response = await fetch(`${base}/img/${KEY}?variant=thumb`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'image/avif');
    assert.equal(await response.text(), 'stored object');
    assert.equal(external.downloads[0].url, `https://provider.example/d/mount/users/uid_1/${KEY}`);
    const direct = await fetch(`${base}/direct/${KEY}?variant=thumb`);
    assert.equal((await direct.json()).url, `https://provider.example/d/mount/users/uid_1/${KEY}`);
});

for (const code of ['ER_NO_SUCH_TABLE', 'ER_BAD_FIELD_ERROR']) {
    test(`unmigrated variants (${code}) fall back only for thumbnails`, async t => {
        const db = createDb({ variantError: schemaError(code) });
        const { base, external } = await startApp(t, db);
        for (const endpoint of ['img', 'direct']) {
            const thumb = await fetch(`${base}/${endpoint}/${KEY}?variant=thumb`);
            assert.equal(thumb.status, 200);
            await thumb.text();
            for (const variant of ['archive', 'live']) {
                const missing = await fetch(`${base}/${endpoint}/${KEY}?variant=${variant}`);
                assert.equal(missing.status, 404);
                assert.equal((await missing.json()).error, '图片不存在');
            }
        }
        assert.equal(external.downloads.length, 1);
    });
}

test('missing archive and live variants return 404 without fetching the display object', async t => {
    const db = createDb();
    const { base, external } = await startApp(t, db);
    for (const endpoint of ['img', 'direct']) {
        for (const variant of ['archive', 'live']) {
            const response = await fetch(`${base}/${endpoint}/${KEY}?variant=${variant}`);
            assert.equal(response.status, 404);
        }
    }
    assert.equal(external.downloads.length, 0);
    assert.equal(db.statements.some(item => /UPDATE/.test(item.sql)), false);
});

test('unknown, empty, repeated and object variants return 400 before any database calls', async t => {
    const db = createDb();
    const { base } = await startApp(t, db);
    for (const endpoint of ['img', 'direct']) {
        for (const query of ['variant=display', 'variant=', 'variant=THUMB', 'variant=thumb&variant=live', 'variant[name]=thumb']) {
            const response = await fetch(`${base}/${endpoint}/${KEY}?${query}`);
            assert.equal(response.status, 400, `${endpoint}?${query}`);
        }
    }
    assert.equal(db.statements.length, 0);
});

test('legacy records without a stored path are 404 instead of building paths from keys', async t => {
    const db = createDb({ image: { api_host: 'https://provider.example', mount_path: '/old folder' } });
    const { base, external } = await startApp(t, db);
    for (const endpoint of ['img', 'direct']) {
        const response = await fetch(`${base}/${endpoint}/old.jpg`);
        assert.equal(response.status, 404);
        assert.deepEqual(await response.json(), { error: '图片不存在' });
    }
    assert.equal(external.downloads.length, 0);
});

test('unknown and deleted links never fall back to the default mount', async t => {
    const db = createDb({ image: null });
    const { base, external } = await startApp(t, db);
    for (const endpoint of ['img', 'direct']) {
        for (const query of ['', '?variant=thumb', '?variant=archive']) {
            const response = await fetch(`${base}/${endpoint}/old.jpg${query}`);
            assert.equal(response.status, 404);
            assert.deepEqual(await response.json(), { error: '图片不存在' });
        }
    }
    assert.equal(external.downloads.length, 0);
    assert.equal(external.fileInfo.length, 0);
    assert.equal(db.statements.some(row => /UPDATE/.test(row.sql)), false);
});

test('provider file info failures still fall back to its download URL', async t => {
    const db = createDb({
        image: { api_host: 'https://provider.example', api_token: 'token' },
        variants: { thumb: { upload_path: '/photo.thumb.webp', mime_type: 'image/webp' } },
    });
    const { base } = await startApp(t, db);
    t.mock.method(alist, 'getFileInfo', async () => { throw new Error('provider unavailable'); });
    const response = await fetch(`${base}/direct/${KEY}?variant=thumb`);
    assert.equal((await response.json()).url, 'https://provider.example/d/photo.thumb.webp');
});

test('real variant query errors return 500 instead of being treated as an old schema', async t => {
    const { base, external } = await startApp(t, createDb({ variantError: new Error('offline') }));
    for (const endpoint of ['img', 'direct']) {
        const response = await fetch(`${base}/${endpoint}/${KEY}?variant=thumb`);
        assert.equal(response.status, 500);
        await response.text();
    }
    assert.equal(external.downloads.length, 0);
});

test('direct lookup failures never expose error details or manufacture storage URLs', async t => {
    const { base } = await startApp(t, createDb({ error: new Error('offline password=secret') }));
    const response = await fetch(`${base}/direct/old.jpg`);
    assert.equal(response.status, 500);
    assert.deepEqual(await response.json(), { error: '图片读取失败' });
});

test('image lists include compression fields and use one batched variant query per page', async t => {
    const rows = [
        { id: 1, image_key: KEY, original_size: 5000, is_live: 1, process_mode: 'client', width: 4032, height: 3024 },
        { id: 2, image_key: 'old.jpg', original_size: null, is_live: 0, process_mode: null, width: null, height: null },
    ];
    const db = createDb({
        rows, total: 8,
        variantRows: [
            { image_key: KEY, variant: 'live' }, { image_key: KEY, variant: 'thumb' },
            { image_key: KEY, variant: 'thumb' }, { image_key: KEY, variant: 'unknown' },
        ],
    });
    const { base } = await startApp(t, db);
    const response = await fetch(`${base}/images?page=2&limit=2&q=photo`, { headers: AUTH });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.deepEqual(body.data.map(({ links, ...row }) => row), [{ ...rows[0], variants: ['thumb', 'live'] }, { ...rows[1], variants: [] }]);
    assert.deepEqual(body.data[0].links, {
        url: 'https://public.example/img/photo.avif',
        thumb: 'https://public.example/img/photo.avif?variant=thumb',
        archive: null,
        live: 'https://public.example/img/photo.avif?variant=live',
        markdown: '![photo.avif](https://public.example/img/photo.avif)',
        html: '<img src="https://public.example/img/photo.avif" alt="photo.avif">',
        bbcode: '[img]https://public.example/img/photo.avif[/img]',
    });
    assert.equal(body.data[1].links.thumb, 'https://public.example/img/old.jpg?variant=thumb');
    assert.equal(body.data[1].links.archive, null);
    assert.equal(body.total, 8);
    assert.equal(body.page, 2);
    assert.equal(body.pages, 4);
    const query = db.statements.find(item => /LIMIT \? OFFSET \?/.test(item.sql));
    assert.deepEqual(query.params, ['%photo%', '%photo%', 2, 2]);
    const variants = db.statements.filter(item => /FROM image_variants/.test(item.sql));
    assert.equal(variants.length, 1);
    assert.deepEqual(variants[0].params, [[KEY, 'old.jpg']]);
});

for (const code of ['ER_NO_SUCH_TABLE', 'ER_BAD_FIELD_ERROR']) {
    test(`image lists tolerate missing columns and variants (${code})`, async t => {
        const db = createDb({
            rows: [{ id: 1, image_key: 'old.jpg', file_size: 500 }],
            columnError: schemaError(code), variantError: schemaError(code),
        });
        const { base } = await startApp(t, db);
        const response = await fetch(`${base}/images`, { headers: AUTH });
        assert.equal(response.status, 200);
        const body = await response.json();
        assert.deepEqual(body.data.map(({ links, ...row }) => row), [{
            id: 1, image_key: 'old.jpg', file_size: 500, variants: [],
            is_live: 0, original_size: null, process_mode: null, width: null, height: null,
        }]);
        assert.equal(body.data[0].links.url, 'https://public.example/img/old.jpg');
        assert.equal(body.data[0].links.thumb, 'https://public.example/img/old.jpg?variant=thumb');
        assert.equal(db.statements.filter(item => /LIMIT \? OFFSET \?/.test(item.sql)).length, 2);
    });
}

test('empty image pages do not query variants', async t => {
    const db = createDb();
    const { base } = await startApp(t, db);
    const response = await fetch(`${base}/images`, { headers: AUTH });
    assert.deepEqual((await response.json()).data, []);
    assert.equal(db.statements.some(item => /FROM image_variants/.test(item.sql)), false);
});

test('image list query errors other than missing schema still fail', async t => {
    const db = createDb({ rows: [{ image_key: KEY }], variantError: new Error('offline') });
    const { base } = await startApp(t, db);
    const response = await fetch(`${base}/images`, { headers: AUTH });
    assert.equal(response.status, 500);
});

test('stats add original byte totals and preserve existing counts', async t => {
    const db = createDb();
    const { base } = await startApp(t, db);
    const response = await fetch(`${base}/stats`, { headers: AUTH });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
        total_images: 3, total_size: 1000, total_original_size: 5000, today_uploads: 1,
        backup_success: 2, backup_failed: 1, backup_pending: 0,
        total_users: 4, total_providers: 2, total_mounts: 3, backup_mounts: 1,
    });
    assert.match(db.statements[0].sql, /SUM\(COALESCE\(original_size, file_size\)\)/);
});

test('legacy stats fall back to stored bytes when original_size is unavailable', async t => {
    const db = createDb({ columnError: schemaError('ER_BAD_FIELD_ERROR') });
    const { base } = await startApp(t, db);
    const response = await fetch(`${base}/stats`, { headers: AUTH });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.total_original_size, 1000);
    assert.equal(body.total_size, 1000);
    assert.equal(db.statements.filter(item => /AS total_images/.test(item.sql)).length, 2);
});

test('stats do not hide non-schema errors', async t => {
    const { base } = await startApp(t, createDb({ error: new Error('offline') }));
    assert.equal((await fetch(`${base}/stats`, { headers: AUTH })).status, 500);
});

test('image lists clamp expensive limits/pages and reject structured searches', async t => {
    const db = createDb();
    const { base } = await startApp(t, db);
    const response = await fetch(`${base}/images?page=999999999999&limit=999999999999`, { headers: AUTH });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.limit, 100); assert.equal(body.page, 1000000);
    const page = db.statements.find(row => /LIMIT \? OFFSET \?/.test(row.sql));
    assert.deepEqual(page.params, [100, 99999900]);
    const before = db.statements.length;
    for (const query of ['q[password]=secret', 'page[toString]=bad', 'limit[toString][value]=1', 'page=1&page=2', 'page=-1']) {
        assert.equal((await fetch(`${base}/images?${query}`, { headers: AUTH })).status, 400);
    }
    assert.equal(db.statements.length, before);
});

test('lists and stats still require authentication', async t => {
    const db = createDb();
    const { base } = await startApp(t, db);
    assert.equal((await fetch(`${base}/images`)).status, 401);
    assert.equal((await fetch(`${base}/stats`)).status, 401);
    assert.equal(db.statements.length, 0);
});
