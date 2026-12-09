<script setup>
import { computed, onBeforeUnmount, onMounted, onUnmounted, ref, watch } from 'vue'
import { imageUrl, request } from '../api'

const props = defineProps({ query: { type: String, default: '' } })
const images = ref([])
const page = ref(1)
const pages = ref(0)
const stats = ref({ total_images: 0, total_size: 0 })
const loading = ref(false)
const error = ref('')
const selected = ref(null)
const description = ref('')
const backups = ref([])
const backupLoading = ref(false)
const actionBusy = ref(false)
const liveVideo = ref(null)
const livePlaying = ref(false)
const liveError = ref('')
let longPressTimer = null
let playVersion = 0
let previousOverflow = null

const pagination = computed(() => Array.from({ length: pages.value }, (_, index) => index + 1))
const hasSelectedLive = computed(() => isPlayableLive(selected.value))
const variantLinks = computed(() => ['archive', 'live'].filter(variant => hasVariant(selected.value, variant)).map(variant => ({
  variant, label: variant === 'archive' ? '高质量存档' : 'Live 视频', url: imageUrl(selected.value.image_key, variant)
})))

function hasVariant(image, variant) {
  return Array.isArray(image?.variants) && image.variants.includes(variant)
}

function isPlayableLive(image) {
  return Number(image?.is_live) === 1 && hasVariant(image, 'live')
}

