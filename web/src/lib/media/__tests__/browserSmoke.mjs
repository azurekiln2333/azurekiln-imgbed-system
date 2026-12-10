// CI-only browser check: never starts a server or browser on a developer's PC.
if (process.env.GITHUB_ACTIONS !== 'true') throw new Error('Browser media smoke checks may only run in GitHub Actions')

const { default: assert } = await import('node:assert/strict')
const { mkdtemp, readFile, rm, writeFile } = await import('node:fs/promises')
const { execFile } = await import('node:child_process')
const { promisify } = await import('node:util')
const { join } = await import('node:path')
const { fileURLToPath } = await import('node:url')
const { build, createServer, preview } = await import('vite')
const { chromium } = await import('playwright')

const work = await mkdtemp(join(process.cwd(), '.tmp-media-smoke-'))
const outDir = join(work, 'dist')
const browser = await chromium.launch()
let server
try {
  const fixturePage = await browser.newPage()
  const fixture = await fixturePage.evaluate(() => {
    const canvas = document.createElement('canvas')
    canvas.width = 64
    canvas.height = 48
    const ctx = canvas.getContext('2d')
    ctx.fillStyle = '#ff2040'
    ctx.fillRect(0, 0, 64, 48)
    ctx.fillStyle = '#20cc80'
    ctx.fillRect(0, 0, 32, 24)
    return canvas.toDataURL('image/png').split(',')[1]
  })
  await fixturePage.close()
  const pngPath = join(work, 'source.png')
  const heicPath = join(work, 'source.heic')
  await writeFile(pngPath, Buffer.from(fixture, 'base64'))
  await promisify(execFile)('heif-enc', ['-q', '70', '-o', heicPath, pngPath], { timeout: 60_000 })
  const heic = await readFile(heicPath)

  await build({
    build: {
      outDir,
      rollupOptions: {
        input: fileURLToPath(new URL('./browserEntry.js', import.meta.url)),
        preserveEntrySignatures: 'strict',
        output: { entryFileNames: 'media-smoke.js' }
      }
    }
  })

  for (const mode of ['dev', 'production', 'production-isolated']) {
    const isolated = mode === 'production-isolated'
    const headers = {
      // Codecs and their WASM must work without CDN/remote script access.
      'Content-Security-Policy': "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:; connect-src 'self'; img-src 'self' blob: data:; base-uri 'none'; frame-ancestors 'none'",
      ...(isolated ? {
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'require-corp'
      } : {})
    }
    if (mode === 'dev') {
      server = await createServer({ server: { host: '127.0.0.1', port: 5187, strictPort: true, headers } })
      await server.listen()
    } else {
      server = await preview({ build: { outDir }, preview: { host: '127.0.0.1', port: 5187, strictPort: true, headers } })
    }
    const page = await browser.newPage()
    const externalRequests = []
    page.on('request', request => {
      const url = new URL(request.url())
      if (['http:', 'https:'].includes(url.protocol) && url.origin !== 'http://127.0.0.1:5187') externalRequests.push(url.origin)
    })
    page.setDefaultTimeout(180_000)
    page.on('console', message => { if (message.type() === 'error') console.error(`[${mode}] ${message.text()}`) })
    page.on('pageerror', error => console.error(`[${mode}] ${error.message}`))
    await page.route('**/__media_smoke__', route => route.fulfill({
      contentType: 'text/html', headers, body: '<!doctype html><html><head><title>Media CI</title></head><body>Media CI</body></html>'
    }))
    await page.route('**/__fixture.heic', route => route.fulfill({ contentType: 'image/heic', body: heic }))
    await page.goto('http://127.0.0.1:5187/__media_smoke__')
    const result = await page.evaluate(async ({ entry }) => {
      const { prepareUpload, createWorkerEncoder, decodeImage } = await import(entry)
      const canvas = document.createElement('canvas')
      canvas.width = 320
      canvas.height = 240
      const context = canvas.getContext('2d')
      const pixels = context.createImageData(320, 240)
      let seed = 123456
      for (let i = 0; i < pixels.data.length; i += 4) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
        pixels.data[i] = seed & 255
        pixels.data[i + 1] = (seed >>> 8) & 255
        pixels.data[i + 2] = (seed >>> 16) & 255
        pixels.data[i + 3] = 255
      }
      context.putImageData(pixels, 0, 0)
      const png = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'))
      const input = new File([png], 'noise.png', { type: 'image/png' })
      const uploads = []
      for (const format of ['avif', 'webp']) {
        const prepared = await prepareUpload(input, { display: { effort: 0 }, thumb: { max_edge: 64 } }, { displayFormat: format })
        const display = await createImageBitmap(prepared.display)
        const thumb = await createImageBitmap(prepared.thumb)
        uploads.push({ format: prepared.meta.display_format, warnings: prepared.meta.warnings, width: display.width, height: display.height, thumbWidth: thumb.width, thumbHeight: thumb.height })
        display.close()
        thumb.close()
      }
      // Direct module-worker call exercises max_edge and real WASM resize.
      const encoder = createWorkerEncoder()
      let resized
      const rejectedRequests = []
      try {
        for (const [invalidPixels, options] of [
          [{ data: pixels.data, width: 20000, height: 20000 }, { format: 'webp' }],
          [pixels, { format: 'avif', maxEdge: Infinity }]
        ]) {
          try { await encoder.encode(invalidPixels, options); rejectedRequests.push(false) }
          catch { rejectedRequests.push(true) }
        }
        const encoded = await encoder.encode(pixels, { format: 'webp', quality: 75, effort: 4, maxEdge: 80 })
        const bitmap = await createImageBitmap(new Blob([encoded.buffer], { type: 'image/webp' }))
        resized = { width: bitmap.width, height: bitmap.height }
        bitmap.close()
      } finally { encoder.dispose() }

      // Force the libheif path even if a future Chromium adds native HEVC.
      const heicBlob = await fetch('/__fixture.heic').then(response => response.blob())
      const nativeBitmap = globalThis.createImageBitmap
      const NativeImage = globalThis.Image
      const heifDecodes = []
      try {
        globalThis.createImageBitmap = (...args) => args[0] instanceof Blob && args[0].type === 'image/heic'
          ? Promise.reject(new Error('exercise libheif fallback')) : nativeBitmap(...args)
        globalThis.Image = undefined
        for (let i = 0; i < 2; i += 1) {
          const decoded = await decodeImage(heicBlob, { format: 'heic' })
          heifDecodes.push({ width: decoded.pixels.width, height: decoded.pixels.height, alpha: decoded.pixels.data[3] })
        }
        const prepared = await prepareUpload(new File([heicBlob], 'photo.HEIC', { type: 'image/heic' }), { display: { effort: 0 } })
        heifDecodes.push({ format: prepared.meta.display_format, warnings: prepared.meta.warnings, width: prepared.meta.width, height: prepared.meta.height })
      } finally {
        globalThis.createImageBitmap = nativeBitmap
        globalThis.Image = NativeImage
      }
      const bomb = new Uint8Array(24)
      bomb.set([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10])
      bomb.set(new TextEncoder().encode('IHDR'), 12)
      new DataView(bomb.buffer).setUint32(16, 0xffffffff)
      new DataView(bomb.buffer).setUint32(20, 0xffffffff)
      let bombRejected = false
      try { await decodeImage(new Blob([bomb], { type: 'image/png' }), { format: 'png' }) }
      catch { bombRejected = true }
      return { isolated: globalThis.crossOriginIsolated, uploads, resized, heifDecodes, rejectedRequests, bombRejected }
    }, { entry: mode === 'dev' ? '/src/lib/media/__tests__/browserEntry.js' : '/media-smoke.js' })
    assert.equal(result.isolated, isolated)
    assert.deepEqual(externalRequests, [], 'codecs must never fetch scripts or WASM from another origin')
    assert.deepEqual(result.rejectedRequests, [true, true])
    assert.equal(result.bombRejected, true)
    assert.deepEqual(result.uploads, ['avif', 'webp'].map(format => ({ format, warnings: [], width: 320, height: 240, thumbWidth: 64, thumbHeight: 48 })))
    assert.deepEqual(result.resized, { width: 80, height: 60 })
    assert.deepEqual(result.heifDecodes, [
      { width: 64, height: 48, alpha: 255 }, { width: 64, height: 48, alpha: 255 },
      { format: 'avif', warnings: [], width: 64, height: 48 }
    ])
    console.log(`Browser media smoke passed (${mode}): ${JSON.stringify(result)}`)
    await page.close()
    await server.close()
    server = null
  }
} finally {
  await browser.close()
  await server?.close()
  await rm(work, { recursive: true, force: true })
}
