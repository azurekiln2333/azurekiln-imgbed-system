import assert from 'node:assert/strict'
import { test } from 'node:test'
import { assertDimensions, codecOptions, fitInside, MAX_DECODED_PIXELS, MAX_SOURCE_PIXELS, memoryResizePlan } from '../geometry.js'

test('fitInside keeps aspect ratio without enlarging, and bounds each edge', () => {
  assert.deepEqual(fitInside(4032, 3024, 480), { width: 480, height: 360 })
  assert.deepEqual(fitInside(3024, 4032, 480), { width: 360, height: 480 })
  assert.deepEqual(fitInside(100, 50, 480), { width: 100, height: 50 })
  assert.deepEqual(fitInside(4032, 3024, 0), { width: 4032, height: 3024 })
  assert.deepEqual(fitInside(1, 16384, 64), { width: 1, height: 64 })
  assert.throws(() => fitInside(0, 5, 480), /尺寸无效/)
  assert.throws(() => fitInside(3.5, 5), /尺寸无效/)
})

test('over 60MP receives an 8192px memory guard before encoding', () => {
  assert.deepEqual(memoryResizePlan(12000, 9000), { width: 8192, height: 6144, memoryLimited: true })
  assert.deepEqual(memoryResizePlan(10000, 6000), { width: 10000, height: 6000, memoryLimited: false })
  const square = memoryResizePlan(10000, 10000)
  assert.equal(square.memoryLimited, true)
  assert.ok(square.width <= 8192 && square.height <= 8192)
  assert.ok(square.width * square.height <= MAX_DECODED_PIXELS)
  for (const [width, height] of [[0, 5], [NaN, 5], [Infinity, 5], [1.5, 5], [Number.MAX_SAFE_INTEGER, 2], [12000, 12000], [32769, 1]]) {
    assert.throws(() => memoryResizePlan(width, height))
  }
  assert.doesNotThrow(() => assertDimensions(12000, 10000, MAX_SOURCE_PIXELS))
  assert.throws(() => assertDimensions(12000, 10000))
  for (const edge of [-1, Infinity, NaN, '480', 20000]) assert.throws(() => fitInside(100, 100, edge))
})

test('policy effort maps to real jSquash speed and method options', () => {
  assert.deepEqual(codecOptions('avif', 62, 4), { quality: 62, speed: 5 })
  assert.deepEqual(codecOptions('avif', 100, 9), { quality: 100, speed: 0 })
  assert.deepEqual(codecOptions('webp', 75, 4), { quality: 75, method: 3 })
  assert.deepEqual(codecOptions('webp', -10, 99), { quality: 1, method: 6 })
})
