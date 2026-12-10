// Read dimensions from bounded headers before invoking a browser/native decoder.
// This is a resource preflight, not an authoritative file-format validator.
export const HEADER_BYTES = 1024 * 1024

function ascii(bytes, offset, value) {
  return offset >= 0 && offset + value.length <= bytes.length
    && value.split('').every((character, i) => bytes[offset + i] === character.charCodeAt(0))
}

function bmffDimensions(bytes, view) {
  let budget = 4096
  let largest = null
  function boxes(start, end, depth) {
    if (depth > 8) return
    for (let offset = start; offset + 8 <= end && budget > 0;) {
      budget -= 1
      let size = view.getUint32(offset)
      let header = 8
      if (size === 1) {
        if (offset + 16 > end) return
        size = view.getUint32(offset + 8) * 2 ** 32 + view.getUint32(offset + 12)
        header = 16
      } else if (size === 0) size = end - offset
      if (!Number.isSafeInteger(size) || size < header) return
      const boxEnd = Math.min(end, offset + size)
      const content = offset + header
      if (ascii(bytes, offset + 4, 'ispe') && content + 12 <= boxEnd) {
        const dimension = { width: view.getUint32(content + 4), height: view.getUint32(content + 8) }
        if (!largest || dimension.width * dimension.height > largest.width * largest.height) largest = dimension
      } else if (ascii(bytes, offset + 4, 'meta')) boxes(content + 4, boxEnd, depth + 1)
      else if (ascii(bytes, offset + 4, 'iprp') || ascii(bytes, offset + 4, 'ipco')) boxes(content, boxEnd, depth + 1)
      offset += size
    }
  }
  boxes(0, bytes.length, 0)
  return largest
}

export function imageDimensions(bytes) {
  if (!(bytes instanceof Uint8Array)) return null
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (bytes.length >= 24 && ascii(bytes, 0, '\x89PNG\r\n\x1a\n') && ascii(bytes, 12, 'IHDR')) {
    return { width: view.getUint32(16), height: view.getUint32(20) }
  }
  if (bytes.length >= 10 && ascii(bytes, 0, 'GIF8')) {
    return { width: view.getUint16(6, true), height: view.getUint16(8, true) }
  }
  if (bytes.length >= 26 && ascii(bytes, 0, 'BM')) {
    const header = view.getUint32(14, true)
    if (header === 12) return { width: view.getUint16(18, true), height: view.getUint16(20, true) }
    if (header >= 40) return { width: view.getInt32(18, true), height: Math.abs(view.getInt32(22, true)) }
  }
  if (bytes.length >= 16 && ascii(bytes, 0, 'RIFF') && ascii(bytes, 8, 'WEBP')) {
    if (bytes.length >= 30 && ascii(bytes, 12, 'VP8X')) {
      const u24 = offset => bytes[offset] + (bytes[offset + 1] << 8) + (bytes[offset + 2] << 16)
      return { width: 1 + u24(24), height: 1 + u24(27) }
    }
    if (bytes.length >= 30 && ascii(bytes, 12, 'VP8 ') && ascii(bytes, 23, '\x9d\x01\x2a')) {
      return { width: view.getUint16(26, true) & 0x3fff, height: view.getUint16(28, true) & 0x3fff }
    }
    if (bytes.length >= 25 && ascii(bytes, 12, 'VP8L') && bytes[20] === 0x2f) {
      const packed = view.getUint32(21, true)
      return { width: (packed & 0x3fff) + 1, height: ((packed >>> 14) & 0x3fff) + 1 }
    }
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let offset = 2
    while (offset + 3 < bytes.length) {
      if (bytes[offset++] !== 0xff) return null
      while (bytes[offset] === 0xff) offset += 1
      const marker = bytes[offset++]
      if (marker === 0xda || marker === 0xd9 || marker === undefined) return null
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue
      if (offset + 2 > bytes.length) return null
      const length = view.getUint16(offset)
      if (length < 2 || offset + length > bytes.length) return null
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker) && length >= 7) {
        return { width: view.getUint16(offset + 5), height: view.getUint16(offset + 3) }
      }
      offset += length
    }
  }
  if (bytes.length >= 16 && ascii(bytes, 4, 'ftyp')) return bmffDimensions(bytes, view)
  return null
}
