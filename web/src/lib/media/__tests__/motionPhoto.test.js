import assert from 'node:assert/strict'
import { test } from 'node:test'
import { detectMotionPhoto, splitMotionPhoto } from '../motionPhoto.js'

const XMP_HEADER = Buffer.from('http://ns.adobe.com/xap/1.0/\0', 'latin1')

function video(brand = 'isom') {
  return Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from(`ftyp${brand}`), Buffer.alloc(20)])
}
function jpeg(xmp = '') {
  const payload = Buffer.concat([XMP_HEADER, Buffer.from(xmp, 'latin1')])
  const length = Buffer.alloc(2)
  length.writeUInt16BE(payload.length + 2)
  return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe1]), length, payload, Buffer.from([0xff, 0xda, 0, 2, 0x11, 0xff, 0xd9])])
}
function legacy(xmp = '', clip = video()) {
  return Buffer.concat([jpeg(`<rdf:Description GCamera:MicroVideo="1" GCamera:MicroVideoOffset="${clip.length}" ${xmp}/>`), clip])
}

test('modern XMP directory locates the video before later secondary items and padding', () => {
  const clip = video()
  const xmp = `<rdf:Description Camera:MotionPhoto="1"><Container:Directory><rdf:Seq>
    <rdf:li><Container:Item Item:Semantic="Primary" Item:Mime="image/jpeg" Item:Length="0" Item:Padding="5"/></rdf:li>
    <rdf:li><Container:Item Item:Semantic="MotionPhoto" Item:Mime="video/mp4" Item:Length="${clip.length}" Item:Padding="7"/></rdf:li>
    <rdf:li><Container:Item Item:Semantic="Depth" Item:Length="9"/></rdf:li>
  </rdf:Seq></Container:Directory></rdf:Description>`
  const still = jpeg(xmp)
  const source = Buffer.concat([still, Buffer.alloc(5), clip, Buffer.alloc(7), Buffer.alloc(9)])
  const info = detectMotionPhoto(source)
  assert.deepEqual(info, { source: 'android_xmp', videoOffset: still.length + 5, videoLength: clip.length, stillLength: still.length + 5, videoMime: 'video/mp4' })
  const split = splitMotionPhoto(source)
  assert.deepEqual(Buffer.from(split.video), clip)
  assert.equal(split.still.length, info.stillLength)
  assert.match(Buffer.from(split.still).toString('latin1'), /Camera:MotionPhoto="0"/)
  assert.match(source.toString('latin1'), /Camera:MotionPhoto="1"/)
})

test('legacy offsets, element flags and QuickTime containers are supported', () => {
  const clip = video('qt  ')
  const source = legacy('', clip)
  assert.equal(detectMotionPhoto(source).videoMime, 'video/quicktime')
  assert.equal(detectMotionPhoto(source).videoOffset, source.length - clip.length)
  const elements = Buffer.concat([jpeg(`<GCamera:MotionPhoto>1</GCamera:MotionPhoto><GCamera:MicroVideoOffset>${clip.length}</GCamera:MicroVideoOffset>`), clip])
  const split = splitMotionPhoto(elements)
  assert.match(Buffer.from(split.still).toString('latin1'), /<GCamera:MotionPhoto>0<\/GCamera:MotionPhoto>/)
  assert.deepEqual(Buffer.from(split.video), clip)
})

test('Samsung SEF record header and trailer are excluded from still and video', () => {
  const still = jpeg()
  const clip = video()
  const name = Buffer.from('MotionPhoto_Data')
  const header = Buffer.alloc(8)
  header.writeUInt16LE(0x0a30, 2)
  header.writeUInt32LE(name.length, 4)
  const source = Buffer.concat([still, header, name, clip, Buffer.from('SEFH'), Buffer.alloc(12), Buffer.alloc(4), Buffer.from('SEFT')])
  const split = splitMotionPhoto(source)
  assert.equal(split.info.source, 'samsung_sef')
  assert.deepEqual(Buffer.from(split.still), still)
  assert.deepEqual(Buffer.from(split.video), clip)
  const noHeader = Buffer.concat([still, name, clip, Buffer.alloc(4), Buffer.from('SEFT')])
  assert.deepEqual(Buffer.from(splitMotionPhoto(noHeader).still), still)
  assert.deepEqual(Buffer.from(splitMotionPhoto(noHeader).video), clip)
})

