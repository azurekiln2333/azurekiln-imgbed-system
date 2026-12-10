const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const express = require('express');
const jwt = require('jsonwebtoken');
const axios = require('axios');
const alist = require('../utils/alist');
const { authMiddleware, hashToken } = require('../middleware/auth');
const { createImageRouter } = require('../routes/images');
const { createUserRouter } = require('../routes/users');

const CONFIG = {
    jwtSecret: 'ownership-test-secret',
    publicBaseUrl: 'https://images.example',
    defaultAlist: { url: 'https://default.example', mountPath: '/default', token: 'default-token' },
};
const USERS = {
    alice: { id: 'alice', role: 'user' },
    bob: { id: 'bob', role: 'user' },
    admin: { id: 'admin', role: 'admin' },
};
const TOKEN_RECORDS = [
    ['alice-full', 'alice', 'upload,read,write'],
    ['alice-read', 'alice', 'read'],
    ['alice-write', 'alice', 'write'],
    ['alice-upload', 'alice', 'upload'],
    ['admin-full', 'admin', 'upload,read,write'],
];

function auth(name = 'alice', kind = 'jwt') {
    const token = kind === 'token' ? name : jwt.sign(USERS[name], CONFIG.jwtSecret, { expiresIn: '1h' });
    return { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
}

function fixtures() {
    return [
        { id: 1, image_key: 'alice.avif', uploader_id: 'alice', file_size: 100, original_size: 1000, is_private: 0 },
        { id: 2, image_key: 'bob.avif', uploader_id: 'bob', file_size: 200, original_size: 2000, is_private: 1 },
        { id: 3, image_key: 'admin.jpg', uploader_id: 'admin', file_size: 300, original_size: null, is_private: 0 },
        { id: 4, image_key: 'legacy.jpg', uploader_id: null, file_size: 400, original_size: null, is_private: 0 },
        { id: 5, image_key: 'deleted.jpg', uploader_id: 'alice', file_size: 500, original_size: null, status: 0 },
    ].map(row => ({
        mount_key: 'main', status: 1, mime_type: 'image/avif', description: null,
        api_host: 'https://main.example', api_token: 'main-token', main_mount_path: '/main',
        upload_path: `/main/${Number(row.is_private) === 1 ? `users/${row.uploader_id}` : 'public'}/${row.image_key}`,
        ...row,
    }));
}

function createDb(options = {}) {
    const images = fixtures();
    const db = {
        images, statements: [],
        backups: images.map((image, index) => ({ image_key: image.image_key, mount_key: 'backup', status: index % 3 })),
        mounts: options.noMounts ? [] : [
            { mount_key: 'backup', mount_path: '/backup/', api_host: 'https://backup.example', api_token: 'backup-token', is_public: 1 },
            ...(options.twoMounts ? [{ mount_key: 'secondary', mount_path: '/secondary', api_host: 'https://secondary.example', is_public: 1 }] : []),
        ],
    };
    db.variants = images.flatMap(image => ['thumb', 'archive', 'live'].map(variant => {
        const name = `${image.image_key.split('.')[0]}${{ thumb: '.thumb.webp', archive: '.jxl', live: '.live.mp4' }[variant]}`;
        return { image_key: image.image_key, variant, object_name: name, upload_path: image.upload_path.replace(image.image_key, name) };
    }));
    const visible = (sql, params) => {
        let rows = images.filter(image => Number(image.status) === 1);
        if (/uploader_id = \?/.test(sql)) {
            const index = /LIKE \?/.test(sql) ? 2 : /i\.image_key = \?/.test(sql) ? 1 : 0;
            rows = rows.filter(image => image.uploader_id === params[index]);
        }
        if (/LIKE \?/.test(sql)) {
            const term = params[0].slice(1, -1);
            rows = rows.filter(image => image.image_key.includes(term) || image.original_name?.includes(term));
        }
        return rows;
    };
    db.query = async (sql, params = []) => {
        db.statements.push({ sql, params });
        if (/SELECT id, username, role, status FROM users WHERE id/.test(sql)) {
            const user = Object.values(USERS).find(user => user.id === params[0]);
            return [user ? [{ ...user, username: user.id, status: 1 }] : []];
        }
        if (/FROM user_api_tokens/.test(sql)) {
            if (options.legacyScopes && /t\.scopes/.test(sql)) throw Object.assign(new Error('old scopes column'), { code: 'ER_BAD_FIELD_ERROR' });
            const entry = TOKEN_RECORDS.find(([raw]) => hashToken(raw) === params[0]);
            if (!entry) return [[]];
            const [, userId, scopes] = entry;
            return [[{ id: 1, user_id: userId, username: userId, role: USERS[userId].role, status: 1, scopes }]];
        }
        if (/UPDATE user_api_tokens/.test(sql)) return [{ affectedRows: 1 }];
        if (options.failQuery && options.failQuery.test(sql)) throw new Error('database offline');
        if (/FROM image_variants/.test(sql)) {
            if (options.missingVariants) throw Object.assign(new Error('old variants table'), { code: 'ER_NO_SUCH_TABLE' });
            return [db.variants.filter(row => /IN \(\?\)/.test(sql) ? params[0].includes(row.image_key) : row.image_key === params[0])];
        }
        if (/UPDATE image_images SET (status|description)/.test(sql)) {
            const description = /SET description/.test(sql);
            const identity = params[description ? 1 : 0];
            const row = images.find(image => Number(image.status) === 1
                && (description ? image.image_key === identity : String(image.id) === String(identity))
                && (!/uploader_id = \?/.test(sql) || image.uploader_id === params.at(-1)));
            if (!row) return [{ affectedRows: 0 }];
            if (description) row.description = params[0]; else row.status = 0;
            return [{ affectedRows: 1 }];
        }
        if (/COUNT\(\*\) AS total_images/.test(sql)) {
            if (options.oldColumns && /original_size/.test(sql)) throw Object.assign(new Error('old image columns'), { code: 'ER_BAD_FIELD_ERROR' });
            const rows = visible(sql, params);
            const stats = { total_images: rows.length, total_size: rows.reduce((sum, row) => sum + row.file_size, 0), today_uploads: rows.length };
            if (/AS total_original_size/.test(sql)) stats.total_original_size = rows.reduce((sum, row) => sum + (row.original_size ?? row.file_size), 0);
            return [[stats]];
        }
        if (/FROM image_backups b/.test(sql)) {
            const keys = new Set(visible(sql, params).map(row => row.image_key));
            const rows = db.backups.filter(row => keys.has(row.image_key));
            return [[{
                backup_success: rows.filter(row => row.status === 2).length,
                backup_failed: rows.filter(row => row.status === 3).length,
                backup_pending: rows.filter(row => row.status === 0).length,
            }]];
        }
        if (/FROM image_images i/.test(sql)) {
            let rows = visible(sql, params);
            if (/i\.image_key = \?/.test(sql)) rows = rows.filter(row => row.image_key === params[0]);
            if (/COUNT\(\*\) as total/.test(sql)) return [[{ total: rows.length }]];
            if (/LIMIT \? OFFSET \?/.test(sql)) {
                if (options.oldColumns && /i\.original_size/.test(sql)) throw Object.assign(new Error('old image columns'), { code: 'ER_BAD_FIELD_ERROR' });
                rows = rows.slice(params.at(-1), params.at(-1) + params.at(-2));
            }
            return [rows.map(row => ({ ...row }))];
        }
        if (/FROM image_mounts m/.test(sql)) {
            let mounts = db.mounts;
            if (/m\.owner_id = \?/.test(sql)) mounts = mounts.filter(row => row.is_public === 1 || row.owner_id === params.at(-1));
            return [mounts.map(row => ({ ...row }))];
        }
        if (/INSERT INTO image_backups/.test(sql)) {
            let row = db.backups.find(item => item.image_key === params[0] && item.mount_key === params[1]);
            if (!row) { row = { image_key: params[0], mount_key: params[1] }; db.backups.push(row); }
            Object.assign(row, { upload_path: params[2], status: 1, error_msg: null });
            return [{ affectedRows: 1 }];
        }
        if (/UPDATE image_backups SET status/.test(sql)) {
            const failed = /status = 3/.test(sql);
            const row = db.backups.find(item => item.image_key === params[failed ? 1 : 0] && item.mount_key === params[failed ? 2 : 1]);
            Object.assign(row, { status: failed ? 3 : 2, error_msg: failed ? params[0] : null });
            return [{ affectedRows: 1 }];
        }
        if (/as total_users/.test(sql)) return [[{ total_users: 3 }]];
        if (/as total_providers/.test(sql)) return [[{ total_providers: 2 }]];
        if (/as total_mounts/.test(sql)) return [[{ total_mounts: 4 }]];
        if (/as backup_mounts/.test(sql)) return [[{ backup_mounts: 2 }]];
        if (/FROM users ORDER BY id/.test(sql)) return [[{ id: 'alice', username: 'Alice' }]];
        throw new Error(`Unexpected SQL: ${sql}`);
    };
    return db;
}

async function startApp(t, options = {}) {
    const db = createDb(options);
    const external = { downloads: [], copies: [], tokens: [], fileInfo: [] };
    t.mock.method(alist, 'getToken', async (...args) => {
        external.tokens.push(args);
        return options.noToken ? null : 'main-token';
    });
    t.mock.method(alist, 'getFileInfo', async (...args) => {
        external.fileInfo.push(args);
        return options.signed ? { raw_url: `https://signed.example/${encodeURIComponent(args[2])}` } : null;
    });
    t.mock.method(axios, 'get', async (url, request) => {
        external.downloads.push({ url, request });
        if (options.downloadFailure && url.includes('.jxl')) throw new Error('archive unavailable');
        return request.responseType === 'stream'
            ? { headers: { 'content-type': 'image/avif' }, data: Readable.from([Buffer.from('display')]) }
            : { data: Buffer.from(url) };
    });
    t.mock.method(alist, 'uploadToBackup', async (provider, defaults, path, buffer) => {
        external.copies.push({ provider, defaults, path, buffer });
        if (options.uploadThrow && path.endsWith('.thumb.webp')) throw new Error('thumb offline');
        return { success: !(options.uploadFailure && path.endsWith('.jxl')), message: 'archive offline' };
    });
    const app = express();
    app.set('trust proxy', 'loopback');
    app.use(express.json());
    const middleware = authMiddleware(CONFIG, db);
    app.use('/api', createImageRouter(db, options.config || CONFIG, middleware));
    app.use('/api', createUserRouter(db, middleware));
    const server = await new Promise(resolve => {
        const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
    });
    t.after(() => new Promise(resolve => server.close(resolve)));
    return { db, external, base: `http://127.0.0.1:${server.address().port}/api` };
}

for (const [name, kind, ownKey] of [
    ['alice', 'jwt', 'alice.avif'], ['alice-full', 'token', 'alice.avif'], ['admin-full', 'token', 'admin.jpg'],
]) {
    test(`${name} ${kind} lists and counts only its own active images, ignoring mine=0`, async t => {
        const { db, base } = await startApp(t);
        const response = await fetch(`${base}/images?mine=0`, { headers: auth(name, kind) });
        assert.equal(response.status, 200);
        const body = await response.json();
        assert.deepEqual(body.data.map(row => row.image_key), [ownKey]);
        assert.equal(body.total, 1);
        const statsResponse = await fetch(`${base}/stats`, { headers: auth(name, kind) });
        assert.equal(statsResponse.status, 200);
        const stats = await statsResponse.json();
        assert.equal(stats.total_images, 1);
        assert.equal(stats.total_size, ownKey === 'admin.jpg' ? 300 : 100);
        assert.equal(stats.total_original_size, ownKey === 'admin.jpg' ? 300 : 1000);
        for (const field of ['total_users', 'total_providers', 'total_mounts', 'backup_mounts']) assert.equal(stats[field], 0);
        const ownerId = name.startsWith('admin') ? 'admin' : 'alice';
        const queries = db.statements.filter(item => /LIMIT \? OFFSET \?|as total FROM image_images|AS total_images|FROM image_backups b/.test(item.sql));
        assert.equal(queries.length, 4);
        for (const query of queries) {
            assert.match(query.sql, /i.uploader_id = \?/);
            assert.ok(query.params.includes(ownerId));
        }
        assert.equal(db.statements.some(item => /as total_users|as total_providers|as total_mounts/.test(item.sql)), false);
    });
}

test('admin JWT sees all active images and global counts, and mine=1 restricts its page and total', async t => {
    const { base } = await startApp(t);
    const body = await (await fetch(`${base}/images`, { headers: auth('admin') })).json();
    assert.deepEqual(body.data.map(row => row.image_key), ['alice.avif', 'bob.avif', 'admin.jpg', 'legacy.jpg']);
    assert.equal(body.total, 4);
    const mine = await (await fetch(`${base}/images?mine=1`, { headers: auth('admin') })).json();
    assert.deepEqual(mine.data.map(row => row.image_key), ['admin.jpg']);
    assert.equal(mine.total, 1);
    const stats = await (await fetch(`${base}/stats`, { headers: auth('admin') })).json();
    assert.equal(stats.total_images, 4);
    assert.equal(stats.total_size, 1000);
    assert.equal(stats.total_users, 3);
    assert.equal(stats.total_providers, 2);
    assert.equal(stats.total_mounts, 4);
    assert.equal(stats.backup_mounts, 2);
});

test('search and pagination use the same ownership predicate for rows and total', async t => {
    const { base, db } = await startApp(t);
    const response = await fetch(`${base}/images?q=bob&limit=1&page=1`, { headers: auth('alice-full', 'token') });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.total, 0);
    assert.deepEqual(body.data, []);
    const page = db.statements.find(item => /LIMIT \? OFFSET \?/.test(item.sql));
    const count = db.statements.find(item => /as total FROM image_images/.test(item.sql));
    assert.deepEqual(page.params, ['%bob%', '%bob%', 'alice', 1, 0]);
    assert.deepEqual(count.params, ['%bob%', '%bob%', 'alice']);
});

