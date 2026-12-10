import { test, expect } from '@playwright/test'
import { readFileSync, readdirSync } from 'node:fs'
import { createRequire } from 'node:module'

// Reuse Playwright's already installed YAML parser; no new dependency.
const { yaml } = createRequire(import.meta.url)('playwright-core/lib/utilsBundle')

const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Kp6cAAAAASUVORK5CYII=', 'base64')
const mount = { mount_key: 'main', mount_name: '主存储', provider_name: 'AList', status: 1, is_backup: 0 }
const maliciousName = 'x\"](<https://evil.example/>)<img src=x onerror=alert(1)>&quot;.png'

async function seedSession(page, role = 'admin') {
  // Seed once per tab, not on every navigation: redirects must not resurrect it.
  await page.addInitScript(value => {
    if (sessionStorage.getItem('seeded')) return
    sessionStorage.setItem('seeded', '1')
    localStorage.setItem('auth_token', 'secret-session')
    localStorage.setItem('user_info', JSON.stringify({ id: 'u1', username: 'tester', role: value }))
  }, role)
}

async function api(page, handler = () => false) {
  await page.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname
    if (await handler(route, path)) return
    if (path === '/api/auth/config') return route.fulfill({ json: { allow_register: false } })
    if (path === '/api/settings/compression') return route.fulfill({ json: { data: { enabled: false } } })
    if (path === '/api/mounts') return route.fulfill({ json: { data: [mount] } })
    if (path === '/api/stats') return route.fulfill({ json: { total_images: 1, total_size: 100 } })
    return route.fulfill({ json: { data: [], pages: 0 } })
  })
  await page.route('**/img/**', route => route.fulfill({ body: pixel, contentType: 'image/png' }))
}

for (const config of [false, 'false', 'true', null, 'unavailable']) {
  test(`registration fails closed for config ${JSON.stringify(config)} without blocking login`, async ({ page }) => {
    let configCalls = 0
    let registerCalls = 0
    await api(page, async (route, path) => {
      if (path === '/api/auth/config') {
        configCalls++
        expect(route.request().headers().authorization).toBeUndefined()
        if (config === 'unavailable') await route.fulfill({ status: 503, json: { error: 'Unavailable' } })
        else await route.fulfill({ json: { allow_register: config } })
        return true
      }
      if (path === '/api/auth/register') { registerCalls++; await route.fulfill({ status: 403 }); return true }
      if (path === '/api/auth/login') {
        expect(route.request().headers().authorization).toBeUndefined()
        await route.fulfill({ json: { token: 'new-session', user: { id: 'u1', username: 'tester', role: 'user', api_token: 'must-not-cache', password_hash: 'must-not-cache' } } })
        return true
      }
      return false
    })
    await page.goto('/register')
    await expect(page).toHaveURL(/\/login$/)
    await expect(page.getByRole('link', { name: '立即注册', exact: true })).toHaveCount(0)
    await expect(page.locator('#register-username')).toHaveCount(0)
    await page.getByLabel('用户名或邮箱').fill('tester')
    await page.getByLabel('密码', { exact: true }).fill('correct-password')
    await page.getByRole('button', { name: '立即登录' }).click()
    await expect(page.getByRole('heading', { name: '上传中心' })).toBeVisible()
    expect(configCalls).toBe(1)
    expect(registerCalls).toBe(0)
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem('user_info')))).toEqual({ id: 'u1', username: 'tester', role: 'user' })
  })
}

test('registration stays hidden while public config is loading', async ({ page }) => {
  let release
  const gate = new Promise(resolve => { release = resolve })
  await api(page, async (route, path) => {
    if (path !== '/api/auth/config') return false
    await gate
    await route.fulfill({ json: { allow_register: true } })
    return true
  })
  await page.goto('/login')
  await expect(page.getByRole('button', { name: '立即登录' })).toBeVisible()
  await expect(page.getByRole('link', { name: '立即注册', exact: true })).toHaveCount(0)
  release()
  await expect(page.getByRole('link', { name: '立即注册', exact: true })).toBeVisible()
})

