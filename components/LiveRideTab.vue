<script setup lang="ts">
import { ref, computed, onMounted, onUnmounted, watch, nextTick } from 'vue'
import 'leaflet/dist/leaflet.css'
import type { DraftRide, MapTheme, RoutePoint } from '../types'
import { haversineMeters, fmtDuration, fmtDistanceKm, defaultRideTitle, MAP_THEMES } from '../utils'
import { BleCadenceClient, isWebBluetoothSupported } from '../bleCadence'

const props = defineProps<{ visible?: boolean }>()

const emit = defineEmits<{
  (e: 'saved', rideId: number): void
  (e: 'recording-change', active: boolean): void
  (e: 'toast', payload: { type: 'ok' | 'err'; msg: string }): void
}>()

const DRAFT_KEY = 'lenbot_cycling_draft_v1'

// 狀態
const status = ref<'idle' | 'recording' | 'paused'>('idle')
const mapTheme = ref<MapTheme>('dark')
const startedAt = ref<string>('')
const elapsedMs = ref(0)
const distanceM = ref(0)
const currentSpeedKmh = ref(0)
const maxSpeedKmh = ref(0)
const elevationGainM = ref(0)
const lastEleRef = ref<number | null>(null)
const accuracyM = ref<number | null>(null)
const gpsError = ref('')
const wakeLockActive = ref(false)
const points = ref<RoutePoint[]>([])
const followMe = ref(true)

// BLE 藍牙踏頻感測器（標準 CSC 0x1816，相容 Magene S3+ / S314 等）
const bleSupported = ref(false)
const bleConnected = ref(false)
const bleConnecting = ref(false)
const bleDeviceName = ref('')
const bleBattery = ref<number | null>(null)
const currentCadence = ref(0)
const maxCadence = ref(0)
const cadenceSum = ref(0)
const cadenceSamples = ref(0)

const bleClient = new BleCadenceClient({
  onRpm: (rpm) => {
    currentCadence.value = rpm
    if (status.value === 'recording' && rpm > 0) {
      cadenceSum.value += rpm
      cadenceSamples.value += 1
      if (rpm > maxCadence.value) maxCadence.value = rpm
    }
  },
  onBattery: (pct) => { bleBattery.value = pct },
  onStatus: ({ connected, deviceName }) => {
    const wasConnected = bleConnected.value
    bleConnected.value = connected
    bleDeviceName.value = deviceName
    if (wasConnected && !connected) {
      emit('toast', { type: 'err', msg: '藍牙踏頻感測器已斷線' })
    }
  },
  onError: (msg) => {
    emit('toast', { type: 'err', msg })
  },
})

const avgCadence = computed(() => (cadenceSamples.value > 0 ? Math.round(cadenceSum.value / cadenceSamples.value) : 0))

async function toggleBle() {
  if (bleConnected.value) {
    bleConnected.value = false // 避免主動斷線跳出異常斷線提示
    bleClient.disconnect()
    emit('toast', { type: 'ok', msg: '已中斷藍牙踏頻感測器' })
    return
  }
  if (bleConnecting.value) return
  bleConnecting.value = true
  try {
    const ok = await bleClient.connect()
    if (ok) {
      emit('toast', { type: 'ok', msg: `⚡ 已連線踏頻器：${bleDeviceName.value}（轉動曲柄即可顯示即時 RPM）` })
    }
  } finally {
    bleConnecting.value = false
  }
}

// 儲存彈窗
const saveOpen = ref(false)
const saveTitle = ref('')
const saveNotes = ref('')
const saving = ref(false)

// 偵測到先前未儲存的暫存紀錄
const pendingDraft = ref<DraftRide | null>(null)

// Leaflet（動態載入以相容 Nuxt SSR）
const mapEl = ref<HTMLElement | null>(null)
let LMod: typeof import('leaflet') | null = null
let map: import('leaflet').Map | null = null
let tileLayer: import('leaflet').TileLayer | null = null
let routeLine: import('leaflet').Polyline | null = null
let posMarker: import('leaflet').CircleMarker | null = null
let accCircle: import('leaflet').Circle | null = null
let startMarker: import('leaflet').CircleMarker | null = null

let watchId: number | null = null
let tickTimer: ReturnType<typeof setInterval> | null = null
let segmentStartMs = 0
let wakeLockSentinel: any = null

