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
  const record = value => value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  const value = record(policy)
  const display = record(value.display)
  const thumb = record(value.thumb)
  const archive = record(value.archive)
  const live = record(value.live)
  const defaults = DEFAULT_COMPRESSION_POLICY
  const boolean = (input, fallback) => typeof input === 'boolean' ? input : fallback
  const number = (input, min, max, fallback) => Number.isInteger(input) && input >= min && input <= max ? input : fallback
  const member = (input, allowed, fallback) => allowed.includes(input) ? input : fallback
  // Rebuild the known schema instead of spreading arbitrary server/local data
  // into codec settings (NaN/Infinity, string booleans and unknown keys).
  return {
    enabled: boolean(value.enabled, defaults.enabled),
    display: {
      format: member(display.format, ['avif', 'webp'], defaults.display.format),
      quality: number(display.quality, 1, 100, defaults.display.quality),
      effort: number(display.effort, 0, 9, defaults.display.effort),
      max_edge: display.max_edge === 0 ? 0 : number(display.max_edge, 320, 16384, defaults.display.max_edge)
    },
    fallback_format: 'webp',
    thumb: { format: 'webp', quality: number(thumb.quality, 1, 100, defaults.thumb.quality),
      max_edge: number(thumb.max_edge, 64, 1024, defaults.thumb.max_edge) },
    archive: { mode: member(archive.mode, ['off', 'optional', 'always'], defaults.archive.mode),
      default_on: boolean(archive.default_on, defaults.archive.default_on) },
    allow_user_override: boolean(value.allow_user_override, defaults.allow_user_override),
    strip_metadata: boolean(value.strip_metadata, defaults.strip_metadata),
    live: { mode: member(live.mode, ['strip', 'keep'], defaults.live.mode) },
    api_upload_policy: member(value.api_upload_policy, ['keep', 'server_transcode'], defaults.api_upload_policy)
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
