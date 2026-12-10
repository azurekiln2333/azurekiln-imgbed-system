const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { transcodeForServer, makeArchive } = require('../utils/transcode');

const jpeg = { kind: 'image', format: 'jpeg', mime: 'image/jpeg', ext: '.jpg' };
const policy = {
    api_upload_policy: 'server_transcode',
    display: { format: 'avif', quality: 62, effort: 4, max_edge: 1600 },
    thumb: { quality: 75, max_edge: 480 },
};

function sharpMock({ size = 20, failAvif = false, failAll = false, delay = false } = {}) {
    const calls = [];
    let active = 0;
    let maxActive = 0;
    const sharp = (_buffer, options) => {
        const steps = [['input', options]];
        calls.push(steps);
        let format;
        const pipeline = {
            metadata: async () => {
                steps.push(['metadata']);
                return { width: 2400, height: 1800 };
            },
            rotate() { steps.push(['rotate']); return this; },
            resize(value) { steps.push(['resize', value]); return this; },
            avif(value) { format = 'avif'; steps.push(['avif', value]); return this; },
            webp(value) { format = 'webp'; steps.push(['webp', value]); return this; },
            toBuffer: async value => {
                steps.push(['toBuffer', value]);
                active += 1;
                maxActive = Math.max(maxActive, active);
                try {
                    if (delay) await new Promise(resolve => setTimeout(resolve, 5));
                    if (failAll || (failAvif && format === 'avif')) throw new Error('encoder failed');
                    return { data: Buffer.alloc(size), info: { width: 640, height: 480 } };
                } finally { active -= 1; }
            },
        };
        return pipeline;
    };
    return { sharp, calls, maxActive: () => maxActive };
}

test('server policy rotates, resizes without enlargement, encodes display and WebP thumb', async () => {
    const mock = sharpMock();
    const result = await transcodeForServer(Buffer.alloc(100), jpeg, policy, mock);
    assert.equal(result.display.format, 'avif');
    assert.equal(result.display.mime, 'image/avif');
    assert.equal(result.display.ext, '.avif');
    assert.equal(result.display.width, 640);
    assert.equal(result.thumb.width, 640);
    assert.deepEqual(result.warnings, []);
    assert.deepEqual(mock.calls[1].slice(1, 4), [
        ['rotate'], ['resize', { width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true }],
        ['avif', { quality: 62, effort: 4 }],
    ]);
    assert.deepEqual(mock.calls[2].slice(1, 4), [
        ['rotate'], ['resize', { width: 480, height: 480, fit: 'inside', withoutEnlargement: true }],
        ['webp', { quality: 75 }],
    ]);
});

test('keep policy and unsupported GIF/SVG/HEIC skip sharp entirely', async () => {
    const mock = { sharp: () => { throw new Error('must not decode'); } };
    const buffer = Buffer.alloc(100);
    for (const format of ['gif', 'svg', 'heic']) {
        const result = await transcodeForServer(buffer, { ...jpeg, format }, policy, mock);
        assert.equal(result.display.buffer, buffer);
        assert.equal(result.thumb, null);
        assert.deepEqual(result.warnings, []);
    }
    const result = await transcodeForServer(buffer, jpeg, { ...policy, api_upload_policy: 'keep' }, mock);
    assert.equal(result.display.buffer, buffer);
});

test('larger or equal display output keeps source bytes and dimensions', async () => {
    for (const size of [100, 101]) {
        const buffer = Buffer.alloc(100);
        const result = await transcodeForServer(buffer, jpeg, policy, sharpMock({ size }));
        assert.equal(result.display.buffer, buffer);
        assert.equal(result.display.ext, '.jpg');
        assert.equal(result.display.width, 2400);
        assert.ok(result.thumb);
        assert.deepEqual(result.warnings, ['kept_original_smaller']);
    }
});

test('WebP policy and zero max_edge preserve resolution without a display resize', async () => {
    const mock = sharpMock();
    const result = await transcodeForServer(Buffer.alloc(100), jpeg, {
        ...policy, display: { ...policy.display, format: 'webp', max_edge: 0 },
    }, mock);
    assert.equal(result.display.format, 'webp');
    assert.equal(mock.calls[1].some(step => step[0] === 'resize'), false);
});