test('legacy columns and scopes do not drop ownership filters during fallback', async t => {
    const { base, db } = await startApp(t, { oldColumns: true, legacyScopes: true, missingVariants: true });
    const body = await (await fetch(`${base}/images`, { headers: auth('alice-full', 'token') })).json();
    assert.deepEqual(body.data.map(row => row.image_key), ['alice.avif']);
    assert.deepEqual(body.data[0].variants, []);
    assert.equal(body.data[0].links.url, 'https://images.example/img/alice.avif');
    const stats = await (await fetch(`${base}/stats`, { headers: auth('alice-full', 'token') })).json();
    assert.equal(stats.total_images, 1);
    assert.equal(stats.total_original_size, 100);
    for (const query of db.statements.filter(item => /LIMIT \? OFFSET \?|AS total_images/.test(item.sql))) {
        assert.match(query.sql, /i.uploader_id = \?/);
        assert.ok(query.params.includes('alice'));
    }
});

for (const [name, kind] of [['alice', 'jwt'], ['alice-full', 'token'], ['admin-full', 'token']]) {
    test(`${name} ${kind} cannot mutate or inspect backups of a non-owned image`, async t => {
        const { base, db, external } = await startApp(t);
        for (const [method, path, body] of [
            ['DELETE', '/images/2'], ['PATCH', '/images/bob.avif', { description: 'stolen' }],
            ['GET', '/images/bob.avif/backups'], ['POST', '/images/bob.avif/backup'],
        ]) {
            const response = await fetch(base + path, { method, headers: auth(name, kind), ...(body ? { body: JSON.stringify(body) } : {}) });
            assert.equal(response.status, 404, `${method} ${path}`);
            assert.deepEqual(await response.json(), { error: '图片不存在' });
        }
        assert.equal(db.images[1].status, 1);
        assert.equal(db.images[1].description, null);
        assert.equal(db.statements.some(item => /FROM image_mounts|FROM image_variants|INSERT INTO image_backups/.test(item.sql)), false);
        assert.equal(external.downloads.length, 0);
        assert.equal(external.copies.length, 0);
    });
}

