<script setup lang="ts">
import { ref, computed, watch, onMounted, onUnmounted, nextTick } from 'vue'
import 'leaflet/dist/leaflet.css'
import type { MapTheme, RideDetail, RideSummary } from '../types'
import { fmtDistanceKm, fmtDuration, fmtDateTime, buildGpxXml, MAP_THEMES } from '../utils'

const props = defineProps<{
  meId: number | null
  meRole: string | null
  initialSelectId?: number | null
}>()

const emit = defineEmits<{
  (e: 'toast', payload: { type: 'ok' | 'err'; msg: string }): void
}>()

const rides = ref<RideSummary[]>([])
const loading = ref(false)
const mineOnly = ref(false)
const expandedId = ref<number | null>(null)
const selectedRide = ref<RideDetail | null>(null)
const detailLoading = ref(false)
const mapTheme = ref<MapTheme>('dark')
const chartMode = ref<'ele' | 'cad' | 'hr' | 'pwr'>('ele')

// 編輯標題/備註
const editing = ref(false)
const editTitle = ref('')
const editNotes = ref('')

// Leaflet（使用函式 ref 避免在 v-for 裡變成陣列）
const detailMapEl = ref<HTMLElement | null>(null)
const rideCardEls = new Map<number, HTMLElement>()
let LMod: typeof import('leaflet') | null = null
let map: import('leaflet').Map | null = null
let tileLayer: import('leaflet').TileLayer | null = null
let routeLayerGroup: import('leaflet').LayerGroup | null = null

function setDetailMapEl(el: unknown) {
  detailMapEl.value = (el as HTMLElement) || null
}

function setRideCardEl(id: number, el: unknown) {
  if (el instanceof HTMLElement) rideCardEls.set(id, el)
  else rideCardEls.delete(id)
}

function destroyMap() {
  if (map) {
    map.remove()
    map = null
  }
  tileLayer = null
  routeLayerGroup = null
}

const totalDistanceM = computed(() => rides.value.reduce((s, r) => s + (Number(r.distance_m) || 0), 0))
const totalDurationSec = computed(() => rides.value.reduce((s, r) => s + (Number(r.duration_sec) || 0), 0))
const totalElevationM = computed(() => rides.value.reduce((s, r) => s + (Number(r.elevation_gain_m) || 0), 0))

function canEdit(r: RideSummary): boolean {
  return !!props.meId && (r.user_id === props.meId || props.meRole === 'admin')
}

async function loadRides() {
  loading.value = true
  try {
    const url = mineOnly.value ? '/api/cycling/rides?mine=1' : '/api/cycling/rides'
    const r = await fetch(url, { credentials: 'include' })
    if (!r.ok) throw new Error(`HTTP ${r.status}`)
    const d = await r.json()
    rides.value = d.rides || []
    if (props.initialSelectId && rides.value.some(x => x.id === props.initialSelectId)) {
      await openRide(props.initialSelectId, false)
    } else if (!expandedId.value && rides.value.length > 0) {
      await openRide(rides.value[0]!.id, false)
    }
  } catch (e: any) {
    emit('toast', { type: 'err', msg: e?.message || '載入騎乘紀錄失敗' })
  } finally {
    loading.value = false
  }
}

watch(mineOnly, () => {
  expandedId.value = null
  selectedRide.value = null
  destroyMap()
  loadRides()
})

function toggleRide(id: number) {
  if (expandedId.value === id) {
    expandedId.value = null
    selectedRide.value = null
    editing.value = false
    destroyMap()
    return
  }
  openRide(id, true)
}

