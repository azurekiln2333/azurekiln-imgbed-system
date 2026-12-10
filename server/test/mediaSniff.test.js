const test = require('node:test');
const assert = require('node:assert/strict');
const { sniff } = require('../utils/mediaSniff');

function bmff(brand, compatible = []) {
    const buffer = Buffer.alloc(16 + compatible.length * 4);
    buffer.writeUInt32BE(buffer.length, 0);
    buffer.write('ftyp', 4);
    buffer.write(brand, 8);
    compatible.forEach((item, index) => buffer.write(item, 16 + index * 4));
    return buffer;
}

for (const [name, bytes, expected] of [
    ['jpeg', Buffer.from([0xff, 0xd8, 0xff, 0xe1]), ['image', 'jpeg', 'image/jpeg', '.jpg']],
    ['png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]), ['image', 'png', 'image/png', '.png']],
    ['gif', Buffer.from('GIF89a'), ['image', 'gif', 'image/gif', '.gif']],
    ['webp', Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP')]), ['image', 'webp', 'image/webp', '.webp']],
    ['bmp', Buffer.from('BM'), ['image', 'bmp', 'image/bmp', '.bmp']],
    ['jxl codestream', Buffer.from([0xff, 0x0a]), ['image', 'jxl', 'image/jxl', '.jxl']],
    ['jxl container', Buffer.from('0000000c4a584c200d0a870a', 'hex'), ['image', 'jxl', 'image/jxl', '.jxl']],
    ['svg', Buffer.from('\uFEFF \n<svg xmlns="http://www.w3.org/2000/svg"/>'), ['image', 'svg', 'image/svg+xml', '.svg']],
    ['xml svg', Buffer.from(' \n<?xml version="1.0"?>\n<!-- image -->\n<svg></svg>'), ['image', 'svg', 'image/svg+xml', '.svg']],
]) {
    test(`sniff identifies ${name} without trusting a filename or MIME`, () => {
        const [kind, format, mime, ext] = expected;
        assert.deepEqual(sniff(bytes), { kind, format, mime, ext });
    });
}

for (const brand of ['avif', 'avis']) {
    test(`sniff identifies AVIF brand ${brand}`, () => {
        assert.deepEqual(sniff(bmff(brand)), { kind: 'image', format: 'avif', mime: 'image/avif', ext: '.avif' });
    });
}
for (const brand of ['heic', 'heix', 'heim', 'heis', 'mif1', 'msf1']) {
    test(`sniff identifies HEIC brand ${brand}`, () => {
        assert.equal(sniff(bmff(brand)).format, 'heic');
    });
}
for (const brand of ['isom', 'iso2', 'mp41', 'mp42', 'avc1', 'dash', 'M4V ']) {
    test(`sniff identifies MP4 brand ${brand}`, () => {
        assert.deepEqual(sniff(bmff(brand)), { kind: 'video', format: 'mp4', mime: 'video/mp4', ext: '.mp4' });
    });
}

test('sniff uses AVIF compatible brands ahead of generic HEIF brands', () => {
    assert.equal(sniff(bmff('mif1', ['heic', 'avif'])).format, 'avif');
    assert.equal(sniff(bmff('mif1', ['avis'])).format, 'avif');
});

test('sniff identifies QuickTime videos', () => {
    assert.deepEqual(sniff(bmff('qt  ')), { kind: 'video', format: 'mov', mime: 'video/quicktime', ext: '.mov' });
});

test('sniff does not interpret minor version or following boxes as compatible brands', () => {
    const buffer = bmff('isom');
    buffer.write('avif', 12);
    assert.equal(sniff(buffer).format, 'mp4');
    assert.equal(sniff(Buffer.concat([bmff('isom'), Buffer.from('avif')])).format, 'mp4');
});

test('sniff supports Uint8Array views without reading surrounding bytes', () => {
    const bytes = new Uint8Array([0, 0xff, 0xd8, 0xff, 0]);
    assert.equal(sniff(bytes.subarray(1, 4)).format, 'jpeg');
    assert.equal(sniff(bytes).kind, null);
});

test('sniff compares magic bytes exactly without masking their high bits', () => {
    for (const [bytes, offset] of [
        [Buffer.from('GIF89a'), 0], [Buffer.from('BM'), 0],
        [Buffer.from('RIFF0000WEBP'), 0], [Buffer.from('RIFF0000WEBP'), 8],
        [bmff('avif'), 4], [bmff('avif'), 8], [bmff('xxxx', ['avif']), 16],
    ]) {
        bytes[offset] |= 0x80;
        assert.equal(sniff(bytes).kind, null);
    }
});

test('sniff rejects unknown, truncated and misleading data without throwing', () => {
    for (const bytes of [
        Buffer.alloc(0), Buffer.from([0xff]), Buffer.from([0xff, 0xd8]),
        Buffer.from('RIFF'), Buffer.from('RIFF0000WAVE'), Buffer.from('GIF'),
        Buffer.from('image/png'), Buffer.from('<html><svg/></html>'),
        Buffer.from('<svgscript/>'), Buffer.from('<?xml version="1.0"?><root/>'),
        bmff('xxxx'), null, undefined, 'GIF89a',
    ]) {
        assert.deepEqual(sniff(bytes), { kind: null, format: null, mime: null, ext: null });
    }
});

test('ISO-BMFF rejects malformed or unbounded box sizes instead of reading following payload brands', () => {
    for (const size of [0, 1, 8, 12, 15, 17, 0xffffffff]) {
        const buffer = bmff('avif', ['avif']);
        buffer.writeUInt32BE(size, 0);
        assert.equal(sniff(buffer).kind, null, String(size));
    }
    const oversized = Buffer.alloc(64 * 1024 + 4);
    oversized.writeUInt32BE(oversized.length);
    oversized.write('ftypavif', 4);
    assert.equal(sniff(oversized).kind, null);
});

test('SVG sniffing requires an XML/SVG root and does not accept nested HTML polyglots', () => {
    for (const text of [
        '<?xml version="1.0"?><html><svg/></html>', '<?xml version="1.0"?><root><svg/></root>',
        '<!-- unclosed comment <svg/>', '<?xml unclosed <svg/>', '<!DOCTYPE html><svg/>',
        '<!DOCTYPE svg [<!ENTITY payload SYSTEM "file:///etc/passwd">]><svg/>',
        `${' '.repeat(64 * 1024)}<svg/>`, '<SVG/>',
    ]) assert.equal(sniff(Buffer.from(text)).kind, null);
    assert.equal(sniff(Buffer.from('<?xml version="1.0"?><!-- safe --><svg/>')).format, 'svg');
});
