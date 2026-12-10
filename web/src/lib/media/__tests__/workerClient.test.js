import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createWorkerEncoder } from '../workerClient.js'

function harness(handler, timeout = 1000) {
  const workers = []
  const encoder = createWorkerEncoder({
    timeout,
    workerFactory() {
      const worker = {
        terminated: false, onmessage: null, onerror: null, onmessageerror: null,
        terminate() { this.terminated = true },
        postMessage(message) { handler(this, message, workers.length) }
      }
      workers.push(worker)
      return worker
    }
  })
  return { workers, encoder }
}
const pixels = { data: new Uint8ClampedArray(16), width: 2, height: 2 }
const reply = (worker, message) => worker.onmessage({ data: { id: message.id, buffer: new ArrayBuffer(3), width: 2, height: 2 } })
test('worker receives pixel contract and is reused for sequential encodes', async () => {
  const messages = []
  const { encoder, workers } = harness((worker, message) => { messages.push(message); queueMicrotask(() => reply(worker, message)) })
  try {
    const display = await encoder.encode(pixels, { format: 'avif', quality: 62, effort: 4, maxEdge: 480 })
    const thumb = await encoder.encode(pixels, { format: 'webp', quality: 75, maxEdge: 64 })
    assert.equal(display.buffer.byteLength, 3)
    assert.equal(thumb.width, 2)
    assert.equal(workers.length, 1)
    assert.deepEqual(messages[0], { id: 1, pixels: pixels.data, width: 2, height: 2, task: 'avif', quality: 62, effort: 4, maxEdge: 480 })
    assert.equal(pixels.data.byteLength, 16)
  } finally { encoder.dispose() }
  assert.equal(workers[0].terminated, true)
})

test('worker exception discards the instance before WebP fallback', async () => {
  const { encoder, workers } = harness((worker, message, number) => queueMicrotask(() => {
    if (number === 1) worker.onerror({ message: 'out of memory', preventDefault() {} })
    else reply(worker, message)
  }))
  try {
    await assert.rejects(encoder.encode(pixels, { format: 'avif' }), /out of memory/)
    assert.equal(workers[0].terminated, true)
    await encoder.encode(pixels, { format: 'webp' })
    assert.equal(workers.length, 2)
  } finally { encoder.dispose() }
})

test('timeouts terminate the worker and allow a fresh request', async () => {
  const { encoder, workers } = harness((worker, message, number) => { if (number > 1) queueMicrotask(() => reply(worker, message)) }, 10)
  try {
    await assert.rejects(encoder.encode(pixels, { format: 'avif' }), /超时/)
    assert.equal(workers[0].terminated, true)
    await encoder.encode(pixels, { format: 'webp' })
    assert.equal(workers.length, 2)
  } finally { encoder.dispose() }
})

test('protocol errors, postMessage errors and worker-reported errors reject safely', async () => {
  for (const handler of [
    (worker, message) => queueMicrotask(() => worker.onmessage({ data: { id: message.id, buffer: new ArrayBuffer(0) } })),
    worker => queueMicrotask(() => worker.onmessageerror()),
    () => { throw new Error('clone failed') },
    (worker, message) => queueMicrotask(() => worker.onmessage({ data: { id: message.id, error: 'encode failed' } }))
  ]) {
    const { encoder, workers } = harness(handler)
    try {
      await assert.rejects(encoder.encode(pixels, { format: 'avif' }))
      assert.equal(workers[0].terminated, true)
    } finally { encoder.dispose() }
  }
})

test('concurrent requests are queued rather than overwriting the active promise', async () => {
  const { encoder, workers } = harness((worker, message) => setTimeout(() => reply(worker, message), 5))
  try {
    const results = await Promise.all([encoder.encode(pixels, { format: 'avif' }), encoder.encode(pixels, { format: 'webp' })])
    assert.equal(results.length, 2)
    assert.equal(workers.length, 1)
  } finally { encoder.dispose() }
  await assert.rejects(encoder.encode(pixels, { format: 'avif' }), /已关闭/)
})

test('an idle worker crash is discarded before the next encode', async () => {
  const { encoder, workers } = harness((worker, message) => queueMicrotask(() => reply(worker, message)))
  try {
    await encoder.encode(pixels, { format: 'avif' })
    workers[0].onerror({ message: 'idle worker crash' })
    assert.equal(workers[0].terminated, true)
    await encoder.encode(pixels, { format: 'webp' })
    assert.equal(workers.length, 2)
  } finally { encoder.dispose() }
})

test('dispose cancels an in-flight request and clears its timeout', async () => {
  const { encoder, workers } = harness(() => {})
  const pending = encoder.encode(pixels, { format: 'avif' })
  await Promise.resolve()
  encoder.dispose()
  await assert.rejects(pending, /已关闭/)
  assert.equal(workers[0].terminated, true)
})

test('invalid pixels and codec settings never create a worker or clone buffers', async () => {
  const { encoder, workers } = harness(() => { throw new Error('must not send') })
  try {
    for (const invalid of [null, {}, { ...pixels, width: NaN }, { ...pixels, width: Infinity },
      { ...pixels, width: Number.MAX_SAFE_INTEGER, height: 2 },
      { ...pixels, data: new Uint8ClampedArray(15) },
      { ...pixels, data: new Uint8Array(16) },
      { ...pixels, data: new Uint8ClampedArray(32).subarray(4, 20) }]) {
      await assert.rejects(encoder.encode(invalid, { format: 'avif' }))
    }
    for (const options of [null, {}, { format: 'jpeg' }, { format: 'avif', quality: Infinity },
      { format: 'avif', quality: '80' }, { format: 'webp', effort: -1 },
      { format: 'webp', maxEdge: -1 }, { format: 'webp', maxEdge: 20000 }]) {
      await assert.rejects(encoder.encode(pixels, options))
    }
    assert.equal(workers.length, 0)
  } finally { encoder.dispose() }
})

test('mismatched result geometry, huge buffers and non-string errors discard the worker', async () => {
  for (const payload of [
    { buffer: new ArrayBuffer(3), width: 3, height: 2 },
    { buffer: new ArrayBuffer(3), width: 2, height: Infinity },
    { buffer: new ArrayBuffer(50 * 1024 * 1024 + 1), width: 2, height: 2 },
    { error: { message: 'not a protocol string' } }, { error: 'x'.repeat(257) }
  ]) {
    const { encoder, workers } = harness((worker, message) => queueMicrotask(() => worker.onmessage({ data: { id: message.id, ...payload } })))
    try {
      await assert.rejects(encoder.encode(pixels, { format: 'webp' }))
      assert.equal(workers[0].terminated, true)
    } finally { encoder.dispose() }
  }
})

test('stale responses cannot settle the current request', async () => {
  const { encoder } = harness((worker, message) => queueMicrotask(() => {
    worker.onmessage({ data: { id: message.id - 1, error: 'stale' } })
    reply(worker, message)
  }))
  try { assert.equal((await encoder.encode(pixels, { format: 'webp' })).width, 2) }
  finally { encoder.dispose() }
})

test('a bounded queue rejects excess work and dispose rejects all pending requests', async () => {
  const { encoder, workers } = harness(() => {})
  const requests = Array.from({ length: 4 }, () => encoder.encode(pixels, { format: 'webp' }))
  const settled = Promise.allSettled(requests)
  await assert.rejects(encoder.encode(pixels, { format: 'webp' }), /队列已满/)
  encoder.dispose()
  assert.ok((await settled).every(result => result.status === 'rejected'))
  assert.ok(workers.length <= 1)
})
