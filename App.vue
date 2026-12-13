<script setup lang="ts">
import { ref, onMounted, watch } from 'vue'
import LiveRideTab from './components/LiveRideTab.vue'
import HistoryTab from './components/HistoryTab.vue'
import ImportGpxTab from './components/ImportGpxTab.vue'
import StatsTab from './components/StatsTab.vue'

const tab = ref<'live' | 'history' | 'import' | 'stats'>('live')
const isRecording = ref(false)
const meId = ref<number | null>(null)
const meRole = ref<string | null>(null)
const focusRideId = ref<number | null>(null)

const toastMsg = ref('')
const toastType = ref<'ok' | 'err'>('ok')
let toastTimer: ReturnType<typeof setTimeout> | null = null

function onToast(p: { type: 'ok' | 'err'; msg: string }) {
  toastType.value = p.type
  toastMsg.value = p.msg
  if (toastTimer) clearTimeout(toastTimer)
  if (p.type === 'ok') {
    toastTimer = setTimeout(() => { toastMsg.value = '' }, 3600)
  }
}

watch(tab, (t) => {
  if (t !== 'history') focusRideId.value = null
})

function onRideSavedOrImported(id: number) {
  focusRideId.value = id
  tab.value = 'history'
}

onMounted(async () => {
  try {
    const r = await fetch('/api/auth/me', { credentials: 'include' })
    const d = await r.json()
    if (d?.user) {
      meId.value = d.user.id
      meRole.value = d.user.role
    }
  } catch { /* ignore */ }
})
</script>

<template>
  <div class="cyc">
    <nav class="tabs">
      <button :class="['tab', { active: tab === 'live' }]" @click="tab = 'live'">
        <span>🚴</span> 即時騎乘
        <span v-if="isRecording" class="rec-dot" title="騎乘紀錄進行中" />
      </button>
      <button :class="['tab', { active: tab === 'history' }]" @click="tab = 'history'">
        <span>🗺</span> 騎乘紀錄
      </button>
      <button :class="['tab', { active: tab === 'import' }]" @click="tab = 'import'">
        <span>⬆</span> 匯入 GPX
      </button>
      <button :class="['tab', { active: tab === 'stats' }]" @click="tab = 'stats'">
        <span>📈</span> 成長曲線
      </button>
    </nav>

    <div
      v-if="toastMsg"
      :class="['toast', toastType]"
      @click="toastMsg = ''"
      title="點擊關閉"
    >
      <span>{{ toastMsg }}</span>
      <span class="tx">×</span>
    </div>

    <!-- LiveRideTab 用 v-show 保持掛載，切去看紀錄或 GPX 時不會中斷進行中的 GPS 錄製！ -->
    <LiveRideTab
      v-show="tab === 'live'"
      :visible="tab === 'live'"
      @saved="onRideSavedOrImported"
      @recording-change="isRecording = $event"
      @toast="onToast"
    />
    <HistoryTab
      v-if="tab === 'history'"
      :me-id="meId"
      :me-role="meRole"
      :initial-select-id="focusRideId"
      @toast="onToast"
    />
    <ImportGpxTab
      v-if="tab === 'import'"
      @imported="onRideSavedOrImported"
      @toast="onToast"
    />
    <StatsTab
      v-if="tab === 'stats'"
      @open-ride="onRideSavedOrImported"
      @toast="onToast"
    />
  </div>
</template>

<style scoped>
.cyc {
  display: flex;
  flex-direction: column;
  gap: 12px;
  max-width: 1600px;
  margin: 0 auto;
  width: 100%;
  touch-action: manipulation;
}
.tabs { display: flex; gap: 6px; flex-wrap: nowrap; overflow-x: auto; scrollbar-width: none; }
.tabs::-webkit-scrollbar { display: none; }
.tab {
  display: inline-flex; align-items: center; gap: 6px;
  padding: 7px 12px;
  background: #121212;
  color: rgba(255,255,255,.76);
  border: 1px solid rgba(255,255,255,.14);
  border-radius: var(--r-sm);
  font-size: 12px;
  font-weight: 500;
  white-space: nowrap;
  flex-shrink: 0;
  transition: background .14s, color .14s, border-color .14s;
}
@media (max-width: 767px) {
  .cyc { gap: 7px; }
  .tabs { gap: 4px; }
  .tab { padding: 5px 8px; font-size: 11px; gap: 4px; }
}
.tab:hover { background: rgba(255,255,255,.07); color: var(--tx-1); }
.tab.active { background: var(--tx-1); color: #000; border-color: var(--tx-1); font-weight: 600; }
.rec-dot {
  width: 8px; height: 8px; border-radius: 50%;
  background: var(--success);
  box-shadow: 0 0 0 0 rgba(0, 209, 138, .6);
  animation: rec-pulse 1.8s infinite;
}
.tab.active .rec-dot { background: #00a86b; }
@keyframes rec-pulse {
  0% { box-shadow: 0 0 0 0 rgba(0, 209, 138, .6); }
  70% { box-shadow: 0 0 0 6px rgba(0, 209, 138, 0); }
  100% { box-shadow: 0 0 0 0 rgba(0, 209, 138, 0); }
}

.toast {
  display: flex; align-items: center; justify-content: space-between; gap: 10px;
  padding: 10px 14px; border-radius: var(--r-sm); font-size: 13px; cursor: pointer;
}
.toast.ok { background: rgba(0,209,138,.12); border: 1px solid rgba(0,209,138,.4); color: #34d399; }
.toast.err { background: rgba(255,77,79,.12); border: 1px solid rgba(255,77,79,.4); color: #ff8a8b; }
.tx { font-size: 16px; opacity: .7; }
</style>
