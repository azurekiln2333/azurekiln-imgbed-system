<script setup>
import { computed, onMounted, onUnmounted, reactive, ref } from 'vue'
import { imageUrl, request, expireSession, getAuthToken } from '../api'
import { buildImageSnippets } from '../lib/links.js'
import { ACCEPT_ATTR, DEFAULT_COMPRESSION_POLICY, buildUploadForm, isAcceptedFile, prepareUpload, resolveUploadOptions } from '../lib/media/index.js'

const queue = ref([])
const mounts = ref([])
const mountKey = ref('')
const isPrivate = ref(true)
const busy = ref(false)
const error = ref('')
const preview = ref('')
const links = ref(null)
const fileInput = ref(null)
const policy = ref(JSON.parse(JSON.stringify(DEFAULT_COMPRESSION_POLICY)))
const policyLoading = ref(true)
const policyNotice = ref('')
const mountsLoading = ref(false)
const userChoice = reactive({ displayFormat: DEFAULT_COMPRESSION_POLICY.display.format, archive: DEFAULT_COMPRESSION_POLICY.archive.default_on })
const selectedResultId = ref(null)
let nextId = 0
let activeXhr = null
let disposed = false

const stageLabels = { detect: '检测', decode: '解码', 'encode-display': '压缩展示图', 'encode-thumb': '压缩缩略图', done: '准备完成', upload: '上传' }
const warningLabels = {
  avif_failed_fallback_webp: 'AVIF 编码失败，已改用 WebP',
  encode_failed_passthrough: '压缩失败，已上传原图',
  kept_original_smaller: '原图更小，保留原图',
  downscaled_for_memory: '图片过大，已缩小分辨率',
  archive_stored_original: 'JXL 转换不可用，已保存原图',
  archive_disabled: '管理员已关闭存档',
  thumb_failed: '缩略图生成失败，画廊将显示展示图',
  thumb_too_large: '缩略图超过大小限制，已跳过',
  server_transcode_failed: '服务端转码失败，已保留原图',
  compression_schema_unavailable: '数据库尚未升级，仅保存展示图，存档与动态视频未保留'
}
const uploadOptions = computed(() => resolveUploadOptions(policy.value, userChoice))
const linkEntries = computed(() => [
  { label: 'Markdown', value: links.value?.markdown },
  { label: 'HTML', value: links.value?.html },
  { label: '直链', value: links.value?.direct },
  ...(links.value?.archive ? [{ label: '存档链接', value: links.value.archive }] : []),
  ...(links.value?.live ? [{ label: 'Live 链接', value: links.value.live }] : [])
])
const activeMounts = computed(() => mounts.value.filter(m => Number(m.status) === 1 && Number(m.is_backup) !== 1))

async function loadPolicy() {
  policyLoading.value = true
  policyNotice.value = ''
  try {
    const response = await request('/settings/compression')
    const value = response.data
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('压缩策略不可用')
    policy.value = {
      ...DEFAULT_COMPRESSION_POLICY, ...value,
      display: { ...DEFAULT_COMPRESSION_POLICY.display, ...value.display },
      thumb: { ...DEFAULT_COMPRESSION_POLICY.thumb, ...value.thumb },
      archive: { ...DEFAULT_COMPRESSION_POLICY.archive, ...value.archive },
      live: { ...DEFAULT_COMPRESSION_POLICY.live, ...value.live }
    }
  } catch {
    policyNotice.value = '暂时无法读取压缩策略，已使用默认策略'
  } finally {
    const options = resolveUploadOptions(policy.value, {})
    Object.assign(userChoice, { displayFormat: options.displayFormat, archive: options.archive })
    policyLoading.value = false
  }
}

