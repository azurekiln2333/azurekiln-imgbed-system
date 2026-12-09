// Keep these defaults in sync with server/utils/settings.js (design §3).
export const DEFAULT_COMPRESSION_POLICY = {
  enabled: true,
  display: { format: 'avif', quality: 62, effort: 4, max_edge: 0 },
  fallback_format: 'webp',
  thumb: { format: 'webp', quality: 75, max_edge: 480 },
  archive: { mode: 'optional', default_on: false },
  allow_user_override: true,
  strip_metadata: true,
  live: { mode: 'strip' },
  api_upload_policy: 'keep'
}

export function mergeCompressionPolicy(policy = {}) {
  const value = policy && typeof policy === 'object' ? policy : {}
  return {
    ...DEFAULT_COMPRESSION_POLICY,
    ...value,
    display: { ...DEFAULT_COMPRESSION_POLICY.display, ...value.display },
    thumb: { ...DEFAULT_COMPRESSION_POLICY.thumb, ...value.thumb },
    archive: { ...DEFAULT_COMPRESSION_POLICY.archive, ...value.archive },
    live: { ...DEFAULT_COMPRESSION_POLICY.live, ...value.live }
  }
}

export function resolveUploadOptions(policy, userChoice = {}) {
  const value = mergeCompressionPolicy(policy)
  const choice = userChoice || {}
  const canOverride = value.allow_user_override === true
  const displayFormat = canOverride && ['avif', 'webp'].includes(choice.displayFormat)
    ? choice.displayFormat
    : value.display.format === 'webp' ? 'webp' : 'avif'
  const archive = value.archive.mode === 'always' || (value.archive.mode === 'optional'
    && (canOverride && typeof choice.archive === 'boolean' ? choice.archive : value.archive.default_on === true))
  return { displayFormat, archive, keepLive: value.live.mode === 'keep' }
}
