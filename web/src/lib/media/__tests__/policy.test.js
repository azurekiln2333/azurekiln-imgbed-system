import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DEFAULT_COMPRESSION_POLICY, mergeCompressionPolicy, resolveUploadOptions } from '../policy.js'

test('defaults and partial policy merging do not mutate shared nested values', () => {
  const policy = mergeCompressionPolicy({ display: { quality: 80 }, archive: { default_on: true } })
  assert.equal(policy.display.quality, 80)
  assert.equal(policy.display.format, 'avif')
  assert.equal(policy.archive.mode, 'optional')
  policy.thumb.max_edge = 100
  assert.equal(DEFAULT_COMPRESSION_POLICY.thumb.max_edge, 480)
  assert.deepEqual(resolveUploadOptions(), { displayFormat: 'avif', archive: false, keepLive: false })
})

test('user choices only override format and optional archive when permitted', () => {
  assert.deepEqual(resolveUploadOptions({}, { displayFormat: 'webp', archive: true, keepLive: true }),
    { displayFormat: 'webp', archive: true, keepLive: false })
  assert.deepEqual(resolveUploadOptions({ allow_user_override: false }, { displayFormat: 'webp', archive: true }),
    { displayFormat: 'avif', archive: false, keepLive: false })
  assert.deepEqual(resolveUploadOptions({ allow_user_override: false, display: { format: 'webp' }, archive: { default_on: true } }, { displayFormat: 'avif', archive: false }),
    { displayFormat: 'webp', archive: true, keepLive: false })
})

test('off and always archive modes cannot be overridden; live is admin-controlled', () => {
  assert.equal(resolveUploadOptions({ archive: { mode: 'off' } }, { archive: true }).archive, false)
  assert.equal(resolveUploadOptions({ archive: { mode: 'always' } }, { archive: false }).archive, true)
  assert.equal(resolveUploadOptions({ archive: { default_on: true } }).archive, true)
  assert.equal(resolveUploadOptions({ live: { mode: 'keep' } }, { keepLive: false }).keepLive, true)
  assert.equal(resolveUploadOptions({}, { displayFormat: 'jxl' }).displayFormat, 'avif')
})

test('policy boundary drops unknown keys and rejects non-finite or wrongly typed settings', () => {
  const policy = mergeCompressionPolicy({
    enabled: 'false', allow_user_override: 0, arbitrary: 'ignored',
    display: { format: 'jxl', quality: Infinity, effort: NaN, max_edge: -1, arbitrary: true },
    thumb: { format: 'avif', quality: '99', max_edge: 100000 },
    archive: { mode: 'bogus', default_on: 'true' }, live: { mode: '__proto__' }
  })
  assert.deepEqual(policy, DEFAULT_COMPRESSION_POLICY)
  assert.deepEqual(mergeCompressionPolicy(null), DEFAULT_COMPRESSION_POLICY)
  assert.deepEqual(mergeCompressionPolicy({ display: null, thumb: [] }), DEFAULT_COMPRESSION_POLICY)
})
