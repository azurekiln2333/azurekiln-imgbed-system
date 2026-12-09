import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildUploadForm } from '../index.js'

function prepared() {
  return {
    display: new Blob(['display'], { type: 'image/avif' }), displayName: 'IMG_1.avif',
    thumb: new Blob(['thumb'], { type: 'image/webp' }),
    original: new Blob(['original'], { type: 'image/jpeg' }),
    liveVideo: new Blob(['video'], { type: 'video/mp4' }),
    meta: { original_name: 'IMG_1.jpg', client_processed: true, archive_requested: true, is_live: true }
  }
}

test('multipart preserves public field names, filenames, metadata and privacy', async () => {
  const value = prepared()
  const form = buildUploadForm(value, { mountKey: 'mount-1', isPrivate: true })
  assert.deepEqual([...form.keys()], ['image', 'thumb', 'original', 'live_video', 'meta', 'mount_key', 'is_private'])
  assert.equal(form.get('image').name, 'IMG_1.avif')
  assert.equal(form.get('thumb').name, 'IMG_1.thumb.webp')
  assert.equal(form.get('original').name, 'IMG_1.jpg')
  assert.equal(form.get('live_video').name, 'IMG_1.live.mp4')
  assert.equal(await form.get('image').text(), 'display')
  assert.deepEqual(JSON.parse(form.get('meta')), value.meta)
  assert.equal(form.get('mount_key'), 'mount-1')
  assert.equal(form.get('is_private'), '1')
})

test('optional parts are absent for display-only uploads', () => {
  const value = prepared()
  value.thumb = value.original = value.liveVideo = null
  const form = buildUploadForm(value, { mountKey: 'public', isPrivate: false })
  assert.deepEqual([...form.keys()], ['image', 'meta', 'mount_key', 'is_private'])
  assert.equal(form.get('is_private'), '0')
})

test('QuickTime Live part uses a MOV filename', () => {
  const value = prepared()
  value.liveVideo = new Blob(['video'], { type: 'video/quicktime' })
  assert.equal(buildUploadForm(value).get('live_video').name, 'IMG_1.live.mov')
})
