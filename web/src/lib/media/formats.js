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
  return (Object.hasOwn(MIME_FORMATS, mime) ? MIME_FORMATS[mime] : null)
    || (Object.hasOwn(EXT_FORMATS, ext) ? EXT_FORMATS[ext] : null)
}

export function isAcceptedFile(file) {
  return Boolean(file && fileFormat(file))
}

export function mimeForFormat(format) {
  return Object.hasOwn(FORMAT_MIMES, format) ? FORMAT_MIMES[format] : 'application/octet-stream'
}

function ascii(bytes, start, length) {
  return String.fromCharCode(...bytes.subarray(start, start + length))
}

// Detection is deliberately independent of the filename/MIME supplied by the OS.
export function sniffImageFormat(bytes) {
  if (!(bytes instanceof Uint8Array)) return null
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpeg'
  if (bytes[0] === 0x89 && ascii(bytes, 1, 3) === 'PNG') return 'png'
  if (ascii(bytes, 0, 4) === 'GIF8') return 'gif'
  if (ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 4) === 'WEBP') return 'webp'
  if (ascii(bytes, 0, 2) === 'BM') return 'bmp'
  if ((bytes[0] === 0xff && bytes[1] === 0x0a)
    || ascii(bytes, 0, 12) === '\x00\x00\x00\x0cJXL \r\n\x87\n') return 'jxl'
  if (bytes.length >= 16 && ascii(bytes, 4, 4) === 'ftyp') {
    const size = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0)
    // A malicious ftyp size must not make us collect millions of brands.
    const limit = Math.min(size || bytes.length, bytes.length, 4096)
    let heic = false
    for (let i = 8; i + 4 <= limit; i += i === 8 ? 8 : 4) {
      const brand = ascii(bytes, i, 4)
      if (brand === 'avif' || brand === 'avis') return 'avif'
      if (['heic', 'heix', 'heim', 'heis', 'mif1', 'msf1'].includes(brand)) heic = true
    }
    if (heic) return 'heic'
  }
  const text = new TextDecoder().decode(bytes.subarray(0, 65536)).replace(/^\uFEFF/, '')
  // Do not use nested optional/comment regexes: repeated comment delimiters
  // turn backtracking into a main-thread DoS. Scan forward once instead.
  let offset = 0
  const skipSpace = () => { while (offset < text.length && /\s/.test(text[offset])) offset += 1 }
  skipSpace()
  if (text.startsWith('<?xml', offset)) {
    const end = text.indexOf('?>', offset + 5)
    if (end < 0) return null
    offset = end + 2
    skipSpace()
  }
  while (text.startsWith('<!--', offset)) {
    const end = text.indexOf('-->', offset + 4)
    if (end < 0) return null
    offset = end + 3
    skipSpace()
  }
  return /^<svg(?:\s|>)/i.test(text.slice(offset, offset + 5)) ? 'svg' : null
}
