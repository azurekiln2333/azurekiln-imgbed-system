import { assertDimensions, fitInside } from './geometry.js'

export const MAX_FILE_BYTES = 50 * 1024 * 1024
export const MAX_THUMB_BYTES = 2 * 1024 * 1024

export function assertInputBlob(blob) {
  if (!(blob instanceof Blob) || !Number.isSafeInteger(blob.size) || blob.size < 1 || blob.size > MAX_FILE_BYTES) {
    throw new Error('图片必须为非空文件且不能超过 50MB')
  }
}

export function assertPixels(pixels) {
  if (!pixels || typeof pixels !== 'object') throw new Error('图片像素数据无效')
  assertDimensions(pixels.width, pixels.height)
  const data = pixels.data
  const expected = pixels.width * pixels.height * 4
  // jSquash AVIF/resize read the entire underlying buffer. Subarray views
  // must not accidentally expose unrelated bytes or inflate the WASM copy.
  if (!(data instanceof Uint8ClampedArray) || !(data.buffer instanceof ArrayBuffer)
    || data.byteOffset !== 0 || data.byteLength !== expected || data.buffer.byteLength !== expected) {
    throw new Error('图片像素数据无效')
  }
}

export function encodeSettings(options = {}) {
  if (!options || typeof options !== 'object' || !['avif', 'webp'].includes(options.format)) {
    throw new Error('不支持的编码格式')
  }
  const { format, quality = 75, effort = 4, maxEdge = 0 } = options
  if (!Number.isInteger(quality) || quality < 1 || quality > 100
    || !Number.isInteger(effort) || effort < 0 || effort > 9
    || !Number.isInteger(maxEdge) || maxEdge < 0 || maxEdge > 16384) {
    throw new Error('图片编码参数无效')
  }
  return { format, quality, effort, maxEdge }
}

export function decodeEncodeRequest(message) {
  if (!message || typeof message !== 'object' || Array.isArray(message)
    || !Number.isSafeInteger(message.id) || message.id < 1) throw new Error('图片编码消息无效')
  const { id, pixels, width, height, task, quality, effort, maxEdge } = message
  assertPixels({ data: pixels, width, height })
  const settings = encodeSettings({ format: task, quality, effort, maxEdge })
  return { id, pixels, width, height, ...settings, size: fitInside(width, height, settings.maxEdge) }
}

export function validateEncodeResult(message, expected) {
  if (!message || typeof message !== 'object' || Array.isArray(message)
    || message.width !== expected.width || message.height !== expected.height
    || !(message.buffer instanceof ArrayBuffer) || !message.buffer.byteLength
    || message.buffer.byteLength > MAX_FILE_BYTES) throw new Error('图片编码返回了无效数据')
  assertDimensions(message.width, message.height)
  return { buffer: message.buffer, width: message.width, height: message.height }
}