test('owners can edit, inspect backups and delete, but deleted or unknown images give identical 404s', async t => {
    const { base, db } = await startApp(t);
    const response = await fetch(`${base}/images/alice.avif`, { method: 'PATCH', headers: auth(), body: '{"description":"mine"}' });
    assert.equal(response.status, 200);
    assert.equal(db.images[0].description, 'mine');
    assert.equal((await fetch(`${base}/images/alice.avif/backups`, { headers: auth('alice-read', 'token') })).status, 200);
    assert.equal((await fetch(`${base}/images/1`, { method: 'DELETE', headers: auth('alice-write', 'token') })).status, 200);
    assert.equal(db.images[0].status, 0);
    for (const [method, path] of [
        ['PATCH', '/images/alice.avif'], ['GET', '/images/alice.avif/backups'], ['POST', '/images/alice.avif/backup'],
        ['DELETE', '/images/1'], ['DELETE', '/images/999'], ['GET', '/images/missing.jpg/backups'],
    ]) {
        const response = await fetch(base + path, { method, headers: auth() });
        assert.equal(response.status, 404, `${method} ${path}`);
    }
});

test('admin session can update and delete another user image without owner predicates', async t => {
    const { base, db } = await startApp(t);
    assert.equal((await fetch(`${base}/images/bob.avif`, { method: 'PATCH', headers: auth('admin'), body: '{"description":"admin update"}' })).status, 200);
    assert.equal(db.images[1].description, 'admin update');
    assert.equal((await fetch(`${base}/images/bob.avif/backups`, { headers: auth('admin') })).status, 200);
    assert.equal((await fetch(`${base}/images/2`, { method: 'DELETE', headers: auth('admin') })).status, 200);
    for (const query of db.statements.filter(item => /UPDATE image_images|SELECT mount_key FROM/.test(item.sql))) {
        assert.doesNotMatch(query.sql, /uploader_id = \?/);
    }
});