test('JSON 401 clears both cached credentials even for a non-JSON response', async ({ page }) => {
  await seedSession(page)
  await api(page, async (route, path) => {
    if (path !== '/api/mounts') return false
    await route.fulfill({ status: 401, body: 'Unauthorized', contentType: 'text/plain' })
    return true
  })
  await page.goto('/')
  await expect(page).toHaveURL(/\/login$/)
  expect(await page.evaluate(() => [localStorage.getItem('auth_token'), localStorage.getItem('user_info')])).toEqual([null, null])
  await page.goBack()
  await expect(page.getByRole('heading', { name: '上传中心' })).toHaveCount(0)
})

test('upload 401 clears credentials and does not send the rest of the queue', async ({ page }) => {
  await seedSession(page)
  let uploads = 0
  await api(page, async (route, path) => {
    if (path !== '/api/upload') return false
    uploads++
    expect(route.request().headers().authorization).toBe('Bearer secret-session')
    await route.fulfill({ status: 401, json: { error: '会话已失效' } })
    return true
  })
  await page.goto('/')
  await expect(page.locator('#upload-mount')).toHaveValue('main')
  await page.locator('input[type=file]').setInputFiles([
    { name: 'one.png', mimeType: 'image/png', buffer: pixel },
    { name: 'two.png', mimeType: 'image/png', buffer: pixel }
  ])
  await page.getByRole('button', { name: '开始上传' }).click()
  await expect(page).toHaveURL(/\/login$/)
  expect(uploads).toBe(1)
  expect(await page.evaluate(() => [localStorage.getItem('auth_token'), localStorage.getItem('user_info')])).toEqual([null, null])
})

test('logout clears session and browser Back cannot reopen the console', async ({ page }) => {
  await seedSession(page)
  await api(page)
  await page.goto('/')
  await page.getByRole('button', { name: '账号菜单' }).click()
  page.once('dialog', dialog => dialog.accept())
  await page.getByRole('menuitem', { name: /退出登录/ }).click()
  await expect(page).toHaveURL(/\/login$/)
  expect(await page.evaluate(() => [localStorage.getItem('auth_token'), localStorage.getItem('user_info')])).toEqual([null, null])
  await page.goBack()
  await expect(page).toHaveURL(/\/login$/)
  await expect(page.getByRole('heading', { name: '上传中心' })).toHaveCount(0)
})

test('snippets escape HTML/Markdown/BBCode boundaries and reject active URL schemes', async ({ page }) => {
  await api(page)
  await page.goto('/login')
  const result = await page.evaluate(async name => {
    const { buildImageSnippets } = await import('/src/lib/links.js')
    const value = buildImageSnippets(`${location.origin}/img/key'()[]!.png?variant=thumb&x=1`, `${name}\nsecond line`)
    const doc = new DOMParser().parseFromString(value.html, 'text/html')
    return {
      value,
      tags: [...doc.body.querySelectorAll('*')].map(element => element.tagName),
      attributes: [...doc.body.firstElementChild.attributes].map(attribute => attribute.name),
      alt: doc.body.firstElementChild.getAttribute('alt'),
      unsafe: ['javascript:alert(1)', 'data:text/html,<script>alert(1)</script>', 'vbscript:msgbox(1)', 'https://user:pass@evil.example/'].map(url => buildImageSnippets(url, name))
    }
  }, maliciousName)
  expect(result.tags).toEqual(['IMG'])
  expect(result.attributes).toEqual(['src', 'alt'])
  expect(result.alt).toBe(`${maliciousName} second line`)
  expect(result.value.markdown).toContain('\\]\\(')
  expect(result.value.markdown).not.toContain('\n')
  expect(result.value.markdown).not.toContain('<https://evil.example/>')
  expect(result.value.bbcode).toMatch(/^\[img\]http[^\[\]]+\[\/img\]$/)
  expect(result.value.url).toContain('%27%28%29%5B%5D%21.png')
  for (const unsafe of result.unsafe) expect(unsafe).toEqual({ url: '', markdown: '', html: '', bbcode: '' })
})

