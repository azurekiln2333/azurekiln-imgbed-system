import { MAX_FILE_BYTES } from './protocol.js'

const XMP_HEADER = 'http://ns.adobe.com/xap/1.0/\0'
const SEARCH_RADIUS = 64 * 1024
const MAX_XMP_BYTES = 1024 * 1024
const MAX_XMP_SEGMENTS = 256

function jpegEnd(bytes) {
  let offset = 2
  let entropy = false
  while (offset < bytes.length) {
    if (entropy) {
      while (offset < bytes.length && bytes[offset] !== 0xff) offset += 1
      if (offset >= bytes.length) return null
    }
    if (bytes[offset++] !== 0xff) return null
    while (bytes[offset] === 0xff) offset += 1
    const marker = bytes[offset++]
    if (marker === undefined) return null
    if (entropy && (marker === 0 || (marker >= 0xd0 && marker <= 0xd7))) continue
    if (marker === 0xd9) return offset
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue
    entropy = false
    if (offset + 2 > bytes.length) return null
    const length = (bytes[offset] << 8) | bytes[offset + 1]
    if (length < 2 || length > bytes.length - offset) return null
    offset += length
    if (marker === 0xda) entropy = true
  }
  return null
}

function textAt(bytes, start, end) {
  let text = ''
  for (let i = start; i < end; i += 8192) text += String.fromCharCode(...bytes.subarray(i, Math.min(i + 8192, end)))
  return text
}

function matches(bytes, offset, text) {
  if (offset < 0 || offset + text.length > bytes.length) return false
  for (let i = 0; i < text.length; i += 1) if (bytes[offset + i] !== text.charCodeAt(i)) return false
  return true
}

function lastIndexOf(bytes, text) {
  for (let i = bytes.length - text.length; i >= 0; i -= 1) if (matches(bytes, i, text)) return i
  return -1
}

function xmpSegments(bytes) {
  const segments = []
  let offset = 2
  let textBytes = 0
  while (offset + 1 < bytes.length) {
    if (bytes[offset] !== 0xff) break
    while (bytes[offset] === 0xff) offset += 1
    const marker = bytes[offset++]
    if (marker === 0xda || marker === 0xd9 || marker === undefined) break
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue
    if (offset + 2 > bytes.length) break
    const length = (bytes[offset] << 8) | bytes[offset + 1]
    if (length < 2 || offset + length > bytes.length) break
    const start = offset + 2
    const end = offset + length
    if (marker === 0xe1 && start + XMP_HEADER.length <= end && matches(bytes, start, XMP_HEADER)) {
      const textStart = start + XMP_HEADER.length
      textBytes += end - textStart
      if (textBytes > MAX_XMP_BYTES || segments.length >= MAX_XMP_SEGMENTS) return []
      segments.push({ start: textStart, end, text: textAt(bytes, textStart, end) })
    }
    offset = end
  }
  return segments
}

function xmlValue(text, name) {
  let cursor = 0
  // The namespace/name is a fixed internal constant. Index scanning avoids
  // quadratic regex retries on thousands of unterminated XML elements.
  while (cursor < text.length) {
    const start = text.indexOf(name, cursor)
    if (start < 0) break
    cursor = start + name.length
    if (start > 0 && /[\w:.-]/.test(text[start - 1])) continue
    while (/\s/.test(text[cursor] || '') && cursor < text.length) cursor += 1
    if (text[cursor] !== '=') continue
    cursor += 1
    while (/\s/.test(text[cursor] || '') && cursor < text.length) cursor += 1
    const quote = text[cursor]
    if (quote !== '"' && quote !== "'") continue
    const end = text.indexOf(quote, cursor + 1)
    if (end < 0) return null
    return text.slice(cursor + 1, end).trim()
  }
  const start = text.indexOf(`<${name}`)
  if (start < 0 || !/[\s>]/.test(text[start + name.length + 1] || '')) return null
  const content = text.indexOf('>', start + name.length + 1)
  if (content < 0) return null
  const end = text.indexOf('<', content + 1)
  if (end < 0 || !text.startsWith(`</${name}`, end)) return null
  const closing = text.indexOf('>', end + name.length + 2)
  if (closing < 0 || text.slice(end + name.length + 2, closing).trim()) return null
  return text.slice(content + 1, end).trim()
}

function integer(value) {
  if (value === null || !/^\d+$/.test(value)) return null
  const number = Number(value)
  return Number.isSafeInteger(number) ? number : null
}

