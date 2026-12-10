import { fileFormat, isAcceptedFile, mimeForFormat, sniffImageFormat } from './formats.js'
import { mergeCompressionPolicy, resolveUploadOptions } from './policy.js'
import { detectMotionPhoto, splitMotionPhoto } from './motionPhoto.js'
import { decodeImage } from './decode.js'
import { createWorkerEncoder } from './workerClient.js'
import { assertInputBlob, assertPixels, MAX_THUMB_BYTES } from './protocol.js'
import { assertDimensions, MAX_SOURCE_PIXELS } from './geometry.js'

const DISPLAYABLE_ORIGINALS = new Set(['jpeg', 'png', 'webp', 'avif'])

function outputName(name, format) {
  const stem = name.replace(/\.[^.]+$/, '') || 'image'
  return `${stem}.${format === 'jpeg' ? 'jpg' : format}`
}

// Dependencies are injectable for deterministic, DOM-free unit tests. The
// public API always uses the native browser decoder and module worker.
export function createUploadPreparer({ decode = decodeImage, createEncoder = createWorkerEncoder } = {}) {
  return async function prepareUpload(file, policy, options, onProgress) {
    if (!isAcceptedFile(file)) throw new Error('不支持的图片格式')
    // Guard the public API too; the UI's file-size check is not a boundary.
    assertInputBlob(file)
    const value = mergeCompressionPolicy(policy)
    const resolved = resolveUploadOptions(value, options)
    const progress = (stage, ratio) => onProgress?.({ stage, ratio })
    progress('detect', 0)
    const bytes = new Uint8Array(await file.arrayBuffer())
    const format = sniffImageFormat(bytes) || fileFormat(file)
    const mime = mimeForFormat(format)
    const originalName = file.name || `image.${format === 'jpeg' ? 'jpg' : format}`
    const split = value.enabled === false ? null : splitMotionPhoto(bytes)
    const motion = split?.info || (value.enabled === false ? detectMotionPhoto(bytes) : null)
    const source = split ? new Blob([split.still], { type: mime }) : file
    const prepared = {
      display: source,
      displayName: originalName,
      thumb: null,
      original: value.enabled !== false && resolved.archive ? source : null,
      liveVideo: split && resolved.keepLive ? new Blob([split.video], { type: split.info.videoMime }) : null,
      meta: {
        client_processed: value.enabled !== false,
        original_name: originalName,
        original_size: file.size,
        original_mime: mime,
        display_format: format,
        width: null,
        height: null,
        is_live: Boolean(motion),
        live_source: motion?.source || null,
        archive_requested: value.enabled !== false && resolved.archive,
        warnings: []
      },
      stats: { originalSize: file.size, outputSize: 0 }
    }
    const warn = warning => prepared.meta.warnings.push(warning)
    const done = () => {
      prepared.stats.outputSize = prepared.display.size + (prepared.thumb?.size || 0)
        + (prepared.original?.size || 0) + (prepared.liveVideo?.size || 0)
      progress('done', 1)
      return prepared
    }
    progress('detect', 0.1)
    // Disabled means byte-for-byte passthrough: even Live stripping is left to
    // the server. SVG is never rasterised (and never executed in a canvas).
    if (value.enabled === false || format === 'svg') return done()

    progress('decode', 0.15)
    let decoded
    try {
      const decodeBlob = source.type === mime ? source : new Blob([source], { type: mime })
      decoded = await decode(decodeBlob, { format })
      assertPixels(decoded?.pixels)
      assertDimensions(decoded.sourceWidth || decoded.pixels.width, decoded.sourceHeight || decoded.pixels.height, MAX_SOURCE_PIXELS)
    } catch {
      if (format === 'gif') warn('thumb_failed')
      else { prepared.meta.client_processed = false; warn('encode_failed_passthrough') }
      return done()
    }
    const sourceWidth = decoded.sourceWidth || decoded.pixels.width
    const sourceHeight = decoded.sourceHeight || decoded.pixels.height
    prepared.meta.width = sourceWidth
    prepared.meta.height = sourceHeight
    if (decoded.memoryLimited) warn('downscaled_for_memory')
    let encoder
    const encode = settings => {
      if (!encoder) encoder = createEncoder()
      return encoder.encode(decoded.pixels, settings)
    }
    try {
      // Preserve GIF animation; only the first decoded frame is thumbnailed.
      if (format !== 'gif') {
        progress('encode-display', 0.3)
        let displayFormat = resolved.displayFormat
        let encoded
        try {
          const settings = { format: displayFormat, quality: value.display.quality, effort: value.display.effort, maxEdge: value.display.max_edge }
          try { encoded = await encode(settings) }
          catch (error) {
            if (displayFormat !== 'avif') throw error
            warn('avif_failed_fallback_webp')
            displayFormat = 'webp'
            encoded = await encode({ ...settings, format: displayFormat })
          }
          const display = new Blob([encoded.buffer], { type: mimeForFormat(displayFormat) })
          if (display.size > source.size && DISPLAYABLE_ORIGINALS.has(format)) {
            warn('kept_original_smaller')
          } else {
            prepared.display = display
            prepared.displayName = outputName(originalName, displayFormat)
            prepared.meta.display_format = displayFormat
            prepared.meta.width = encoded.width
            prepared.meta.height = encoded.height
          }
        } catch {
          prepared.meta.client_processed = false
          warn('encode_failed_passthrough')
        }
      }
      progress('encode-thumb', 0.8)
      try {
        const encoded = await encode({ format: 'webp', quality: value.thumb.quality, effort: 4, maxEdge: value.thumb.max_edge })
        const thumb = new Blob([encoded.buffer], { type: 'image/webp' })
        if (thumb.size > 0 && thumb.size <= MAX_THUMB_BYTES) prepared.thumb = thumb
        else warn('thumb_too_large')
      } catch { warn('thumb_failed') }
    } finally { encoder?.dispose() }
    return done()
  }
}

export const prepareUpload = createUploadPreparer()