test('image read/write scope map denies before image queries and scopes are independent', async t => {
    const { base, db } = await startApp(t);
    for (const [token, method, path, scope] of [
        ['alice-upload', 'GET', '/images', 'read'], ['alice-write', 'GET', '/stats', 'read'],
        ['alice-upload', 'GET', '/images/alice.avif/backups', 'read'],
        ['alice-read', 'DELETE', '/images/1', 'write'], ['alice-read', 'PATCH', '/images/alice.avif', 'write'],
        ['alice-read', 'POST', '/images/alice.avif/backup', 'write'],
    ]) {
        const response = await fetch(base + path, { method, headers: auth(token, 'token') });
        assert.equal(response.status, 403, `${token}: ${method} ${path}`);
        assert.deepEqual(await response.json(), { error: `令牌缺少 ${scope} 权限`, code: 'insufficient_scope' });
    }
    assert.equal(db.statements.some(item => /image_images|image_variants|image_mounts|image_backups/.test(item.sql)), false);
    assert.equal((await fetch(`${base}/images`, { headers: auth('alice-read', 'token') })).status, 200);
    assert.equal((await fetch(`${base}/images/alice.avif`, { method: 'PATCH', headers: auth('alice-write', 'token'), body: '{"description":"write-only"}' })).status, 200);
});

