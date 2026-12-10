const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFile, fork } = require('node:child_process');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);
let transcodeQueue = Promise.resolve();
const SHARP_TIMEOUT_MS = 60 * 1000;
const MAX_PIXELS = 60000000;
const MAX_OUTPUT_SIZE = 50 * 1024 * 1024;
let queuedTranscodes = 0;
let archiveQueue = Promise.resolve();
let queuedArchives = 0;

function encoderEnvironment() {
    const env = {};
    for (const key of ['PATH', 'Path', 'SystemRoot', 'WINDIR', 'TMPDIR', 'TMP', 'TEMP']) {
        if (process.env[key] !== undefined) env[key] = process.env[key];
    }
    return env;
}

async function sharpOperation(pipeline, operation, timeoutMs = SHARP_TIMEOUT_MS) {
    // libvips stops processing too; Promise.race alone leaves native work alive.
    pipeline.timeout?.({ seconds: Math.max(1, Math.ceil(timeoutMs / 1000)) });
    let timer;
    try {
        return await Promise.race([
            operation(),
            new Promise((_, reject) => {
                timer = setTimeout(() => {
                    pipeline.destroy?.();
                    reject(new Error('sharp 处理超时'));
                }, timeoutMs);
            }),
        ]);
    } finally { clearTimeout(timer); }
}

function isolatedSharp(buffer, sniffed, policy, metadataOnly = false) {
    return new Promise((resolve, reject) => {
        // Native decoders run outside the API process. The hard deadline kills
        // the process and we wait for exit before releasing the encoder queue.
        const child = fork(__filename, ['--sharp-worker'], {
            serialization: 'advanced', stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
            execArgv: ['--max-old-space-size=256'], env: encoderEnvironment(),
        });
        let result;
        let failure;
        const timer = setTimeout(() => { failure = new Error('sharp 处理超时'); child.kill('SIGKILL'); }, SHARP_TIMEOUT_MS);
        child.on('message', message => {
            if (message?.ok) result = message.result;
            else failure = new Error('sharp 处理失败');
        });
        child.on('error', err => { clearTimeout(timer); failure = err; reject(err); });
        child.once('exit', () => {
            clearTimeout(timer);
            if (result && !failure) resolve(result);
            else reject(failure || new Error('sharp 处理失败'));
        });
        child.send({ buffer, sniffed, policy, metadataOnly }, err => {
            if (err) { failure = err; child.kill('SIGKILL'); }
        });
    });
}

function originalDisplay(buffer, sniffed, metadata = {}) {
    return {
        buffer, format: sniffed.format, mime: sniffed.mime, ext: sniffed.ext,
        width: metadata.width || null, height: metadata.height || null,
    };
}

function transcodeForServer(buffer, sniffed, policy, deps = {}) {
    const passthrough = () => ({ display: originalDisplay(buffer, sniffed), thumb: null, warnings: [] });
    if (policy.api_upload_policy !== 'server_transcode' || ['gif', 'svg', 'heic'].includes(sniffed.format)) return Promise.resolve(passthrough());
    if (queuedTranscodes >= 4) return Promise.resolve({ ...passthrough(), warnings: ['server_transcode_busy'] });
    queuedTranscodes += 1;
    const work = transcodeQueue.then(() => deps.sharp
        ? transcode(buffer, sniffed, policy, deps)
        : isolatedSharp(buffer, sniffed, policy).catch(() => ({ ...passthrough(), warnings: ['server_transcode_failed'] })));
    transcodeQueue = work.catch(() => {});
    return work.finally(() => { queuedTranscodes -= 1; });
}