function formatSize(value) {
  if (value == null) return '—'
  const bytes = Number(value)
  if (!Number.isFinite(bytes) || bytes < 0) return '—'
  return bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(2)} MB` : `${(bytes / 1024).toFixed(2)} KB`
}

function sizeSummary(image) {
  return `原始 ${formatSize(image.original_size ?? image.file_size)} → 存储 ${formatSize(image.file_size)}`
}

function savingText(image) {
  const original = Number(image.original_size ?? image.file_size)
  const stored = Number(image.file_size)
  if (!original || !Number.isFinite(stored)) return '—'
  const saving = (1 - stored / original) * 100
  return saving >= 0 ? `节省 ${saving.toFixed(1)}%` : `增加 ${Math.abs(saving).toFixed(1)}%`
}

function technicalRows(image) {
  const uploaded = image.uploaded_at ? new Date(image.uploaded_at) : null
  return [
    { label: '原始大小', value: formatSize(image.original_size ?? image.file_size) },
    { label: '存储大小（展示图）', value: formatSize(image.file_size) },
    { label: '展示图体积变化', value: savingText(image) },
    { label: '格式', value: image.mime_type || '—' },
    { label: '分辨率', value: Number(image.width) > 0 && Number(image.height) > 0 ? `${Number(image.width)} × ${Number(image.height)}` : '—' },
    { label: '处理方式', value: { client: '浏览器压缩', server: '服务端处理', none: '保留原图' }[image.process_mode] || '—' },
    { label: '动态照片', value: Number(image.is_live) === 1 ? hasVariant(image, 'live') ? '照片与视频' : '仅保留静态照片' : '否' },
    { label: '上传者', value: image.uploader || '—' },
    { label: '上传时间', value: uploaded && !Number.isNaN(uploaded.getTime()) ? uploaded.toLocaleString('zh-CN') : '—' },
    { label: '存储路径', value: image.mount_key || '—' }
  ]
}

async function playLive() {
  if (!hasSelectedLive.value || !liveVideo.value) return
  liveError.value = ''
  const video = liveVideo.value
  const version = ++playVersion
  video.muted = true
  try {
    await video.play()
    if (version === playVersion) livePlaying.value = true
    else if (!hasSelectedLive.value || liveVideo.value !== video) video.pause()
  } catch {
    if (version === playVersion) {
      livePlaying.value = false
      liveError.value = '动态视频暂时无法播放，可通过 Live 视频链接打开'
    }
  }
}

function stopLive() {
  clearTimeout(longPressTimer)
  longPressTimer = null
  playVersion++
  livePlaying.value = false
  if (liveVideo.value) {
    liveVideo.value.pause()
    try { liveVideo.value.currentTime = 0 } catch { /* video metadata not loaded yet */ }
  }
}

function hoverLive(event) {
  if (event.pointerType === 'mouse') playLive()
}

function scheduleLive(event) {
  if (event.pointerType === 'mouse' || !hasSelectedLive.value) return
  clearTimeout(longPressTimer)
  longPressTimer = setTimeout(playLive, 350)
}

function restoreScroll() {
  if (previousOverflow !== null) document.body.style.overflow = previousOverflow
  previousOverflow = null
}

async function load(nextPage = 1) {
  loading.value = true
  error.value = ''
  try {
    const params = new URLSearchParams({ page: String(nextPage), limit: '12' })
    if (props.query) params.set('q', props.query)
    const [data, summary] = await Promise.all([request(`/images?${params}`), request('/stats')])
    images.value = data.data || []
    pages.value = Number(data.pages || 0)
    page.value = nextPage
    stats.value = summary
  } catch (err) { error.value = err.message }
  finally { loading.value = false }
}

async function copy(text) {
  try { await navigator.clipboard.writeText(text) }
  catch { error.value = '复制失败，请手动复制链接' }
}

async function remove(image) {
  if (!window.confirm('确定删除此图片吗？删除后无法恢复！')) return
  try {
    await request(`/images/${image.id}`, { method: 'DELETE' })
    closeModal()
    await load(page.value)
  } catch (err) { error.value = err.message }
}

function openModal(image) {
  stopLive()
  liveError.value = ''
  if (previousOverflow === null) previousOverflow = document.body.style.overflow
  selected.value = image
  description.value = image.description || ''
  document.body.style.overflow = 'hidden'
  loadBackups()
}

function closeModal() {
  stopLive()
  selected.value = null
  liveError.value = ''
  restoreScroll()
}

async function loadBackups() {
  if (!selected.value) return
  backupLoading.value = true
  try {
    const data = await request(`/images/${encodeURIComponent(selected.value.image_key)}/backups`)
    backups.value = data.data || []
  } catch (err) { error.value = err.message }
  finally { backupLoading.value = false }
}

async function saveDescription() {
  if (!selected.value || actionBusy.value) return
  actionBusy.value = true
  try {
    await request(`/images/${encodeURIComponent(selected.value.image_key)}`, { method: 'PATCH', body: { description: description.value } })
    selected.value.description = description.value
  } catch (err) { error.value = err.message }
  finally { actionBusy.value = false }
}

async function manualBackup() {
  if (!selected.value || actionBusy.value) return
  actionBusy.value = true
  try {
    await request(`/images/${encodeURIComponent(selected.value.image_key)}/backup`, { method: 'POST' })
    await loadBackups()
  } catch (err) { error.value = err.message }
  finally { actionBusy.value = false }
}

function download() {
  if (!selected.value) return
  const link = document.createElement('a')
  link.href = imageUrl(selected.value.image_key)
  link.download = selected.value.original_name || selected.value.image_key
  link.click()
}

function copyEmbed(type) {
  if (!selected.value) return
  const url = imageUrl(selected.value.image_key)
  const name = selected.value.original_name || selected.value.image_key
  copy(type === 'markdown' ? `![${name}](${url})` : `<img src="${url}" alt="${name}" />`)
}

function onKeydown(event) { if (event.key === 'Escape') closeModal() }

watch(() => props.query, () => load(1))
onMounted(() => { load(); document.addEventListener('keydown', onKeydown) })
onBeforeUnmount(stopLive)
onUnmounted(() => { document.removeEventListener('keydown', onKeydown); restoreScroll() })
</script>

<template>
  <section class="space-y-4">
    <div class="flex flex-wrap items-center justify-between gap-3">
      <h2 class="text-2xl font-bold text-on-surface">图床画廊</h2>
      <div class="flex items-center gap-3">
        <span class="text-xs text-on-surface-variant">{{ stats.total_images || 0 }} 张 · 存储 {{ formatSize(stats.total_size || 0) }}<template v-if="stats.total_original_size != null"> · 原始 {{ formatSize(stats.total_original_size) }}</template></span>
        <button class="flex items-center gap-1.5 bg-surface-container-low px-3 py-1.5 rounded-lg text-xs font-bold hover:bg-surface-container-high" @click="load(page)"><span class="material-symbols-outlined text-sm">refresh</span> 刷新</button>
      </div>
    </div>
    <p v-if="error" role="alert" class="p-3 bg-error/10 text-error rounded-lg text-sm">{{ error }}</p>
    <p v-if="loading" class="text-sm text-on-surface-variant">加载中...</p>
    <div v-else-if="images.length" class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
      <article v-for="image in images" :key="image.id" class="group bg-surface-container-lowest border border-outline-variant/40 rounded-lg overflow-hidden transition-shadow hover:shadow-md">
        <button class="aspect-[4/3] w-full overflow-hidden relative block text-left" :aria-label="`查看 ${image.original_name || image.image_key}`" @click="openModal(image)">
          <img :src="imageUrl(image.image_key, 'thumb')" :alt="image.original_name || image.image_key" class="w-full h-full object-cover group-hover:scale-105 transition-transform duration-200" loading="lazy" />
          <span v-if="isPlayableLive(image)" class="absolute top-2 left-2 rounded px-2 py-0.5 bg-primary text-white text-[11px] font-bold">LIVE</span>
          <span class="absolute bottom-2 right-2 px-1.5 py-0.5 bg-black/40 backdrop-blur rounded text-[10px] text-white font-mono uppercase">{{ image.mime_type?.split('/').pop() || 'IMG' }}</span>
        </button>
        <div class="p-3">
          <h3 class="font-bold text-on-surface truncate text-sm" :title="image.original_name">{{ image.original_name || image.image_key }}</h3>
          <p class="text-xs text-on-surface-variant truncate mb-1.5" :title="image.description || '暂无描述'">{{ image.description || '暂无描述' }}</p>
          <p class="text-[11px] text-on-surface-variant mb-2.5">{{ sizeSummary(image) }}</p>
          <div class="flex items-center gap-1.5">
            <button class="flex-1 min-w-0 flex items-center justify-center gap-1 px-1 py-1.5 bg-primary/10 hover:bg-primary/20 text-primary rounded-lg text-[10px] font-bold whitespace-nowrap" @click="copy(imageUrl(image.image_key))"><span class="material-symbols-outlined text-xs">link</span> 复制链接</button>
            <button class="flex-1 min-w-0 flex items-center justify-center gap-1 px-1 py-1.5 bg-surface-container-high text-on-surface-variant rounded-lg text-[10px] font-bold whitespace-nowrap" @click="copy(`![${image.original_name}](${imageUrl(image.image_key)})`)"><span class="material-symbols-outlined text-xs">code</span> MD</button>
            <button class="p-1.5 hover:bg-error/10 text-error rounded-lg" title="删除图片" aria-label="删除图片" @click="remove(image)"><span class="material-symbols-outlined text-sm">delete</span></button>
          </div>
        </div>
      </article>
    </div>
    <p v-else class="text-center py-12 text-on-surface-variant text-sm">{{ query ? '没有找到匹配的图片' : '暂无图片' }}</p>

    <nav v-if="pages > 1" class="flex flex-wrap items-center justify-center gap-2 pt-2" aria-label="图库分页">
      <button v-for="number in pagination" :key="number" class="px-3 h-8 rounded-lg text-xs font-bold" :class="number === page ? 'bg-primary text-white' : 'bg-surface-container-low hover:bg-surface-container-high'" @click="load(number)">{{ number }}</button>
    </nav>

    <div v-if="selected" class="fixed inset-0 z-[100]" role="dialog" aria-modal="true" :aria-label="selected.original_name || '图片详情'">
      <div class="absolute inset-0 bg-black/60 backdrop-blur-sm" @click="closeModal"></div>
      <div class="absolute inset-2 lg:inset-10 bg-surface rounded-lg shadow-2xl overflow-hidden flex flex-col lg:flex-row">
        <div
          class="h-[35vh] min-h-[200px] lg:h-auto lg:flex-1 lg:min-h-0 bg-surface-container-low flex items-center justify-center p-2 lg:p-6 relative group min-w-0"
          @pointerenter="hoverLive"
          @pointerdown="scheduleLive"
          @pointerup="stopLive"
          @pointerleave="stopLive"
          @pointercancel="stopLive"
          @contextmenu="hasSelectedLive && $event.preventDefault()"
        >
          <div class="relative max-w-full max-h-full flex items-center justify-center select-none">
            <img :src="imageUrl(selected.image_key)" :alt="selected.original_name" class="max-w-full max-h-[calc(35vh-1rem)] lg:max-h-[calc(100vh-8rem)] object-contain rounded" draggable="false" />
            <video v-if="hasSelectedLive" ref="liveVideo" :src="imageUrl(selected.image_key, 'live')" :poster="imageUrl(selected.image_key)" muted loop playsinline preload="none" aria-label="动态照片视频" class="absolute inset-0 w-full h-full object-contain rounded pointer-events-none" :class="livePlaying ? 'opacity-100' : 'opacity-0'" @error="liveError = '动态视频暂时无法播放，可通过 Live 视频链接打开'; stopLive()"></video>
          </div>
          <span v-if="hasSelectedLive" class="absolute top-3 right-3 rounded px-2 py-0.5 bg-primary text-white text-[11px] font-bold" role="status">LIVE · {{ livePlaying ? '播放中' : '悬停或长按播放' }}</span>
          <div class="absolute bottom-3 left-1/2 -translate-x-1/2 flex gap-2 opacity-0 group-hover:opacity-100 transition-opacity">
            <div class="bg-glass px-3 py-1.5 rounded-lg flex gap-3 items-center shadow-lg">
              <button class="hover:text-primary flex items-center gap-1 text-xs font-bold" @click="download"><span class="material-symbols-outlined text-base">download</span> 下载</button>
              <span class="w-px h-4 bg-outline-variant/40"></span>
              <a :href="imageUrl(selected.image_key)" target="_blank" rel="noopener" class="hover:text-primary flex items-center gap-1 text-xs font-bold"><span class="material-symbols-outlined text-base">open_in_new</span> 新窗口</a>
            </div>
          </div>
          <button class="absolute top-3 left-3 p-1.5 bg-surface-container-highest/80 rounded-lg" aria-label="关闭详情" title="关闭详情" @click="closeModal"><span class="material-symbols-outlined text-lg">close</span></button>
        </div>
        <div class="flex-1 lg:w-96 bg-surface-container-lowest flex flex-col overflow-hidden min-h-0">
          <div class="flex-1 overflow-y-auto p-4 lg:p-5 space-y-5">
            <div>
              <h3 class="text-base font-bold break-all">{{ selected.original_name || selected.image_key }}</h3>
              <div class="mt-2 flex gap-2">
                <textarea v-model="description" rows="2" placeholder="添加描述..." aria-label="图片描述" class="min-w-0 flex-1 bg-surface-container-highest border-none rounded-lg px-3 py-2 text-sm resize-none"></textarea>
                <button :disabled="actionBusy" class="self-end px-3 py-2 bg-primary/10 text-primary rounded-lg text-xs font-bold disabled:opacity-50" @click="saveDescription">保存</button>
              </div>
            </div>
            <p v-if="liveError" role="alert" class="p-3 bg-error/10 text-error rounded-lg text-xs">{{ liveError }}</p>
            <button v-if="hasSelectedLive" type="button" class="w-full px-3 py-2 rounded-lg bg-primary/10 text-primary text-sm font-bold" :aria-pressed="livePlaying" @click="livePlaying ? stopLive() : playLive()">{{ livePlaying ? '停止动态照片' : '播放动态照片' }}</button>
            <div class="space-y-2.5">
              <h4 class="text-sm font-bold">集成链接</h4>
              <div>
                <label class="text-xs font-semibold text-outline">直链</label>
                <div class="flex gap-2 mt-1">
                  <input :value="imageUrl(selected.image_key)" readonly aria-label="图片直链" class="min-w-0 flex-1 bg-surface-container-highest rounded-lg px-3 py-2 text-xs font-mono truncate" />
                  <button class="primary-gradient text-white px-2.5 rounded-lg" title="复制直链" aria-label="复制直链" @click="copy(imageUrl(selected.image_key))"><span class="material-symbols-outlined text-sm">content_copy</span></button>
                </div>
              </div>
              <div class="grid grid-cols-2 gap-2">
                <button class="bg-surface-container-high hover:bg-surface-container-highest px-3 py-2 rounded-lg text-xs font-bold" @click="copyEmbed('markdown')">复制 Markdown</button>
                <button class="bg-surface-container-high hover:bg-surface-container-highest px-3 py-2 rounded-lg text-xs font-bold" @click="copyEmbed('html')">复制 HTML</button>
              </div>
              <div v-for="entry in variantLinks" :key="entry.variant" class="space-y-1.5">
                <label :for="`gallery-${entry.variant}-link`" class="text-xs font-semibold text-on-surface-variant">{{ entry.label }}</label>
                <input :id="`gallery-${entry.variant}-link`" :value="entry.url" readonly class="w-full min-w-0 bg-surface-container-highest rounded-lg px-3 py-2 text-xs font-mono truncate" />
                <div class="flex flex-wrap gap-2">
                  <button class="px-3 py-1.5 rounded-lg bg-surface-container-high text-xs font-bold" @click="copy(entry.url)">复制{{ entry.label }}链接</button>
                  <a :href="entry.url" target="_blank" rel="noopener" class="px-3 py-1.5 rounded-lg bg-primary/10 text-primary text-xs font-bold">打开{{ entry.label }}</a>
                </div>
              </div>
            </div>
            <div class="space-y-1">
              <h4 class="text-sm font-bold">技术参数</h4>
              <div v-for="row in technicalRows(selected)" :key="row.label" class="flex justify-between items-center gap-3 py-1.5">
                <span class="text-xs text-outline shrink-0">{{ row.label }}</span>
                <span class="text-xs text-right break-all">{{ row.value }}</span>
              </div>
            </div>
            <div class="space-y-2">
              <h4 class="text-sm font-bold">备份状态</h4>
              <p v-if="backupLoading" class="text-xs text-on-surface-variant">加载中...</p>
              <p v-else-if="!backups.length" class="text-xs text-on-surface-variant">暂无备份记录</p>
              <div v-for="backup in backups" :key="backup.mount_key" class="flex items-center justify-between py-2 px-3 bg-surface-container-low rounded-lg">
                <div>
                  <p class="text-xs font-bold">{{ backup.mount_name || backup.mount_key }}</p>
                  <p class="text-[10px] text-on-surface-variant">{{ backup.provider_name }}</p>
                </div>
                <span class="text-[10px] px-1.5 py-0.5 rounded" :class="Number(backup.status) === 2 ? 'bg-green-100 text-green-700' : Number(backup.status) === 3 ? 'bg-error/20 text-error' : 'bg-surface-container-high text-on-surface-variant'">{{ Number(backup.status) === 2 ? '已备份' : Number(backup.status) === 3 ? '备份失败' : Number(backup.status) === 1 ? '备份中' : '待备份' }}</span>
              </div>
              <button :disabled="actionBusy" class="w-full py-2 bg-primary/10 text-primary rounded-lg text-sm font-bold flex items-center justify-center gap-1.5 disabled:opacity-50" @click="manualBackup"><span class="material-symbols-outlined text-sm">sync</span> 手动备份</button>
            </div>
            <div class="bg-error-container/20 rounded-lg p-3 space-y-2">
              <p class="text-xs text-on-surface-variant">删除后无法恢复，所有外部链接将失效</p>
              <button class="w-full py-2 bg-error text-white rounded-lg text-sm font-bold" @click="remove(selected)">删除图片</button>
            </div>
          </div>
        </div>
      </div>
    </div>
  </section>
</template>