const totalSec = computed(() => Math.floor(elapsedMs.value / 1000))
const avgSpeedKmh = computed(() => {
  if (totalSec.value <= 0 || distanceM.value <= 0) return 0
  return (distanceM.value / 1000) / (totalSec.value / 3600)
})
const gpsQuality = computed(() => {
  if (accuracyM.value === null) return { label: '尚未定位', cls: 'idle' }
  if (accuracyM.value <= 15) return { label: `GPS 良好 ±${Math.round(accuracyM.value)}m`, cls: 'good' }
  if (accuracyM.value <= 35) return { label: `GPS 普通 ±${Math.round(accuracyM.value)}m`, cls: 'mid' }
  return { label: `GPS 訊號弱 ±${Math.round(accuracyM.value)}m`, cls: 'bad' }
})

watch(status, (s) => {
  emit('recording-change', s === 'recording' || s === 'paused')
})

function persistDraft() {
  try {
    const draft: DraftRide = {
      startedAt: startedAt.value,
      elapsedMs: elapsedMs.value,
      distanceM: distanceM.value,
      maxSpeedKmh: maxSpeedKmh.value,
      elevationGainM: elevationGainM.value,
      lastEleRef: lastEleRef.value,
      points: points.value,
    }
    localStorage.setItem(DRAFT_KEY, JSON.stringify(draft))
  } catch { /* quota ignore */ }
}

function clearDraft() {
  try { localStorage.removeItem(DRAFT_KEY) } catch {}
  pendingDraft.value = null
}

function loadSavedDraft() {
  try {
    const raw = localStorage.getItem(DRAFT_KEY)
    if (!raw) return
    const d = JSON.parse(raw) as DraftRide
    if (d && Array.isArray(d.points) && d.points.length >= 2) {
      pendingDraft.value = d
    }
  } catch { /* ignore */ }
}

function restorePendingDraft() {
  const d = pendingDraft.value
  if (!d) return
  startedAt.value = d.startedAt
  elapsedMs.value = d.elapsedMs
  distanceM.value = d.distanceM
  maxSpeedKmh.value = d.maxSpeedKmh
  elevationGainM.value = d.elevationGainM
  lastEleRef.value = d.lastEleRef
  points.value = d.points
  let cSum = 0
  let cCnt = 0
  let cMax = 0
  for (const pt of d.points) {
    const c = pt[4]
    if (typeof c === 'number' && c > 0) {
      cSum += c
      cCnt += 1
      if (c > cMax) cMax = c
    }
  }
  cadenceSum.value = cSum
  cadenceSamples.value = cCnt
  maxCadence.value = cMax
  status.value = 'paused'
  pendingDraft.value = null
  redrawRoute(true)
  emit('toast', { type: 'ok', msg: `已復原先前騎乘（${fmtDistanceKm(d.distanceM)} km），可按「繼續」或「結束儲存」` })
}

async function requestWakeLock() {
  try {
    if ('wakeLock' in navigator && (navigator as any).wakeLock?.request) {
      wakeLockSentinel = await (navigator as any).wakeLock.request('screen')
      wakeLockActive.value = true
      wakeLockSentinel.addEventListener('release', () => { wakeLockActive.value = false })
    }
  } catch { wakeLockActive.value = false }
}

async function releaseWakeLock() {
  try {
    if (wakeLockSentinel) {
      await wakeLockSentinel.release()
      wakeLockSentinel = null
    }
  } catch {}
  wakeLockActive.value = false
}

function onVisibilityChange() {
  if (document.visibilityState === 'visible' && status.value === 'recording') {
    requestWakeLock()
  }
}

