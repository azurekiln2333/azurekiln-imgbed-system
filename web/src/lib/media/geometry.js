export const MAX_DECODED_PIXELS = 60_000_000
export const MAX_SOURCE_PIXELS = 120_000_000
export const MAX_SOURCE_EDGE = 32768
export const MEMORY_MAX_EDGE = 8192

export function assertDimensions(width, height, maxPixels = MAX_DECODED_PIXELS) {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1) {
    throw new Error('图片尺寸无效')
  }
  // Division avoids overflowing before the bound is checked.
  if (width > MAX_SOURCE_EDGE || height > MAX_SOURCE_EDGE || width > Math.floor(maxPixels / height)) {
    throw new Error('图片尺寸超出浏览器安全处理上限')
  }
}

export function fitInside(width, height, maxEdge = 0) {
  assertDimensions(width, height, MAX_SOURCE_PIXELS)
  if (!Number.isSafeInteger(maxEdge) || maxEdge < 0 || maxEdge > 16384) throw new Error('缩放尺寸无效')
  const scale = maxEdge > 0 ? Math.min(1, maxEdge / Math.max(width, height)) : 1
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) }
}

export function memoryResizePlan(width, height) {
  assertDimensions(width, height, MAX_SOURCE_PIXELS)
  const memoryLimited = width > Math.floor(MAX_DECODED_PIXELS / height)
  if (!memoryLimited) return { width, height, memoryLimited }
  // 8192 squared is still > 60 MP: bound the area as well as the longest edge.
  const scale = Math.min(MEMORY_MAX_EDGE / Math.max(width, height), Math.sqrt(MAX_DECODED_PIXELS / width / height))
  return { width: Math.max(1, Math.floor(width * scale)), height: Math.max(1, Math.floor(height * scale)), memoryLimited }
}

// jSquash uses speed (AVIF) / method (WebP), not sharp's effort option.
export function codecOptions(format, quality, effort = 4) {
  const q = Math.max(1, Math.min(100, Math.round(Number(quality) || 1)))
  const e = Math.max(0, Math.min(9, Math.round(Number(effort) || 0)))
  return format === 'avif'
    ? { quality: q, speed: 9 - e }
    : { quality: q, method: Math.round(e * 6 / 9) }
}