async function openRide(id: number, scroll = false) {
  destroyMap()
  editing.value = false
  expandedId.value = id
  selectedRide.value = null
  detailLoading.value = true
  try {
    const r = await fetch(`/api/cycling/rides/${id}`, { credentials: 'include' })
    if (!r.ok) throw new Error(`HTTP ${r.status}`)
    const d = await r.json()
    if (expandedId.value !== id) return
    selectedRide.value = d.ride
    detailLoading.value = false
    await nextTick()
    await renderDetailMap()
    if (scroll) {
      requestAnimationFrame(() => {
        rideCardEls.get(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' })
      })
    }
  } catch (e: any) {
    if (expandedId.value === id) detailLoading.value = false
    emit('toast', { type: 'err', msg: e?.message || '讀取路線失敗' })
  }
}

async function renderDetailMap() {
  const ride = selectedRide.value
  if (!ride || !detailMapEl.value) return
  if (!LMod) LMod = await import('leaflet')
  const L = LMod

  // 若 DOM 節點曾被重建（例如切換篩選或重載），先清掉舊的 Leaflet 實例
  if (map && map.getContainer() !== detailMapEl.value) {
    map.remove()
    map = null
    tileLayer = null
    routeLayerGroup = null
  }

  if (!map) {
    map = L.map(detailMapEl.value, { zoomControl: false })
    L.control.zoom({ position: 'bottomright' }).addTo(map)
    applyTileLayer(mapTheme.value)
    routeLayerGroup = L.layerGroup().addTo(map)
  } else {
    map.invalidateSize()
  }

  routeLayerGroup?.clearLayers()
  const latlngs = ride.points.map(p => [p[0], p[1]] as [number, number])
  if (!latlngs.length) return

  const line = L.polyline(latlngs, {
    color: '#00d18a',
    weight: 4,
    opacity: 0.94,
    lineJoin: 'round',
  }).addTo(routeLayerGroup!)

  // 起點（藍）與終點（橘紅）
  L.circleMarker(latlngs[0]!, {
    radius: 7, color: '#fff', weight: 2, fillColor: '#38bdf8', fillOpacity: 1,
  }).bindTooltip('起點').addTo(routeLayerGroup!)

  L.circleMarker(latlngs[latlngs.length - 1]!, {
    radius: 7, color: '#fff', weight: 2, fillColor: '#f97316', fillOpacity: 1,
  }).bindTooltip('終點').addTo(routeLayerGroup!)

  const bounds = line.getBounds()
  map.fitBounds(bounds, { padding: [36, 36] })
  // 確保手機版面計算完成後重新校準地圖尺寸與視野
  requestAnimationFrame(() => {
    if (!map) return
    map.invalidateSize()
    map.fitBounds(bounds, { padding: [36, 36] })
  })
}

function applyTileLayer(theme: MapTheme) {
  if (!map || !LMod) return
  if (tileLayer) tileLayer.remove()
  const cfg = MAP_THEMES[theme]
  tileLayer = LMod.tileLayer(cfg.url, {
    attribution: cfg.attribution,
    maxZoom: cfg.maxZoom,
  }).addTo(map)
  tileLayer.bringToBack()
}
watch(mapTheme, (t) => applyTileLayer(t))

// 海拔剖面 SVG 路徑
const elevationChart = computed(() => {
  const ride = selectedRide.value
  if (!ride) return null
  const eles = ride.points.map(p => p[2]).filter((v): v is number => v !== null)
  if (eles.length < 3) return null
  const min = Math.min(...eles)
  const max = Math.max(...eles)
  const span = Math.max(5, max - min)
  const W = 400
  const H = 88
  const pad = 6
  const coords = eles.map((v, i) => {
    const x = (i / (eles.length - 1)) * W
    const y = H - pad - ((v - min) / span) * (H - pad * 2)
    return `${x.toFixed(1)},${y.toFixed(1)}`
  })
  const area = `0,${H} ${coords.join(' ')} ${W},${H}`
  return {
    line: coords.join(' '),
    area,
    min: Math.round(min),
    max: Math.round(max),
  }
})

// 踏頻剖面 SVG 路徑
const cadenceChart = computed(() => {
  const ride = selectedRide.value
  if (!ride) return null
  const cads = ride.points
    .map(p => p[4])
    .filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0)
  if (cads.length < 3 || !cads.some(v => v > 0)) return null
  const nonZero = cads.filter(v => v > 0)
  const max = Math.max(...cads, 10)
  const avg = Math.round(nonZero.reduce((s, v) => s + v, 0) / nonZero.length)
  const W = 400
  const H = 88
  const pad = 6
  const coords = cads.map((v, i) => {
    const x = (i / (cads.length - 1)) * W
    const y = H - pad - (v / max) * (H - pad * 2)
    return `${x.toFixed(1)},${y.toFixed(1)}`
  })
  const area = `0,${H} ${coords.join(' ')} ${W},${H}`
  return {
    line: coords.join(' '),
    area,
    avg,
    max: Math.round(max),
  }
})