async function initMap() {
  if (!mapEl.value || map) return
  const L = await import('leaflet')
  LMod = L

  // 預設先指台灣中心，拿到 GPS 後立即飛到使用者位置
  map = L.map(mapEl.value, {
    center: [25.033, 121.5654],
    zoom: 14,
    zoomControl: false,
  })
  L.control.zoom({ position: 'bottomright' }).addTo(map)
  applyTileLayer(mapTheme.value)

  routeLine = L.polyline([], {
    color: '#00d18a',
    weight: 4,
    opacity: 0.92,
    lineJoin: 'round',
  }).addTo(map)

  map.on('dragstart', () => { followMe.value = false })

  if (points.value.length) redrawRoute(true)
  locateOnce()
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
watch(() => props.visible, (v) => {
  if (v) nextTick(() => map?.invalidateSize())
})

function updatePositionMarker(lat: number, lng: number, acc: number | null) {
  if (!map || !LMod) return
  if (!posMarker) {
    posMarker = LMod.circleMarker([lat, lng], {
      radius: 7,
      color: '#ffffff',
      weight: 2.5,
      fillColor: '#00d18a',
      fillOpacity: 1,
    }).addTo(map)
  } else {
    posMarker.setLatLng([lat, lng])
  }
  if (acc !== null && acc < 300) {
    if (!accCircle) {
      accCircle = LMod.circle([lat, lng], {
        radius: acc,
        color: '#00d18a',
        weight: 1,
        opacity: 0.35,
        fillColor: '#00d18a',
        fillOpacity: 0.1,
      }).addTo(map)
    } else {
      accCircle.setLatLng([lat, lng]).setRadius(acc)
    }
  }
  if (followMe.value) {
    map.setView([lat, lng], Math.max(map.getZoom(), 16), { animate: true })
  }
}

function redrawRoute(fit = false) {
  if (!map || !LMod || !routeLine) return
  const latlngs = points.value.map(p => [p[0], p[1]] as [number, number])
  routeLine.setLatLngs(latlngs)
  if (latlngs.length > 0) {
    if (!startMarker) {
      startMarker = LMod.circleMarker(latlngs[0]!, {
        radius: 6,
        color: '#000',
        weight: 2,
        fillColor: '#38bdf8',
        fillOpacity: 1,
      }).addTo(map)
    } else {
      startMarker.setLatLng(latlngs[0]!)
    }
    if (fit && latlngs.length >= 2) {
      map.fitBounds(routeLine.getBounds(), { padding: [32, 32] })
    }
  } else if (startMarker) {
    startMarker.remove()
    startMarker = null
  }
}

function locateOnce() {
  if (!('geolocation' in navigator)) {
    gpsError.value = '此瀏覽器不支援 GPS 定位'
    return
  }
  followMe.value = true
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      gpsError.value = ''
      accuracyM.value = pos.coords.accuracy
      updatePositionMarker(pos.coords.latitude, pos.coords.longitude, pos.coords.accuracy)
    },
    (err) => {
      gpsError.value = err.code === 1 ? '尚未授權定位權限，請在瀏覽器允許位置存取' : `定位失敗：${err.message}`
    },
    { enableHighAccuracy: true, timeout: 12000, maximumAge: 5000 },
  )
}

function onGpsPosition(pos: GeolocationPosition) {
  gpsError.value = ''
  const { latitude: lat, longitude: lng, altitude: alt, accuracy: acc, speed } = pos.coords
  accuracyM.value = acc
  updatePositionMarker(lat, lng, acc)

  if (status.value !== 'recording') return

  // 過濾極不精準的點（> 40m），避免室內或冷啟動飄移畫出亂線
  if (acc > 40 && points.value.length > 0) return

  const now = pos.timestamp || Date.now()
  const ele = alt !== null && Number.isFinite(alt) ? Math.round(alt * 10) / 10 : null
  const cad = bleConnected.value ? currentCadence.value : null
  const last = points.value[points.value.length - 1]

  if (!last) {
    points.value.push([Math.round(lat * 1e6) / 1e6, Math.round(lng * 1e6) / 1e6, ele, now, cad])
    if (ele !== null) lastEleRef.value = ele
    redrawRoute(false)
    persistDraft()
    return
  }

  const segM = haversineMeters(last[0], last[1], lat, lng)
  const dtSec = last[3] ? (now - last[3]) / 1000 : 1

  // 距離門檻 >= 4m 才落點，避免停紅燈原地抖動累積假里程
  if (segM < 4) {
    currentSpeedKmh.value = speed !== null && speed >= 0 ? Math.round(speed * 3.6 * 10) / 10 : 0
    return
  }

  // 過濾瞬移雜訊（> 110 km/h）
  const calcKmh = dtSec > 0 ? (segM / dtSec) * 3.6 : 0
  if (calcKmh > 110) return

  distanceM.value += segM
  const kmh = speed !== null && speed >= 0 ? speed * 3.6 : calcKmh
  currentSpeedKmh.value = Math.round(kmh * 10) / 10
  if (kmh <= 110 && kmh > maxSpeedKmh.value) {
    maxSpeedKmh.value = Math.round(kmh * 10) / 10
  }

  if (ele !== null) {
    if (lastEleRef.value === null) {
      lastEleRef.value = ele
    } else {
      const diff = ele - lastEleRef.value
      if (diff >= 3) {
        elevationGainM.value += diff
        lastEleRef.value = ele
      } else if (diff <= -3) {
        lastEleRef.value = ele
      }
    }
  }

  points.value.push([Math.round(lat * 1e6) / 1e6, Math.round(lng * 1e6) / 1e6, ele, now, cad])
  if (routeLine) routeLine.addLatLng([lat, lng])
  persistDraft()
}

