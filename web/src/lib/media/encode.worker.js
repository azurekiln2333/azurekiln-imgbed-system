import encodeAvif from '@jsquash/avif/encode.js'
import encodeWebp from '@jsquash/webp/encode.js'
import resize from '@jsquash/resize'
import { codecOptions, fitInside } from './geometry.js'

self.onmessage = async ({ data }) => {
  const { id, pixels, width, height, task, quality, effort, maxEdge } = data
  try {
    if (!['avif', 'webp'].includes(task)) throw new Error('不支持的编码格式')
    const size = fitInside(width, height, maxEdge)
    const rgba = pixels instanceof Uint8ClampedArray ? pixels : new Uint8ClampedArray(pixels)
    let image = new ImageData(rgba, width, height)
    if (size.width !== width || size.height !== height) {
      image = await resize(image, { ...size, method: 'lanczos3' })
    }
    const options = codecOptions(task, quality, effort)
    const buffer = task === 'avif' ? await encodeAvif(image, options) : await encodeWebp(image, options)
    self.postMessage({ id, buffer, width: image.width, height: image.height }, [buffer])
  } catch (error) {
    self.postMessage({ id, error: error?.message || '图片编码失败' })
  }
}