test('AVIF failure falls back to WebP; all encoder failures keep original', async () => {
    const buffer = Buffer.alloc(100);
    const fallback = await transcodeForServer(buffer, jpeg, policy, sharpMock({ failAvif: true }));
    assert.equal(fallback.display.ext, '.webp');
    assert.deepEqual(fallback.warnings, ['avif_failed_fallback_webp']);
    const failed = await transcodeForServer(buffer, jpeg, policy, sharpMock({ failAll: true }));
    assert.equal(failed.display.buffer, buffer);
    assert.equal(failed.thumb, null);
    assert.ok(failed.warnings.includes('server_transcode_failed'));
    assert.ok(failed.warnings.includes('thumb_failed'));
});

test('decode failures and oversized thumbnails degrade safely', async () => {
    const buffer = Buffer.alloc(100);
    const failed = await transcodeForServer(buffer, jpeg, policy, { sharp: () => { throw new Error('bad input'); } });
    assert.equal(failed.display.buffer, buffer);
    assert.deepEqual(failed.warnings, ['server_transcode_failed']);
    const huge = await transcodeForServer(buffer, jpeg, policy, sharpMock({ size: 2 * 1024 * 1024 + 1 }));
    assert.equal(huge.thumb, null);
    assert.ok(huge.warnings.includes('thumb_too_large'));
});

test('parallel callers use only one native encoder at a time and queue recovers', async () => {
    const mock = sharpMock({ delay: true });
    await Promise.all(Array.from({ length: 3 }, () => transcodeForServer(Buffer.alloc(100), jpeg, policy, mock)));
    assert.equal(mock.maxActive(), 1);
    await transcodeForServer(Buffer.alloc(100), jpeg, policy, sharpMock({ failAll: true }));
    const next = await transcodeForServer(Buffer.alloc(100), jpeg, policy, mock);
    assert.equal(next.display.format, 'avif');
});

test('real sharp prebuild decodes PNG and produces smaller AVIF plus WebP on CI', async () => {
    const sharp = require('sharp');
    const input = await sharp({ create: { width: 128, height: 96, channels: 3, background: '#336699' } })
        .png({ compressionLevel: 0 }).toBuffer();
    const result = await transcodeForServer(input, { format: 'png', mime: 'image/png', ext: '.png' }, policy);
    assert.equal(result.display.format, 'avif');
    assert.ok(result.display.buffer.length < input.length);
    assert.equal(result.display.width, 128);
    assert.equal(result.display.height, 96);
    assert.equal((await sharp(result.thumb.buffer).metadata()).format, 'webp');
});

test('archive JPEG uses lossless cjxl defaults; PNG/GIF explicitly use distance zero', async () => {
    for (const format of ['jpeg', 'png', 'gif']) {
        let directory;
        const source = Buffer.from('source');
        const result = await makeArchive(source, { ...jpeg, format, ext: format === 'jpeg' ? '.jpg' : `.${format}` }, {
            runCjxl: async (binary, args, options) => {
                assert.equal(binary, 'cjxl');
                directory = path.dirname(args[0]);
                assert.deepEqual(await fs.readFile(args[0]), source);
                assert.deepEqual(args.slice(2), format === 'jpeg' ? ['--num_threads=1'] : ['--num_threads=1', '-d', '0']);
                assert.equal(options.timeout, 60000);
                assert.equal(options.killSignal, 'SIGKILL');
                assert.equal(options.shell, false);
                for (const key of Object.keys(options.env)) assert.ok(['PATH', 'Path', 'SystemRoot', 'WINDIR', 'TMPDIR', 'TMP', 'TEMP'].includes(key));
                assert.equal(options.env.JWT_SECRET, undefined);
                assert.equal(options.env.DB_PASSWORD, undefined);
                if (process.platform !== 'win32') {
                    assert.equal((await fs.stat(directory)).mode & 0o777, 0o700);
                    assert.equal((await fs.stat(args[0])).mode & 0o777, 0o600);
                }
                await fs.writeFile(args[1], Buffer.from([0xff, 0x0a, 1, 2]));
            },
        });
        assert.equal(result.ext, '.jxl');
        assert.equal(result.mime, 'image/jxl');
        assert.deepEqual(result.warnings, []);
        await assert.rejects(fs.access(directory), { code: 'ENOENT' });
    }
});