function startWatch() {
  if (!('geolocation' in navigator)) {
    gpsError.value = '此裝置不支援 GPS 定位'
    return
  }
  if (watchId !== null) navigator.geolocation.clearWatch(watchId)
  watchId = navigator.geolocation.watchPosition(
    onGpsPosition,
    (err) => {
      gpsError.value = err.code === 1 ? '請允許瀏覽器存取 GPS 定位權限' : `GPS 異常：${err.message}`
    },
    { enableHighAccuracy: true, maximumAge: 1000, timeout: 15000 },
  )
}

function stopWatch() {
  if (watchId !== null) {
    navigator.geolocation.clearWatch(watchId)
    watchId = null
  }
}

function startRide() {
  if (status.value === 'idle') {
    startedAt.value = new Date().toISOString()
    elapsedMs.value = 0
    distanceM.value = 0
    currentSpeedKmh.value = 0
    maxSpeedKmh.value = 0
    elevationGainM.value = 0
    lastEleRef.value = null
    maxCadence.value = 0
    cadenceSum.value = 0
    cadenceSamples.value = 0
    points.value = []
    redrawRoute(false)
    clearDraft()
  }
  status.value = 'recording'
  followMe.value = true
  segmentStartMs = Date.now()
  if (tickTimer) clearInterval(tickTimer)
  tickTimer = setInterval(() => {
    const now = Date.now()
    elapsedMs.value += now - segmentStartMs
    segmentStartMs = now
  }, 1000)
  startWatch()
  requestWakeLock()
}

function pauseRide() {
  if (status.value !== 'recording') return
  const now = Date.now()
  elapsedMs.value += now - segmentStartMs
  if (tickTimer) { clearInterval(tickTimer); tickTimer = null }
  currentSpeedKmh.value = 0
  status.value = 'paused'
  stopWatch()
  releaseWakeLock()
  persistDraft()
}

function openSaveModal() {
  if (status.value === 'recording') pauseRide()
  if (points.value.length < 2) {
    emit('toast', { type: 'err', msg: '目前定位點不足（至少需要移動並記錄 2 個點）' })
    return
  }
  saveTitle.value = defaultRideTitle(startedAt.value ? new Date(startedAt.value) : new Date())
  saveNotes.value = ''
  saveOpen.value = true
}

async function confirmSave() {
  if (saving.value) return
  saving.value = true
  try {
    const r = await fetch('/api/cycling/rides', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({
        title: saveTitle.value.trim(),
        source: 'gps',
        startedAt: startedAt.value || new Date().toISOString(),
        endedAt: new Date().toISOString(),
        durationSec: totalSec.value,
        notes: saveNotes.value.trim() || null,
        points: points.value,
      }),
    })
    if (!r.ok) {
      const err = await r.json().catch(() => ({}))
      throw new Error(err?.statusMessage || `HTTP ${r.status}`)
    }
    const d = await r.json()
    saveOpen.value = false
    resetRide(true)
    emit('toast', { type: 'ok', msg: `✓ 已儲存「${d.title}」（${fmtDistanceKm(d.distanceM)} km）` })
    emit('saved', d.id)
  } catch (e: any) {
    emit('toast', { type: 'err', msg: e?.message || '儲存失敗' })
  } finally {
    saving.value = false
  }
}

function resetRide(silent = false) {
  if (!silent && points.value.length > 0 && !confirm('放棄目前未儲存的騎乘軌跡？')) return
  if (tickTimer) { clearInterval(tickTimer); tickTimer = null }
  stopWatch()
  releaseWakeLock()
  status.value = 'idle'
  elapsedMs.value = 0
  distanceM.value = 0
  currentSpeedKmh.value = 0
  maxSpeedKmh.value = 0
  elevationGainM.value = 0
  lastEleRef.value = null
  maxCadence.value = 0
  cadenceSum.value = 0
  cadenceSamples.value = 0
  points.value = []
  redrawRoute(false)
  clearDraft()
}

onMounted(() => {
  bleSupported.value = isWebBluetoothSupported()
  loadSavedDraft()
  initMap()
  document.addEventListener('visibilitychange', onVisibilityChange)
})

onUnmounted(() => {
  if (tickTimer) clearInterval(tickTimer)
  stopWatch()
  releaseWakeLock()
  bleConnected.value = false
  bleClient.disconnect()
  document.removeEventListener('visibilitychange', onVisibilityChange)
  if (map) { map.remove(); map = null }
})
</script>

