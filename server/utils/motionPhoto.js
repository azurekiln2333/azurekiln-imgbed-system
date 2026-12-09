const XMP_HEADER = Buffer.from('http://ns.adobe.com/xap/1.0/\0', 'latin1');
const FTYP = Buffer.from('ftyp');
const SEARCH_RADIUS = 64 * 1024;

function asBuffer(bytes) {
    if (!(bytes instanceof Uint8Array)) return null;
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function xmpSegments(buffer) {
    const segments = [];
    let offset = 2;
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
    const element = text.match(new RegExp(`<${escaped}\\b[^>]*>\\s*([^<]*)\\s*</${escaped}\\s*>`));
    return element ? element[1].trim() : null;
}

function integer(value) {
    if (value === null || !/^\d+$/.test(value)) return null;
    const number = Number(value);
    return Number.isSafeInteger(number) ? number : null;
}

function directoryVideo(text, fileLength) {
    let entries = text.match(/<Container:Item\b[^>]*\/>|<Container:Item\b[^>]*>[\s\S]*?<\/Container:Item\s*>/g) || [];
    if (!entries.length) {
        entries = text.match(/<rdf:li\b[^>]*\/>|<rdf:li\b[^>]*>[\s\S]*?<\/rdf:li\s*>/g) || [];
    }
    const items = entries.map(entry => ({
        semantic: xmlValue(entry, 'Item:Semantic'),
        length: integer(xmlValue(entry, 'Item:Length')),
        padding: integer(xmlValue(entry, 'Item:Padding')) || 0,
    }));
    let end = fileLength;
    for (let i = items.length - 1; i > 0; i -= 1) {
        const item = items[i];
        if (item.length === null || item.length <= 0) return null;
        const start = end - item.length;
        if (start < 3) return null;
        if (item.semantic === 'MotionPhoto') return { videoOffset: start, videoLength: item.length };
        end = start - items[i - 1].padding;
    }
    return null;
}

function validVideo(buffer, candidate) {
    let offset = candidate.videoOffset;
    const end = offset + candidate.videoLength;
    const hasHeader = start => start >= 3 && start + 12 <= end && end <= buffer.length
        && buffer.subarray(start + 4, start + 8).equals(FTYP);
    if (!hasHeader(offset)) {
        const min = Math.max(3, offset - SEARCH_RADIUS);
        const max = Math.min(buffer.length - 12, end - 12, offset + SEARCH_RADIUS);
        let found = buffer.indexOf(FTYP, min + 4);
        let matched = false;
        while (found !== -1 && found - 4 <= max) {
            if (hasHeader(found - 4)) {
                offset = found - 4;
                matched = true;
                break;
            }
            found = buffer.indexOf(FTYP, found + 1);
        }
        if (!matched) return null;
    }
    const stillLength = candidate.source === 'samsung_sef' ? candidate.stillLength : offset;
    if (stillLength < 3 || stillLength > offset || end <= offset) return null;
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
            const info = validVideo(buffer, { ...candidate, source: 'android_xmp' });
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
    return validVideo(buffer, { source: 'samsung_sef', videoOffset, videoLength: end - videoOffset, stillLength });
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