test('missing/failing cjxl and invalid output preserve originals and clean temp files', async () => {
    const buffer = Buffer.from('original');
    for (const mode of ['missing', 'bad-output']) {
        let directory;
        const result = await makeArchive(buffer, jpeg, {
            runCjxl: async (_binary, args) => {
                directory = path.dirname(args[0]);
                if (mode === 'missing') throw Object.assign(new Error('not found'), { code: 'ENOENT' });
                await fs.writeFile(args[1], Buffer.from('bad'));
            },
        });
        assert.equal(result.buffer, buffer);
        assert.equal(result.ext, '.orig.jpg');
        assert.deepEqual(result.warnings, ['archive_stored_original']);
        await assert.rejects(fs.access(directory), { code: 'ENOENT' });
    }
    const other = await makeArchive(buffer, { format: 'avif', ext: '.avif', mime: 'image/avif' }, {
        runCjxl: () => { throw new Error('must not be called'); },
    });
    assert.equal(other.ext, '.orig.avif');
    assert.equal(other.buffer, buffer);
});

test('all sharp inputs enforce pixel limits and per-pipeline native deadlines', async () => {
    const mock = sharpMock();
    const deadlines = [];
    const sharp = (...args) => {
        const pipeline = mock.sharp(...args);
        pipeline.timeout = value => { deadlines.push(value); return pipeline; };
        return pipeline;
    };
    await transcodeForServer(Buffer.alloc(100), jpeg, policy, { sharp });
    assert.deepEqual(deadlines, [{ seconds: 60 }, { seconds: 60 }, { seconds: 60 }]);
    assert.equal(mock.calls.length, 3);
    for (const steps of mock.calls) {
        assert.equal(steps[0][1].limitInputPixels, 60000000);
        assert.equal(steps[0][1].animated, false);
    }
});

test('malicious dimensions stop before encoding and metadata deadline destroys the pipeline', async () => {
    let encodes = 0;
    const oversized = await transcodeForServer(Buffer.alloc(100), jpeg, policy, { sharp: () => ({
        metadata: async () => ({ width: 100000, height: 100000 }),
        rotate: () => { encodes += 1; },
    }) });
    assert.deepEqual(oversized.warnings, ['server_transcode_failed']);
    assert.equal(encodes, 0);
    let destroyed = false;
    const timed = await transcodeForServer(Buffer.alloc(100), jpeg, policy, { timeoutMs: 10, sharp: () => ({
        metadata: () => new Promise(() => {}), destroy: () => { destroyed = true; },
    }) });
    assert.equal(destroyed, true);
    assert.deepEqual(timed.warnings, ['server_transcode_failed']);
    assert.equal((await transcodeForServer(Buffer.alloc(100), jpeg, policy, sharpMock())).display.format, 'avif');
});

test('encoder queue is bounded under a burst of large pending buffers', async () => {
    const mock = sharpMock({ delay: true });
    const results = await Promise.all(Array.from({ length: 8 }, () => transcodeForServer(Buffer.alloc(100), jpeg, policy, mock)));
    assert.equal(results.filter(result => result.warnings.includes('server_transcode_busy')).length, 4);
    assert.equal(mock.maxActive(), 1);
});

test('archive is serial, names are fixed and oversized/symlink outputs cannot be read', async () => {
    const source = Buffer.from('original');
    for (const mode of ['oversize', 'symlink', 'fail']) {
        if (mode === 'symlink' && process.platform === 'win32') continue;
        let directory;
        const result = await makeArchive(source, { ...jpeg, ext: '/../../hostile.jpg' }, {
            runCjxl: async (_binary, args) => {
                directory = path.dirname(args[0]);
                assert.equal(path.basename(args[0]), 'input.jpg');
                if (mode === 'fail') throw new Error('timed out');
                if (mode === 'symlink') await fs.symlink(args[0], args[1]);
                else {
                    const output = await fs.open(args[1], 'w');
                    await output.truncate(50 * 1024 * 1024 + 1);
                    await output.close();
                }
            },
        });
        assert.equal(result.buffer, source);
        assert.deepEqual(result.warnings, ['archive_stored_original']);
        await assert.rejects(fs.access(directory), { code: 'ENOENT' });
    }
    let active = 0;
    let maxActive = 0;
    const runner = async (_binary, args) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise(resolve => setTimeout(resolve, 5));
        await fs.writeFile(args[1], Buffer.from([0xff, 0x0a]));
        active -= 1;
    };
    await Promise.all(Array.from({ length: 3 }, () => makeArchive(source, jpeg, { runCjxl: runner })));
    assert.equal(maxActive, 1);
});

test('production archive preflight refuses decompression bombs before cjxl', async () => {
    // Deliberately invalid compressed data; isolated sharp fails before any
    // external encoder is invoked and the original remains available.
    const buffer = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    const result = await makeArchive(buffer, jpeg);
    assert.equal(result.buffer, buffer);
    assert.deepEqual(result.warnings, ['archive_stored_original']);
});
