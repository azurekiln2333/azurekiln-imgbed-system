const test = require('node:test');
const assert = require('node:assert/strict');
const { detectMotionPhoto, splitMotionPhoto } = require('../utils/motionPhoto');

const video = Buffer.from('000000186674797069736f6d0000000069736f6d6d703432', 'hex');

function jpeg(xmp = '') {
    const payload = Buffer.from(`http://ns.adobe.com/xap/1.0/\0${xmp}`, 'latin1');
    const app1 = Buffer.alloc(4);
    app1.writeUInt16BE(0xffe1, 0);
    app1.writeUInt16BE(payload.length + 2, 2);
    return Buffer.concat([Buffer.from([0xff, 0xd8]), app1, payload, Buffer.from([0xff, 0xda, 0, 2, 0x11, 0xff, 0xd9])]);
}

function legacy({ flag = 'GCamera:MicroVideo="1"', offset = video.length, movie = video } = {}) {
    return Buffer.concat([jpeg(`<rdf:Description ${flag} GCamera:MicroVideoOffset="${offset}"/>`), movie]);
}

test('modern XMP directory locates the motion video and preserves source bytes', () => {
    const still = jpeg(`<rdf:Description GCamera:MotionPhoto="1"><Container:Directory><rdf:Seq>
      <rdf:li><Container:Item Item:Mime="image/jpeg" Item:Semantic="Primary" Item:Length="0" Item:Padding="0"/></rdf:li>
      <rdf:li><Container:Item Item:Mime="video/mp4" Item:Semantic="MotionPhoto" Item:Length="${video.length}" Item:Padding="0"/></rdf:li>
    </rdf:Seq></Container:Directory></rdf:Description>`);
    const source = Buffer.concat([still, video]);
    const snapshot = Buffer.from(source);
    assert.deepEqual(detectMotionPhoto(source), {
        source: 'android_xmp', videoOffset: still.length, videoLength: video.length,
        stillLength: still.length, videoMime: 'video/mp4',
    });
    const split = splitMotionPhoto(new Uint8Array(source));
    assert.equal(split.still.length, still.length);
    assert.match(Buffer.from(split.still).toString('latin1'), /GCamera:MotionPhoto="0"/);
    assert.deepEqual(Buffer.from(split.video), video);
    assert.deepEqual(source, snapshot);
});

test('directory offsets account for trailing secondary items and preceding padding', () => {
    const still = jpeg(`<Camera:MotionPhoto>1</Camera:MotionPhoto><Container:Directory><rdf:Seq>
      <rdf:li Item:Semantic="Primary" Item:Length="0" Item:Padding="3"/>
      <rdf:li Item:Semantic="MotionPhoto" Item:Length="${video.length}" Item:Padding="5"/>
      <rdf:li Item:Semantic="Depth" Item:Length="7"/>
    </rdf:Seq></Container:Directory>`);
    const source = Buffer.concat([still, Buffer.alloc(3), video, Buffer.alloc(5), Buffer.alloc(7)]);
    const split = splitMotionPhoto(source);
    assert.equal(split.info.videoOffset, still.length + 3);
    assert.deepEqual(split.video, video);
    assert.match(split.still.toString('latin1'), /<Camera:MotionPhoto>0<\/Camera:MotionPhoto>/);
});

test('legacy MicroVideoOffset supports attributes and element-form XMP', () => {
    const source = legacy();
    const info = detectMotionPhoto(source);
    assert.equal(info.videoOffset, source.length - video.length);
    assert.equal(info.source, 'android_xmp');
    assert.match(splitMotionPhoto(source).still.toString('latin1'), /GCamera:MicroVideo="0"/);
    const element = Buffer.concat([jpeg(`<GCamera:MotionPhoto>1</GCamera:MotionPhoto><GCamera:MicroVideoOffset>${video.length}</GCamera:MicroVideoOffset>`), video]);
    assert.deepEqual(splitMotionPhoto(element).video, video);
});

