const XMP_HEADER = Buffer.from('http://ns.adobe.com/xap/1.0/\0', 'latin1');
const FTYP = Buffer.from('ftyp');
const SEARCH_RADIUS = 64 * 1024;
const MAX_XMP_BYTES = 1024 * 1024;
const MAX_XMP_SEGMENTS = 256;

function jpegEnd(buffer) {
    let offset = 2;
    let entropy = false;
    while (offset < buffer.length) {
        if (entropy) {
            const marker = buffer.indexOf(0xff, offset);
            if (marker < 0) return null;
            offset = marker;
        }
        if (buffer[offset++] !== 0xff) return null;
        while (buffer[offset] === 0xff) offset += 1;
        const marker = buffer[offset++];
        if (marker === undefined) return null;
        if (entropy && (marker === 0 || (marker >= 0xd0 && marker <= 0xd7))) continue;
        if (marker === 0xd9) return offset;
        if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
        entropy = false;
        if (offset + 2 > buffer.length) return null;
        const length = buffer.readUInt16BE(offset);
        if (length < 2 || length > buffer.length - offset) return null;
        offset += length;
        if (marker === 0xda) entropy = true;
    }
    return null;
}

function asBuffer(bytes) {
    if (!(bytes instanceof Uint8Array)) return null;
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function xmpSegments(buffer) {
    const segments = [];
    let offset = 2;
    let textBytes = 0;
    while (offset + 1 < buffer.length) {
        if (buffer[offset] !== 0xff) break;
        while (buffer[offset] === 0xff) offset += 1;
        const marker = buffer[offset++];
        if (marker === 0xda || marker === 0xd9 || marker === undefined) break;
        if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
        if (offset + 2 > buffer.length) break;
        const length = buffer.readUInt16BE(offset);
        if (length < 2 || offset + length > buffer.length) break;
        const start = offset + 2;
        const end = offset + length;
        if (marker === 0xe1 && start + XMP_HEADER.length <= end
            && buffer.subarray(start, start + XMP_HEADER.length).equals(XMP_HEADER)) {
            const textStart = start + XMP_HEADER.length;
            textBytes += end - textStart;
            if (textBytes > MAX_XMP_BYTES || segments.length >= MAX_XMP_SEGMENTS) return [];
            segments.push({ start: textStart, end, text: buffer.toString('latin1', textStart, end) });
        }
        offset = end;
    }
    return segments;
}

function xmlValue(text, name) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const attribute = text.match(new RegExp(`\\b${escaped}\\s*=\\s*["']([^"']*)["']`));
    if (attribute) return attribute[1].trim();
    let start = text.indexOf(`<${name}`);
    if (start < 0 || (text[start + name.length + 1] && !/[\s>]/.test(text[start + name.length + 1]))) return null;
    start = text.indexOf('>', start + name.length + 1);
    if (start < 0) return null;
    const end = text.indexOf('<', start + 1);
    if (end < 0 || !text.startsWith(`</${name}`, end)) return null;
    const closing = text.indexOf('>', end + name.length + 2);
    if (closing < 0 || text.slice(end + name.length + 2, closing).trim()) return null;
    return text.slice(start + 1, end).trim();
}

function integer(value) {
    if (value === null || !/^\d+$/.test(value)) return null;
    const number = Number(value);
    return Number.isSafeInteger(number) ? number : null;
}

function directoryVideo(text, fileLength) {
    const items = [];
    const tag = text.includes('<Container:Item') ? 'Container:Item' : 'rdf:li';
    let cursor = 0;
    for (;;) {
        const start = text.indexOf(`<${tag}`, cursor);
        if (start < 0) break;
        const boundary = text[start + tag.length + 1];
        if (boundary && !/[\s/>]/.test(boundary)) { cursor = start + tag.length + 1; continue; }
        const close = text.indexOf('>', start + tag.length + 1);
        if (close < 0 || close - start > 4096 || items.length >= 256) return null;
        let entry = text.slice(start, close + 1);
        cursor = close + 1;
        if (!entry.endsWith('/>')) {
            const end = text.indexOf(`</${tag}`, cursor);
            if (end < 0 || end - start > 4096) return null;
            entry = text.slice(start, end);
        }
        const length = integer(xmlValue(entry, 'Item:Length'));
        const rawPadding = xmlValue(entry, 'Item:Padding');
        const padding = rawPadding === null ? 0 : integer(rawPadding);
        if (length === null || length > fileLength || padding === null || padding > fileLength
            || (items.length > 0 && length <= 0)) return null;
        items.push({ semantic: xmlValue(entry, 'Item:Semantic'), length, padding });
    }
    if (items.length < 2 || items[0].semantic !== 'Primary'
        || items.filter(item => item.semantic === 'MotionPhoto').length !== 1) return null;
    let secondarySize = 0;
    for (let i = 1; i < items.length; i += 1) {
        secondarySize += items[i].length + items[i - 1].padding;
        if (items[i].semantic === 'Primary' || secondarySize > fileLength - 3) return null;
    }
    let end = fileLength;
    for (let i = items.length - 1; i > 0; i -= 1) {
        const item = items[i];
        if (item.length === null || item.length <= 0) return null;
        const start = end - item.length;
        if (start < 3 || start >= end || start < 0) return null;
        if (item.semantic === 'MotionPhoto') return { videoOffset: start, videoLength: item.length };
        end = start - items[i - 1].padding;
        if (end < 3) return null;
    }
    return null;
}

