import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createUploadPreparer } from '../prepare.js'
import { prepareUpload } from '../index.js'
import { splitMotionPhoto } from '../motionPhoto.js'

function file(data = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(1000)]), name = 'IMG_1.jpg', type = 'image/jpeg') {
  return new File([data], name, { type })
}
function motionFile() {
  const clip = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(20)])
  const payload = Buffer.from(`http://ns.adobe.com/xap/1.0/\0<rdf:Description GCamera:MicroVideo="1" GCamera:MicroVideoOffset="${clip.length}"/>`, 'latin1')
  const length = Buffer.alloc(2)
  length.writeUInt16BE(payload.length + 2)
  return file(Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe1]), length, payload, Buffer.from([0xff, 0xda, 0, 2]), Buffer.alloc(1000), Buffer.from([0xff, 0xd9]), clip]))
}
function harness({ fail = [], decodeFails = false, displaySize = 10, memoryLimited = false } = {}) {
  const calls = []
  let disposed = false
  let decodedBlob
  const prepare = createUploadPreparer({
    async decode(blob, { format }) {
      decodedBlob = blob
      calls.push({ stage: 'decode', format })
      if (decodeFails) throw new Error('decode failed')
      return { pixels: { data: new Uint8ClampedArray(16), width: 2, height: 2 }, sourceWidth: 4, sourceHeight: 3, memoryLimited }
    },
    createEncoder() {
      return {
        async encode(pixels, options) {
          calls.push(options)
          if (fail.includes(options.format)) throw new Error('encode failed')
          return { buffer: new ArrayBuffer(options.maxEdge === 480 ? 5 : displaySize), width: 2, height: 2 }
        },
        dispose() { disposed = true }
      }
    }
  })
  return { prepare, calls, get decodedBlob() { return decodedBlob }, get disposed() { return disposed } }
}

test('public API disabled path passes the File through unchanged, without optional parts', async () => {
  const input = motionFile()
  const result = await prepareUpload(input, { enabled: false, archive: { mode: 'always' }, live: { mode: 'keep' } })
  assert.equal(result.display, input)
  assert.equal(result.original, null)
  assert.equal(result.liveVideo, null)
  assert.equal(result.thumb, null)
  assert.equal(result.meta.client_processed, false)
  assert.equal(result.meta.is_live, true)
  assert.deepEqual(result.stats, { originalSize: input.size, outputSize: input.size })
})

test('encodes display plus thumbnail with the exact meta, stats and progress shape', async () => {
  const { prepare, calls } = harness()
  const progress = []
  const input = file()
  const result = await prepare(input, {}, {}, value => progress.push(value))
  assert.equal(result.display.type, 'image/avif')
  assert.equal(result.displayName, 'IMG_1.avif')
  assert.equal(result.thumb.type, 'image/webp')
  assert.equal(result.original, null)
  assert.deepEqual(result.stats, { originalSize: input.size, outputSize: 15 })
  assert.deepEqual(result.meta, {
    client_processed: true, original_name: 'IMG_1.jpg', original_size: input.size,
    original_mime: 'image/jpeg', display_format: 'avif', width: 2, height: 2,
    is_live: false, live_source: null, archive_requested: false, warnings: []
  })
  assert.deepEqual(calls, [{ stage: 'decode', format: 'jpeg' }, { format: 'avif', quality: 62, effort: 4, maxEdge: 0 }, { format: 'webp', quality: 75, effort: 4, maxEdge: 480 }])
  assert.deepEqual([...new Set(progress.map(value => value.stage))], ['detect', 'decode', 'encode-display', 'encode-thumb', 'done'])
  assert.ok(progress.every((value, i) => value.ratio >= 0 && value.ratio <= 1 && (!i || value.ratio >= progress[i - 1].ratio)))
})

test('Live video is stripped before decoding and archiving, kept only by admin policy', async () => {
  const input = motionFile()
  const split = splitMotionPhoto(new Uint8Array(await input.arrayBuffer()))
  const worker = harness()
  const result = await worker.prepare(input, { archive: { mode: 'always' }, live: { mode: 'keep' } }, { archive: false })
  assert.equal(result.meta.is_live, true)
  assert.equal(result.meta.live_source, 'android_xmp')
  assert.equal(result.meta.archive_requested, true)
  assert.deepEqual(new Uint8Array(await result.original.arrayBuffer()), split.still)
  assert.deepEqual(new Uint8Array(await worker.decodedBlob.arrayBuffer()), split.still)
  assert.deepEqual(new Uint8Array(await result.liveVideo.arrayBuffer()), split.video)
  assert.equal(result.stats.outputSize, 15 + split.still.length + split.video.length)
  const stripped = await harness().prepare(input, {}, { keepLive: true })
  assert.equal(stripped.liveVideo, null)
  assert.equal(stripped.meta.is_live, true)
  assert.equal(worker.disposed, true)
})