function formatSize(value) {
  const bytes = Number(value || 0)
  return bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(2)} MB` : `${(bytes / 1024).toFixed(1)} KB`
}

function savingText(item) {
  if (item.outputSize === null || !item.originalSize) return ''
  const saving = (1 - item.outputSize / item.originalSize) * 100
  return saving >= 0 ? `节省 ${saving.toFixed(1)}%` : `增加 ${Math.abs(saving).toFixed(1)}%`
}

function statusText(item) {
  if (item.status === 'pending') return '等待上传'
  if (item.status === 'error') return item.error
  if (item.status === 'success') return '上传成功'
  return `${stageLabels[item.stage] || '处理中'} ${item.progress}%${item.speed ? ` · ${item.speed}` : ''}`
}

function showLinks(item) {
  if (!item.result) return
  const result = item.result
  const url = imageUrl(result.image_key)
  links.value = {
    ...buildImageSnippets(url, item.file.name),
    direct: url,
    archive: result.variants?.archive ? imageUrl(result.image_key, 'archive') : '',
    live: result.variants?.live ? imageUrl(result.image_key, 'live') : ''
  }
  selectedResultId.value = item.id
  preview.value = item.previewFailed ? '' : item.preview
}

async function loadMounts() {
  mountsLoading.value = true
  try {
    const data = await request('/mounts')
    mounts.value = data.data || []
    if (!activeMounts.value.some(m => m.mount_key === mountKey.value)) mountKey.value = activeMounts.value[0]?.mount_key || ''
  } catch (err) { error.value = err.message }
  finally { mountsLoading.value = false }
}

function addFiles(files) {
  if (busy.value) return
  error.value = ''
  for (const file of files) {
    if (!isAcceptedFile(file)) {
      error.value = '仅支持 JPG、PNG、GIF、WebP、AVIF、HEIC / HEIF、SVG、BMP、JXL 图片'
      continue
    }
    if (file.size > 50 * 1024 * 1024) {
      error.value = `${file.name} 超过 50MB 限制`
      continue
    }
    queue.value.push({
      id: ++nextId, file, preview: '', previewFailed: true,
      status: 'pending', stage: 'detect', progress: 0, speed: '', originalSize: file.size,
      outputSize: null, isLive: false, liveKept: false, warnings: [], error: '', result: null
    })
  }
  if (fileInput.value) fileInput.value.value = ''
}

function onDrop(event) {
  event.preventDefault()
  addFiles(event.dataTransfer.files)
}

function removeItem(item) {
  if (busy.value) return
  if (selectedResultId.value === item.id) {
    links.value = null
    preview.value = ''
    selectedResultId.value = null
  }
  URL.revokeObjectURL(item.preview)
  queue.value = queue.value.filter(entry => entry.id !== item.id)
}

function clearQueue() {
  if (busy.value) return
  queue.value.forEach(item => URL.revokeObjectURL(item.preview))
  queue.value = []
  links.value = null
  preview.value = ''
  selectedResultId.value = null
}

function uploadItem(item, form) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    activeXhr = xhr
    let previousLoaded = 0
    let previousTime = Date.now()
    xhr.open('POST', '/api/upload')
    const token = getAuthToken()
    if (token) xhr.setRequestHeader('Authorization', `Bearer ${token}`)
    xhr.upload.onprogress = event => {
      if (!event.lengthComputable) return
      item.progress = Math.round(event.loaded / event.total * 100)
      const now = Date.now()
      if (now - previousTime > 250) {
        item.speed = `${((event.loaded - previousLoaded) / (now - previousTime) * 1000 / 1024).toFixed(1)} KB/s`
        previousLoaded = event.loaded
        previousTime = now
      }
    }
    xhr.onload = () => {
      let data = {}
      try { data = JSON.parse(xhr.responseText) || {} } catch { /* invalid server response */ }
      if (xhr.status === 401) expireSession()
      if (xhr.status >= 200 && xhr.status < 300 && data.image_key) resolve(data)
      else {
        const error = new Error(data.error || `上传失败 (${xhr.status})`)
        error.status = xhr.status
        reject(error)
      }
    }
    xhr.onerror = () => reject(new Error('网络错误，上传失败'))
    xhr.onabort = () => reject(new Error('上传已取消'))
    xhr.onloadend = () => { if (activeXhr === xhr) activeXhr = null }
    xhr.send(form)
  })
}

async function startUpload() {
  if (busy.value || policyLoading.value || !queue.value.some(item => item.status === 'pending' || item.status === 'error')) return
  if (!mountKey.value) { error.value = '请先选择挂载点'; return }
  busy.value = true
  error.value = ''
  const currentPolicy = JSON.parse(JSON.stringify(policy.value))
  const options = resolveUploadOptions(currentPolicy, { ...userChoice })
  const destination = { mountKey: mountKey.value, isPrivate: isPrivate.value }
  try {
    // Decode, encode and upload one file at a time to bound memory on phones.
    for (const item of queue.value) {
      if (disposed) break
      if (item.status === 'success') continue
      Object.assign(item, { status: 'processing', stage: 'detect', progress: 0, speed: '', outputSize: null, isLive: false, liveKept: false, error: '', warnings: [], result: null })
      try {
        const prepared = await prepareUpload(item.file, currentPolicy, options, progress => {
          if (disposed) return
          item.stage = progress.stage
          item.progress = Math.round(Math.max(0, Math.min(1, Number(progress.ratio) || 0)) * 100)
        })
        if (disposed) break
        item.originalSize = Number(prepared.stats.originalSize)
        item.outputSize = Number(prepared.stats.outputSize)
        item.isLive = Number(prepared.meta.is_live) === 1
        item.liveKept = Boolean(prepared.liveVideo)
        item.warnings = Array.isArray(prepared.meta.warnings) ? prepared.meta.warnings : []
        URL.revokeObjectURL(item.preview)
        // Never hand an untrusted original to <img> before media preflight.
        // Only the pipeline's bounded WebP thumbnail is safe to decode here.
        item.preview = prepared.thumb ? URL.createObjectURL(prepared.thumb) : ''
        item.previewFailed = !item.preview
        item.status = 'uploading'
        item.stage = 'upload'
        item.progress = 0
        const result = await uploadItem(item, buildUploadForm(prepared, destination))
        if (disposed) break
        item.result = result
        item.status = 'success'
        item.progress = 100
        if (result.stored_size != null && Number.isFinite(Number(result.stored_size))) item.outputSize = Number(result.stored_size)
        if (result.variants) item.liveKept = Boolean(result.variants.live)
        item.isLive = item.isLive || item.liveKept
        item.warnings = [...new Set([...item.warnings, ...(Array.isArray(result.warnings) ? result.warnings : [])])]
        showLinks(item)
      } catch (err) {
        item.status = 'error'
        item.error = err.message || '处理或上传失败，请重试'
        if (err.status === 401) break
      }
    }
  } finally { busy.value = false }
}

async function copy(text) {
  if (!text) return
  try { await navigator.clipboard.writeText(text) } catch { error.value = '复制失败，请手动复制链接' }
}

onMounted(() => { loadMounts(); loadPolicy() })
onUnmounted(() => {
  disposed = true
  activeXhr?.abort()
  queue.value.forEach(item => URL.revokeObjectURL(item.preview))
})
</script>

<template>
  <section class="space-y-4">
    <h2 class="text-2xl font-bold text-on-surface">上传中心</h2>
    <p v-if="error" role="alert" class="p-3 bg-error/10 text-error rounded-lg text-sm">{{ error }}</p>

    <div class="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
      <div class="lg:col-span-7 space-y-4">
        <div class="bg-surface-container-lowest border border-outline-variant/40 rounded-lg p-4 sm:p-5">
        <button
            type="button"
            :disabled="busy"
            class="w-full border-2 border-dashed border-outline-variant/60 rounded-lg px-4 py-8 sm:py-10 flex flex-col items-center justify-center text-center cursor-pointer transition-colors hover:border-primary/60 hover:bg-surface-container-low disabled:opacity-50"
            aria-label="选择图片或拖拽上传"
            @dragover.prevent
            @drop="onDrop"
            @click="fileInput.click()"
          >
            <span class="w-12 h-12 rounded-lg bg-primary/10 flex items-center justify-center mb-3"><span class="material-symbols-outlined text-2xl text-primary">cloud_upload</span></span>
            <span class="text-base font-bold text-on-surface">将图片拖拽到此处</span>
            <span class="text-sm text-on-surface-variant mt-1 mb-4">支持 JPG、PNG、WebP、AVIF、HEIC / HEIF、GIF、SVG、BMP、JXL，单张最大 50MB</span>
            <span class="px-4 py-2 bg-primary text-white text-sm font-bold rounded-lg">选择文件</span>
          </button>
          <p class="text-xs text-on-surface-variant">为避免原图解码耗尽内存，仅预览处理后生成的缩略图；原文件和无法安全预览的图片仍可上传。</p>
          <input ref="fileInput" type="file" class="hidden" :accept="ACCEPT_ATTR" :disabled="busy" aria-label="选择上传图片" multiple @change="addFiles($event.target.files)" />
        </div>

        <div class="bg-surface-container-lowest border border-outline-variant/40 rounded-lg p-4 sm:p-5">
          <div class="flex flex-wrap items-center justify-between gap-3 mb-3">
            <h3 class="text-base font-bold">上传队列 <span class="text-xs font-mono font-normal text-on-surface-variant">{{ queue.length }} 个文件</span></h3>
            <div class="flex items-center gap-2">
              <button type="button" :disabled="busy || !queue.length" class="px-3 py-1.5 text-xs font-bold text-on-surface-variant bg-surface-container-high rounded-lg disabled:opacity-50" @click="clearQueue">清空队列</button>
              <button type="button" :disabled="busy || policyLoading || mountsLoading || !queue.length" class="px-3 py-1.5 text-xs font-bold text-white bg-primary rounded-lg disabled:opacity-50" @click="startUpload">{{ busy ? '上传中...' : '开始上传' }}</button>
            </div>
          </div>
          <div v-if="queue.length" class="space-y-2 max-h-96 overflow-y-auto">
            <div v-for="item in queue" :key="item.id" class="bg-surface-container-low rounded-lg p-2.5 flex items-center gap-3 min-w-0">
              <img v-if="!item.previewFailed" :src="item.preview" alt="" class="w-10 h-10 rounded object-cover shrink-0" @error="item.previewFailed = true" />
              <span v-else class="w-10 h-10 rounded bg-surface-container-high flex items-center justify-center shrink-0"><span class="material-symbols-outlined text-outline">image</span></span>
              <div class="flex-1 min-w-0 space-y-1">
                <p class="text-sm font-bold truncate" :title="item.file.name">{{ item.file.name }}</p>
                <span v-if="item.isLive" class="inline-block rounded px-2 py-0.5 text-[11px] font-bold bg-primary/10 text-primary">LIVE · {{ item.liveKept ? '保留动态视频' : '仅保留静态照片' }}</span>
                <p class="text-xs text-on-surface-variant">{{ formatSize(item.originalSize) }}<template v-if="item.outputSize !== null"> → {{ formatSize(item.outputSize) }} · {{ savingText(item) }}</template></p>
                <p class="text-xs" :class="item.status === 'error' ? 'text-error' : 'text-on-surface-variant'" :role="item.status === 'error' ? 'alert' : 'status'">{{ statusText(item) }}</p>
                <div v-if="item.status === 'processing' || item.status === 'uploading'" class="h-1 bg-surface-container-high mt-1.5 rounded" role="progressbar" :aria-label="`${item.file.name} ${stageLabels[item.stage] || '处理'}进度`" :aria-valuenow="item.progress" aria-valuemin="0" aria-valuemax="100"><div class="h-1 bg-primary rounded" :style="{ width: `${item.progress}%` }"></div></div>
                <p v-for="warning in item.warnings" :key="warning" class="text-xs text-on-surface-variant">{{ warningLabels[warning] || warning }}</p>
                <button v-if="item.result" type="button" class="text-xs font-bold text-primary hover:underline" :aria-label="`查看 ${item.file.name} 的链接`" @click="showLinks(item)">{{ selectedResultId === item.id ? '当前显示链接' : '查看链接' }}</button>
              </div>
              <button type="button" :disabled="busy" class="text-outline hover:text-error disabled:opacity-40" title="移除文件" aria-label="移除文件" @click="removeItem(item)"><span class="material-symbols-outlined text-lg">close</span></button>
            </div>
          </div>
          <p v-else class="text-sm text-on-surface-variant py-4 text-center">拖拽或选择文件添加到队列</p>
        </div>
      </div>

      <div class="lg:col-span-5 space-y-4">
        <div class="bg-surface-container-lowest border border-outline-variant/40 rounded-lg p-4 sm:p-5 space-y-3">
          <h3 class="text-base font-bold">上传选项</h3>
          <div>
            <label for="upload-mount" class="block text-xs font-bold text-on-surface-variant uppercase mb-1.5">选择挂载点</label>
            <select id="upload-mount" v-model="mountKey" :disabled="busy" class="w-full bg-surface-container-highest border-none rounded-lg px-3 py-2.5 text-sm focus:ring-2 focus:ring-primary/40">
              <option value="">{{ mountsLoading ? '正在加载挂载点…' : '暂无可用挂载点' }}</option>
              <option v-for="mount in activeMounts" :key="mount.mount_key" :value="mount.mount_key">{{ mount.mount_name }} ({{ mount.provider_name }} - {{ Number(mount.is_public) === 1 ? '公共' : '私有' }})</option>
            </select>
          </div>
          <label class="flex items-start gap-2.5 p-3 bg-surface-container-low rounded-lg">
            <input v-model="isPrivate" :disabled="busy" type="checkbox" class="w-4 h-4 mt-0.5 rounded border-outline-variant" />
            <span><span class="block text-sm font-medium">存放在私有目录</span><span class="block text-xs text-on-surface-variant mt-0.5">勾选后图片将存入用户专属目录，否则存入公共目录；两者的图片及存档/视频链接均可公开访问，请勿上传敏感内容</span></span>
          </label>
          <p v-if="policyLoading" role="status" class="text-xs text-on-surface-variant">正在读取压缩策略…</p>
          <template v-else>
            <p v-if="policyNotice" role="status" class="text-xs text-on-surface-variant">{{ policyNotice }}</p>
            <div v-if="policy.enabled && policy.allow_user_override" class="space-y-3">
              <div>
                <label for="upload-display-format" class="block text-xs font-bold text-on-surface-variant mb-1.5">展示格式</label>
                <select id="upload-display-format" v-model="userChoice.displayFormat" :disabled="busy" class="w-full bg-surface-container-highest border-none rounded-lg px-3 py-2.5 text-sm"><option value="avif">AVIF（更省空间）</option><option value="webp">WebP（兼容性更广）</option></select>
              </div>
              <label v-if="policy.archive.mode !== 'off'" for="upload-archive" class="flex items-start gap-2.5 text-sm">
                <input id="upload-archive" v-model="userChoice.archive" type="checkbox" :disabled="busy || policy.archive.mode === 'always'" class="w-4 h-4 mt-0.5 rounded border-outline-variant" />
                <span><span class="block font-medium">保存 JXL 高质量存档</span><span class="block text-xs text-on-surface-variant mt-0.5">{{ policy.archive.mode === 'always' ? '管理员要求始终存档' : '可选，额外占用存储空间' }}；转换不可用时保存原图。</span></span>
              </label>
            </div>
            <p v-else-if="policy.enabled" class="text-xs text-on-surface-variant">管理员已固定为 {{ uploadOptions.displayFormat.toUpperCase() }}{{ uploadOptions.archive ? '，保存高质量存档' : '，不保存存档' }}。</p>
            <p v-else class="text-xs text-on-surface-variant">浏览器压缩已关闭，原文件将按服务端 API 策略处理。</p>
            <p class="text-xs text-on-surface-variant">动态照片自动检测：{{ policy.live.mode === 'keep' ? '保留静态照片与动态视频' : '仅保留静态照片，移除视频' }}。</p>
          </template>
        </div>

        <div class="bg-surface-container-lowest border border-outline-variant/40 rounded-lg p-4 sm:p-5 space-y-3">
          <h3 class="text-base font-bold">自动提取链接</h3>
          <div v-for="entry in linkEntries" :key="entry.label">
            <label class="block text-xs font-bold text-on-surface-variant uppercase mb-1.5">{{ entry.label }}</label>
            <div class="flex gap-2">
              <input class="min-w-0 flex-1 bg-surface-container-high border-none text-xs font-mono rounded-lg py-2 px-3" readonly :aria-label="entry.label" :value="entry.value || '请先上传图片...'" />
              <button type="button" :disabled="!entry.value" class="shrink-0 bg-surface-container-high hover:bg-surface-container-highest px-2.5 rounded-lg disabled:opacity-50" :title="`复制 ${entry.label}`" :aria-label="`复制 ${entry.label}`" @click="copy(entry.value)"><span class="material-symbols-outlined text-base">content_copy</span></button>
            </div>
          </div>
          <div class="bg-surface-container-low rounded-lg overflow-hidden aspect-video flex items-center justify-center">
            <img v-if="preview" :src="preview" alt="预览图" class="w-full h-full object-contain" />
            <span v-else class="text-outline text-sm">暂无上传图片</span>
          </div>
        </div>
      </div>
    </div>
  </section>
</template>
