import { assertDimensions, MAX_SOURCE_EDGE, memoryResizePlan } from './geometry.js'
import { assertInputBlob } from './protocol.js'
import { HEADER_BYTES, imageDimensions } from './dimensions.js'
import { sniffImageFormat } from './formats.js'

const DECODE_TIMEOUT = 30_000
let heifModulePromise

function canvasAt(width, height) {
  assertDimensions(width, height)
  const canvas = typeof OffscreenCanvas === 'function'
    ? new OffscreenCanvas(width, height)
    : document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const context = canvas.getContext('2d', { willReadFrequently: true })
  if (!context) throw new Error('浏览器不支持图片解码画布')
  return { canvas, context }
}

function rasterize(source, sourceWidth, sourceHeight) {
  const plan = memoryResizePlan(sourceWidth, sourceHeight)
  const { canvas, context } = canvasAt(plan.width, plan.height)
  try {
    context.drawImage(source, 0, 0, plan.width, plan.height)
    return {
      pixels: context.getImageData(0, 0, plan.width, plan.height),
      sourceWidth, sourceHeight, memoryLimited: plan.memoryLimited
    }
  } finally {
    canvas.width = canvas.height = 1
  }
}

async function decodeBitmap(blob, dimensions) {
  // Preflight bounds are applied before the native decoder allocates pixels.
  // The default imageOrientation is 'from-image'; EXIF is applied once.
  const plan = dimensions && memoryResizePlan(dimensions.width, dimensions.height)
  const bitmap = await new Promise((resolve, reject) => {
    let expired = false
    const timer = setTimeout(() => { expired = true; reject(new Error('图片解码超时')) }, DECODE_TIMEOUT)
    Promise.resolve().then(() => plan?.memoryLimited
      ? createImageBitmap(blob, { resizeWidth: plan.width, resizeHeight: plan.height })
      : createImageBitmap(blob)).then(result => {
      clearTimeout(timer)
      if (expired) result.close()
      else resolve(result)
    }, error => { clearTimeout(timer); reject(error) })
  })
  try {
    const result = rasterize(bitmap, bitmap.width, bitmap.height)
    return plan?.memoryLimited ? { ...result, sourceWidth: dimensions.width, sourceHeight: dimensions.height, memoryLimited: true } : result
  } finally { bitmap.close() }
}

async function decodeElement(blob) {
  const url = URL.createObjectURL(blob)
  const image = new Image()
  let timer
  try {
    await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('图片解码超时')), DECODE_TIMEOUT)
      image.onload = resolve
      image.onerror = () => reject(new Error('浏览器无法解码图片'))
      image.src = url
    })
    return rasterize(image, image.naturalWidth, image.naturalHeight)
  } finally {
    clearTimeout(timer)
    image.onload = image.onerror = null
    image.src = ''
    URL.revokeObjectURL(url)
  }
}

async function decodeHeif(blob) {
  if (!heifModulePromise) {
    // This is the native ESM WASM bundle shipped by libheif-js. Unlike the
    // CommonJS wasm-bundle entry it also works with optimizeDeps disabled.
    heifModulePromise = import('libheif-js/libheif-wasm/libheif-bundle.mjs')
      .then(module => module.default())
      .catch(error => { heifModulePromise = undefined; throw error })
  }
  const libheif = await heifModulePromise
  const decoder = new libheif.HeifDecoder()
  let images = []
  try {
    images = decoder.decode(new Uint8Array(await blob.arrayBuffer()))
    if (images.length > 64) throw new Error('HEIC / HEIF 图片数量超出安全上限')
    if (decoder.decoder) libheif.heif_context_set_maximum_image_size_limit(decoder.decoder, MAX_SOURCE_EDGE)
    const image = images.find(entry => entry.is_primary()) || images[0]
    if (!image) throw new Error('无法读取 HEIC / HEIF 图片')
    const sourceWidth = image.get_width()
    const sourceHeight = image.get_height()
    // libheif's JS display() requires full-resolution RGBA. It cannot safely
    // downscale before decoding, so oversized HEIF falls back to the original
    // upload rather than allocating a decompression bomb on the main thread.
    assertDimensions(sourceWidth, sourceHeight)
    const rgba = new ImageData(sourceWidth, sourceHeight)
    const pixels = await new Promise((resolve, reject) => {
      image.display(rgba, result => result ? resolve(result) : reject(new Error('HEIC / HEIF 解码失败')))
    })
    return { pixels, sourceWidth, sourceHeight, memoryLimited: false }
  } finally {
    for (const image of images) image.free()
    // HeifDecoder has no public free(): its decode() frees the previous
    // context. Release that same context explicitly at the end of this file.
    if (decoder.decoder) libheif.heif_context_free(decoder.decoder)
  }
}

export async function decodeImage(blob, { format } = {}) {
  assertInputBlob(blob)
  const header = new Uint8Array(await blob.slice(0, HEADER_BYTES).arrayBuffer())
  if (format === 'svg' || sniffImageFormat(header) === 'svg') throw new Error('SVG 不在浏览器中解码')
  const dimensions = imageDimensions(header)
  const plan = dimensions && memoryResizePlan(dimensions.width, dimensions.height)
  // Unknown/late headers are not a reason to try an unbounded native decode.
  // HEIF alone has a metadata-only fallback with a pre-RGBA dimension check.
  if (!dimensions) {
    if (format === 'heic') return decodeHeif(blob)
    throw new Error('无法安全读取图片尺寸')
  }
  try { return await decodeBitmap(blob, dimensions) }
  catch (bitmapError) {
    // <img> has no bounded native decode/resize API. Do not retry a large
    // image through it after the memory-aware bitmap decoder fails.
    if (!plan?.memoryLimited && typeof Image === 'function') {
      try { return await decodeElement(blob) } catch { /* try the HEVC decoder below */ }
    }
    if (format === 'heic') return decodeHeif(blob)
    throw bitmapError
  }
}
