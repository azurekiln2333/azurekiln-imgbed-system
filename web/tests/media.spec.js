import { test, expect } from '@playwright/test'

const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Kp6cAAAAASUVORK5CYII=', 'base64')
const mount = { id: 1, mount_key: 'main', mount_name: '主存储', provider_name: 'AList', status: '1', is_backup: '0', is_public: '1' }
const policy = () => ({
  enabled: true,
  display: { format: 'avif', quality: 62, effort: 4, max_edge: 0 },
  fallback_format: 'webp',
  thumb: { format: 'webp', quality: 75, max_edge: 480 },
  archive: { mode: 'optional', default_on: false },
  allow_user_override: true,
  strip_metadata: true,
  live: { mode: 'strip' },
  api_upload_policy: 'keep'
})

async function signIn(page, role = 'admin') {
  await page.addInitScript(value => {
    localStorage.setItem('auth_token', 'test-token')
    localStorage.setItem('user_info', JSON.stringify({ username: 'tester', role: value }))
  }, role)
}

async function routeApi(page, handler) {
  await page.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname
    if (await handler(route, path)) return
    if (path === '/api/mounts') return route.fulfill({ json: { data: [mount] } })
    if (path === '/api/providers') return route.fulfill({ json: { data: [] } })
    if (path === '/api/images') return route.fulfill({ json: { data: [], pages: 0 } })
    if (path === '/api/stats') return route.fulfill({ json: { total_images: 0, total_size: 0 } })
    return route.fulfill({ json: { data: [] } })
  })
}

test('admin edits every compression field and sees server validation errors', async ({ page }) => {
  await signIn(page)
  let saved = null
  let attempts = 0
  await routeApi(page, async (route, path) => {
    if (path !== '/api/settings/compression') return false
    if (route.request().method() === 'PUT') {
      saved = route.request().postDataJSON()
      attempts++
      if (attempts === 1) await route.fulfill({ status: 400, json: { error: '压缩策略校验失败，请检查最长边' } })
      else await route.fulfill({ json: { success: true, data: saved } })
    } else await route.fulfill({ json: { data: policy() } })
    return true
  })
  await page.goto('/')
  await page.getByRole('button', { name: '设置', exact: true }).click()
  await page.getByRole('tab', { name: '压缩策略' }).click()
  await expect(page.locator('#compression-display-format')).toHaveValue('avif')
  await page.locator('#compression-enabled').uncheck()
  await page.locator('#compression-override').uncheck()
  await page.locator('#compression-metadata').uncheck()
  await page.getByLabel('默认展示格式', { exact: true }).selectOption('webp')
  await page.getByLabel('展示图质量', { exact: true }).fill('70')
  await page.getByLabel('编码计算强度', { exact: true }).fill('5')
  await page.getByLabel('展示图最长边（像素）', { exact: true }).fill('2048')
  await page.getByLabel('AVIF 编码失败时的格式', { exact: true }).selectOption('webp')
  await page.getByLabel('缩略图格式', { exact: true }).selectOption('webp')
  await page.getByLabel('缩略图质量', { exact: true }).fill('72')
  await page.getByLabel('缩略图最长边（像素）', { exact: true }).fill('256')
  await page.getByLabel('JXL 存档策略', { exact: true }).selectOption('always')
  await page.locator('#compression-archive-default').check()
  await page.getByLabel('动态照片策略', { exact: true }).selectOption('keep')
  await page.getByLabel('API 上传策略', { exact: true }).selectOption('server_transcode')
  await page.getByRole('button', { name: '保存压缩策略', exact: true }).click()
  await expect(page.getByRole('alert')).toContainText('压缩策略校验失败，请检查最长边')
  expect(saved).toEqual({
    enabled: false,
    display: { format: 'webp', quality: 70, effort: 5, max_edge: 2048 },
    fallback_format: 'webp',
    thumb: { format: 'webp', quality: 72, max_edge: 256 },
    archive: { mode: 'always', default_on: true },
    allow_user_override: false,
    strip_metadata: false,
    live: { mode: 'keep' },
    api_upload_policy: 'server_transcode'
  })
  await page.getByRole('button', { name: '保存压缩策略', exact: true }).click()
  await expect(page.getByRole('status')).toContainText('压缩策略已保存')
  await expect(page.locator('main h2')).toHaveCount(1)
})

