import encodeAvif from '@jsquash/avif/encode.js'
import encodeWebp from '@jsquash/webp/encode.js'
import resize from '@jsquash/resize'
import { createEncodeHandler } from './workerHandler.js'

const handleMessage = createEncodeHandler({
  imageData: (rgba, width, height) => new ImageData(rgba, width, height),
  resize, encodeAvif, encodeWebp,
  postMessage: (message, transfer) => self.postMessage(message, transfer)
})

self.onmessage = event => {
  // This is a dedicated Worker, not a Window message sink. Browsers normally
  // leave origin empty here; reject an explicit foreign origin defensively.
  if (event.origin && event.origin !== self.location.origin) return
  return handleMessage(event)
}