test('offset recovery searches nearby ftyp without corrupting unsupported files', () => {
  const clip = video()
  const source = Buffer.concat([jpeg(`<GCamera:MicroVideo>1</GCamera:MicroVideo><GCamera:MicroVideoOffset>${clip.length + 4}</GCamera:MicroVideoOffset>`), clip])
  assert.equal(detectMotionPhoto(source).videoOffset, source.length - clip.length)
  assert.equal(detectMotionPhoto(jpeg()), null)
  assert.equal(detectMotionPhoto(Buffer.concat([jpeg('GCamera:MotionPhoto="1" GCamera:MicroVideoOffset="999999"'), Buffer.alloc(16)])), null)
  assert.equal(detectMotionPhoto(legacy('', Buffer.alloc(32))), null)
  assert.equal(detectMotionPhoto(Buffer.from([0x89, 0x50, 0x4e, 0x47])), null)
  assert.equal(detectMotionPhoto(new Uint8Array()), null)
  assert.equal(detectMotionPhoto(null), null)
  assert.equal(splitMotionPhoto(jpeg()), null)
})

test('resource and bounds guards reject oversized metadata and incomplete still images', () => {
  const clip = video()
  const noEoi = Buffer.from(legacy())
  noEoi[noEoi.length - clip.length - 1] = 0
  assert.equal(detectMotionPhoto(noEoi), null)
  const tooManySegments = Buffer.concat([Buffer.from([0xff, 0xd8]),
    ...Array.from({ length: 257 }, () => jpeg('GCamera:MicroVideo="1"').subarray(2, -7)),
    Buffer.from([0xff, 0xda, 0, 2, 0xff, 0xd9]), clip])
  assert.equal(detectMotionPhoto(tooManySegments), null)
  const forged = Buffer.concat([jpeg('<Container:Item Item:Semantic="Primary" Item:Length="0"/>'
    + '<Container:Item Item:Semantic="Depth" Item:Length="9007199254740991"/>'
    + `<Container:Item Item:Semantic="MotionPhoto" Item:Length="${clip.length}"/>`
    + 'GCamera:MotionPhoto="1"'), clip])
  assert.equal(detectMotionPhoto(forged), null)
})

test('JPEG EOI bytes embedded inside APP1 cannot authorize a forged video split', () => {
  const clip = video()
  const spoof = Buffer.from('GCamera:MicroVideo="1" GCamera:MicroVideoOffset="64"\xff\xd9', 'latin1')
  const metadata = Buffer.concat([XMP_HEADER, spoof, clip])
  const header = Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0, 0])
  header.writeUInt16BE(metadata.length + 2, 4)
  const input = Buffer.concat([header, metadata, Buffer.from([0xff, 0xda, 0, 2, 0x11, 0xff, 0xd9])])
  assert.equal(detectMotionPhoto(input), null)
  const unclosed = Buffer.concat([jpeg('GCamera:MotionPhoto="1"' + '<GCamera:MicroVideoOffset>'.repeat(1000)), clip])
  assert.equal(detectMotionPhoto(unclosed), null)
})

test('byteOffset views and malformed JPEG/XMP are safe', () => {
  const source = legacy()
  const padded = Buffer.concat([Buffer.alloc(9), source, Buffer.alloc(3)])
  assert.deepEqual(detectMotionPhoto(new Uint8Array(padded.buffer, padded.byteOffset + 9, source.length)), detectMotionPhoto(source))
  assert.equal(detectMotionPhoto(Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0xff, 0xff])), null)
  assert.equal(detectMotionPhoto(Buffer.concat([jpeg('GCamera:MicroVideo="1" GCamera:MicroVideoOffset="NaN"'), video()])), null)
  assert.equal(detectMotionPhoto(Buffer.concat([jpeg('GCamera:MicroVideo="0" GCamera:MicroVideoOffset="32"'), video()])), null)
})
