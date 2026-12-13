<script setup lang="ts">
import { ref, computed, onMounted } from 'vue'

const emit = defineEmits<{
  (e: 'imported', rideId: number): void
  (e: 'toast', payload: { type: 'ok' | 'err'; msg: string }): void
}>()

const fileInputRef = ref<HTMLInputElement | null>(null)
const uploading = ref(false)
const dragging = ref(false)
const customTitle = ref('')
const customNotes = ref('')

// 個人自動上傳 Token（給 iPhone 捷徑用）
const token = ref('')
const tokenLoading = ref(false)
const showToken = ref(false)

const webhookUrl = computed(() => {
  const origin = typeof window !== 'undefined' ? window.location.origin : 'https://lenbotai.com'
  return `${origin}/api/cycling/import-gpx?token=${token.value || '<TOKEN>'}`
})

async function loadToken() {
  tokenLoading.value = true
  try {
    const r = await fetch('/api/cycling/token', { credentials: 'include' })
    if (r.ok) {
      const d = await r.json()
      token.value = d.token || ''
    }
  } finally { tokenLoading.value = false }
}

async function rotateToken() {
  if (!confirm('重新產生 Token 後，原本設在 iPhone 捷徑裡的舊網址會失效，確定要換新嗎？')) return
  tokenLoading.value = true
  try {
    const r = await fetch('/api/cycling/token', { method: 'POST', credentials: 'include' })
    if (!r.ok) throw new Error(`HTTP ${r.status}`)
    const d = await r.json()
    token.value = d.token || ''
    emit('toast', { type: 'ok', msg: '✓ 已產生新的自動上傳 Token' })
  } catch (e: any) {
    emit('toast', { type: 'err', msg: e?.message || '產生失敗' })
  } finally { tokenLoading.value = false }
}

async function copyWebhook() {
  try {
    await navigator.clipboard.writeText(webhookUrl.value)
    emit('toast', { type: 'ok', msg: '✓ 已複製自動上傳網址（含 Token）' })
  } catch {
    emit('toast', { type: 'err', msg: '複製失敗，請手動選取複製' })
  }
}

async function uploadFiles(files: FileList | null) {
  if (!files || !files.length || uploading.value) return
  uploading.value = true
  let lastId = 0
  let okCount = 0
  try {
    for (const file of Array.from(files)) {
      const fd = new FormData()
      fd.append('file', file)
      if (files.length === 1 && customTitle.value.trim()) fd.append('title', customTitle.value.trim())
      if (files.length === 1 && customNotes.value.trim()) fd.append('notes', customNotes.value.trim())

      const r = await fetch('/api/cycling/import-gpx', {
        method: 'POST',
        credentials: 'include',
        body: fd,
      })
      if (!r.ok) {
        const err = await r.json().catch(() => ({}))
        throw new Error(`${file.name}：${err?.statusMessage || `HTTP ${r.status}`}`)
      }
      const d = await r.json()
      lastId = d.id
      okCount++
    }
    customTitle.value = ''
    customNotes.value = ''
    emit('toast', { type: 'ok', msg: `✓ 成功匯入 ${okCount} 筆 GPX 騎乘路線！` })
    if (lastId) emit('imported', lastId)
  } catch (e: any) {
    emit('toast', { type: 'err', msg: e?.message || '匯入 GPX 失敗' })
  } finally {
    uploading.value = false
    if (fileInputRef.value) fileInputRef.value.value = ''
  }
}

function onDrop(e: DragEvent) {
  dragging.value = false
  uploadFiles(e.dataTransfer?.files || null)
}

onMounted(loadToken)
</script>

