export const MAX_DECODED_PIXELS = 60_000_000
export const MEMORY_MAX_EDGE = 8192

export function fitInside(width, height, maxEdge = 0) {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1) {
    throw new Error('图片尺寸无效')
  }
  const edge = Number(maxEdge)
  const scale = Number.isFinite(edge) && edge > 0 ? Math.min(1, edge / Math.max(width, height)) : 1
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) }
}

export function memoryResizePlan(width, height) {
  const memoryLimited = width * height > MAX_DECODED_PIXELS
  return { ...fitInside(width, height, memoryLimited ? MEMORY_MAX_EDGE : 0), memoryLimited }
}

// jSquash uses speed (AVIF) / method (WebP), not sharp's effort option.
export function codecOptions(format, quality, effort = 4) {
  const q = Math.max(1, Math.min(100, Math.round(Number(quality) || 1)))
  const e = Math.max(0, Math.min(9, Math.round(Number(effort) || 0)))
  return format === 'avif'
    ? { quality: q, speed: 9 - e }
    : { quality: q, method: Math.round(e * 6 / 9) }
}