test('non-admin cannot see compression settings and uploader obeys locked policy', async ({ page }) => {
  await signIn(page, 'user')
  const value = { ...policy(), allow_user_override: false, archive: { mode: 'always', default_on: false } }
  await routeApi(page, async (route, path) => {
    if (path !== '/api/settings/compression') return false
    await route.fulfill({ json: { data: value } })
    return true
  })
  await page.goto('/')
  await expect(page.getByText('管理员已固定为 AVIF，保存高质量存档。')).toBeVisible()
  await expect(page.locator('#upload-display-format')).toHaveCount(0)
  await expect(page.locator('#upload-archive')).toHaveCount(0)
  await page.getByRole('button', { name: '设置', exact: true }).click()
  await expect(page.getByRole('heading', { name: '系统设置' })).toBeVisible()
  await expect(page.getByRole('tab', { name: '压缩策略' })).toHaveCount(0)
})

test('upload choices follow optional, always and off archive modes', async ({ page }) => {
  await signIn(page)
  let value = policy()
  await routeApi(page, async (route, path) => {
    if (path !== '/api/settings/compression') return false
    await route.fulfill({ json: { data: value } })
    return true
  })
  await page.goto('/')
  await expect(page.locator('#upload-display-format')).toHaveValue('avif')
  await page.locator('#upload-display-format').selectOption('webp')
  await expect(page.locator('#upload-archive')).not.toBeChecked()
  await page.locator('#upload-archive').check()
  value = { ...policy(), archive: { mode: 'always', default_on: false } }
  await page.reload()
  await expect(page.locator('#upload-archive')).toBeChecked()
  await expect(page.locator('#upload-archive')).toBeDisabled()
  value = { ...policy(), archive: { mode: 'off', default_on: true } }
  await page.reload()
  await expect(page.locator('#upload-display-format')).toBeVisible()
  await expect(page.locator('#upload-archive')).toHaveCount(0)
})

test('HEIC uploads use multipart media contract, remain sequential and expose variant links', async ({ page }) => {
  await signIn(page)
  const requests = []
  let inFlight = 0
  let maxInFlight = 0
  await routeApi(page, async (route, path) => {
    if (path === '/api/settings/compression') {
      await route.fulfill({ json: { data: { ...policy(), enabled: false, live: { mode: 'keep' } } } })
      return true
    }
    if (path !== '/api/upload') return false
    inFlight++
    maxInFlight = Math.max(maxInFlight, inFlight)
    requests.push(route.request().postDataBuffer().toString())
    const first = requests.length === 1
    await new Promise(resolve => setTimeout(resolve, 50))
    inFlight--
    await route.fulfill({ json: {
      image_key: first ? 'motion.jpg' : 'source.heic',
      stored_size: first ? 512 : 256,
      variants: first ? { archive: '/img/motion.jpg?variant=archive', live: '/img/motion.jpg?variant=live' } : {},
      warnings: first ? ['archive_stored_original'] : []
    } })
    return true
  })
  await page.goto('/')
  await expect(page.locator('#upload-mount')).toHaveValue('main')
  await expect(page.locator('input[type=file]')).toHaveAttribute('accept', /\.heic/)
  await page.locator('input[type=file]').setInputFiles([
    { name: 'motion.jpg', mimeType: 'image/jpeg', buffer: Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(1021)]) },
    { name: 'source.heic', mimeType: 'application/octet-stream', buffer: Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypheic'), Buffer.alloc(500)]) }
  ])
  await page.getByRole('button', { name: '开始上传', exact: true }).click()
  await expect(page.getByLabel('Markdown', { exact: true })).toHaveValue(/\/img\/source.heic/)
  expect(requests).toHaveLength(2)
  expect(maxInFlight).toBe(1)
  for (const body of requests) {
    expect(body).toContain('name="image"; filename=')
    expect(body).toContain('name="mount_key"')
    expect(body).toContain('name="is_private"')
    expect(body).toContain('name="meta"')
    expect(body).toContain('"client_processed":false')
    expect(body).not.toContain('name="original"; filename=')
  }
  expect(requests[1]).toContain('source.heic')
  await expect(page.getByText('上传成功', { exact: true })).toHaveCount(2)
  await expect(page.getByText('JXL 转换不可用，已保存原图', { exact: true })).toBeVisible()
  await expect(page.getByText('LIVE · 保留动态视频', { exact: true })).toBeVisible()
  await expect(page.getByText(/1\.0 KB → 0\.5 KB · 节省 50\.0%/)).toBeVisible()
  await page.getByRole('button', { name: '查看 motion.jpg 的链接', exact: true }).click()
  await expect(page.getByLabel('存档链接', { exact: true })).toHaveValue(/\/img\/motion.jpg\?variant=archive$/)
  await expect(page.getByLabel('Live 链接', { exact: true })).toHaveValue(/\/img\/motion.jpg\?variant=live$/)
})