test('an ftyp within the bounded recovery window repairs a slightly wrong offset', () => {
    const source = legacy({ offset: video.length + 6 });
    assert.equal(detectMotionPhoto(source).videoOffset, source.length - video.length);
    assert.deepEqual(splitMotionPhoto(source).video, video);
});

test('QuickTime brand produces video/quicktime', () => {
    const mov = Buffer.from(video);
    mov.write('qt  ', 8, 'ascii');
    assert.equal(detectMotionPhoto(legacy({ movie: mov })).videoMime, 'video/quicktime');
});

test('Samsung SEF removes its record header and excludes SEF directory from video', () => {
    const still = jpeg();
    const header = Buffer.alloc(8);
    header.writeUInt16LE(0x0a30, 2);
    header.writeUInt32LE('MotionPhoto_Data'.length, 4);
    const source = Buffer.concat([still, header, Buffer.from('MotionPhoto_Data'), video, Buffer.from('SEFHdirectory'), Buffer.alloc(4), Buffer.from('SEFT')]);
    const split = splitMotionPhoto(source);
    assert.equal(split.info.source, 'samsung_sef');
    assert.equal(split.info.stillLength, still.length);
    assert.deepEqual(split.still, still);
    assert.deepEqual(split.video, video);
});

test('Samsung SEF without a record header or SEFH uses trailer boundary', () => {
    const still = jpeg();
    const source = Buffer.concat([still, Buffer.from('MotionPhoto_Data'), video, Buffer.alloc(4), Buffer.from('SEFT')]);
    const split = splitMotionPhoto(source);
    assert.deepEqual(split.still, still);
    assert.deepEqual(split.video, video);
});

test('plain JPEG, invalid motion offset and non-JPEG inputs are left untouched', () => {
    for (const source of [
        jpeg(), jpeg('GCamera:MotionPhoto="1" GCamera:MicroVideoOffset="900000"'),
        legacy({ movie: Buffer.alloc(video.length) }),
        Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(0),
        Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0xff, 0xff]), Buffer.from([0xff, 0xd8, 0xff]),
    ]) {
        assert.equal(detectMotionPhoto(source), null);
        assert.equal(splitMotionPhoto(source), null);
    }
    assert.equal(detectMotionPhoto(null), null);
});

test('server motion detection matches the browser algorithm for the same source vectors', async () => {
    const browser = await import('../../web/src/lib/media/motionPhoto.js');
    const modern = Buffer.concat([jpeg(`Camera:MotionPhoto="1"<Container:Directory>
      <Container:Item Item:Semantic="Primary" Item:Length="0"/>
      <Container:Item Item:Semantic="MotionPhoto" Item:Length="${video.length}"/>
    </Container:Directory>`), video]);
    const sef = Buffer.concat([jpeg(), Buffer.from('MotionPhoto_Data'), video, Buffer.alloc(4), Buffer.from('SEFT')]);
    for (const source of [legacy(), modern, sef, jpeg(), Buffer.from([0xff, 0xd8, 0xff])]) {
        const input = new Uint8Array(source);
        assert.deepEqual(detectMotionPhoto(source), browser.detectMotionPhoto(input));
        const server = splitMotionPhoto(source);
        const client = browser.splitMotionPhoto(input);
        assert.deepEqual(server && server.still, client && Buffer.from(client.still));
        assert.deepEqual(server && server.video, client && Buffer.from(client.video));
    }
});

test('binary markers never mask high bits and XMP headers stay within APP1 boundaries', () => {
    const source = Buffer.concat([jpeg(), Buffer.from('MotionPhoto_Data'), video, Buffer.alloc(4), Buffer.from('SEFT')]);
    for (let i = source.length - 4; i < source.length; i += 1) source[i] |= 0x80;
    assert.equal(detectMotionPhoto(source), null);
    const movie = Buffer.from(video);
    movie.write('qt  ', 8);
    movie[8] |= 0x80;
    assert.equal(detectMotionPhoto(legacy({ movie })).videoMime, 'video/mp4');
    const truncatedApp1 = legacy();
    truncatedApp1.writeUInt16BE(4, 4);
    assert.equal(detectMotionPhoto(truncatedApp1), null);
});

