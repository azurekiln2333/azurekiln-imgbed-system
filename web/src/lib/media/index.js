export { ACCEPT_ATTR, isAcceptedFile } from './formats.js'
export { DEFAULT_COMPRESSION_POLICY, resolveUploadOptions } from './policy.js'

/** Detect, decode and encode one file; codecs are only loaded when needed. */
export async function prepareUpload(file, policy, options, onProgress) {
  const pipeline = await import('./prepare.js')
  return pipeline.prepareUpload(file, policy, options, onProgress)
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
