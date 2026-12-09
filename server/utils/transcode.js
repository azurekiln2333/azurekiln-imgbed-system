const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);
let transcodeQueue = Promise.resolve();

function originalDisplay(buffer, sniffed, metadata = {}) {
    return {
        buffer, format: sniffed.format, mime: sniffed.mime, ext: sniffed.ext,
        width: metadata.width || null, height: metadata.height || null,
    };
}

function transcodeForServer(buffer, sniffed, policy, deps = {}) {
    const work = transcodeQueue.then(() => transcode(buffer, sniffed, policy, deps));
    // A failed job must never poison subsequent jobs in the single-encoder queue.
    transcodeQueue = work.catch(() => {});
    return work;
}

async function transcode(buffer, sniffed, policy, deps) {
    const passthrough = { display: originalDisplay(buffer, sniffed), thumb: null, warnings: [] };
    if (policy.api_upload_policy !== 'server_transcode' || ['gif', 'svg', 'heic'].includes(sniffed.format)) return passthrough;

    const warnings = [];
    let metadata;
    let sharp;
    try {
        sharp = deps.sharp || require('sharp');
        metadata = await sharp(buffer, { limitInputPixels: 60000000 }).metadata();
    } catch {
        return { ...passthrough, warnings: ['server_transcode_failed'] };
    }

    const encode = async format => {
        let pipeline = sharp(buffer, { limitInputPixels: 60000000 }).rotate();
        if (policy.display.max_edge > 0) {
            pipeline = pipeline.resize({
                width: policy.display.max_edge, height: policy.display.max_edge,
                fit: 'inside', withoutEnlargement: true,
            });
        }
        pipeline = format === 'webp'
            ? pipeline.webp({ quality: policy.display.quality })
            : pipeline.avif({ quality: policy.display.quality, effort: policy.display.effort });
        return pipeline.toBuffer({ resolveWithObject: true });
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
        const result = await sharp(buffer, { limitInputPixels: 60000000 }).rotate()
            .resize({ width: policy.thumb.max_edge, height: policy.thumb.max_edge, fit: 'inside', withoutEnlargement: true })
            .webp({ quality: policy.thumb.quality }).toBuffer({ resolveWithObject: true });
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

async function makeArchive(buffer, sniffed, { runCjxl = execFileAsync } = {}) {
    const fallback = { buffer, ext: `.orig${sniffed.ext}`, mime: sniffed.mime, warnings: ['archive_stored_original'] };
    if (!['jpeg', 'png', 'gif'].includes(sniffed.format)) return fallback;

    let directory;
    try {
        directory = await fs.mkdtemp(path.join(os.tmpdir(), 'imgbed-cjxl-'));
        const input = path.join(directory, `input${sniffed.ext}`);
        const output = path.join(directory, 'archive.jxl');
        await fs.writeFile(input, buffer);
        const args = [input, output];
        // JPEG input uses cjxl's default lossless JPEG bitstream reconstruction.
        if (sniffed.format !== 'jpeg') args.push('-d', '0');
        await runCjxl('cjxl', args, { timeout: 60000, maxBuffer: 1024 * 1024, windowsHide: true });
        const archive = await fs.readFile(output);
        const codestream = archive[0] === 0xff && archive[1] === 0x0a;
        const container = archive.subarray(0, 12).equals(Buffer.from('0000000c4a584c200d0a870a', 'hex'));
        if (!codestream && !container) throw new Error('cjxl 未生成有效的 JPEG XL 文件');
        return { buffer: archive, ext: '.jxl', mime: 'image/jxl', warnings: [] };
    } catch {
        return fallback;
    } finally {
        if (directory) await fs.rm(directory, { recursive: true, force: true }).catch(err => {
            console.warn('[Archive] 清理临时目录失败:', err.message);
        });
    }
}

module.exports = { transcodeForServer, makeArchive };
