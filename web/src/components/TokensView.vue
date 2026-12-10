<script setup>
import { computed, onMounted, ref } from 'vue'
import { request } from '../api'

const tokens = ref([])
const name = ref('')
const error = ref('')
const notice = ref('')
const busy = ref(false)
const loading = ref(false)
const createdToken = ref('')
const copied = ref(false)
const createScopes = ref(['upload'])
const editingTokenId = ref(null)
const editingScopes = ref([])
const scopeOptions = [
  { value: 'upload', label: '上传', description: '上传图片，并读取挂载点和压缩策略' },
  { value: 'read', label: '读取', description: '查询自己的图片、统计及备份状态' },
  { value: 'write', label: '修改', description: '修改描述、删除图片及发起备份，不自动包含读取权限' }
]
const uploadEndpoint = `${window.location.origin}/api/upload`
const uploadExample = computed(() => [
  `curl -X POST '${uploadEndpoint}'`,
  '  -H "Authorization: Bearer <token>"',
  '  -F "image=@/path/to/photo.jpg"',
  '  -F "is_private=1"'
].join(' \\\n'))

function normalizeScopes(scopes) {
  return Array.isArray(scopes) ? [...new Set(scopes.filter(scope => scopeOptions.some(option => option.value === scope)))].sort() : []
}

function editScopes(token) {
  editingTokenId.value = token.id
  editingScopes.value = [...token.scopes]
  error.value = ''
  notice.value = ''
}

function cancelScopeEdit() {
  editingTokenId.value = null
  editingScopes.value = []
}

async function saveScopes(token) {
  if (busy.value) return
  if (!editingScopes.value.length) { error.value = '请至少选择一项权限'; return }
  busy.value = true
  error.value = ''
  notice.value = ''
  try {
    await request(`/tokens/${token.id}`, { method: 'PUT', body: { scopes: normalizeScopes(editingScopes.value) } })
    cancelScopeEdit()
    await loadTokens()
    notice.value = '令牌权限已更新，下一次调用立即生效'
  } catch (err) { error.value = err.message }
  finally { busy.value = false }
}

async function loadTokens() {
  loading.value = true
  error.value = ''
  try {
    const data = await request('/tokens')
    tokens.value = (data.data || []).map(token => ({ ...token, scopes: normalizeScopes(token.scopes) }))
  } catch (err) {
    error.value = err.message
  } finally {
    loading.value = false
  }
}

async function createToken() {
  if (busy.value) return
  const value = name.value.trim()
  if (!value) { error.value = '请先填写令牌名称'; return }
  if (!createScopes.value.length) { error.value = '请至少选择一项权限'; return }
  busy.value = true
  error.value = ''
  notice.value = ''
  copied.value = false
  try {
    const data = await request('/tokens', { method: 'POST', body: { name: value, scopes: normalizeScopes(createScopes.value) } })
    createdToken.value = data.token
    name.value = ''
    createScopes.value = ['upload']
    await loadTokens()
  } catch (err) {
    error.value = err.message
  } finally {
    busy.value = false
  }
}

async function toggleToken(token) {
  if (busy.value) return
  busy.value = true
  error.value = ''
  notice.value = ''
  try {
    await request(`/tokens/${token.id}`, { method: 'PUT', body: { status: Number(token.status) === 1 ? 0 : 1 } })
    await loadTokens()
  } catch (err) {
    error.value = err.message
  } finally {
    busy.value = false
  }
}

async function removeToken(token) {
  if (busy.value || !window.confirm(`确定删除令牌「${token.name}」吗？使用该令牌的客户端将立即失效。`)) return
  busy.value = true
  error.value = ''
  notice.value = ''
  try {
    await request(`/tokens/${token.id}`, { method: 'DELETE' })
    createdToken.value = ''
    if (editingTokenId.value === token.id) cancelScopeEdit()
    await loadTokens()
  } catch (err) {
    error.value = err.message
  } finally {
    busy.value = false
  }
}

async function copyToken() {
  if (!createdToken.value) return
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(createdToken.value)
    } else {
      const field = document.createElement('textarea')
      field.value = createdToken.value
      field.setAttribute('readonly', '')
      field.style.position = 'fixed'
      field.style.opacity = '0'
      document.body.appendChild(field)
      try {
        field.select()
        if (!document.execCommand('copy')) throw new Error('Copy failed')
      } finally { field.remove() }
    }
    copied.value = true
    notice.value = '令牌已复制到剪贴板'
  } catch {
    error.value = '复制失败，请手动选择令牌文本复制'
  }
}

function formatDate(value) {
  if (!value) return '从未使用'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '—'
  return date.toLocaleString('zh-CN', { hour12: false })
}

onMounted(loadTokens)
</script>