// 心率剖面 SVG 路徑
const hrChart = computed(() => {
  const ride = selectedRide.value
  if (!ride) return null
  const hrs = ride.points
    .map(p => p[5])
    .filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 30 && v <= 240)
  if (hrs.length < 3) return null
  const min = Math.min(...hrs)
  const max = Math.max(...hrs)
  const avg = Math.round(hrs.reduce((s, v) => s + v, 0) / hrs.length)
  const yMin = Math.max(40, min - 8)
  const span = Math.max(15, max + 5 - yMin)
  const W = 400
  const H = 88
  const pad = 6
  const coords = hrs.map((v, i) => {
    const x = (i / (hrs.length - 1)) * W
    const y = H - pad - ((v - yMin) / span) * (H - pad * 2)
    return `${x.toFixed(1)},${y.toFixed(1)}`
  })
  const area = `0,${H} ${coords.join(' ')} ${W},${H}`
  return {
    line: coords.join(' '),
    area,
    avg,
    max: Math.round(max),
  }
})

// 功率（瓦數）剖面 SVG 路徑
const powerChart = computed(() => {
  const ride = selectedRide.value
  if (!ride) return null
  const pwrs = ride.points
    .map(p => p[6])
    .filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 2500)
  if (pwrs.length < 3 || !pwrs.some(v => v > 0)) return null
  const nonZero = pwrs.filter(v => v > 0)
  const max = Math.max(...pwrs, 20)
  const avg = Math.round(nonZero.reduce((s, v) => s + v, 0) / nonZero.length)
  const W = 400
  const H = 88
  const pad = 6
  const coords = pwrs.map((v, i) => {
    const x = (i / (pwrs.length - 1)) * W
    const y = H - pad - (v / max) * (H - pad * 2)
    return `${x.toFixed(1)},${y.toFixed(1)}`
  })
  const area = `0,${H} ${coords.join(' ')} ${W},${H}`
  return {
    line: coords.join(' '),
    area,
    avg,
    max: Math.round(max),
  }
})

const availableChartCount = computed(() =>
  (elevationChart.value ? 1 : 0) +
  (cadenceChart.value ? 1 : 0) +
  (hrChart.value ? 1 : 0) +
  (powerChart.value ? 1 : 0),
)

watch(selectedRide, () => {
  if (elevationChart.value) {
    chartMode.value = 'ele'
  } else if (powerChart.value) {
    chartMode.value = 'pwr'
  } else if (hrChart.value) {
    chartMode.value = 'hr'
  } else if (cadenceChart.value) {
    chartMode.value = 'cad'
  }
})

function startEdit() {
  if (!selectedRide.value) return
  editTitle.value = selectedRide.value.title
  editNotes.value = selectedRide.value.notes || ''
  editing.value = true
}

