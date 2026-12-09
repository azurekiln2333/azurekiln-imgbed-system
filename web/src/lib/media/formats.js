export const ACCEPT_ATTR = 'image/jpeg,image/png,image/gif,image/webp,image/avif,image/heic,image/heif,image/svg+xml,image/bmp,.heic,.heif,.jxl'

const MIME_FORMATS = {
  'image/jpeg': 'jpeg', 'image/png': 'png', 'image/gif': 'gif',
  'image/webp': 'webp', 'image/avif': 'avif', 'image/heic': 'heic',
  'image/heif': 'heic', 'image/heic-sequence': 'heic', 'image/heif-sequence': 'heic',
  'image/svg+xml': 'svg', 'image/bmp': 'bmp', 'image/jxl': 'jxl'
}
const EXT_FORMATS = {
  jpg: 'jpeg', jpeg: 'jpeg', png: 'png', gif: 'gif', webp: 'webp',
  avif: 'avif', heic: 'heic', heif: 'heic', svg: 'svg', bmp: 'bmp', jxl: 'jxl'
}
const FORMAT_MIMES = Object.fromEntries(Object.entries(MIME_FORMATS).map(([mime, format]) => [format, mime]))
FORMAT_MIMES.heic = 'image/heic'

export function fileFormat(file) {
  const mime = String(file?.type || '').toLowerCase().split(';')[0].trim()
  const ext = String(file?.name || '').split('.').pop().toLowerCase()
  return MIME_FORMATS[mime] || EXT_FORMATS[ext] || null
}

export function isAcceptedFile(file) {
  return Boolean(file && fileFormat(file))
}

export function mimeForFormat(format) {
  return FORMAT_MIMES[format] || 'application/octet-stream'
}

function ascii(bytes, start, length) {
  return String.fromCharCode(...bytes.subarray(start, start + length))
}

// Detection is deliberately independent of the filename/MIME supplied by the OS.
export function sniffImageFormat(bytes) {
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpeg'
  if (bytes[0] === 0x89 && ascii(bytes, 1, 3) === 'PNG') return 'png'
  if (ascii(bytes, 0, 4) === 'GIF8') return 'gif'
  if (ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 4) === 'WEBP') return 'webp'
  if (ascii(bytes, 0, 2) === 'BM') return 'bmp'
  if ((bytes[0] === 0xff && bytes[1] === 0x0a)
    || ascii(bytes, 0, 12) === '\x00\x00\x00\x0cJXL \r\n\x87\n') return 'jxl'
  if (bytes.length >= 16 && ascii(bytes, 4, 4) === 'ftyp') {
    const size = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0)
    const brands = [ascii(bytes, 8, 4)]
    for (let i = 16; i + 4 <= Math.min(size || bytes.length, bytes.length); i += 4) brands.push(ascii(bytes, i, 4))
    if (brands.some(brand => brand === 'avif' || brand === 'avis')) return 'avif'
    if (brands.some(brand => ['heic', 'heix', 'heim', 'heis', 'mif1', 'msf1'].includes(brand))) return 'heic'
  }
  const text = new TextDecoder().decode(bytes.subarray(0, 65536)).replace(/^\uFEFF/, '').trimStart()
  if (/^(?:<\?xml[\s\S]*?\?>\s*)?(?:<!--[\s\S]*?-->\s*)*<svg(?:\s|>)/i.test(text)) return 'svg'
  return null
}
