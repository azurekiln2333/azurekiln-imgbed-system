import { memoryResizePlan } from './geometry.js'

let heifModulePromise

function canvasAt(width, height) {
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

async function decodeBitmap(blob) {
  // The default imageOrientation is 'from-image'; EXIF is applied exactly once.
  const bitmap = await createImageBitmap(blob)
  try { return rasterize(bitmap, bitmap.width, bitmap.height) }
  finally { bitmap.close() }
}

async function decodeElement(blob) {
  const url = URL.createObjectURL(blob)
  const image = new Image()
  try {
    await new Promise((resolve, reject) => {
      image.onload = resolve
      image.onerror = () => reject(new Error('浏览器无法解码图片'))
      image.src = url
    })
    return rasterize(image, image.naturalWidth, image.naturalHeight)
  } finally {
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
    const image = images.find(entry => entry.is_primary()) || images[0]
    if (!image) throw new Error('无法读取 HEIC / HEIF 图片')
    const sourceWidth = image.get_width()
    const sourceHeight = image.get_height()
    const plan = memoryResizePlan(sourceWidth, sourceHeight)
    const rgba = new ImageData(sourceWidth, sourceHeight)
    const pixels = await new Promise((resolve, reject) => {
      image.display(rgba, result => result ? resolve(result) : reject(new Error('HEIC / HEIF 解码失败')))
    })
    if (!plan.memoryLimited) return { pixels, sourceWidth, sourceHeight, memoryLimited: false }
    // Avoid a full-size canvas allocation; the native bitmap path can resize
    // RGBA before the smaller canvas is materialised.
    const bitmap = await createImageBitmap(pixels, { resizeWidth: plan.width, resizeHeight: plan.height })
    try {
      const result = rasterize(bitmap, bitmap.width, bitmap.height)
      return { ...result, sourceWidth, sourceHeight, memoryLimited: true }
    } finally { bitmap.close() }
  } finally {
    for (const image of images) image.free()
    // HeifDecoder has no public free(): its decode() frees the previous
    // context. Release that same context explicitly at the end of this file.
    if (decoder.decoder) libheif.heif_context_free(decoder.decoder)
  }
}

export async function decodeImage(blob, { format } = {}) {
  try { return await decodeBitmap(blob) }
  catch (bitmapError) {
    if (typeof Image === 'function') {
      try { return await decodeElement(blob) } catch { /* try the HEVC decoder below */ }
    }
    if (format === 'heic') return decodeHeif(blob)
    throw bitmapError
  }
}
