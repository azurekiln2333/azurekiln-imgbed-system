import assert from 'node:assert/strict'
import { test } from 'node:test'

const nativeCreateImageBitmap = globalThis.createImageBitmap
const nativeImage = globalThis.Image
const nativeOffscreenCanvas = globalThis.OffscreenCanvas

function png(width, height, size = 24) {
  const header = Buffer.alloc(size)
  Buffer.from('\x89PNG\r\n\x1a\n', 'latin1').copy(header)
  if (size >= 24) { header.write('IHDR', 12); header.writeUInt32BE(width, 16); header.writeUInt32BE(height, 20) }
  return new Blob([header], { type: 'image/png' })
}

function canvasStub() {
  return class {
    set width(value) { this._width = value }
    get width() { return this._width }
    set height(value) { this._height = value }
    get height() { return this._height }
    getContext() {
      return {
        drawImage() {},
        getImageData: (_x, _y, width, height) => ({ width, height })
      }
    }
  }
}

test('decoder preflights empty, oversized, SVG, malformed and bomb inputs before native decode', async () => {
  let bitmapCalls = 0
  globalThis.createImageBitmap = async () => { bitmapCalls += 1; throw new Error('decoder should not run') }
  globalThis.Image = undefined
  globalThis.OffscreenCanvas = canvasStub()
  try {
    const { decodeImage } = await import('../decode.js')
    for (const blob of [new Blob(), new Blob([Buffer.alloc(50 * 1024 * 1024 + 1)]),
      new Blob(['<svg xmlns="x"></svg>']), png(0xffffffff, 0xffffffff), png(320, 240, 8)]) {
      await assert.rejects(decodeImage(blob, { format: blob.type === 'image/svg+xml' ? 'svg' : 'png' }))
    }
    assert.equal(bitmapCalls, 0)
  } finally {
    globalThis.createImageBitmap = nativeCreateImageBitmap
    globalThis.Image = nativeImage
    globalThis.OffscreenCanvas = nativeOffscreenCanvas
  }
})

test('large bounded bitmap inputs are resized before reaching RGBA allocation', async () => {
  const calls = []
  globalThis.createImageBitmap = async (blob, options) => {
    calls.push(options)
    return { width: options?.resizeWidth || 12000, height: options?.resizeHeight || 9000, close() {} }
  }
  globalThis.Image = undefined
  globalThis.OffscreenCanvas = canvasStub()
  try {
    const { decodeImage } = await import('../decode.js')
    const decoded = await decodeImage(png(12000, 9000), { format: 'png' })
    assert.deepEqual(calls, [{ resizeWidth: 8192, resizeHeight: 6144 }])
    assert.equal(decoded.pixels.width, 8192)
    assert.equal(decoded.pixels.height, 6144)
    assert.equal(decoded.sourceWidth, 12000)
    assert.equal(decoded.sourceHeight, 9000)
    assert.equal(decoded.memoryLimited, true)
  } finally {
    globalThis.createImageBitmap = nativeCreateImageBitmap
    globalThis.Image = nativeImage
    globalThis.OffscreenCanvas = nativeOffscreenCanvas
  }
})

test('native decode timeout closes late bitmaps and rejects safely', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let resolveBitmap
  let entered
  const started = new Promise(resolve => { entered = resolve })
  let closed = false
  globalThis.createImageBitmap = () => new Promise(resolve => { resolveBitmap = resolve; entered() })
  globalThis.Image = undefined
  globalThis.OffscreenCanvas = canvasStub()
  try {
    const { decodeImage } = await import('../decode.js')
    const pending = decodeImage(png(10, 10), { format: 'png' })
    const rejection = assert.rejects(pending, /超时/)
    await started
    t.mock.timers.tick(30_000)
    await rejection
    resolveBitmap({ close() { closed = true } })
    await Promise.resolve()
    await Promise.resolve()
    assert.equal(closed, true)
  } finally {
    globalThis.createImageBitmap = nativeCreateImageBitmap
    globalThis.Image = nativeImage
    globalThis.OffscreenCanvas = nativeOffscreenCanvas
  }
})