function directoryVideo(text, fileLength) {
  const items = []
  const tag = text.includes('<Container:Item') ? 'Container:Item' : 'rdf:li'
  let cursor = 0
  for (;;) {
    const start = text.indexOf(`<${tag}`, cursor)
    if (start < 0) break
    const boundary = text[start + tag.length + 1]
    if (boundary && !/[\s/>]/.test(boundary)) { cursor = start + tag.length + 1; continue }
    const close = text.indexOf('>', start + tag.length + 1)
    if (close < 0 || close - start > 4096 || items.length >= 256) return null
    let entry = text.slice(start, close + 1)
    cursor = close + 1
    if (!entry.endsWith('/>')) {
      const end = text.indexOf(`</${tag}`, cursor)
      if (end < 0 || end - start > 4096) return null
      entry = text.slice(start, end)
    }
    const length = integer(xmlValue(entry, 'Item:Length'))
    const rawPadding = xmlValue(entry, 'Item:Padding')
    const padding = rawPadding === null ? 0 : integer(rawPadding)
    if (length === null || length > fileLength || padding === null || padding > fileLength
      || (items.length > 0 && length <= 0)) return null
    items.push({ semantic: xmlValue(entry, 'Item:Semantic'), length, padding })
  }
  if (items.length < 2 || items[0].semantic !== 'Primary'
    || items.filter(item => item.semantic === 'MotionPhoto').length !== 1) return null
  let secondarySize = 0
  for (let i = 1; i < items.length; i += 1) {
    secondarySize += items[i].length + items[i - 1].padding
    if (items[i].semantic === 'Primary' || secondarySize > fileLength - 3) return null
  }
  let end = fileLength
  for (let i = items.length - 1; i > 0; i -= 1) {
    const item = items[i]
    if (item.length <= 0) return null
    const start = end - item.length
    if (start < 3 || start >= end) return null
    if (item.semantic === 'MotionPhoto') return { videoOffset: start, videoLength: item.length }
    end = start - items[i - 1].padding
    if (end < 3) return null
  }
  return null
}

function validVideo(bytes, candidate, stillEnd) {
  if (!Number.isSafeInteger(candidate.videoOffset) || !Number.isSafeInteger(candidate.videoLength)
    || candidate.videoOffset < 3 || candidate.videoLength < 16
    || candidate.videoOffset > bytes.length - candidate.videoLength) return null
  let offset = candidate.videoOffset
  const end = offset + candidate.videoLength
  const hasHeader = start => start >= 3 && start + 12 <= end && end <= bytes.length && matches(bytes, start + 4, 'ftyp')
  if (!hasHeader(offset)) {
    const min = Math.max(3, offset - SEARCH_RADIUS)
    const max = Math.min(bytes.length - 12, end - 12, offset + SEARCH_RADIUS)
    let found = false
    for (let i = min; i <= max; i += 1) {
      if (hasHeader(i)) { offset = i; found = true; break }
    }
    if (!found) return null
  }
  const stillLength = candidate.source === 'samsung_sef' ? candidate.stillLength : offset
  if (!Number.isSafeInteger(stillLength) || stillLength < stillEnd || stillLength > offset || end <= offset) return null
  return {
    source: candidate.source,
    videoOffset: offset,
    videoLength: end - offset,
    stillLength,
    videoMime: matches(bytes, offset + 8, 'qt  ') ? 'video/quicktime' : 'video/mp4'
  }
}

// Pure Uint8Array counterpart of server/utils/motionPhoto.js; no DOM or Buffer.
export function detectMotionPhoto(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 3 || bytes.length > MAX_FILE_BYTES
    || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) return null
  const stillEnd = jpegEnd(bytes)
  if (stillEnd === null) return null

  for (const { text } of xmpSegments(bytes)) {
    const motion = ['GCamera:MotionPhoto', 'Camera:MotionPhoto', 'GCamera:MicroVideo']
      .some(name => xmlValue(text, name) === '1')
    if (!motion) continue
    let candidate = directoryVideo(text, bytes.length)
    if (!candidate) {
      const length = integer(xmlValue(text, 'GCamera:MicroVideoOffset'))
      if (length && length < bytes.length) candidate = { videoOffset: bytes.length - length, videoLength: length }
    }
    if (candidate) {
      const info = validVideo(bytes, { ...candidate, source: 'android_xmp' }, stillEnd)
      if (info) return info
    }
  }

  if (!matches(bytes, bytes.length - 4, 'SEFT')) return null
  const marker = lastIndexOf(bytes, 'MotionPhoto_Data')
  if (marker < 3) return null
  const videoOffset = marker + 'MotionPhoto_Data'.length
  const sefHeader = lastIndexOf(bytes, 'SEFH')
  const end = sefHeader > videoOffset ? sefHeader : bytes.length - 8
  let stillLength = marker
  if (marker >= 8) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    // Samsung record header: reserved uint16, type uint16, name length uint32.
    if (view.getUint16(marker - 8, true) === 0 && view.getUint16(marker - 6, true) === 0x0a30
      && view.getUint32(marker - 4, true) === 'MotionPhoto_Data'.length) stillLength -= 8
  }
  return validVideo(bytes, { source: 'samsung_sef', videoOffset, videoLength: end - videoOffset, stillLength }, stillEnd)
}

export function splitMotionPhoto(bytes) {
  const info = detectMotionPhoto(bytes)
  if (!info) return null
  // Never modify the File's input buffer or retain a view over the large video.
  const still = new Uint8Array(bytes.subarray(0, info.stillLength))
  for (const segment of xmpSegments(still)) {
    const neutral = segment.text
      .replace(/((?:GCamera|Camera):(?:MotionPhoto|MicroVideo)\s*=\s*["'])1(["'])/g, (_, before, after) => `${before}0${after}`)
      .replace(/(<(?:GCamera|Camera):(?:MotionPhoto|MicroVideo)\b[^>]*>\s*)1(\s*<\/)/g, (_, before, after) => `${before}0${after}`)
    for (let i = 0; i < neutral.length; i += 1) still[segment.start + i] = neutral.charCodeAt(i)
  }
  return { still, video: new Uint8Array(bytes.subarray(info.videoOffset, info.videoOffset + info.videoLength)), info }
}