test('list links use configured public base, encode keys, escape labels and expose only present extras', async t => {
    const { base, db } = await startApp(t);
    Object.assign(db.images[0], { image_key: 'a b?.avif', original_name: 'name ]"<tag>' });
    const response = await fetch(`${base}/images`, { headers: auth() });
    const row = (await response.json()).data[0];
    assert.equal(row.links.url, 'https://images.example/img/a%20b%3F.avif');
    assert.equal(row.links.thumb, `${row.links.url}?variant=thumb`);
    assert.equal(row.links.archive, null);
    assert.equal(row.links.live, null);
    assert.ok(!row.links.html.includes('<tag>'));
    assert.ok(row.links.html.includes('&quot;'));
    assert.ok(row.links.markdown.includes('\\]'));
    assert.ok(!JSON.stringify(row.links).includes('main.example'));
});

test('list links use trusted forwarded public authority when PUBLIC_BASE_URL is absent', async t => {
    const { base } = await startApp(t, { config: { ...CONFIG, publicBaseUrl: '', publicHosts: 'cdn.example:8443' } });
    const response = await fetch(`${base}/images`, { headers: { ...auth(), 'X-Forwarded-Proto': 'https', 'X-Forwarded-Host': 'cdn.example:8443' } });
    const row = (await response.json()).data[0];
    assert.equal(row.links.url, 'https://cdn.example:8443/img/alice.avif');
});