test('gallery requests thumbnails and plays Live on hover or long press with cleanup', async ({ page }) => {
  await signIn(page)
  await page.addInitScript(() => {
    window.mediaCalls = { play: 0, pause: 0 }
    HTMLMediaElement.prototype.play = function () { window.mediaCalls.play++; return Promise.resolve() }
    HTMLMediaElement.prototype.pause = function () { window.mediaCalls.pause++ }
  })
  await routeApi(page, async (route, path) => {
    if (path === '/api/settings/compression') {
      await route.fulfill({ json: { data: policy() } })
      return true
    }
    if (path !== '/api/images') return false
    await route.fulfill({ json: { data: [
      { id: 1, image_key: 'live test.avif', original_name: 'motion.jpg', file_size: '1024', original_size: '4096', is_live: '1', mime_type: 'image/avif', variants: ['thumb', 'archive', 'live'], process_mode: 'client', width: '400', height: '300' },
      { id: 2, image_key: 'legacy.jpg', original_name: 'legacy.jpg', file_size: '1024', is_live: '1', variants: [] }
    ], pages: '1' } })
    return true
  })
  await page.route('**/img/**', route => {
    if (new URL(route.request().url()).searchParams.get('variant') === 'live') return route.abort()
    return route.fulfill({ body: pixel, contentType: 'image/png' })
  })
  await page.goto('/')
  await page.getByRole('button', { name: '图库', exact: true }).click()
  const card = page.getByRole('button', { name: '查看 motion.jpg', exact: true })
  await expect(card.getByRole('img')).toHaveAttribute('src', /\/img\/live%20test.avif\?variant=thumb$/)
  await expect(page.getByText('LIVE', { exact: true })).toHaveCount(1)
  await expect(page.getByRole('button', { name: '查看 legacy.jpg', exact: true }).getByRole('img')).toHaveAttribute('src', /\?variant=thumb$/)
  await card.click()
  const dialog = page.getByRole('dialog')
  const video = dialog.locator('video')
  await expect(video).toHaveAttribute('src', /\/img\/live%20test.avif\?variant=live$/)
  await expect(video).toHaveAttribute('loop', '')
  await expect(video).toHaveAttribute('playsinline', '')
  await expect.poll(() => video.evaluate(node => node.muted)).toBe(true)
  await expect(dialog.getByLabel('高质量存档', { exact: true })).toHaveValue(/\?variant=archive$/)
  await expect(dialog.getByLabel('Live 视频', { exact: true })).toHaveValue(/\?variant=live$/)
  await expect(dialog.getByText('原始大小', { exact: true })).toBeVisible()
  await expect(dialog.getByText('存储大小（展示图）', { exact: true })).toBeVisible()
  await expect(dialog.getByText('节省 75.0%', { exact: true })).toBeVisible()
  const still = dialog.getByRole('img', { name: 'motion.jpg', exact: true })
  await page.mouse.move(0, 0)
  await still.hover()
  await expect(dialog.getByRole('button', { name: '停止动态照片', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await page.mouse.move(0, 0)
  await expect(dialog.getByRole('button', { name: '播放动态照片', exact: true })).toHaveAttribute('aria-pressed', 'false')
  const before = await page.evaluate(() => window.mediaCalls.play)
  await still.dispatchEvent('pointerdown', { pointerType: 'touch' })
  await expect.poll(() => page.evaluate(() => window.mediaCalls.play)).toBeGreaterThan(before)
  await still.dispatchEvent('pointerup', { pointerType: 'touch' })
  await expect(dialog.getByRole('button', { name: '播放动态照片', exact: true })).toHaveAttribute('aria-pressed', 'false')
  await still.dispatchEvent('pointerdown', { pointerType: 'touch' })
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await expect.poll(() => page.evaluate(() => document.body.style.overflow)).toBe('')
  await expect.poll(() => page.evaluate(() => window.mediaCalls.pause)).toBeGreaterThan(0)
})