async function transcode(buffer, sniffed, policy, deps) {
    const passthrough = { display: originalDisplay(buffer, sniffed), thumb: null, warnings: [] };
    if (policy.api_upload_policy !== 'server_transcode' || ['gif', 'svg', 'heic'].includes(sniffed.format)) return passthrough;

    const warnings = [];
    let metadata;
    let sharp;
    try {
        sharp = deps.sharp || require('sharp');
        const input = sharp(buffer, { limitInputPixels: MAX_PIXELS, animated: false });
        metadata = await sharpOperation(input, () => input.metadata(), deps.timeoutMs);
        if (!Number.isSafeInteger(metadata.width) || !Number.isSafeInteger(metadata.height)
            || metadata.width <= 0 || metadata.height <= 0 || metadata.width * metadata.height > MAX_PIXELS) throw new Error('图片像素超过限制');
    } catch {
        return { ...passthrough, warnings: ['server_transcode_failed'] };
    }

    const encode = async format => {
        let pipeline = sharp(buffer, { limitInputPixels: MAX_PIXELS, animated: false }).rotate();
        if (policy.display.max_edge > 0) {
            pipeline = pipeline.resize({
                width: policy.display.max_edge, height: policy.display.max_edge,
                fit: 'inside', withoutEnlargement: true,
            });
        }
        pipeline = format === 'webp'
            ? pipeline.webp({ quality: policy.display.quality })
            : pipeline.avif({ quality: policy.display.quality, effort: policy.display.effort });
        return sharpOperation(pipeline, () => pipeline.toBuffer({ resolveWithObject: true }), deps.timeoutMs);
    };

    let format = policy.display.format;
    let encoded;
    try {
        encoded = await encode(format);
    } catch {
        if (format === 'avif') {
            warnings.push('avif_failed_fallback_webp');
            format = 'webp';
            try { encoded = await encode(format); } catch { /* Keep the source on encoder failure. */ }
        }
        if (!encoded) warnings.push('server_transcode_failed');
    }

    let display = originalDisplay(buffer, sniffed, metadata);
    if (encoded && encoded.data.length < buffer.length) {
        display = {
            buffer: encoded.data, format, mime: `image/${format}`, ext: `.${format}`,
            width: encoded.info.width, height: encoded.info.height,
        };
    } else if (encoded) {
        warnings.push('kept_original_smaller');
    }

    let thumb = null;
    try {
        const pipeline = sharp(buffer, { limitInputPixels: MAX_PIXELS, animated: false }).rotate()
            .resize({ width: policy.thumb.max_edge, height: policy.thumb.max_edge, fit: 'inside', withoutEnlargement: true })
            .webp({ quality: policy.thumb.quality });
        const result = await sharpOperation(pipeline, () => pipeline.toBuffer({ resolveWithObject: true }), deps.timeoutMs);
        if (result.data.length <= 2 * 1024 * 1024) {
            thumb = { buffer: result.data, width: result.info.width, height: result.info.height };
        } else {
            warnings.push('thumb_too_large');
        }
    } catch {
        warnings.push('thumb_failed');
    }
    return { display, thumb, warnings };
}

function makeArchive(buffer, sniffed, options = {}) {
    const fallback = { buffer, ext: `.orig${sniffed.ext}`, mime: sniffed.mime, warnings: ['archive_stored_original'] };
    if (!['jpeg', 'png', 'gif'].includes(sniffed.format) || queuedArchives >= 4) return Promise.resolve(fallback);
    queuedArchives += 1;
    const work = archiveQueue.then(() => archive(buffer, sniffed, options, fallback));
    archiveQueue = work.catch(() => {});
    return work.finally(() => { queuedArchives -= 1; });
}

async function archive(buffer, sniffed, { runCjxl = execFileAsync }, fallback) {
    let directory;
    try {
        // Guard decoder allocations before handing compressed bytes to cjxl.
        // Injected runners are test doubles; production always inspects input
        // using the isolated, pixel-limited sharp decoder.
        if (runCjxl === execFileAsync) {
            const metadata = await isolatedSharp(buffer, sniffed, null, true);
            if (!Number.isSafeInteger(metadata.width) || !Number.isSafeInteger(metadata.height)
                || metadata.width <= 0 || metadata.height <= 0 || metadata.width * metadata.height > MAX_PIXELS
                || (metadata.pages || 1) > 1) return fallback;
        }
        directory = await fs.mkdtemp(path.join(os.tmpdir(), 'imgbed-cjxl-'));
        await fs.chmod(directory, 0o700);
        const extension = { jpeg: '.jpg', png: '.png', gif: '.gif' }[sniffed.format];
        const input = path.join(directory, `input${extension}`);
        const output = path.join(directory, 'archive.jxl');
        await fs.writeFile(input, buffer, { mode: 0o600, flag: 'wx' });
        const args = [input, output, '--num_threads=1'];
        if (sniffed.format !== 'jpeg') args.push('-d', '0');
        await runCjxl('cjxl', args, { timeout: 60000, killSignal: 'SIGKILL', shell: false, maxBuffer: 64 * 1024, windowsHide: true, env: encoderEnvironment() });
        const stat = await fs.lstat(output);
        if (!stat.isFile() || stat.size > MAX_OUTPUT_SIZE || stat.size < 2) throw new Error('存档大小无效');
        const archive = await fs.readFile(output);
        const codestream = archive[0] === 0xff && archive[1] === 0x0a;
        const container = archive.subarray(0, 12).equals(Buffer.from('0000000c4a584c200d0a870a', 'hex'));
        if (!codestream && !container) throw new Error('cjxl 未生成有效的 JPEG XL 文件');
        return { buffer: archive, ext: '.jxl', mime: 'image/jxl', warnings: [] };
    } catch {
        return fallback;
    } finally {
        if (directory) await fs.rm(directory, { recursive: true, force: true }).catch(() => {
            console.warn('[Archive] 清理临时目录失败');
        });
    }
}

if (require.main === module && process.argv[2] === '--sharp-worker') {
    process.once('message', async ({ buffer, sniffed, policy, metadataOnly }) => {
        try {
            const sharp = require('sharp');
            sharp.concurrency(1);
            sharp.cache(false);
            const input = metadataOnly && sharp(buffer, { limitInputPixels: MAX_PIXELS, animated: false });
            const result = metadataOnly
                ? await sharpOperation(input, () => input.metadata())
                : await transcode(buffer, sniffed, policy, { sharp });
            process.send({ ok: true, result }, () => process.exit(0));
        } catch {
            process.send({ ok: false }, () => process.exit(1));
        }
    });
}

module.exports = { transcodeForServer, makeArchive };