test('image list rejects unlisted forwarded authorities when no fixed public base exists', async t => {
    const { base } = await startApp(t, { config: { ...CONFIG, publicBaseUrl: '', publicHosts: 'cdn.example:8443' } });
    const response = await fetch(`${base}/images`, { headers: { ...auth(), 'X-Forwarded-Proto': 'https', 'X-Forwarded-Host': 'attacker.example' } });
    assert.equal(response.status, 500);
    assert.deepEqual(await response.json(), { error: '查询失败' });
});

test('manual admin backup copies display and every variant to the uploader directory on all mounts', async t => {
    const { base, db, external } = await startApp(t, { twoMounts: true, signed: true });
    db.backups[1].status = 2;
    const response = await fetch(`${base}/images/bob.avif/backup`, { method: 'POST', headers: auth('admin') });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { success: true, results: [
        { mount_key: 'backup', status: 'success' }, { mount_key: 'secondary', status: 'success' },
    ] });
    const names = ['bob.avif', 'bob.thumb.webp', 'bob.jxl', 'bob.live.mp4'];
    assert.deepEqual(external.copies.map(copy => copy.path), ['/backup', '/secondary'].flatMap(root => names.map(name => `${root}/users/bob/${name}`)));
    assert.equal(external.downloads.length, 4);
    for (const copy of external.copies) {
        assert.equal(copy.defaults, CONFIG.defaultAlist);
        assert.ok(copy.buffer.length > 0);
    }
    assert.equal(external.fileInfo.length, 4);
    assert.ok(external.downloads.every(item => item.url.startsWith('https://signed.example/') && !item.request.headers));
    assert.equal(db.backups.find(item => item.image_key === 'bob.avif' && item.mount_key === 'backup').status, 2);
    assert.equal(db.statements.some(item => /SELECT id, status FROM image_backups/.test(item.sql)), false);
});

test('owner write token can back up public objects and fallback downloads use main-provider authentication', async t => {
    const { base, external } = await startApp(t);
    const response = await fetch(`${base}/images/alice.avif/backup`, { method: 'POST', headers: auth('alice-write', 'token') });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.results[0].status, 'success');
    assert.deepEqual(external.copies.map(copy => copy.path), ['/backup/public/alice.avif', '/backup/public/alice.thumb.webp', '/backup/public/alice.jxl', '/backup/public/alice.live.mp4']);
    assert.deepEqual(external.tokens[0][1], {});
    assert.ok(external.downloads.every(item => item.request.headers.Authorization === 'main-token'));
});

for (const failure of ['downloadFailure', 'uploadFailure', 'uploadThrow']) {
    test(`manual backup ${failure} marks aggregate failed but still attempts the remaining objects and mounts`, async t => {
        const { base, db, external } = await startApp(t, { [failure]: true, twoMounts: true });
        const response = await fetch(`${base}/images/alice.avif/backup`, { method: 'POST', headers: auth() });
        assert.equal(response.status, 200);
        const body = await response.json();
        assert.ok(body.results.every(result => result.status === 'failed' && result.message.length <= 255));
        assert.ok(external.copies.some(copy => copy.path === '/backup/public/alice.live.mp4'));
        assert.ok(external.copies.some(copy => copy.path === '/secondary/public/alice.live.mp4'));
        assert.equal(db.backups.filter(row => row.image_key === 'alice.avif' && row.status === 3).length, 2);
        assert.equal(db.statements.some(item => /SET status = 2/.test(item.sql)), false);
    });
}