async function saveEdit() {
  if (!selectedRide.value) return
  try {
    const r = await fetch(`/api/cycling/rides/${selectedRide.value.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ title: editTitle.value.trim(), notes: editNotes.value.trim() || null }),
    })
    if (!r.ok) throw new Error(`HTTP ${r.status}`)
    selectedRide.value.title = editTitle.value.trim()
    selectedRide.value.notes = editNotes.value.trim() || null
    const idx = rides.value.findIndex(x => x.id === selectedRide.value!.id)
    if (idx !== -1) {
      rides.value[idx]!.title = selectedRide.value.title
      rides.value[idx]!.notes = selectedRide.value.notes
    }
    editing.value = false
    emit('toast', { type: 'ok', msg: '✓ 已更新騎乘資訊' })
  } catch (e: any) {
    emit('toast', { type: 'err', msg: e?.message || '更新失敗' })
  }
}

async function deleteRide(id: number, title: string) {
  if (!confirm(`確定刪除「${title}」？刪除後無法復原。`)) return
  try {
    const r = await fetch(`/api/cycling/rides/${id}`, { method: 'DELETE', credentials: 'include' })
    if (!r.ok) throw new Error(`HTTP ${r.status}`)
    rides.value = rides.value.filter(x => x.id !== id)
    if (expandedId.value === id || selectedRide.value?.id === id) {
      expandedId.value = null
      selectedRide.value = null
      destroyMap()
      if (rides.value.length > 0) await openRide(rides.value[0]!.id, false)
    }
    emit('toast', { type: 'ok', msg: `✓ 已刪除「${title}」` })
  } catch (e: any) {
    emit('toast', { type: 'err', msg: e?.message || '刪除失敗' })
  }
}

function downloadGpx() {
  const ride = selectedRide.value
  if (!ride) return
  const xml = buildGpxXml(ride)
  const blob = new Blob([xml], { type: 'application/gpx+xml;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = `${ride.title.replace(/[/\\:*?"<>|]/g, '_')}.gpx`
  a.click()
  URL.revokeObjectURL(url)
}

onMounted(loadRides)
onUnmounted(destroyMap)
</script>

<template>
  <section class="hist-wrap">
    <!-- 總覽統計 -->
    <div class="stat-cards">
      <div class="stat">
        <span class="s-lbl">騎乘次數</span>
        <span class="s-val">{{ rides.length }}</span>
      </div>
      <div class="stat">
        <span class="s-lbl">累計總里程</span>
        <span class="s-val">{{ fmtDistanceKm(totalDistanceM) }}<small>km</small></span>
      </div>
      <div class="stat">
        <span class="s-lbl">累計騎乘時間</span>
        <span class="s-val">{{ fmtDuration(totalDurationSec) }}</span>
      </div>
      <div class="stat">
        <span class="s-lbl">累計總爬升</span>
        <span class="s-val">{{ totalElevationM }}<small>m</small></span>
      </div>
    </div>

    <div class="hist-bar">
      <div class="seg">
        <button :class="['seg-btn', { active: !mineOnly }]" @click="mineOnly = false">全部車友</button>
        <button :class="['seg-btn', { active: mineOnly }]" @click="mineOnly = true">只看自己</button>
      </div>
      <button class="btn-ghost small" @click="loadRides">↻ 重新載入</button>
    </div>

    <div v-if="loading && !rides.length" class="empty">LOADING…</div>
    <div v-else-if="!rides.length" class="empty">
      尚無騎乘紀錄。切到「🚴 即時騎乘」開始錄製，或到「⬆ 匯入 GPX」匯入路線！
    </div>

    <ul v-else class="ride-list">
      <li
        v-for="r in rides"
        :key="r.id"
        :ref="(el) => setRideCardEl(r.id, el)"
        :class="['ride-item', { active: expandedId === r.id }]"
      >
        <div class="ri-head" role="button" tabindex="0" @click="toggleRide(r.id)" @keydown.enter.prevent="toggleRide(r.id)">
          <div class="ri-top">
            <span class="ri-title">{{ r.title }}</span>
            <div class="ri-right">
              <span :class="['src-badge', r.source]">{{ r.source.toUpperCase() }}</span>
              <span :class="['ri-chev', { open: expandedId === r.id }]" aria-hidden="true">▾</span>
            </div>
          </div>
          <p class="ri-meta">{{ r.rider_name }} · {{ fmtDateTime(r.started_at) }}</p>
          <div class="ri-stats">
            <span><strong>{{ fmtDistanceKm(r.distance_m) }}</strong> km</span>
            <span><strong>{{ fmtDuration(r.duration_sec) }}</strong></span>
            <span>均速 <strong>{{ Number(r.avg_speed_kmh).toFixed(1) }}</strong></span>
            <span v-if="r.elevation_gain_m > 0">↗ {{ r.elevation_gain_m }}m</span>
            <span v-if="r.avg_cadence" class="cad-stat">⚡ <strong>{{ r.avg_cadence }}</strong> rpm</span>
            <span v-if="r.avg_hr" class="hr-stat">❤ <strong>{{ r.avg_hr }}</strong> bpm</span>
            <span v-if="r.avg_power" class="pwr-stat">🔥 <strong>{{ r.avg_power }}</strong> W</span>
          </div>
        </div>

        <!-- 點擊後直接於下方展開地圖與詳細數據 -->
        <div v-if="expandedId === r.id" class="ri-expand">
          <div v-if="detailLoading" class="ri-loading">載入路線地圖中…</div>
          <template v-else-if="selectedRide && selectedRide.id === r.id">
            <div class="detail-bar">
              <div class="theme-group">
                <button
                  v-for="(cfg, key) in MAP_THEMES"
                  :key="key"
                  type="button"
                  :class="['theme-btn', { active: mapTheme === key }]"
                  @click="mapTheme = key as MapTheme"
                >{{ cfg.label }}</button>
              </div>
              <div class="dh-actions">
                <button type="button" class="btn-ghost small" @click="downloadGpx">↓ GPX</button>
                <button v-if="canEdit(selectedRide)" type="button" class="btn-ghost small" @click="startEdit">編輯</button>
                <button v-if="canEdit(selectedRide)" type="button" class="btn-ghost small danger" @click="deleteRide(selectedRide.id, selectedRide.title)">刪除</button>
              </div>
            </div>

            <div :ref="setDetailMapEl" :class="['detail-map', { 'map-dark': mapTheme === 'dark' }]" />

            <div class="detail-metrics">
              <div><span class="dm-lbl">距離</span><strong>{{ fmtDistanceKm(selectedRide.distance_m) }} km</strong></div>
              <div><span class="dm-lbl">時間</span><strong>{{ fmtDuration(selectedRide.duration_sec) }}</strong></div>
              <div><span class="dm-lbl">平均時速</span><strong>{{ Number(selectedRide.avg_speed_kmh).toFixed(1) }} km/h</strong></div>
              <div><span class="dm-lbl">最高時速</span><strong>{{ Number(selectedRide.max_speed_kmh).toFixed(1) }} km/h</strong></div>
              <div><span class="dm-lbl">累計爬升</span><strong>{{ selectedRide.elevation_gain_m }} m</strong></div>
              <div v-if="selectedRide.avg_hr != null" class="dm-hr">
                <span class="dm-lbl">平均 / 最高心率</span>
                <strong>{{ selectedRide.avg_hr }} / {{ selectedRide.max_hr ?? selectedRide.avg_hr }} bpm</strong>
              </div>
              <div v-if="selectedRide.avg_cadence != null" class="dm-cad">
                <span class="dm-lbl">平均 / 最高踏頻</span>
                <strong>{{ selectedRide.avg_cadence }} / {{ selectedRide.max_cadence ?? selectedRide.avg_cadence }} rpm</strong>
              </div>
              <div v-if="selectedRide.avg_power != null" class="dm-pwr">
                <span class="dm-lbl">平均 / 最高功率</span>
                <strong>{{ selectedRide.avg_power }} / {{ selectedRide.max_power ?? selectedRide.avg_power }} W</strong>
              </div>
              <div v-if="selectedRide.avg_hr == null && selectedRide.avg_cadence == null && selectedRide.avg_power == null">
                <span class="dm-lbl">軌跡點數</span><strong>{{ selectedRide.point_count }}</strong>
              </div>
            </div>

            <!-- 海拔 / 功率 / 心率 / 踏頻曲線圖 -->
            <div v-if="elevationChart || cadenceChart || hrChart || powerChart" class="ele-box">
              <div class="ele-head">
                <div class="chart-head-left">
                  <span class="kicker">
                    {{
                      chartMode === 'pwr' && powerChart
                        ? 'POWER PROFILE'
                        : chartMode === 'hr' && hrChart
                          ? 'HEART RATE PROFILE'
                          : chartMode === 'cad' && cadenceChart
                            ? 'CADENCE PROFILE'
                            : 'ELEVATION PROFILE'
                    }}
                  </span>
                  <div v-if="availableChartCount >= 2" class="chart-tabs">
                    <button v-if="elevationChart" type="button" :class="['ct-btn', { active: chartMode === 'ele' }]" @click="chartMode = 'ele'">海拔</button>
                    <button v-if="powerChart" type="button" :class="['ct-btn pwr', { active: chartMode === 'pwr' }]" @click="chartMode = 'pwr'">瓦數</button>
                    <button v-if="hrChart" type="button" :class="['ct-btn hr', { active: chartMode === 'hr' }]" @click="chartMode = 'hr'">心率</button>
                    <button v-if="cadenceChart" type="button" :class="['ct-btn cad', { active: chartMode === 'cad' }]" @click="chartMode = 'cad'">踏頻</button>
                  </div>
                </div>
                <span v-if="chartMode === 'pwr' && powerChart" class="ele-range pwr-range">
                  均 {{ powerChart.avg }} · 最高 {{ powerChart.max }} W
                </span>
                <span v-else-if="chartMode === 'hr' && hrChart" class="ele-range hr-range">
                  均 {{ hrChart.avg }} · 最高 {{ hrChart.max }} bpm
                </span>
                <span v-else-if="chartMode === 'cad' && cadenceChart" class="ele-range cad-range">
                  均 {{ cadenceChart.avg }} · 最高 {{ cadenceChart.max }} rpm
                </span>
                <span v-else-if="elevationChart" class="ele-range">
                  {{ elevationChart.min }}m – {{ elevationChart.max }}m
                </span>
              </div>
              <svg v-if="chartMode === 'pwr' && powerChart" viewBox="0 0 400 88" preserveAspectRatio="none" class="ele-svg">
                <polygon :points="powerChart.area" fill="rgba(245, 158, 11, 0.16)" />
                <polyline :points="powerChart.line" fill="none" stroke="#f59e0b" stroke-width="2" />
              </svg>
              <svg v-else-if="chartMode === 'hr' && hrChart" viewBox="0 0 400 88" preserveAspectRatio="none" class="ele-svg">
                <polygon :points="hrChart.area" fill="rgba(251, 113, 133, 0.16)" />
                <polyline :points="hrChart.line" fill="none" stroke="#fb7185" stroke-width="2" />
              </svg>
              <svg v-else-if="chartMode === 'cad' && cadenceChart" viewBox="0 0 400 88" preserveAspectRatio="none" class="ele-svg">
                <polygon :points="cadenceChart.area" fill="rgba(56, 189, 248, 0.16)" />
                <polyline :points="cadenceChart.line" fill="none" stroke="#38bdf8" stroke-width="2" />
              </svg>
              <svg v-else-if="elevationChart" viewBox="0 0 400 88" preserveAspectRatio="none" class="ele-svg">
                <polygon :points="elevationChart.area" fill="rgba(0, 209, 138, 0.16)" />
                <polyline :points="elevationChart.line" fill="none" stroke="#00d18a" stroke-width="2" />
              </svg>
            </div>

            <!-- 備註或編輯表單 -->
            <form v-if="editing" class="edit-form" @submit.prevent="saveEdit">
              <input v-model="editTitle" type="text" maxlength="120" required placeholder="路線名稱" />
              <textarea v-model="editNotes" rows="3" placeholder="騎乘備註…" />
              <div class="ef-actions">
                <button type="button" class="btn-ghost small" @click="editing = false">取消</button>
                <button type="submit" class="btn-primary small">儲存變更</button>
              </div>
            </form>
            <p v-else-if="selectedRide.notes" class="detail-notes">{{ selectedRide.notes }}</p>
          </template>
        </div>
      </li>
    </ul>
  </section>
</template>

<style scoped>
.hist-wrap { display: flex; flex-direction: column; gap: 14px; }

.stat-cards { display: grid; grid-template-columns: repeat(4, 1fr); gap: 10px; }
.stat {
  background: #121212;
  border: 1px solid rgba(255,255,255,.14);
  border-radius: var(--r-md);
  padding: 14px 16px;
  display: flex; flex-direction: column; gap: 4px;
}
.s-lbl { font-size: 11px; color: rgba(255,255,255,.64); letter-spacing: .1em; }
.s-val { font-family: 'JetBrains Mono', ui-monospace, monospace; font-size: 22px; font-weight: 600; color: var(--tx-1); }
.s-val small { font-size: 11px; color: rgba(255,255,255,.55); margin-left: 4px; font-weight: 400; }

.hist-bar { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
.seg { display: inline-flex; background: #121212; border: 1px solid rgba(255,255,255,.14); border-radius: var(--r-sm); padding: 2px; }
.seg-btn { padding: 6px 12px; font-size: 12.5px; color: rgba(255,255,255,.72); border-radius: 4px; }
.seg-btn.active { background: var(--tx-1); color: #000; font-weight: 600; }

.empty {
  text-align: center; padding: 48px 20px;
  background: #121212; border: 1px dashed rgba(255,255,255,.18); border-radius: var(--r-md);
  color: rgba(255,255,255,.62); font-size: 13.5px;
}

.ride-list {
  list-style: none; padding: 0; margin: 0;
  display: flex; flex-direction: column; gap: 10px;
}
.ride-item {
  background: #121212;
  border: 1px solid rgba(255,255,255,.12);
  border-radius: var(--r-md);
  overflow: hidden;
  scroll-margin-top: 10px;
  transition: border-color .14s;
}
.ride-item:hover { border-color: rgba(255,255,255,.26); }
.ride-item.active { border-color: var(--success); }

.ri-head {
  padding: 13px 15px;
  cursor: pointer;
  transition: background .14s;
}
.ri-head:hover { background: rgba(255,255,255,.03); }
.ride-item.active .ri-head { background: rgba(0,209,138,.07); }

.ri-top { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
.ri-title { font-size: 15px; font-weight: 600; color: var(--tx-1); }
.ri-right { display: inline-flex; align-items: center; gap: 8px; flex-shrink: 0; }
.ri-chev {
  font-size: 14px;
  color: rgba(255,255,255,.5);
  transition: transform .18s ease, color .18s ease;
  line-height: 1;
}
.ri-chev.open { transform: rotate(180deg); color: var(--success); }
.src-badge {
  font-size: 10px; padding: 2px 7px; border-radius: 999px;
  font-family: 'JetBrains Mono', ui-monospace, monospace; font-weight: 600;
}
.src-badge.gps { background: rgba(0,209,138,.16); color: #34d399; border: 1px solid rgba(0,209,138,.4); }
.src-badge.gpx { background: rgba(96,165,250,.16); color: #93c5fd; border: 1px solid rgba(96,165,250,.4); }
.ri-meta { font-size: 11.5px; color: rgba(255,255,255,.58); margin: 4px 0 8px; }
.ri-stats { display: flex; flex-wrap: wrap; gap: 10px; font-size: 12px; color: rgba(255,255,255,.78); }
.ri-stats strong { font-family: 'JetBrains Mono', ui-monospace, monospace; color: var(--tx-1); }
.ri-stats .cad-stat, .ri-stats .cad-stat strong { color: #38bdf8; }
.ri-stats .hr-stat, .ri-stats .hr-stat strong { color: #fb7185; }
.ri-stats .pwr-stat, .ri-stats .pwr-stat strong { color: #f59e0b; }

.ri-expand {
  border-top: 1px solid rgba(255,255,255,.10);
  background: #101010;
}
.ri-loading {
  text-align: center;
  padding: 28px 16px;
  font-size: 13px;
  color: rgba(255,255,255,.6);
}
.detail-bar {
  position: relative;
  z-index: 10;
  background: #121212;
  display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 8px;
  padding: 10px 14px;
  border-bottom: 1px solid rgba(255,255,255,.10);
}
.kicker { font-size: 10.5px; letter-spacing: .16em; color: rgba(255,255,255,.58); margin: 0; }
.dh-actions { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.theme-group { display: inline-flex; background: #080808; border: 1px solid rgba(255,255,255,.14); border-radius: var(--r-sm); padding: 2px; }
.theme-btn { padding: 4px 8px; font-size: 11px; color: rgba(255,255,255,.68); border-radius: 4px; }
.theme-btn.active { background: var(--tx-1); color: #000; font-weight: 600; }

.detail-map {
  position: relative;
  width: 100%;
  height: 380px;
  background: #0a0a0a;
  z-index: 1;
  overflow: hidden;
  isolation: isolate;
  contain: layout paint;
}
.detail-map.map-dark :deep(.leaflet-tile-pane) {
  filter: invert(100%) hue-rotate(180deg) brightness(92%) contrast(92%) saturate(85%);
}
.detail-map :deep(.leaflet-control-attribution) {
  background: rgba(0, 0, 0, .65);
  color: rgba(255, 255, 255, .62);
  font-size: 10px;
}
.detail-map :deep(.leaflet-control-attribution a) {
  color: rgba(255, 255, 255, .75);
}

.detail-metrics {
  display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px;
  padding: 14px 18px;
  border-top: 1px solid rgba(255,255,255,.10);
}
@media (max-width: 540px) { .detail-metrics { grid-template-columns: repeat(2, 1fr); } }
.detail-metrics > div {
  background: #090909; border: 1px solid rgba(255,255,255,.08); border-radius: var(--r-sm);
  padding: 9px 11px; display: flex; flex-direction: column; gap: 3px;
}
.dm-lbl { font-size: 11px; color: rgba(255,255,255,.58); }
.detail-metrics strong { font-family: 'JetBrains Mono', ui-monospace, monospace; font-size: 15px; color: var(--tx-1); }
.detail-metrics .dm-cad { border-color: rgba(56, 189, 248, .32); background: rgba(56, 189, 248, .05); }
.detail-metrics .dm-cad .dm-lbl { color: #7dd3fc; }
.detail-metrics .dm-cad strong { color: #38bdf8; }
.detail-metrics .dm-hr { border-color: rgba(251, 113, 133, .35); background: rgba(251, 113, 133, .06); }
.detail-metrics .dm-hr .dm-lbl { color: #fda4af; }
.detail-metrics .dm-hr strong { color: #fb7185; }
.detail-metrics .dm-pwr { border-color: rgba(245, 158, 11, .35); background: rgba(245, 158, 11, .06); }
.detail-metrics .dm-pwr .dm-lbl { color: #fcd34d; }
.detail-metrics .dm-pwr strong { color: #f59e0b; }

.ele-box { padding: 0 18px 16px; }
.ele-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; margin-bottom: 6px; }
.chart-head-left { display: inline-flex; align-items: center; gap: 8px; }
.chart-tabs { display: inline-flex; background: #080808; border: 1px solid rgba(255,255,255,.14); border-radius: var(--r-sm); padding: 2px; }
.ct-btn { padding: 2px 8px; font-size: 11px; color: rgba(255,255,255,.68); border-radius: 3px; }
.ct-btn.active { background: var(--success); color: #000; font-weight: 600; }
.ct-btn.cad.active { background: #38bdf8; color: #000; }
.ct-btn.hr.active { background: #fb7185; color: #000; }
.ct-btn.pwr.active { background: #f59e0b; color: #000; }
.ele-range { font-size: 11.5px; color: rgba(255,255,255,.65); font-family: 'JetBrains Mono', ui-monospace, monospace; }
.ele-range.cad-range { color: #7dd3fc; }
.ele-range.hr-range { color: #fda4af; }
.ele-range.pwr-range { color: #fcd34d; }
.ele-svg { width: 100%; height: 88px; background: #090909; border: 1px solid rgba(255,255,255,.10); border-radius: var(--r-sm); display: block; }

.detail-notes {
  margin: 0 18px 18px;
  padding: 12px 14px;
  background: #090909; border: 1px solid rgba(255,255,255,.10); border-radius: var(--r-sm);
  color: rgba(255,255,255,.85); font-size: 13.5px; line-height: 1.65; white-space: pre-wrap;
}

.edit-form { padding: 0 18px 18px; display: flex; flex-direction: column; gap: 10px; }
.edit-form input, .edit-form textarea {
  width: 100%; padding: 9px 12px; background: #090909; border: 1px solid rgba(255,255,255,.18);
  border-radius: var(--r-sm); color: var(--tx-1); font-size: 13.5px; outline: none;
}
.ef-actions { display: flex; justify-content: flex-end; gap: 8px; }
.danger { color: #ff8a8b; }

@media (max-width: 767px) {
  .hist-wrap { gap: 10px; }
  .stat-cards { grid-template-columns: 1fr 1fr; gap: 7px; }
  .stat { padding: 10px 12px; gap: 2px; }
  .s-val { font-size: 18px; }
  .detail-bar { padding: 8px 10px; gap: 6px; }
  .detail-map { height: 270px; }
  .detail-metrics { padding: 10px 12px; gap: 6px; }
  .ele-box { padding: 0 12px 12px; }
  .detail-notes { margin: 0 12px 12px; }
  .edit-form { padding: 0 12px 12px; }
}
</style>
