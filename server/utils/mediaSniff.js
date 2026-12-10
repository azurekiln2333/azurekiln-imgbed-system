const UNKNOWN = Object.freeze({ kind: null, format: null, mime: null, ext: null });
const JXL_SIGNATURE = Buffer.from([0x00, 0x00, 0x00, 0x0c, 0x4a, 0x58, 0x4c, 0x20, 0x0d, 0x0a, 0x87, 0x0a]);
const HEIC_BRANDS = new Set(['heic', 'heix', 'heim', 'heis', 'mif1', 'msf1']);
const MP4_BRANDS = new Set(['isom', 'iso2', 'mp41', 'mp42', 'avc1', 'dash', 'M4V ']);

function media(kind, format, mime, ext = `.${format}`) {
    return { kind, format, mime, ext };
}

function sniff(input) {
    if (!Buffer.isBuffer(input) && !(input instanceof Uint8Array)) return { ...UNKNOWN };
    const buffer = Buffer.isBuffer(input)
        ? input
        : Buffer.from(input.buffer, input.byteOffset, input.byteLength);

    if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
        return media('image', 'jpeg', 'image/jpeg', '.jpg');
    }
    if (buffer.length >= 4 && buffer.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))) {
        return media('image', 'png', 'image/png');
    }
    if (buffer.length >= 4 && buffer.toString('latin1', 0, 4) === 'GIF8') {
        return media('image', 'gif', 'image/gif');
    }
    if (buffer.length >= 12 && buffer.toString('latin1', 0, 4) === 'RIFF' && buffer.toString('latin1', 8, 12) === 'WEBP') {
        return media('image', 'webp', 'image/webp');
    }
    if (buffer.length >= 2 && buffer.toString('latin1', 0, 2) === 'BM') {
        return media('image', 'bmp', 'image/bmp');
    }
    if ((buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0x0a)
        || (buffer.length >= 12 && buffer.subarray(0, 12).equals(JXL_SIGNATURE))) {
        return media('image', 'jxl', 'image/jxl');
    }

    if (buffer.length >= 12 && buffer.toString('latin1', 4, 8) === 'ftyp') {
        const brands = new Set([buffer.toString('latin1', 8, 12)]);
        const boxSize = buffer.readUInt32BE(0);
        // ftyp needs the major brand and minor version. Reject truncated,
        // extended/overflowing and unbounded boxes rather than scanning payload.
        if (boxSize < 16 || boxSize > buffer.length || boxSize > 64 * 1024 || boxSize % 4 !== 0) return { ...UNKNOWN };
        const end = boxSize;
        // Bytes 12–15 contain the minor version, not a compatible brand. Never
        // scan subsequent boxes or the video payload for image brand strings.
        for (let offset = 16; offset + 4 <= end; offset += 4) {
            brands.add(buffer.toString('latin1', offset, offset + 4));
        }
        if (brands.has('avif') || brands.has('avis')) return media('image', 'avif', 'image/avif');
        if ([...brands].some(brand => HEIC_BRANDS.has(brand))) return media('image', 'heic', 'image/heic');
        if (brands.has('qt  ')) return media('video', 'mov', 'video/quicktime');
        if ([...brands].some(brand => MP4_BRANDS.has(brand))) return media('video', 'mp4', 'video/mp4');
    }

    // Only inspect a bounded XML prefix. A random 50MB binary must not cause a
    // second full-size string allocation, and an HTML/XML polyglot must not be
    // accepted merely because it contains a nested <svg> later in the file.
    let text = buffer.subarray(0, 64 * 1024).toString('utf8').replace(/^\uFEFF/, '').trimStart();
    if (/^<\?xml\s/i.test(text)) {
        const end = text.indexOf('?>');
        if (end < 0) return { ...UNKNOWN };
        text = text.slice(end + 2).trimStart();
    }
    while (text.startsWith('<!--')) {
        const end = text.indexOf('-->');
        if (end < 0) return { ...UNKNOWN };
        text = text.slice(end + 3).trimStart();
    }
    if (/^<svg(?:\s|\/?>)/.test(text)) return media('image', 'svg', 'image/svg+xml');

    return { ...UNKNOWN };
}

module.exports = { sniff };
