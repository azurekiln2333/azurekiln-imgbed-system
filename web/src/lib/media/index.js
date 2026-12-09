import { fileFormat, isAcceptedFile } from './formats.js'
import { mergeCompressionPolicy, resolveUploadOptions } from './policy.js'

export { ACCEPT_ATTR, isAcceptedFile } from './formats.js'
export { DEFAULT_COMPRESSION_POLICY, resolveUploadOptions } from './policy.js'

/** Public upload result contract; the pixel-processing implementation follows separately. */
export async function prepareUpload(file, policy, options, onProgress) {
  if (!isAcceptedFile(file)) throw new Error('不支持的图片格式')
  const value = mergeCompressionPolicy(policy)
  const resolved = resolveUploadOptions(value, options)
  onProgress?.({ stage: 'detect', ratio: 0 })
  const original = value.enabled && resolved.archive ? file : null
  const prepared = {
    display: file,
    displayName: file.name || `image.${fileFormat(file) === 'jpeg' ? 'jpg' : fileFormat(file)}`,
    thumb: null,
    original,
    liveVideo: null,
    meta: {
      client_processed: false,
      original_name: file.name || 'image',
      original_size: file.size,
      original_mime: file.type || '',
      display_format: fileFormat(file),
      width: null,
      height: null,
      is_live: false,
      live_source: null,
      archive_requested: Boolean(original),
      warnings: []
    },
    stats: { originalSize: file.size, outputSize: file.size + (original?.size || 0) }
  }
  onProgress?.({ stage: 'done', ratio: 1 })
  return prepared
}

export function buildUploadForm(prepared, { mountKey, isPrivate = true } = {}) {
  const form = new FormData()
  const originalName = prepared.meta.original_name || 'image'
  const stem = originalName.replace(/\.[^.]+$/, '') || 'image'
  form.append('image', prepared.display, prepared.displayName)
  if (prepared.thumb) form.append('thumb', prepared.thumb, `${stem}.thumb.webp`)
  if (prepared.original) form.append('original', prepared.original, originalName)
  if (prepared.liveVideo) {
    const ext = prepared.liveVideo.type === 'video/quicktime' ? 'mov' : 'mp4'
    form.append('live_video', prepared.liveVideo, `${stem}.live.${ext}`)
  }
  form.append('meta', JSON.stringify(prepared.meta))
  form.append('mount_key', mountKey || '')
  form.append('is_private', isPrivate ? '1' : '0')
  return form
}