<template>
  <section class="live-wrap">
    <!-- 復原未儲存草稿 -->
    <div v-if="pendingDraft && status === 'idle'" class="draft-banner">
      <div>
        <strong>偵測到上次未儲存的騎乘</strong>
        <span>{{ fmtDistanceKm(pendingDraft.distanceM) }} km · {{ fmtDuration(pendingDraft.elapsedMs / 1000) }} · {{ pendingDraft.points.length }} 個點</span>
      </div>
      <div class="draft-actions">
        <button class="btn-primary small" @click="restorePendingDraft">復原繼續</button>
        <button class="btn-ghost small" @click="clearDraft">捨棄</button>
      </div>
    </div>

    <div class="live-grid">
      <!-- 地圖區 -->
      <div class="map-card">
        <div class="map-topbar">
          <span :class="['gps-pill', gpsQuality.cls]">
            <span class="gps-dot" />
            {{ gpsQuality.label }}
          </span>

          <div class="map-tools">
            <div class="theme-group">
              <button
                v-for="(cfg, key) in MAP_THEMES"
                :key="key"
                type="button"
                :class="['theme-btn', { active: mapTheme === key }]"
                @click="mapTheme = key as MapTheme"
              >{{ cfg.label }}</button>
            </div>
            <button type="button" class="locate-btn" @click="locateOnce" title="定位到目前位置">◎</button>
          </div>
        </div>

        <div ref="mapEl" :class="['map-canvas', { 'map-dark': mapTheme === 'dark' }]" />

        <p v-if="gpsError" class="gps-err">⚠ {{ gpsError }}</p>
      </div>

      <!-- 儀表板 + 控制列 -->
      <div class="hud-col">
        <div class="hud-card">
          <div class="hud-head">
            <span class="kicker">LIVE TELEMETRY · {{ points.length }} pts</span>
            <div class="hud-badges">
              <span v-if="wakeLockActive" class="wake-badge" title="螢幕已防休眠">☀ 常亮</span>
              <button
                type="button"
                :class="['ble-btn', { connected: bleConnected, unsupported: !bleSupported && !bleConnected }]"
                :disabled="bleConnecting"
                :title="bleConnected ? '點擊中斷踏頻感測器' : '連線藍牙踏頻感測器（Magene S3+ / S314 等標準 BLE CSC）'"
                @click="toggleBle"
              >
                <span class="ble-dot" />
                <template v-if="bleConnecting">連線中…</template>
                <template v-else-if="bleConnected">
                  {{ bleDeviceName }}<template v-if="bleBattery !== null"> · {{ bleBattery }}%</template>
                </template>
                <template v-else>⚡ 連踏頻</template>
              </button>
            </div>
          </div>

          <div class="hud-primary">
            <div class="metric big">
              <span class="m-lbl">時間</span>
              <span class="m-val">{{ fmtDuration(totalSec) }}</span>
            </div>
            <div class="metric big">
              <span class="m-lbl">距離</span>
              <span class="m-val">{{ fmtDistanceKm(distanceM) }}<small>km</small></span>
            </div>
            <div class="metric big">
              <span class="m-lbl">即時</span>
              <span class="m-val">{{ currentSpeedKmh.toFixed(1) }}<small>km/h</small></span>
            </div>
          </div>

          <div class="hud-sub">
            <div :class="['metric', bleConnected || currentCadence > 0 ? 'cadence' : 'cadence-idle']">
              <span class="m-lbl">踏頻</span>
              <span class="m-val">{{ bleConnected || currentCadence > 0 ? currentCadence : '--' }}<small>rpm</small></span>
            </div>
            <div class="metric">
              <span class="m-lbl">均速</span>
              <span class="m-val">{{ avgSpeedKmh.toFixed(1) }}<small>km/h</small></span>
            </div>
            <div class="metric">
              <span class="m-lbl">極速</span>
              <span class="m-val">{{ maxSpeedKmh.toFixed(1) }}<small>km/h</small></span>
            </div>
            <div class="metric">
              <span class="m-lbl">爬升</span>
              <span class="m-val">{{ Math.round(elevationGainM) }}<small>m</small></span>
            </div>
          </div>
        </div>

        <div class="controls">
          <button v-if="status === 'idle'" class="ctrl-btn start" @click="startRide">
            ▶ 開始騎乘
          </button>
          <template v-else-if="status === 'recording'">
            <button class="ctrl-btn pause" @click="pauseRide">⏸ 暫停</button>
            <button class="ctrl-btn finish" @click="openSaveModal">✓ 結束並儲存</button>
          </template>
          <template v-else>
            <button class="ctrl-btn start" @click="startRide">▶ 繼續騎乘</button>
            <button class="ctrl-btn finish" @click="openSaveModal">✓ 結束並儲存</button>
            <button class="ctrl-btn discard" @click="resetRide(false)">捨棄</button>
          </template>
        </div>

        <p class="tip">
          💡 網頁版建議架在車把上保持畫面開啟（系統已自動啟用防休眠）；搭配藍牙踏頻器（如 Magene S3+ / S314 綠燈踏頻模式）點上方「⚡ 連踏頻」即可直連（iPhone 請用免費的 Bluefy 瀏覽器開啟本站；Android 用 Chrome）。
        </p>
      </div>
    </div>

    <!-- 儲存騎乘彈窗 -->
    <Teleport to="body">
      <div v-if="saveOpen" class="modal-overlay" @click.self="saveOpen = false">
        <form class="save-modal" @submit.prevent="confirmSave">
          <header class="modal-head">
            <div>
              <p class="kicker">FINISH RIDE</p>
              <h3>儲存本次騎乘</h3>
            </div>
            <button type="button" class="ico-close" @click="saveOpen = false">×</button>
          </header>

          <div class="modal-body">
            <div class="summary-strip">
              <span><strong>{{ fmtDistanceKm(distanceM) }}</strong> km</span>
              <span><strong>{{ fmtDuration(totalSec) }}</strong></span>
              <span>均速 <strong>{{ avgSpeedKmh.toFixed(1) }}</strong> km/h</span>
              <span>爬升 <strong>{{ Math.round(elevationGainM) }}</strong> m</span>
              <span v-if="avgCadence > 0">均踏頻 <strong>{{ avgCadence }}</strong> rpm</span>
            </div>

            <label class="field">
              <span>路線名稱</span>
              <input v-model="saveTitle" type="text" maxlength="120" required />
            </label>

            <label class="field">
              <span>心得備註（選填）</span>
              <textarea v-model="saveNotes" rows="3" placeholder="今天風向、路線狀況、體感…" />
            </label>
          </div>

          <footer class="modal-foot">
            <button type="button" class="btn-ghost" @click="saveOpen = false">取消</button>
            <button type="submit" class="btn-primary" :disabled="saving">
              {{ saving ? '儲存中…' : '✓ 確認儲存' }}
            </button>
          </footer>
        </form>
      </div>
    </Teleport>
  </section>
