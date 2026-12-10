import { codecOptions } from './geometry.js'
import { decodeEncodeRequest, validateEncodeResult } from './protocol.js'

// The protocol is validated before any canvas, resize, codec or WASM allocation.
// Injected operations keep malformed-message regression tests DOM/WASM-free.
export function createEncodeHandler({ imageData, resize, encodeAvif, encodeWebp, postMessage }) {
  let busy = false
  return async ({ data } = {}) => {
    const id = Number.isSafeInteger(data?.id) && data.id > 0 ? data.id : 0
    if (busy) { postMessage({ id, error: '图片编码 Worker 忙碌' }); return }
    busy = true
    try {
      const request = decodeEncodeRequest(data)
      let image = imageData(request.pixels, request.width, request.height)
      if (request.size.width !== request.width || request.size.height !== request.height) {
        image = await resize(image, { ...request.size, method: 'lanczos3' })
      }
      const options = codecOptions(request.format, request.quality, request.effort)
      const buffer = request.format === 'avif' ? await encodeAvif(image, options) : await encodeWebp(image, options)
      const result = validateEncodeResult({ buffer, width: image.width, height: image.height }, request.size)
      postMessage({ id, ...result }, [buffer])
    } catch {
      // Do not forward arbitrary library objects/huge errors over the boundary.
      postMessage({ id, error: '图片编码失败或数据无效' })
    } finally { busy = false }
  }
}
