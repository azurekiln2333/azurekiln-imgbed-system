const ENCODE_TIMEOUT = 120_000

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
      if (message.error) { settle(new Error(message.error)); return }
      if (!(message.buffer instanceof ArrayBuffer) || !message.buffer.byteLength
        || !Number.isSafeInteger(message.width) || message.width < 1
        || !Number.isSafeInteger(message.height) || message.height < 1) {
        settle(new Error('图片编码返回了无效数据'))
        return
      }
      settle(null, { buffer: message.buffer, width: message.width, height: message.height })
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

  function run(pixels, { format, quality, effort, maxEdge = 0 }) {
    if (disposed) return Promise.reject(new Error('图片编码器已关闭'))
    return new Promise((resolve, reject) => {
      const id = ++nextId
      active = { id, resolve, reject, timer: setTimeout(() => settle(new Error('图片编码超时')), timeout) }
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
      const result = queue.then(() => run(pixels, options))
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
