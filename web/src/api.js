export const imageUrl = (key, variant) => `${window.location.origin}/img/${encodeURIComponent(key)}${variant ? `?variant=${encodeURIComponent(variant)}` : ''}`

export function getAuthToken() {
  try { return localStorage.getItem('auth_token') || '' } catch { return '' }
}

export function clearSession() {
  for (const key of ['auth_token', 'user_info']) {
    try { localStorage.removeItem(key) } catch { /* storage unavailable */ }
  }
}

export function saveSession(token, user) {
  if (typeof token !== 'string' || !token || !user || typeof user !== 'object') throw new Error('登录响应无效，请重试')
  // Cache display fields only; never persist extra API response credentials.
  const profile = { id: user.id, username: user.username, role: user.role }
  try {
    localStorage.setItem('user_info', JSON.stringify(profile))
    localStorage.setItem('auth_token', token)
  } catch {
    clearSession()
    throw new Error('无法保存登录会话，请允许此站点使用本地存储')
  }
}

export function expireSession() {
  clearSession()
  window.location.assign('/login')
}

export async function request(path, { method = 'GET', body, auth = true } = {}) {
  const headers = {}
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  if (auth) {
    const token = getAuthToken()
    if (token) headers.Authorization = `Bearer ${token}`
  }
  const response = await fetch(`/api${path}`, {
    method,
    headers,
    cache: 'no-store',
    credentials: 'omit',
    redirect: 'error',
    body: body === undefined ? undefined : JSON.stringify(body)
  })
  let data
  try { data = await response.json() } catch { data = {} }
  if (!data || typeof data !== 'object') data = {}
  if (response.status === 401 && auth) expireSession()
  if (!response.ok) {
    const error = new Error(data.error || `请求失败 (${response.status})`)
    error.status = response.status
    error.code = data.code
    throw error
  }
  return data
}