<template>
  <section class="space-y-4">
    <div class="mb-6">
      <h2 class="text-2xl font-bold text-on-surface">令牌管理</h2>
      <p class="mt-2 text-sm text-on-surface-variant max-w-2xl">为脚本或第三方工具创建 API 令牌，上传接口使用 <code class="px-1.5 py-0.5 rounded bg-surface-container-high text-xs">Authorization: Bearer &lt;token&gt;</code> 调用。令牌明文仅在创建时显示一次。</p>
    </div>

    <p v-if="error" role="alert" class="mb-5 p-3 bg-error/10 text-error rounded-lg text-sm">{{ error }}</p>
    <p v-if="notice" role="status" class="mb-5 p-3 bg-primary/10 text-primary rounded-lg text-sm">{{ notice }}</p>

    <div class="bg-surface-container-lowest border border-outline-variant/40 rounded-lg p-4 sm:p-5">
      <form class="space-y-4" @submit.prevent="createToken">
        <div class="flex flex-col sm:flex-row gap-3">
          <label class="sr-only" for="token-name">令牌名称</label>
          <input id="token-name" v-model="name" :disabled="busy" maxlength="50" placeholder="令牌名称，例如 CI 上传" class="min-w-0 flex-1 bg-surface-container-high border-none rounded-lg px-4 py-2.5 text-sm" />
          <button type="submit" :disabled="busy" class="px-6 py-2.5 rounded-lg primary-gradient text-white font-bold text-sm disabled:opacity-50">创建令牌</button>
        </div>
        <fieldset :disabled="busy" class="space-y-2">
          <legend class="text-sm font-bold mb-2">新令牌权限</legend>
          <div class="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <label v-for="scope in scopeOptions" :key="scope.value" :for="`token-scope-${scope.value}`" class="flex items-start gap-2.5 p-3 rounded-lg bg-surface-container-low text-sm">
              <input :id="`token-scope-${scope.value}`" v-model="createScopes" type="checkbox" :value="scope.value" :aria-label="`新令牌${scope.label}权限 ${scope.value}`" class="w-4 h-4 mt-0.5 rounded border-outline-variant" />
              <span class="min-w-0"><span class="block font-bold">{{ scope.label }} <code class="text-xs font-normal">{{ scope.value }}</code></span><span class="block mt-1 text-xs text-on-surface-variant">{{ scope.description }}</span></span>
            </label>
          </div>
          <p class="text-xs text-on-surface-variant">至少选择一项。默认仅授予上传权限；第三方工具无需读取或修改权限时请勿额外勾选。旧令牌保留原有全部权限，可在下方收紧。</p>
        </fieldset>
      </form>

      <div v-if="createdToken" class="mt-5 rounded-lg border border-primary/30 bg-primary/5 p-4">
        <p class="text-xs font-bold text-primary mb-2">新令牌（仅显示这一次，请立即保存）</p>
        <button type="button" class="text-xs font-bold text-primary mb-2 hover:underline" @click="createdToken = ''; copied = false">我已保存，隐藏令牌</button>
        <div class="flex flex-col sm:flex-row gap-2">
          <input :value="createdToken" readonly aria-label="新建的令牌" class="min-w-0 flex-1 bg-surface-container-lowest rounded-lg px-3 py-2 text-sm font-mono break-all" @focus="$event.target.select()" />
          <button type="button" class="px-4 py-2 rounded-lg bg-primary text-white text-sm font-bold shrink-0" @click="copyToken">{{ copied ? '已复制' : '复制' }}</button>
        </div>
      </div>
    </div>

    <div class="bg-surface-container-lowest border border-outline-variant/40 rounded-lg overflow-hidden">
      <div class="flex flex-wrap items-center justify-between gap-2 px-5 sm:px-6 py-4 border-b border-outline-variant/40">
        <span class="text-xs font-bold text-on-surface-variant uppercase tracking-widest">已创建的令牌</span>
        <span class="text-xs text-on-surface-variant">{{ tokens.length }} 个</span>
      </div>

      <p v-if="loading" class="px-5 sm:px-6 py-8 text-sm text-on-surface-variant">加载中…</p>
      <p v-else-if="!tokens.length" class="px-5 sm:px-6 py-8 text-sm text-on-surface-variant">还没有令牌，创建一个即可用脚本上传图片。</p>

      <ul v-else class="divide-y divide-outline-variant/20">
        <li v-for="token in tokens" :key="token.id" class="px-5 sm:px-6 py-4 space-y-3">
          <div class="flex flex-col sm:flex-row sm:items-center gap-3 sm:gap-4">
            <div class="min-w-0 flex-1">
              <div class="flex items-center gap-2">
                <span class="font-bold truncate">{{ token.name }}</span>
                <span class="text-[11px] px-2 py-0.5 rounded shrink-0" :class="Number(token.status) === 1 ? 'bg-primary/10 text-primary' : 'bg-surface-container-high text-on-surface-variant'">{{ Number(token.status) === 1 ? '启用' : '停用' }}</span>
              </div>
              <div class="mt-2 flex flex-wrap gap-1.5" :aria-label="`${token.name} 的权限范围`">
                <span v-for="scope in scopeOptions.filter(option => token.scopes.includes(option.value))" :key="scope.value" class="rounded px-2 py-0.5 text-[11px] font-bold bg-surface-container-high text-on-surface-variant">{{ scope.label }} {{ scope.value }}</span>
                <span v-if="!token.scopes.length" class="text-xs text-on-surface-variant">暂无权限范围</span>
              </div>
              <p class="mt-1 text-xs text-on-surface-variant font-mono truncate">{{ token.token_prefix }}••••••••</p>
              <p class="mt-1 text-xs text-on-surface-variant">创建于 {{ formatDate(token.created_at) }} · 最近使用 {{ formatDate(token.last_used_at) }}</p>
            </div>
            <div class="flex flex-wrap items-center gap-2 shrink-0">
              <button type="button" :disabled="busy" class="px-3 py-2 rounded-lg text-xs font-bold bg-primary/10 text-primary disabled:opacity-50" :aria-label="`编辑 ${token.name} 的权限`" :aria-expanded="editingTokenId === token.id" @click="editingTokenId === token.id ? cancelScopeEdit() : editScopes(token)">编辑权限</button>
              <button type="button" :disabled="busy" class="px-3 py-2 rounded-lg text-xs font-bold bg-surface-container-high disabled:opacity-50" @click="toggleToken(token)">{{ Number(token.status) === 1 ? '停用' : '启用' }}</button>
              <button type="button" :disabled="busy" class="px-3 py-2 rounded-lg text-xs font-bold text-error bg-error/10 disabled:opacity-50" @click="removeToken(token)">删除</button>
            </div>
          </div>
          <form v-if="editingTokenId === token.id" class="p-3 bg-surface-container-low rounded-lg space-y-3" :aria-label="`${token.name} 的权限设置`" @submit.prevent="saveScopes(token)">
            <fieldset :disabled="busy" class="space-y-2">
              <legend class="text-xs font-bold mb-2">调整此令牌权限（至少一项）</legend>
              <div class="flex flex-wrap gap-x-5 gap-y-2">
                <label v-for="scope in scopeOptions" :key="scope.value" :for="`token-${token.id}-scope-${scope.value}`" class="flex items-center gap-2 text-sm">
                  <input :id="`token-${token.id}-scope-${scope.value}`" v-model="editingScopes" type="checkbox" :value="scope.value" class="w-4 h-4 rounded border-outline-variant" />{{ scope.label }} {{ scope.value }}
                </label>
              </div>
            </fieldset>
            <p class="text-xs text-on-surface-variant">各项权限互不包含，修改权限不会改变令牌明文；即使属于管理员，API 令牌也仅能访问自己的图片且不能管理系统设置。</p>
            <div class="flex flex-wrap justify-end gap-2">
              <button type="button" :disabled="busy" class="px-3 py-2 rounded-lg bg-surface-container-high text-xs font-bold disabled:opacity-50" @click="cancelScopeEdit">取消</button>
              <button type="submit" :disabled="busy" class="px-3 py-2 rounded-lg bg-primary text-white text-xs font-bold disabled:opacity-50">保存权限</button>
            </div>
          </form>
        </li>
      </ul>
    </div>

    <details class="bg-surface-container-lowest border border-outline-variant/40 rounded-lg p-4 sm:p-5">
      <summary class="cursor-pointer text-base font-bold">调用示例</summary>
      <div class="mt-4 space-y-3 text-sm min-w-0">
        <p class="text-on-surface-variant">使用具备 <code class="text-xs">upload</code> 权限的令牌，把示例中的 <code class="text-xs">&lt;token&gt;</code> 与本地图片路径替换后调用。请勿把令牌写进公开网页或提交到代码仓库。</p>
        <pre class="max-w-full overflow-x-auto bg-surface-container-low rounded-lg p-3 text-xs font-mono" aria-label="curl 上传示例"><code>{{ uploadExample }}</code></pre>
        <dl class="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div><dt class="text-xs font-bold text-on-surface-variant">上传地址</dt><dd class="mt-1 text-xs font-mono break-all">{{ uploadEndpoint }}</dd></div>
          <div><dt class="text-xs font-bold text-on-surface-variant">认证请求头</dt><dd class="mt-1 text-xs font-mono break-all">Authorization: Bearer &lt;token&gt;</dd></div>
          <div><dt class="text-xs font-bold text-on-surface-variant">PicGo / ShareX 文件字段</dt><dd class="mt-1 text-xs font-mono">image（multipart/form-data）</dd></div>
          <div><dt class="text-xs font-bold text-on-surface-variant">返回 URL 的 JSON 路径</dt><dd class="mt-1 text-xs font-mono">links.url（缩略图：links.thumb）</dd></div>
        </dl>
        <p class="text-xs text-on-surface-variant">完整接口文档在仓库 <code>docs/api.md</code>，PicGo / ShareX 配置在 <code>docs/clients/</code>；成功响应的 <code>links.url</code> 是可直接使用的绝对外链。</p>
      </div>
    </details>
  </section>
</template>