test('recognition only reads valid APP1 XMP segments before SOS', () => {
    const text = `GCamera:MicroVideo="1" GCamera:MicroVideoOffset="${video.length}"`;
    const source = Buffer.concat([jpeg(), Buffer.from(text), video]);
    assert.equal(detectMotionPhoto(source), null);
    const malformed = jpeg(text);
    malformed.writeUInt16BE(1, 4);
    assert.equal(detectMotionPhoto(Buffer.concat([malformed, video])), null);
});

test('malicious directory lengths/paddings reject the whole directory without dropping Primary', () => {
    const build = (length, padding = '0') => Buffer.concat([jpeg(`GCamera:MotionPhoto="1"<Container:Directory>
      <Container:Item Item:Semantic="Primary" Item:Length="0" Item:Padding="${padding}"/>
      <Container:Item Item:Semantic="MotionPhoto" Item:Length="${length}"/>
    </Container:Directory>`), video]);
    assert.deepEqual(splitMotionPhoto(build(String(video.length))).video, video);
    for (const length of ['-1', '0', 'NaN', '9007199254740993', '9999999999999999999999999']) {
        assert.equal(detectMotionPhoto(build(length)), null);
    }
    for (const padding of ['-1', 'NaN', '9007199254740993', '99999999']) {
        assert.equal(detectMotionPhoto(build(String(video.length), padding)), null);
    }
});

test('ftyp hidden inside APP1 before JPEG EOI is never treated as a video trailer', () => {
    const xmp = Buffer.concat([Buffer.from('http://ns.adobe.com/xap/1.0/\0GCamera:MicroVideo="1" GCamera:MicroVideoOffset="64"'), video]);
    const header = Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0, 0]);
    header.writeUInt16BE(xmp.length + 2, 4);
    assert.equal(detectMotionPhoto(Buffer.concat([header, xmp, Buffer.from([0xff, 0xda, 0, 2, 0xff, 0xd9])])), null);
    // Even an EOI byte pattern inside an APP segment must not qualify as a
    // completed JPEG; marker-aware validation skips APP payload bytes.
    const fakePayload = Buffer.concat([Buffer.from('http://ns.adobe.com/xap/1.0/\0GCamera:MicroVideo="1" GCamera:MicroVideoOffset="30"'), Buffer.from([0xff, 0xd9]), video, Buffer.alloc(6)]);
    const fakeHeader = Buffer.from(header);
    fakeHeader.writeUInt16BE(fakePayload.length + 2, 4);
    assert.equal(detectMotionPhoto(Buffer.concat([fakeHeader, fakePayload, Buffer.from([0xff, 0xda, 0, 2, 0xff, 0xd9])])), null);
});

test('bounded XML parsing handles unclosed items and excessive segments safely', () => {
    const malformed = '<Container:Item '.repeat(2000);
    assert.equal(detectMotionPhoto(Buffer.concat([jpeg(`GCamera:MotionPhoto="1"${malformed}`), video])), null);
    const segment = jpeg('x'.repeat(60000)).subarray(2, -7);
    const source = Buffer.concat([Buffer.from([0xff, 0xd8]), ...Array(20).fill(segment), Buffer.from([0xff, 0xda, 0, 2, 0xff, 0xd9]), video]);
    assert.equal(detectMotionPhoto(source), null);
});

test('offset/length validation is safe on truncated buffers and Uint8Array subviews', () => {
    const source = legacy();
    for (let length = 0; length < source.length; length += 1) {
        assert.doesNotThrow(() => detectMotionPhoto(source.subarray(0, length)));
    }
    const surrounded = Buffer.concat([Buffer.from('prefix'), source, Buffer.from('suffix')]);
    assert.deepEqual(detectMotionPhoto(surrounded.subarray(6, 6 + source.length)), detectMotionPhoto(source));
    const oversized = legacy({ offset: 9007199254740991 });
    assert.equal(detectMotionPhoto(oversized), null);
});