test('AVIF failure retries WebP; dual failure falls back to the stripped original', async () => {
  const input = motionFile()
  const fallback = harness({ fail: ['avif'] })
  const webp = await fallback.prepare(input, {})
  assert.equal(webp.meta.display_format, 'webp')
  assert.equal(webp.displayName, 'IMG_1.webp')
  assert.deepEqual(webp.meta.warnings, ['avif_failed_fallback_webp'])
  const passthrough = harness({ fail: ['avif', 'webp'] })
  const original = await passthrough.prepare(input, {})
  assert.equal(original.meta.client_processed, false)
  assert.ok(original.display.size < input.size)
  assert.match(await original.display.text(), /GCamera:MicroVideo="0"/)
  assert.deepEqual(original.meta.warnings, ['avif_failed_fallback_webp', 'encode_failed_passthrough', 'thumb_failed'])
  assert.equal(passthrough.disposed, true)
})

test('larger encodes keep displayable originals but not HEIC; metadata matches the kept display', async () => {
  const input = file()
  const result = await harness({ displaySize: input.size + 1 }).prepare(input, {})
  assert.equal(result.display, input)
  assert.equal(result.displayName, 'IMG_1.jpg')
  assert.equal(result.meta.display_format, 'jpeg')
  assert.equal(result.meta.width, 4)
  assert.equal(result.meta.height, 3)
  assert.deepEqual(result.meta.warnings, ['kept_original_smaller'])
  const heic = file(Buffer.from('\0\0\0\x14ftypheic\0\0\0\0mif1'), 'photo.HEIC', '')
  const converted = await harness({ displaySize: 100 }).prepare(heic, {})
  assert.equal(converted.display.type, 'image/avif')
  assert.equal(converted.displayName, 'photo.avif')
})

test('GIF animation and SVG are passthrough; only GIF gets a thumbnail', async () => {
  const gif = file(Buffer.from('GIF89a'), 'animation.gif', 'image/gif')
  const fixture = harness()
  const result = await fixture.prepare(gif, {})
  assert.equal(result.display, gif)
  assert.equal(result.meta.client_processed, true)
  assert.equal(result.thumb.type, 'image/webp')
  assert.equal(fixture.calls.length, 2)
  const svg = file(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'), 'vector.svg', 'image/svg+xml')
  const vector = harness()
  const svgResult = await vector.prepare(svg, {}, { archive: true })
  assert.equal(svgResult.display, svg)
  assert.equal(svgResult.original, svg)
  assert.equal(svgResult.meta.client_processed, true)
  assert.equal(svgResult.thumb, null)
  assert.deepEqual(vector.calls, [])
})

test('decode failures cannot block an upload; memory guard and policy settings reach the encoder', async () => {
  const result = await harness({ decodeFails: true }).prepare(file(), {})
  assert.equal(result.meta.client_processed, false)
  assert.deepEqual(result.meta.warnings, ['encode_failed_passthrough'])
  const fixture = harness({ memoryLimited: true })
  const limited = await fixture.prepare(file(), { display: { format: 'webp', quality: 80, effort: 7, max_edge: 1200 }, allow_user_override: false }, { displayFormat: 'avif' })
  assert.deepEqual(limited.meta.warnings, ['downscaled_for_memory'])
  assert.deepEqual(fixture.calls[1], { format: 'webp', quality: 80, effort: 7, maxEdge: 1200 })
  await assert.rejects(fixture.prepare(file(Buffer.from('video'), 'clip.mp4', 'video/mp4'), {}), /不支持/)
})

test('file guards run before reading bytes or decoding', async () => {
  const fixture = harness()
  const empty = file(Buffer.alloc(0))
  empty.arrayBuffer = () => { throw new Error('must not read empty file') }
  await assert.rejects(fixture.prepare(empty, {}), /非空文件/)
  const oversized = file()
  Object.defineProperty(oversized, 'size', { value: 50 * 1024 * 1024 + 1 })
  oversized.arrayBuffer = () => { throw new Error('must not read oversized file') }
  await assert.rejects(fixture.prepare(oversized, { enabled: false }), /50MB/)
  assert.deepEqual(fixture.calls, [])
})

test('invalid decoder pixel data falls back without constructing a worker', async () => {
  const prepare = createUploadPreparer({
    async decode() { return { pixels: { width: 20000, height: 20000, data: new Uint8ClampedArray(16) } } },
    createEncoder() { throw new Error('must not encode invalid pixels') }
  })
  const input = file()
  const result = await prepare(input, {})
  assert.equal(result.display, input)
  assert.equal(result.meta.client_processed, false)
  assert.deepEqual(result.meta.warnings, ['encode_failed_passthrough'])
})
