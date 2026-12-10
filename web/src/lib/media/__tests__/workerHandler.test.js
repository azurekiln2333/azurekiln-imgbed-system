import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createEncodeHandler } from '../workerHandler.js'

function harness() {
  const calls = []
  const replies = []
  const handler = createEncodeHandler({
    imageData(data, width, height) { calls.push('pixels'); return { data, width, height } },
    async resize(image, size) { calls.push('resize'); return { ...image, ...size } },
    async encodeAvif() { calls.push('avif'); return new ArrayBuffer(3) },
    async encodeWebp() { calls.push('webp'); return new ArrayBuffer(3) },
    postMessage(message) { replies.push(message) }
  })
  return { calls, replies, handler }
}
const request = () => ({ id: 1, pixels: new Uint8ClampedArray(16), width: 2, height: 2,
  task: 'avif', quality: 62, effort: 4, maxEdge: 0 })

test('malformed worker requests cannot allocate canvas or invoke WASM', async () => {
  const fixture = harness()
  for (const data of [null, [], {}, { ...request(), id: -1 }, { ...request(), id: '1' },
    { ...request(), width: 0 }, { ...request(), width: Infinity },
    { ...request(), width: 20000, height: 20000 },
    { ...request(), pixels: 2 ** 32 - 1 }, { ...request(), pixels: new Uint8ClampedArray(15) },
    { ...request(), pixels: new Uint8ClampedArray(32).subarray(4, 20) },
    { ...request(), task: 'javascript:' }, { ...request(), quality: NaN },
    { ...request(), effort: '9' }, { ...request(), maxEdge: 100000 }]) {
    await fixture.handler({ data })
    assert.equal(typeof fixture.replies.at(-1).error, 'string')
  }
  assert.deepEqual(fixture.calls, [])
})

test('worker resizes valid pixels and responds with matching dimensions', async () => {
  const fixture = harness()
  await fixture.handler({ data: { ...request(), task: 'webp', maxEdge: 1 } })
  assert.deepEqual(fixture.calls, ['pixels', 'resize', 'webp'])
  assert.equal(fixture.replies[0].id, 1)
  assert.equal(fixture.replies[0].width, 1)
  assert.equal(fixture.replies[0].height, 1)
  assert.equal(fixture.replies[0].buffer.byteLength, 3)
})

test('worker refuses overlapping requests without running a second codec', async () => {
  const fixture = harness()
  const first = fixture.handler({ data: request() })
  await fixture.handler({ data: { ...request(), id: 2 } })
  await first
  assert.deepEqual(fixture.calls, ['pixels', 'avif'])
  assert.ok(fixture.replies.some(message => message.id === 2 && message.error))
  assert.ok(fixture.replies.some(message => message.id === 1 && message.buffer))
})