test('upload and gallery use escaped snippets and canonical links, not response markup', async ({ page }) => {
  await seedSession(page)
  await page.addInitScript(() => {
    window.copiedText = ''
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async text => { window.copiedText = text } } })
  })
  await api(page, async (route, path) => {
    if (path === '/api/upload') {
      await route.fulfill({ json: { image_key: 'safe.png', direct_url: 'javascript:alert(1)', links: { html: '<script>alert(1)</script>' } } })
      return true
    }
    if (path !== '/api/images') return false
    await route.fulfill({ json: { data: [{ id: 1, image_key: 'safe.png', original_name: maliciousName, file_size: 100, mime_type: 'image/png', variants: [] }], pages: 1 } })
    return true
  })
  await page.goto('/')
  await expect(page.locator('#upload-mount')).toHaveValue('main')
  await page.locator('input[type=file]').setInputFiles({ name: maliciousName, mimeType: 'image/png', buffer: pixel })
  await page.getByRole('button', { name: '开始上传' }).click()
  await expect(page.getByLabel('直链', { exact: true })).toHaveValue(/\/img\/safe.png$/)
  await expect(page.getByLabel('HTML', { exact: true })).toHaveValue(/&quot;/)
  const uploadedHtml = await page.getByLabel('HTML', { exact: true }).inputValue()
  const uploadedMarkdown = await page.getByLabel('Markdown', { exact: true }).inputValue()
  await page.getByRole('button', { name: '图库', exact: true }).click()
  const card = page.locator('article').first()
  await card.getByRole('button', { name: /MD$/ }).click()
  expect(await page.evaluate(() => window.copiedText)).toBe(uploadedMarkdown)
  await card.getByRole('button', { name: `查看 ${maliciousName}`, exact: true }).click()
  await page.getByRole('button', { name: '复制 HTML', exact: true }).click()
  expect(await page.evaluate(() => window.copiedText)).toBe(uploadedHtml)
  await expect(page.locator('a[href^="javascript:"]')).toHaveCount(0)
  await expect(page.getByRole('dialog').locator('script')).toHaveCount(0)
})

test('untrusted original previews are deferred until a bounded thumbnail exists', async ({ page }) => {
  await seedSession(page)
  await page.addInitScript(() => {
    window.previewTypes = []
    const create = URL.createObjectURL.bind(URL)
    URL.createObjectURL = blob => { window.previewTypes.push(blob.type); return create(blob) }
  })
  await api(page, async (route, path) => {
    if (path !== '/api/upload') return false
    await route.fulfill({ json: { image_key: 'large.png' } })
    return true
  })
  const bombHeader = Buffer.alloc(32)
  bombHeader.writeUInt32BE(0x89504e47, 0)
  bombHeader.write('IHDR', 12)
  bombHeader.writeUInt32BE(100000, 16)
  bombHeader.writeUInt32BE(100000, 20)
  await page.goto('/')
  await expect(page.locator('#upload-mount')).toHaveValue('main')
  await page.locator('input[type=file]').setInputFiles({ name: 'large.png', mimeType: 'image/png', buffer: bombHeader })
  expect(await page.evaluate(() => window.previewTypes)).toEqual([])
  await page.getByRole('button', { name: '开始上传' }).click()
  await expect(page.getByText('上传成功', { exact: true })).toBeVisible()
  expect(await page.evaluate(() => window.previewTypes)).toEqual([])
  await expect(page.getByRole('img', { name: '预览图' })).toHaveCount(0)
})

test('non-admin storage settings are read-only', async ({ page }) => {
  await seedSession(page, 'user')
  await api(page)
  await page.goto('/')
  await page.getByRole('button', { name: '设置', exact: true }).click()
  await expect(page.getByText('存储配置仅供查看', { exact: false })).toBeVisible()
  await expect(page.getByRole('button', { name: '保存节点' })).toHaveCount(0)
  await expect(page.getByRole('tab', { name: '压缩策略' })).toHaveCount(0)
  await page.getByRole('tab', { name: '挂载点' }).click()
  await expect(page.getByRole('button', { name: '保存挂载点' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: '删除此挂载点' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: '+ 新建', exact: true })).toHaveCount(0)
})