test('manual backup without variant schema still copies display; real query failures are not downgraded', async t => {
    const old = await startApp(t, { missingVariants: true });
    const response = await fetch(`${old.base}/images/alice.avif/backup`, { method: 'POST', headers: auth() });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).results[0].status, 'success');
    assert.deepEqual(old.external.copies.map(copy => copy.path), ['/backup/public/alice.avif']);
});

test('manual backup missing mounts, authentication and real database failures return errors', async t => {
    for (const [options, status] of [
        [{ noMounts: true }, 400], [{ noToken: true }, 500], [{ failQuery: /FROM image_variants/ }, 500],
    ]) {
        const h = await startApp(t, options);
        const response = await fetch(`${h.base}/images/alice.avif/backup`, { method: 'POST', headers: auth() });
        assert.equal(response.status, status);
        assert.equal(h.external.copies.length, 0);
    }
});

test('manual backup errors and stored legacy status records cannot disclose signed URLs or credentials', async t => {
    const { base, db } = await startApp(t, { uploadFailure: true });
    const response = await fetch(`${base}/images/alice.avif/backup`, { method: 'POST', headers: auth() });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.results[0].message, '对象备份上传失败');
    db.mounts[0].error_msg = 'https://signed.example/file?secret=token';
    const status = await fetch(`${base}/images/alice.avif/backups`, { headers: auth() });
    assert.equal(status.status, 200);
    assert.equal((await status.json()).data[0].error_msg, '备份失败，请检查存储配置');
});

test('manual backup admission remains occupied while background storage work is running', async t => {
    const { base } = await startApp(t);
    let unblock;
    let markEntered;
    const blocked = new Promise(resolve => { unblock = resolve; });
    const entered = new Promise(resolve => { markEntered = resolve; });
    t.after(() => unblock());
    let first = true;
    t.mock.method(alist, 'getToken', async () => {
        if (first) { first = false; markEntered(); await blocked; }
        return 'main-token';
    });
    const active = fetch(`${base}/images/alice.avif/backup`, { method: 'POST', headers: auth() });
    await entered;
    const concurrent = await fetch(`${base}/images/alice.avif/backup`, { method: 'POST', headers: auth() });
    assert.equal(concurrent.status, 503);
    unblock();
    assert.equal((await active).status, 200);
    assert.equal((await fetch(`${base}/images/alice.avif/backup`, { method: 'POST', headers: auth() })).status, 200);
});

test('manual backup rate limits reject repeated work before further image queries', async t => {
    const { base, db } = await startApp(t, { noMounts: true });
    for (let i = 0; i < 5; i++) assert.equal((await fetch(`${base}/images/alice.avif/backup`, { method: 'POST', headers: auth() })).status, 400);
    const before = db.statements.filter(row => /FROM image_images/.test(row.sql)).length;
    const limited = await fetch(`${base}/images/alice.avif/backup`, { method: 'POST', headers: auth() });
    assert.equal(limited.status, 429); assert.equal((await limited.json()).code, 'rate_limited');
    assert.equal(db.statements.filter(row => /FROM image_images/.test(row.sql)).length, before);
});

test('user management rejects every API token method before any user-table query', async t => {
    const { base, db } = await startApp(t);
    for (const [method, path] of [['GET', '/users'], ['POST', '/users'], ['PUT', '/users/bob/status'], ['DELETE', '/users/bob']]) {
        const response = await fetch(base + path, { method, headers: auth('admin-full', 'token') });
        assert.equal(response.status, 403);
        assert.deepEqual(await response.json(), { error: '该接口仅限登录会话调用', code: 'token_not_allowed' });
    }
    assert.equal(db.statements.some(item => /FROM users ORDER BY|INSERT INTO users|UPDATE users|DELETE FROM users/.test(item.sql)), false);
    assert.equal((await fetch(`${base}/users`, { headers: auth('admin') })).status, 200);
});
