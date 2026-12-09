import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ACCEPT_ATTR, fileFormat, isAcceptedFile, mimeForFormat, sniffImageFormat } from '../formats.js'

const bytes = text => new TextEncoder().encode(text)

test('accepted formats include HEIC/HEIF and JXL even with missing OS MIME', () => {
  assert.equal(ACCEPT_ATTR, 'image/jpeg,image/png,image/gif,image/webp,image/avif,image/heic,image/heif,image/svg+xml,image/bmp,.heic,.heif,.jxl')
  for (const name of ['photo.HEIC', 'photo.heif', 'photo.jxl', 'photo.avif', 'photo.jpeg']) {
    assert.equal(isAcceptedFile({ name, type: '' }), true, name)
  }
  assert.equal(isAcceptedFile({ name: 'photo', type: 'image/png' }), true)
  assert.equal(isAcceptedFile({ name: 'photo.HEIC', type: 'application/octet-stream' }), true)
  assert.equal(isAcceptedFile({ name: 'clip.mp4', type: 'video/mp4' }), false)
  assert.equal(isAcceptedFile(null), false)
  assert.equal(fileFormat({ name: 'photo.jpg', type: '' }), 'jpeg')
  assert.equal(mimeForFormat('heic'), 'image/heic')
})

test('sniffs raster image magic, JPEG XL codestream/container, and SVG prologs', () => {
  assert.equal(sniffImageFormat(new Uint8Array([0xff, 0xd8, 0xff])), 'jpeg')
  assert.equal(sniffImageFormat(new Uint8Array([0x89, 0x50, 0x4e, 0x47])), 'png')
  assert.equal(sniffImageFormat(bytes('GIF89a')), 'gif')
  assert.equal(sniffImageFormat(bytes('RIFF1234WEBP')), 'webp')
  assert.equal(sniffImageFormat(bytes('BM1234')), 'bmp')
  assert.equal(sniffImageFormat(new Uint8Array([0xff, 0x0a])), 'jxl')
  assert.equal(sniffImageFormat(new Uint8Array([0, 0, 0, 12, 0x4a, 0x58, 0x4c, 32, 13, 10, 0x87, 10])), 'jxl')
  assert.equal(sniffImageFormat(bytes('\uFEFF \n<?xml version="1.0"?>\n<!-- image --> <svg xmlns="x"></svg>')), 'svg')
  assert.equal(sniffImageFormat(bytes('<html><svg></svg></html>')), null)
  assert.equal(sniffImageFormat(new Uint8Array()), null)
})

test('compatible AVIF brand takes precedence over generic mif1 HEIF brand', () => {
  const box = bytes('\0\0\0\x18ftypmif1\0\0\0\0mif1avif')
  assert.equal(sniffImageFormat(box), 'avif')
  assert.equal(sniffImageFormat(bytes('\0\0\0\x14ftypheic\0\0\0\0mif1')), 'heic')
  assert.equal(sniffImageFormat(bytes('\0\0\0\x14ftypisom\0\0\0\0mp42')), null)
  assert.equal(sniffImageFormat(box.subarray(0, 7)), null)
})