test('settings normalizes database string status before strict admin writes', async ({ page }) => {
  await seedSession(page)
  const writes = []
  await api(page, async (route, path) => {
    if (!['/api/providers', '/api/mounts', '/api/providers/1', '/api/mounts/2'].includes(path)) return false
    if (route.request().method() === 'PUT') {
      writes.push({ path, body: route.request().postDataJSON() })
      await route.fulfill({ json: { success: true } })
    } else if (path === '/api/providers') {
      await route.fulfill({ json: { data: [{ id: 1, provider_name: 'Storage', provider_key: 'p1', api_host: 'https://storage.example', status: '0' }] } })
    } else {
      await route.fulfill({ json: { data: [{ id: 2, provider_id: 1, provider_name: 'Storage', mount_key: 'main', mount_name: 'Archive', mount_path: '/images', is_backup: '0', is_public: '1', status: '0' }] } })
    }
    return true
  })
  await page.goto('/')
  await page.getByRole('button', { name: '设置', exact: true }).click()
  await page.getByRole('button', { name: /Storage.*p1/ }).click()
  await page.getByRole('button', { name: '保存节点', exact: true }).click()
  await expect.poll(() => writes.length).toBe(1)
  expect(writes[0].body.status).toBe(0)
  expect(writes[0].body).not.toHaveProperty('api_token')
  expect(writes[0].body).not.toHaveProperty('alist_password')
  await page.getByRole('tab', { name: '挂载点' }).click()
  await page.getByRole('button', { name: /Archive.*公共/ }).click()
  await page.getByRole('button', { name: '保存挂载点', exact: true }).click()
  await expect.poll(() => writes.length).toBe(2)
  expect(writes[1].body.status).toBe(0)
})

test('OpenAPI parses, resolves local refs and preserves security endpoint contracts', () => {
  const text = readFileSync(new URL('../../docs/openapi.yaml', import.meta.url), 'utf8')
  const document = yaml.parseDocument(text, { uniqueKeys: true })
  expect(document.errors.map(error => error.message)).toEqual([])
  const api = document.toJSON()
  expect(api.openapi).toBe('3.1.0')
  const visit = value => {
    if (!value || typeof value !== 'object') return
    if (value.$ref) {
      expect(value.$ref).toMatch(/^#\//)
      const resolved = value.$ref.slice(2).split('/').reduce((current, part) => current?.[part.replace(/~1/g, '/').replace(/~0/g, '~')], api)
      expect(resolved, value.$ref).toBeDefined()
    }
    for (const item of Object.values(value)) visit(item)
  }
  visit(api)
  const templates = Object.keys(api.paths).map(path => path.replace(/\{[^}]+\}/g, '{}'))
  expect(new Set(templates).size).toBe(templates.length)
  expect(api.paths['/auth/config'].get.security).toEqual([])
  expect(api.paths['/auth/register'].post.responses['403'].$ref).toContain('RegistrationClosed')
  for (const code of ['409', '413', '429', '503']) expect(api.paths['/upload'].post.responses[code]).toBeDefined()
  expect(api.paths['/images/{image_key}/backup'].post).toBeDefined()
  expect(api.paths['/images/{image_key}/backups'].post).toBeUndefined()
  expect(api.components.schemas.Error.properties.detail).toBeUndefined()
  expect(api.paths['/upload'].post.requestBody.content['multipart/form-data'].encoding.live_video.contentType).toBe('video/mp4, video/quicktime')
  for (const path of Object.values(api.paths)) {
    for (const method of ['get', 'post', 'put', 'patch', 'delete']) {
      const operation = path[method]
      if (!operation) continue
      for (const requirement of operation.security || []) {
        // HTTP bearer schemes must not pretend to be OAuth2 scope schemes.
        expect(requirement.bearerAuth).toEqual([])
      }
    }
  }
})

test('database initialization and migrations do not seed credentials or dump provider secrets', () => {
  const dir = new URL('../../server/', import.meta.url)
  const files = readdirSync(dir).filter(name => name === 'database.sql' || /^migrate-.*\.sql$/.test(name))
  for (const file of files) {
    const sql = readFileSync(new URL(file, dir), 'utf8')
    expect(sql, file).not.toMatch(/\$2[aby]\$\d{2}\$/)
    expect(sql, file).not.toMatch(/INSERT(?:\s+IGNORE)?\s+INTO\s+`?users`?\s*\(/i)
    expect(sql, file).not.toMatch(/SELECT\s+\*\s+FROM\s+`?image_providers`?\s*;/i)
  }
  expect(readFileSync(new URL('migrate-user-provider.sql', dir), 'utf8')).not.toMatch(/DROP\s+TABLE(?:\s+IF\s+EXISTS)?\s+`?users`?\s*;/i)
})
