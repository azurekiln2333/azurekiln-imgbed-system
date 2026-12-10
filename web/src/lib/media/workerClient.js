import { assertPixels, encodeSettings, validateEncodeResult } from './protocol.js'
import { fitInside } from './geometry.js'

const ENCODE_TIMEOUT = 120_000
const MAX_QUEUED_ENCODES = 4

function nativeWorker() {
  return new Worker(new URL('./encode.worker.js', import.meta.url), { type: 'module' })
}

// One lazily-created worker per file. Failed instances are discarded so the
// WebP retry never reuses an AVIF worker that timed out or ran out of memory.
export function createWorkerEncoder({ workerFactory = nativeWorker, timeout = ENCODE_TIMEOUT } = {}) {
  let worker = null
  let active = null
  let nextId = 0
  let disposed = false
  let queue = Promise.resolve()
  let queued = 0

  function terminate() {
    if (worker) {
      worker.onmessage = worker.onerror = worker.onmessageerror = null
      worker.terminate()
      worker = null
    }
  }

  function settle(error, result) {
    if (!active) return
    const pending = active
    active = null
    clearTimeout(pending.timer)
    if (error) {
      terminate()
      pending.reject(error)
    } else pending.resolve(result)
  }

  function getWorker() {
    if (worker) return worker
    worker = workerFactory()
    worker.onmessage = event => {
      const message = event.data
      if (!active || message?.id !== active.id) return
      if (Object.hasOwn(message, 'error')) {
        settle(new Error(typeof message.error === 'string' && message.error.length <= 256
          ? message.error : '图片编码 Worker 返回了无效错误'))
        return
      }
      try { settle(null, validateEncodeResult(message, active.size)) }
      catch (error) { settle(error) }
    }
    worker.onerror = event => {
      event.preventDefault?.()
      const error = new Error(event.message || '图片编码 Worker 已中断')
      if (active) settle(error)
      else terminate()
    }
    worker.onmessageerror = () => {
      if (active) settle(new Error('图片编码 Worker 通信失败'))
      else terminate()
    }
    return worker
  }

  function run(pixels, { format, quality, effort, maxEdge }) {
    if (disposed) return Promise.reject(new Error('图片编码器已关闭'))
    return new Promise((resolve, reject) => {
      // Revalidate at dequeue time too (a caller may have detached the buffer).
      try { assertPixels(pixels) } catch (error) { reject(error); return }
      const id = ++nextId
      active = { id, resolve, reject, size: fitInside(pixels.width, pixels.height, maxEdge),
        timer: setTimeout(() => settle(new Error('图片编码超时')), timeout) }
      try {
        // Structured clone retains pixels on the main thread for both a retry
        // after worker failure and the thumbnail. Only the result transfers.
        getWorker().postMessage({
          id, pixels: pixels.data, width: pixels.width, height: pixels.height,
          task: format, quality, effort, maxEdge
        })
      } catch (error) { settle(error) }
    })
  }

  return {
    encode(pixels, options) {
      if (disposed) return Promise.reject(new Error('图片编码器已关闭'))
      if (queued >= MAX_QUEUED_ENCODES) return Promise.reject(new Error('图片编码队列已满'))
      let settings
      try { assertPixels(pixels); settings = encodeSettings(options) }
      catch (error) { return Promise.reject(error) }
      queued += 1
      const result = queue.then(() => run(pixels, settings)).finally(() => { queued -= 1 })
      queue = result.catch(() => {})
      return result
    },
    dispose() {
      disposed = true
      settle(new Error('图片编码器已关闭'))
      terminate()
    }
  }
}