</template>

<style scoped>
.live-wrap { display: flex; flex-direction: column; gap: 12px; }

.draft-banner {
  display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 12px;
  padding: 12px 16px;
  background: rgba(245, 158, 11, .12);
  border: 1px solid rgba(245, 158, 11, .42);
  border-radius: var(--r-md);
  font-size: 13px;
}
.draft-banner strong { display: block; color: #fcd34d; margin-bottom: 2px; }
.draft-banner span { color: rgba(255,255,255,.8); font-size: 12px; }
.draft-actions { display: flex; gap: 8px; }

.live-grid {
  display: grid;
  grid-template-columns: minmax(0, 1.45fr) minmax(300px, 400px);
  gap: 14px;
  align-items: start;
}
@media (max-width: 900px) {
  .live-grid { grid-template-columns: 1fr; }
}

.map-card {
  position: relative;
  background: #121212;
  border: 1px solid rgba(255,255,255,.14);
  border-radius: var(--r-md);
  overflow: hidden;
}
.map-topbar {
  position: relative;
  z-index: 10;
  display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap;
  padding: 10px 12px;
  background: #121212;
  border-bottom: 1px solid rgba(255,255,255,.10);
}
.gps-pill {
  display: inline-flex; align-items: center; gap: 6px;
  padding: 4px 10px;
  border-radius: 999px;
  font-size: 11.5px;
  font-family: 'JetBrains Mono', ui-monospace, monospace;
  border: 1px solid rgba(255,255,255,.16);
  color: rgba(255,255,255,.8);
}
.gps-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--tx-3); }
.gps-pill.good { border-color: rgba(0,209,138,.45); color: #34d399; }
.gps-pill.good .gps-dot { background: var(--success); }
.gps-pill.mid { border-color: rgba(245,158,11,.45); color: #fcd34d; }
.gps-pill.mid .gps-dot { background: #fbbf24; }
.gps-pill.bad { border-color: rgba(255,77,79,.45); color: #ff8a8b; }
.gps-pill.bad .gps-dot { background: var(--danger); }

.map-tools { display: flex; align-items: center; gap: 6px; }
.theme-group { display: inline-flex; background: #080808; border: 1px solid rgba(255,255,255,.14); border-radius: var(--r-sm); padding: 2px; }
.theme-btn {
  padding: 4px 9px;
  font-size: 11.5px;
  color: rgba(255,255,255,.68);
  border-radius: 4px;
  transition: background .12s, color .12s;
}
.theme-btn.active { background: var(--tx-1); color: #000; font-weight: 600; }
.locate-btn {
  width: 30px; height: 30px;
  border-radius: var(--r-sm);
  border: 1px solid rgba(255,255,255,.16);
  background: #080808;
  color: var(--tx-1);
  font-size: 15px;
  display: grid; place-items: center;
}
.locate-btn:hover { background: rgba(255,255,255,.1); }

.map-canvas {
  position: relative;
  width: 100%;
  height: 460px;
  background: #0a0a0a;
  z-index: 1;
  overflow: hidden;
  isolation: isolate;
  contain: layout paint;
}
.map-canvas.map-dark :deep(.leaflet-tile-pane) {
  filter: invert(100%) hue-rotate(180deg) brightness(92%) contrast(92%) saturate(85%);
}
.map-canvas :deep(.leaflet-control-attribution) {
  background: rgba(0, 0, 0, .65);
  color: rgba(255, 255, 255, .62);
  font-size: 10px;
}
.map-canvas :deep(.leaflet-control-attribution a) {
  color: rgba(255, 255, 255, .75);
}
@media (max-width: 767px) {
  .live-wrap { gap: 8px; }
  .live-grid { gap: 10px; }
  .map-topbar { padding: 6px 8px; gap: 6px; }
  .gps-pill { padding: 3px 8px; font-size: 10.5px; }
  .theme-btn { padding: 3px 7px; font-size: 10.5px; }
  .locate-btn { width: 26px; height: 26px; font-size: 13px; }
  .map-canvas { height: clamp(270px, 42dvh, 390px); }
}
.gps-err {
  margin: 0;
  padding: 9px 12px;
  background: rgba(255,77,79,.12);
  border-top: 1px solid rgba(255,77,79,.35);
  color: #ff9c9e;
  font-size: 12.5px;
}

/* HUD */
.hud-col { display: flex; flex-direction: column; gap: 10px; }
.hud-card {
  background: #121212;
  border: 1px solid rgba(255,255,255,.14);
  border-radius: var(--r-md);
  padding: 14px 16px;
  display: flex; flex-direction: column; gap: 10px;
}
.hud-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.hud-badges { display: inline-flex; align-items: center; gap: 6px; min-width: 0; }
.kicker { font-size: 10px; letter-spacing: .2em; color: rgba(255,255,255,.52); margin: 0; font-weight: 600; white-space: nowrap; }
.wake-badge {
  font-size: 10.5px;
  padding: 2px 7px;
  border-radius: 999px;
  background: rgba(0,209,138,.14);
  border: 1px solid rgba(0,209,138,.4);
  color: #34d399;
  white-space: nowrap;
}
.ble-btn {
  display: inline-flex; align-items: center; gap: 5px;
  padding: 3px 9px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
  letter-spacing: .02em;
  background: rgba(56, 189, 248, .12);
  border: 1px solid rgba(56, 189, 248, .42);
  color: #7dd3fc;
  white-space: nowrap;
  max-width: 170px;
  overflow: hidden;
  text-overflow: ellipsis;
  transition: background .12s, border-color .12s, color .12s;
}
.ble-btn:hover:not(:disabled) { background: rgba(56, 189, 248, .22); color: #bae6fd; }
.ble-btn:disabled { opacity: .6; cursor: wait; }
.ble-btn.unsupported {
  background: rgba(255,255,255,.05);
  border-color: rgba(255,255,255,.18);
  color: rgba(255,255,255,.65);
}
.ble-btn.connected {
  background: rgba(56, 189, 248, .2);
  border-color: #38bdf8;
  color: #e0f2fe;
}
.ble-dot {
  width: 6px; height: 6px; border-radius: 50%; flex-shrink: 0;
  background: rgba(125, 211, 252, .55);
}
.ble-btn.connected .ble-dot {
  background: #38bdf8;
  box-shadow: 0 0 6px #38bdf8;
}
.metric.cadence {
  border-color: rgba(56, 189, 248, .42);
  background: rgba(56, 189, 248, .08);
}
.metric.cadence .m-lbl { color: #7dd3fc; }
.metric.cadence .m-val { color: #38bdf8; }
.metric.cadence-idle .m-lbl { color: rgba(125, 211, 252, .72); }
.metric.cadence-idle .m-val { color: rgba(255, 255, 255, .45); }

.hud-primary {
  display: grid;
  grid-template-columns: 1.2fr 1fr 1fr;
  gap: 7px;
}
.hud-sub {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 8px;
}
.metric {
  min-width: 0;
  background: #090909;
  border: 1px solid rgba(255,255,255,.10);
  border-radius: var(--r-sm);
  padding: 9px 11px;
  display: flex; flex-direction: column; gap: 3px;
}
.metric.big { padding: 10px 10px; }
.m-lbl { font-size: 10.5px; color: rgba(255,255,255,.60); letter-spacing: .06em; }
.m-val {
  font-family: 'JetBrains Mono', ui-monospace, monospace;
  font-size: 18px;
  font-weight: 600;
  color: var(--tx-1);
  line-height: 1.1;
  white-space: nowrap;
}
.metric.big .m-val { font-size: 19px; }
.m-val small { font-size: 10px; font-weight: 400; color: rgba(255,255,255,.55); margin-left: 2px; }

.controls { display: flex; gap: 8px; flex-wrap: wrap; }
.ctrl-btn {
  flex: 1;
  min-width: 110px;
  height: 44px;
  border-radius: var(--r-md);
  font-size: 14.5px;
  font-weight: 600;
  letter-spacing: .04em;
  transition: opacity .12s, transform .05s;
}
.ctrl-btn:active { transform: scale(.97); }
.ctrl-btn.start { background: var(--success); color: #000; }
.ctrl-btn.pause { background: #fbbf24; color: #000; }
.ctrl-btn.finish { background: var(--tx-1); color: #000; }
.ctrl-btn.discard { flex: 0 0 auto; padding: 0 14px; background: rgba(255,77,79,.12); border: 1px solid rgba(255,77,79,.4); color: #ff8a8b; }

@media (max-width: 767px) {
  .hud-col { gap: 10px; }
  .hud-card { padding: 12px 12px; gap: 8px; }
  .hud-primary { grid-template-columns: 1.24fr 1fr 1fr; gap: 6px; }
  .metric.big { padding: 9px 6px; gap: 3px; align-items: center; text-align: center; }
  .metric.big .m-lbl { font-size: 10.5px; }
  .metric.big .m-val { font-size: clamp(16px, 4.4vw, 20px); }
  .metric.big .m-val small { font-size: 9.5px; }
  .hud-sub { grid-template-columns: repeat(4, 1fr); gap: 6px; }
  .hud-sub .metric { padding: 9px 4px; align-items: center; text-align: center; gap: 3px; }
  .hud-sub .m-lbl { font-size: 10.5px; }
  .hud-sub .m-val { font-size: 17px; }
  .hud-sub .m-val small { display: block; margin-left: 0; margin-top: 2px; font-size: 9.5px; }
  .ctrl-btn { height: 48px; font-size: 15.5px; }
  .tip { font-size: 11px; padding: 8px 10px; }
}

.tip {
  margin: 0;
  font-size: 12px;
  line-height: 1.65;
  color: rgba(255,255,255,.58);
  padding: 10px 12px;
  background: rgba(255,255,255,.025);
  border: 1px solid rgba(255,255,255,.08);
  border-radius: var(--r-sm);
}

/* Save modal */
.modal-overlay {
  position: fixed; inset: 0; z-index: 120;
  display: grid; place-items: center;
  background: rgba(0,0,0,.72);
  backdrop-filter: blur(6px);
  padding: 20px;
}
.save-modal {
  width: 100%; max-width: 440px;
  background: #161616;
  border: 1px solid rgba(255,255,255,.18);
  border-radius: var(--r-md);
  overflow: hidden;
}
.modal-head { display: flex; justify-content: space-between; align-items: flex-start; padding: 16px 20px; border-bottom: 1px solid rgba(255,255,255,.12); }
.modal-head h3 { margin: 4px 0 0; font-size: 18px; font-weight: 500; }
.ico-close { width: 30px; height: 30px; border: 1px solid rgba(255,255,255,.16); border-radius: 6px; color: var(--tx-2); font-size: 18px; }
.modal-body { padding: 18px 20px; display: flex; flex-direction: column; gap: 14px; }
.summary-strip {
  display: flex; flex-wrap: wrap; gap: 12px;
  padding: 10px 12px;
  background: #0a0a0a;
  border: 1px solid rgba(255,255,255,.12);
  border-radius: var(--r-sm);
  font-size: 12.5px;
  color: rgba(255,255,255,.78);
}
.summary-strip strong { color: var(--success); font-family: 'JetBrains Mono', ui-monospace, monospace; }
.field span { display: block; font-size: 11.5px; color: rgba(255,255,255,.72); margin-bottom: 6px; }
.field input, .field textarea {
  width: 100%;
  padding: 10px 12px;
  background: #090909;
  border: 1px solid rgba(255,255,255,.18);
  border-radius: var(--r-sm);
  color: var(--tx-1);
  outline: none;
  font-size: 14px;
}
.field input:focus, .field textarea:focus { border-color: var(--tx-1); }
.modal-foot { display: flex; justify-content: flex-end; gap: 10px; padding: 14px 20px; border-top: 1px solid rgba(255,255,255,.12); background: rgba(0,0,0,.3); }
</style>