function validVideo(buffer, candidate, stillEnd) {
    if (!Number.isSafeInteger(candidate.videoOffset) || !Number.isSafeInteger(candidate.videoLength)
        || candidate.videoOffset < 3 || candidate.videoLength < 16
        || candidate.videoOffset > buffer.length - candidate.videoLength) return null;
    let offset = candidate.videoOffset;
    const end = offset + candidate.videoLength;
    const hasHeader = start => start >= 3 && start + 12 <= end && end <= buffer.length
        && buffer.subarray(start + 4, start + 8).equals(FTYP);
    if (!hasHeader(offset)) {
        const min = Math.max(3, offset - SEARCH_RADIUS);
        const max = Math.min(buffer.length - 12, end - 12, offset + SEARCH_RADIUS);
        // Search a slice, not the whole remaining upload when ftyp is absent.
        const window = buffer.subarray(min + 4, max + 8);
        let found = window.indexOf(FTYP);
        let matched = false;
        while (found !== -1) {
            const start = min + found;
            if (hasHeader(start)) {
                offset = start;
                matched = true;
                break;
            }
            found = window.indexOf(FTYP, found + 1);
        }
        if (!matched) return null;
    }
    const stillLength = candidate.source === 'samsung_sef' ? candidate.stillLength : offset;
    if (!Number.isSafeInteger(stillLength) || stillLength < stillEnd || stillLength > offset || end <= offset) return null;
    return {
        source: candidate.source,
        videoOffset: offset,
        videoLength: end - offset,
        stillLength,
        videoMime: buffer.toString('latin1', offset + 8, offset + 12) === 'qt  ' ? 'video/quicktime' : 'video/mp4',
    };
}

function detectMotionPhoto(bytes) {
    const buffer = asBuffer(bytes);
    if (!buffer || buffer.length < 3 || buffer[0] !== 0xff || buffer[1] !== 0xd8 || buffer[2] !== 0xff) return null;
    const stillEnd = jpegEnd(buffer);
    if (stillEnd === null) return null;

    for (const { text } of xmpSegments(buffer)) {
        const motion = ['GCamera:MotionPhoto', 'Camera:MotionPhoto', 'GCamera:MicroVideo']
            .some(name => xmlValue(text, name) === '1');
        if (!motion) continue;
        let candidate = directoryVideo(text, buffer.length);
        if (!candidate) {
            const length = integer(xmlValue(text, 'GCamera:MicroVideoOffset'));
            if (length && length < buffer.length) candidate = { videoOffset: buffer.length - length, videoLength: length };
        }
        if (candidate) {
            const info = validVideo(buffer, { ...candidate, source: 'android_xmp' }, stillEnd);
            if (info) return info;
        }
    }

    if (buffer.length < 4 || buffer.toString('latin1', buffer.length - 4) !== 'SEFT') return null;
    const marker = buffer.lastIndexOf(Buffer.from('MotionPhoto_Data'));
    if (marker < 3) return null;
    const videoOffset = marker + 'MotionPhoto_Data'.length;
    const sefHeader = buffer.lastIndexOf(Buffer.from('SEFH'));
    const end = sefHeader > videoOffset ? sefHeader : buffer.length - 8;
    let stillLength = marker;
    // SEF records have a reserved uint16, a uint16 type (0x0a30), and
    // a uint32 name length immediately before the ASCII record name.
    if (marker >= 8 && buffer.readUInt16LE(marker - 8) === 0
        && buffer.readUInt16LE(marker - 6) === 0x0a30
        && buffer.readUInt32LE(marker - 4) === 'MotionPhoto_Data'.length) {
        stillLength -= 8;
    }
    return validVideo(buffer, { source: 'samsung_sef', videoOffset, videoLength: end - videoOffset, stillLength }, stillEnd);
}

function splitMotionPhoto(bytes) {
    const info = detectMotionPhoto(bytes);
    if (!info) return null;
    const buffer = asBuffer(bytes);
    const still = Buffer.from(buffer.subarray(0, info.stillLength));
    for (const segment of xmpSegments(still)) {
        const neutral = segment.text
            .replace(/((?:GCamera|Camera):(?:MotionPhoto|MicroVideo)\s*=\s*["'])1(["'])/g, (_match, before, after) => `${before}0${after}`)
            .replace(/(<(?:GCamera|Camera):(?:MotionPhoto|MicroVideo)\b[^>]*>\s*)1(\s*<\/)/g, (_match, before, after) => `${before}0${after}`);
        still.write(neutral, segment.start, segment.end - segment.start, 'latin1');
    }
    return { still, video: Buffer.from(buffer.subarray(info.videoOffset, info.videoOffset + info.videoLength)), info };
}

module.exports = { detectMotionPhoto, splitMotionPhoto };