<template>
  <section class="import-grid">
    <!-- 左：手動上傳 / 拖放 GPX -->
    <div class="card">
      <p class="kicker">MANUAL IMPORT</p>
      <h3>上傳 GPX 檔案（支援多檔批次匯入）</h3>
      <p class="muted">
        適用 Apple Watch（WorkOutDoors / HealthFit）、Garmin Connect、Strava、Bryton 等裝置匯出的標準 <code>.gpx</code> 軌跡檔。系統會自動算好距離、時間、均速、極速與爬升。
      </p>

      <div class="opt-fields">
        <input v-model="customTitle" type="text" placeholder="自訂路線名稱（留空自動抓 GPX 內名稱）" />
        <input v-model="customNotes" type="text" placeholder="備註（選填）" />
      </div>

      <input
        ref="fileInputRef"
        type="file"
        accept=".gpx,application/gpx+xml,application/xml,text/xml"
        multiple
        hidden
        @change="uploadFiles(($event.target as HTMLInputElement).files)"
      />
      <button
        type="button"
        :class="['dropzone', { dragging }]"
        :disabled="uploading"
        @click="fileInputRef?.click()"
        @dragover.prevent="dragging = true"
        @dragleave="dragging = false"
        @drop.prevent="onDrop"
      >
        <span class="dz-ico">⬆</span>
        <span class="dz-main">{{ uploading ? '解析與匯入中…' : '點擊選擇或拖放 .gpx 檔案' }}</span>
        <span class="dz-sub">單檔上限 15MB · 自動過濾雜訊點並繪製地圖與海拔圖</span>
      </button>
    </div>

    <!-- 右：iPhone 捷徑自動匯入 -->
    <div class="card">
      <p class="kicker">AUTO IMPORT · iOS SHORTCUT</p>
      <h3>iPhone 一鍵分享自動匯入（免開瀏覽器）</h3>
      <p class="muted">
        設定一次 iPhone「捷徑」後，以後在 Garmin / 手錶 App 匯出 GPX 時，直接點「分享 → 上傳到 LenBot 騎車」，1 秒自動進地圖！
      </p>

      <div class="token-box">
        <div class="tb-head">
          <span class="tb-lbl">個人專屬上傳網址（請勿外流）</span>
          <div class="tb-btns">
            <button type="button" class="btn-ghost tiny" @click="showToken = !showToken">{{ showToken ? '隱藏' : '顯示' }}</button>
            <button type="button" class="btn-ghost tiny" @click="copyWebhook">複製網址</button>
            <button type="button" class="btn-ghost tiny" :disabled="tokenLoading" @click="rotateToken">重產</button>
          </div>
        </div>
        <code class="tb-url">{{ showToken ? webhookUrl : 'https://lenbotai.com/api/cycling/import-gpx?token=••••••••••••••••' }}</code>
      </div>

      <ol class="steps">
        <li>打開 iPhone 內建「<strong>捷徑</strong>」App → 點右上角 <code>+</code> 新增捷徑，命名「上傳到 LenBot 騎車」。</li>
        <li>點底部 <code>ⓘ</code> → 開啟「<strong>在分享表單中顯示</strong>」，接收類型選「檔案」。</li>
        <li>新增動作「<strong>取得 URL 內容</strong>」：
          <ul>
            <li>URL：貼上上方複製的專屬上傳網址</li>
            <li>方法：<strong>POST</strong></li>
            <li>要求內文：選「<strong>檔案</strong>」→ 選「<strong>捷徑輸入</strong>」</li>
          </ul>
        </li>
        <li>完成！以後任何 <code>.gpx</code> 檔按分享選這個捷徑即自動匯入。</li>
      </ol>
    </div>
  </section>
</template>

<style scoped>
.import-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 14px;
  align-items: start;
}
@media (max-width: 900px) { .import-grid { grid-template-columns: 1fr; } }

.card {
  background: #121212;
  border: 1px solid rgba(255,255,255,.14);
  border-radius: var(--r-md);
  padding: 20px 22px;
  display: flex; flex-direction: column; gap: 14px;
}
.kicker { font-size: 10.5px; letter-spacing: .22em; color: rgba(255,255,255,.58); margin: 0; font-weight: 600; }
.card h3 { margin: -6px 0 0; font-size: 17px; font-weight: 600; color: var(--tx-1); }
.muted { margin: 0; font-size: 13px; color: rgba(255,255,255,.76); line-height: 1.65; }
.muted code, .steps code {
  background: #080808; border: 1px solid rgba(255,255,255,.14);
  padding: 1px 6px; border-radius: 4px; font-size: 12px; color: var(--tx-1);
}

.opt-fields { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
@media (max-width: 560px) { .opt-fields { grid-template-columns: 1fr; } }
.opt-fields input {
  width: 100%; padding: 9px 12px; background: #090909; border: 1px solid rgba(255,255,255,.16);
  border-radius: var(--r-sm); color: var(--tx-1); font-size: 13px; outline: none;
}
.opt-fields input:focus { border-color: var(--tx-1); }

.dropzone {
  width: 100%;
  border: 2px dashed rgba(255,255,255,.26);
  border-radius: var(--r-md);
  background: rgba(255,255,255,.025);
  padding: 36px 20px;
  display: flex; flex-direction: column; align-items: center; gap: 6px;
  transition: border-color .15s, background .15s;
}
.dropzone:hover, .dropzone.dragging {
  border-color: var(--success);
  background: rgba(0, 209, 138, .08);
}
.dz-ico { font-size: 28px; color: var(--tx-1); }
.dz-main { font-size: 14.5px; font-weight: 600; color: var(--tx-1); }
.dz-sub { font-size: 12px; color: rgba(255,255,255,.62); }

.token-box {
  background: #090909;
  border: 1px solid rgba(255,255,255,.14);
  border-radius: var(--r-sm);
  padding: 12px 14px;
  display: flex; flex-direction: column; gap: 8px;
}
.tb-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; }
.tb-lbl { font-size: 11.5px; color: rgba(255,255,255,.68); }
.tb-btns { display: flex; gap: 6px; }
.tb-url {
  display: block;
  font-family: 'JetBrains Mono', ui-monospace, monospace;
  font-size: 11.5px;
  color: #34d399;
  word-break: break-all;
  line-height: 1.5;
}

.steps {
  margin: 0;
  padding-left: 18px;
  font-size: 13px;
  color: rgba(255,255,255,.82);
  line-height: 1.75;
  display: flex; flex-direction: column; gap: 6px;
}
.steps ul { margin: 4px 0 2px; padding-left: 18px; color: rgba(255,255,255,.72); }
</style>
