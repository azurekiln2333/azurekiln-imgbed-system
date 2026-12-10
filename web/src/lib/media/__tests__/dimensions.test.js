import assert from 'node:assert/strict'
import { test } from 'node:test'
import { imageDimensions } from '../dimensions.js'
import { memoryResizePlan } from '../geometry.js'

function png(width, height) {
  const bytes = Buffer.alloc(24)
  Buffer.from('\x89PNG\r\n\x1a\n', 'latin1').copy(bytes)
  bytes.write('IHDR', 12)
  bytes.writeUInt32BE(width, 16)
  bytes.writeUInt32BE(height, 20)
  return bytes
}
function box(type, content) {
  const header = Buffer.alloc(8)
  header.writeUInt32BE(content.length + 8)
  header.write(type, 4)
  return Buffer.concat([header, content])
}

test('bounded headers read PNG, JPEG, GIF, BMP and WebP dimensions', () => {
  assert.deepEqual(imageDimensions(png(4032, 3024)), { width: 4032, height: 3024 })
  const gif = Buffer.from('GIF89a\x40\x01\xf0\x00', 'latin1')
  assert.deepEqual(imageDimensions(gif), { width: 320, height: 240 })
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0, 7, 8, 0, 240, 1, 64])
  assert.deepEqual(imageDimensions(jpeg), { width: 320, height: 240 })
  const bmp = Buffer.alloc(54)
  bmp.write('BM'); bmp.writeUInt32LE(40, 14); bmp.writeInt32LE(320, 18); bmp.writeInt32LE(-240, 22)
  assert.deepEqual(imageDimensions(bmp), { width: 320, height: 240 })
  const webp = Buffer.alloc(30)
  webp.write('RIFF'); webp.write('WEBPVP8X', 8)
  webp.writeUIntLE(319, 24, 3); webp.writeUIntLE(239, 27, 3)
  assert.deepEqual(imageDimensions(webp), { width: 320, height: 240 })
  webp.write('VP8 ', 12); webp.set([0x9d, 1, 0x2a], 23)
  webp.writeUInt16LE(320, 26); webp.writeUInt16LE(240, 28)
  assert.deepEqual(imageDimensions(webp), { width: 320, height: 240 })
  webp.write('VP8L', 12); webp[20] = 0x2f
  webp.writeUInt32LE((319 | (239 << 14)) >>> 0, 21)
  assert.deepEqual(imageDimensions(webp), { width: 320, height: 240 })
})

test('nested ISO-BMFF ispe metadata is read without decoding image data', () => {
  const ispe = Buffer.alloc(12)
  ispe.writeUInt32BE(4032, 4); ispe.writeUInt32BE(3024, 8)
  const header = box('ftyp', Buffer.from('heic\0\0\0\0mif1'))
  const metadata = box('meta', Buffer.concat([Buffer.alloc(4), box('iprp', box('ipco', box('ispe', ispe)))]))
  assert.deepEqual(imageDimensions(Buffer.concat([header, metadata])), { width: 4032, height: 3024 })
  assert.equal(imageDimensions(Buffer.concat([header, metadata.subarray(0, 10)])), null)
  assert.equal(imageDimensions(Buffer.concat([header, Buffer.from([0, 0, 0, 1, 109, 101, 116, 97])])), null)
})

test('dimension bombs and malformed/truncated headers never reach an allocator', () => {
  const dimension = imageDimensions(png(0xffffffff, 0xffffffff))
  assert.throws(() => memoryResizePlan(dimension.width, dimension.height), /上限/)
  const source = png(320, 240)
  for (let length = 0; length < 24; length += 1) assert.equal(imageDimensions(source.subarray(0, length)), null)
  assert.equal(imageDimensions(null), null)
  assert.equal(imageDimensions(Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0, 1])), null)
  const padded = Buffer.concat([Buffer.alloc(11), source])
  assert.deepEqual(imageDimensions(padded.subarray(11)), { width: 320, height: 240 })
})
