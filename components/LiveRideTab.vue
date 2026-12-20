<script setup lang="ts">
import { ref, computed, onMounted, onUnmounted, watch, nextTick } from 'vue'
import 'leaflet/dist/leaflet.css'
import type { DraftRide, MapTheme, RoutePoint } from '../types'
import { haversineMeters, fmtDuration, fmtDistanceKm, defaultRideTitle, MAP_THEMES } from '../utils'
import { BleCadenceClient, isWebBluetoothSupported, type CadencePacketInfo } from '../bleCadence'
import { BleHeartRateClient } from '../bleHeartRate'
import { BlePowerClient } from '../blePower'
import {
  loadSavedDevices,
  rememberDevice,
  renameSavedDevice,
  removeSavedDevice,
  getDeviceDisplayName,
  loadRiderMassKg,
  saveRiderMassKg,
  estimateCyclingWatts,
  type BleSensorType,
  type SavedBleDevice,
  type BleConnectTarget,
} from '../bleStorage'
import SensorManagerModal, { type SensorLiveInfo } from './SensorManagerModal.vue'

const props = defineProps<{ visible?: boolean }>()

const emit = defineEmits<{
  (e: 'saved', rideId: number): void
  (e: 'recording-change', active: boolean): void
  (e: 'toast', payload: { type: 'ok' | 'err'; msg: string }): void
}>()

const DRAFT_KEY = 'lenbot_cycling_draft_v1'
const MAP_H_KEY = 'lenbot_cycling_map_h_v1'
const HUD_SCALE_KEY = 'lenbot_cycling_hud_scale_v1'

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

// 本機記憶的藍牙感測器 & 體重設定（各別手機獨立儲存於 localStorage）
const savedDevices = ref<SavedBleDevice[]>([])
const riderMassKg = ref<number>(78)
const sensorModalOpen = ref(false)
const currentGrade = ref(0)

function refreshSavedDevices() {
  savedDevices.value = loadSavedDevices()
}

// BLE 藍牙踏頻感測器（標準 CSC 0x1816，相容 Magene S3+ / S314 等）
const bleSupported = ref(false)
const bleConnected = ref(false)
const bleConnecting = ref(false)
const bleDeviceId = ref('')
const bleRawName = ref('')
const bleBattery = ref<number | null>(null)
const blePackets = ref(0)
const bleLastHex = ref('')
const bleDetectedMode = ref<CadencePacketInfo['mode']>('unknown')
const currentCadence = ref(0)
const maxCadence = ref(0)
const cadenceSum = ref(0)
const cadenceSamples = ref(0)

const bleDisplayName = computed(() => {
  // 依賴 savedDevices，讓改名後立即更新顯示
  void savedDevices.value
  return getDeviceDisplayName('cadence', bleDeviceId.value, bleRawName.value)
})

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
  onPacket: (info) => {
    blePackets.value = info.packets
    bleLastHex.value = info.lastHex
    bleDetectedMode.value = info.mode
  },
  onStatus: ({ connected, deviceId, deviceName }) => {
    const wasConnected = bleConnected.value
    bleConnected.value = connected
    bleDeviceId.value = deviceId
    bleRawName.value = deviceName
    if (connected) {
      rememberDevice('cadence', deviceId, deviceName)
      refreshSavedDevices()
    } else {
      blePackets.value = 0
      bleLastHex.value = ''
      bleDetectedMode.value = 'unknown'
      if (wasConnected) emit('toast', { type: 'err', msg: '藍牙踏頻感測器已斷線' })
    }
  },
  onError: (msg) => {
    emit('toast', { type: 'err', msg })
  },
})

const avgCadence = computed(() => (cadenceSamples.value > 0 ? Math.round(cadenceSum.value / cadenceSamples.value) : 0))

async function connectCadence(target?: BleConnectTarget) {
  if (bleConnecting.value) return
  bleConnecting.value = true
  try {
    const ok = await bleClient.connect(target)
    if (ok) {
      emit('toast', { type: 'ok', msg: `⚡ 已連線踏頻：${bleDisplayName.value}（請持續轉動曲柄 ≥30 RPM）` })
    }
  } finally {
    bleConnecting.value = false
  }
}

function disconnectCadence() {
  bleConnected.value = false
  bleClient.disconnect()
  emit('toast', { type: 'ok', msg: '已中斷藍牙踏頻感測器' })
}

async function onQuickCadenceClick() {
  if (bleConnected.value) {
    sensorModalOpen.value = true
    return
  }
  // 若這支手機已記住過踏頻器，打開管理視窗讓使用者 1 鍵重連自己那顆或掃描新裝置
  const remembered = savedDevices.value.filter(d => d.type === 'cadence')
  if (remembered.length > 0) {
    sensorModalOpen.value = true
    return
  }
  await connectCadence()
}

// BLE 藍牙心率廣播（標準 Heart Rate 0x180D）
const hrConnected = ref(false)
const hrConnecting = ref(false)
const hrDeviceId = ref('')
const hrRawName = ref('')
const hrBattery = ref<number | null>(null)
const hrPackets = ref(0)
const hrLastHex = ref('')
const currentHr = ref(0)
const maxHr = ref(0)
const hrSum = ref(0)
const hrSamples = ref(0)

const hrDisplayName = computed(() => {
  void savedDevices.value
  return getDeviceDisplayName('hr', hrDeviceId.value, hrRawName.value)
})

const hrClient = new BleHeartRateClient({
  onBpm: (bpm) => {
    currentHr.value = bpm
    if (status.value === 'recording' && bpm >= 30) {
      hrSum.value += bpm
      hrSamples.value += 1
      if (bpm > maxHr.value) maxHr.value = bpm
    }
  },
  onBattery: (pct) => { hrBattery.value = pct },
  onPacket: (info) => {
    hrPackets.value = info.packets
    hrLastHex.value = info.lastHex
  },
  onStatus: ({ connected, deviceId, deviceName }) => {
    const wasConnected = hrConnected.value
    hrConnected.value = connected
    hrDeviceId.value = deviceId
    hrRawName.value = deviceName
    if (connected) {
      rememberDevice('hr', deviceId, deviceName)
      refreshSavedDevices()
    } else {
      hrPackets.value = 0
      hrLastHex.value = ''
      if (wasConnected) emit('toast', { type: 'err', msg: '心率感測器已斷線' })
    }
  },
  onError: (msg) => {
    emit('toast', { type: 'err', msg })
  },
})

const avgHr = computed(() => (hrSamples.value > 0 ? Math.round(hrSum.value / hrSamples.value) : 0))

async function connectHr(target?: BleConnectTarget) {
  if (hrConnecting.value) return
  hrConnecting.value = true
  try {
    const ok = await hrClient.connect(target)
    if (ok) emit('toast', { type: 'ok', msg: `❤ 已連線心率：${hrDisplayName.value}` })
  } finally {
    hrConnecting.value = false
  }
}

function disconnectHr() {
  hrConnected.value = false
  hrClient.disconnect()
  emit('toast', { type: 'ok', msg: '已中斷心率監測' })
}

// BLE 藍牙功率計（標準 Cycling Power 0x1818）+ 未連線時物理估算瓦數
const powerConnected = ref(false)
const powerConnecting = ref(false)
const powerDeviceId = ref('')
const powerRawName = ref('')
const powerBattery = ref<number | null>(null)
const powerPackets = ref(0)
const powerLastHex = ref('')
const currentBlePower = ref(0)
const maxPower = ref(0)
const powerSum = ref(0)
const powerSamples = ref(0)

const powerDisplayName = computed(() => {
  void savedDevices.value
  return getDeviceDisplayName('power', powerDeviceId.value, powerRawName.value)
})

const powerClient = new BlePowerClient({
  onWatts: (w) => {
    currentBlePower.value = w
    if (status.value === 'recording' && w > 0) {
      powerSum.value += w
      powerSamples.value += 1
      if (w > maxPower.value) maxPower.value = w
    }
  },
  onCadenceFromPower: (rpm) => {
    if (!bleConnected.value) {
      currentCadence.value = rpm
      if (status.value === 'recording' && rpm > 0) {
        cadenceSum.value += rpm
        cadenceSamples.value += 1
        if (rpm > maxCadence.value) maxCadence.value = rpm
      }
    }
  },
  onBattery: (pct) => { powerBattery.value = pct },
  onPacket: (info) => {
    powerPackets.value = info.packets
    powerLastHex.value = info.lastHex
  },
  onStatus: ({ connected, deviceId, deviceName }) => {
    const wasConnected = powerConnected.value
    powerConnected.value = connected
    powerDeviceId.value = deviceId
    powerRawName.value = deviceName
    if (connected) {
      rememberDevice('power', deviceId, deviceName)
      refreshSavedDevices()
    } else {
      powerPackets.value = 0
      powerLastHex.value = ''
      if (wasConnected) emit('toast', { type: 'err', msg: '功率計已斷線' })
    }
  },
  onError: (msg) => {
    emit('toast', { type: 'err', msg })
  },
})

const estimatedPower = computed(() => (
  status.value === 'recording'
    ? estimateCyclingWatts(currentSpeedKmh.value, currentGrade.value, riderMassKg.value)
    : 0
))
const effectivePower = computed(() => (powerConnected.value ? currentBlePower.value : estimatedPower.value))
const avgPower = computed(() => (powerSamples.value > 0 ? Math.round(powerSum.value / powerSamples.value) : 0))

async function connectPower(target?: BleConnectTarget) {
  if (powerConnecting.value) return
  powerConnecting.value = true
  try {
    const ok = await powerClient.connect(target)
    if (ok) emit('toast', { type: 'ok', msg: `🔥 已連線功率計：${powerDisplayName.value}` })
  } finally {
    powerConnecting.value = false
  }
}

function disconnectPower() {
  powerConnected.value = false
  powerClient.disconnect()
  emit('toast', { type: 'ok', msg: '已中斷功率計連線' })
}

// 統一由 SensorManagerModal 呼叫的處理函式
function handleSensorConnect(p: { type: BleSensorType; target?: { id: string; rawName: string } }) {
  if (p.type === 'cadence') connectCadence(p.target)
  else if (p.type === 'hr') connectHr(p.target)
  else connectPower(p.target)
}
function handleSensorDisconnect(type: BleSensorType) {
  if (type === 'cadence') disconnectCadence()
  else if (type === 'hr') disconnectHr()
  else disconnectPower()
}
function handleSensorRename(p: { type: BleSensorType; id: string; alias: string }) {
  savedDevices.value = renameSavedDevice(p.type, p.id, p.alias)
  emit('toast', { type: 'ok', msg: `✓ 已更新感測器名稱為「${p.alias.trim() || '預設名稱'}」` })
}
function handleSensorRemove(p: { type: BleSensorType; id: string }) {
  savedDevices.value = removeSavedDevice(p.type, p.id)
}
function handleUpdateMass(kg: number) {
  riderMassKg.value = kg
  saveRiderMassKg(kg)
}

const cadenceLiveInfo = computed<SensorLiveInfo>(() => ({
  connected: bleConnected.value,
  connecting: bleConnecting.value,
  deviceId: bleDeviceId.value,
  rawName: bleRawName.value,
  displayName: bleDisplayName.value,
  battery: bleBattery.value,
  valueText: `${currentCadence.value} rpm`,
  packets: blePackets.value,
  lastHex: bleLastHex.value,
  warn: bleDetectedMode.value === 'speed' || (bleConnected.value && blePackets.value === 0),
  extraNote:
    bleDetectedMode.value === 'speed'
      ? '⚠ 感測器目前為速度模式（綠燈），請改為紅燈＝踏頻模式'
      : bleDetectedMode.value === 'cadence' || bleDetectedMode.value === 'both'
        ? '踏頻模式正常（需持續轉曲柄 ≥30 RPM 才會有數值）'
        : '請持續旋轉曲柄 ≥30 RPM 並確認為紅燈踏頻模式',
}))
const hrLiveInfo = computed<SensorLiveInfo>(() => ({
  connected: hrConnected.value,
  connecting: hrConnecting.value,
  deviceId: hrDeviceId.value,
  rawName: hrRawName.value,
  displayName: hrDisplayName.value,
  battery: hrBattery.value,
  valueText: `${currentHr.value || '--'} bpm`,
  packets: hrPackets.value,
  lastHex: hrLastHex.value,
}))
const powerLiveInfo = computed<SensorLiveInfo>(() => ({
  connected: powerConnected.value,
  connecting: powerConnecting.value,
  deviceId: powerDeviceId.value,
  rawName: powerRawName.value,
  displayName: powerDisplayName.value,
  battery: powerBattery.value,
  valueText: `${currentBlePower.value} W`,
  packets: powerPackets.value,
  lastHex: powerLastHex.value,
}))
const connectedSensorCount = computed(() =>
  (bleConnected.value ? 1 : 0) + (hrConnected.value ? 1 : 0) + (powerConnected.value ? 1 : 0),
)

// 地圖與儀表板高度獨立拖拉調整（自動記憶偏好）
const customMapHeight = ref<number | null>(null)
const resizingMap = ref(false)
let resizeRaf = 0

const hudScale = ref<number>(1)
const resizingHud = ref(false)

const mapCanvasStyle = computed(() => (
  customMapHeight.value !== null ? { height: `${customMapHeight.value}px` } : undefined
))

const hudCardStyle = computed(() => ({
  '--hud-k': hudScale.value.toFixed(3),
}))

function loadSavedLayout() {
  try {
    const rawH = localStorage.getItem(MAP_H_KEY)
    if (rawH) {
      const v = Number(rawH)
      if (Number.isFinite(v) && v >= 110 && v <= 640) customMapHeight.value = Math.round(v)
    }
    const rawS = localStorage.getItem(HUD_SCALE_KEY)
    if (rawS) {
      const s = Number(rawS)
      if (Number.isFinite(s) && s >= 0.8 && s <= 1.6) hudScale.value = Math.round(s * 100) / 100
    }
  } catch { /* ignore */ }
}

function saveMapHeight(h: number | null) {
  try {
    if (h === null) localStorage.removeItem(MAP_H_KEY)
    else localStorage.setItem(MAP_H_KEY, String(Math.round(h)))
  } catch { /* ignore */ }
}

function saveHudScale(s: number) {
  try {
    if (Math.abs(s - 1) < 0.01) localStorage.removeItem(HUD_SCALE_KEY)
    else localStorage.setItem(HUD_SCALE_KEY, s.toFixed(2))
  } catch { /* ignore */ }
}

function resetMapHeight() {
  customMapHeight.value = null
  saveMapHeight(null)
  nextTick(() => map?.invalidateSize({ pan: false }))
}

function resetHudScale() {
  hudScale.value = 1
  saveHudScale(1)
}

function startResizeMap(e: PointerEvent) {
  if (!mapEl.value) return
  e.preventDefault()
  const startY = e.clientY
  const startH = mapEl.value.getBoundingClientRect().height
  const maxH = Math.min(620, Math.round(window.innerHeight * 0.68))
  const minH = 110
  resizingMap.value = true

  const onMove = (ev: PointerEvent) => {
    const nextH = Math.round(Math.max(minH, Math.min(maxH, startH + (ev.clientY - startY))))
    customMapHeight.value = nextH
    if (!resizeRaf) {
      resizeRaf = requestAnimationFrame(() => {
        resizeRaf = 0
        map?.invalidateSize({ pan: false })
      })
    }
  }

  const onUp = () => {
    window.removeEventListener('pointermove', onMove)
    window.removeEventListener('pointerup', onUp)
    window.removeEventListener('pointercancel', onUp)
    resizingMap.value = false
    if (customMapHeight.value !== null) saveMapHeight(customMapHeight.value)
    nextTick(() => map?.invalidateSize({ pan: false }))
  }

  window.addEventListener('pointermove', onMove)
  window.addEventListener('pointerup', onUp)
  window.addEventListener('pointercancel', onUp)
}

function startResizeHud(e: PointerEvent) {
  e.preventDefault()
  const startY = e.clientY
  const startScale = hudScale.value
  resizingHud.value = true

  const onMove = (ev: PointerEvent) => {
    // 往下拉約 180px 對應放大 0.6 倍，手感滑順
    const delta = (ev.clientY - startY) / 260
    const next = Math.max(0.8, Math.min(1.6, startScale + delta))
    hudScale.value = Math.round(next * 100) / 100
  }

  const onUp = () => {
    window.removeEventListener('pointermove', onMove)
    window.removeEventListener('pointerup', onUp)
    window.removeEventListener('pointercancel', onUp)
    resizingHud.value = false
    saveHudScale(hudScale.value)
  }

  window.addEventListener('pointermove', onMove)
  window.addEventListener('pointerup', onUp)
  window.addEventListener('pointercancel', onUp)
}

// 儲存彈窗 + 說明彈窗 + 單項數據放大模式
type MetricKey = 'time' | 'speed' | 'distance' | 'hr' | 'cadence' | 'power' | 'avgSpeed' | 'maxSpeed' | 'elevation'
interface HudMetricItem {
  key: MetricKey
  label: string
  value: string
  unit: string
  tone: 'default' | 'emerald' | 'hr' | 'hr-idle' | 'cad' | 'cad-idle' | 'pwr' | 'pwr-idle'
}

const saveOpen = ref(false)
const saveTitle = ref('')
const saveNotes = ref('')
const saving = ref(false)
const tipOpen = ref(false)
const focusedMetric = ref<MetricKey | null>(null)

function toggleFocusMetric(key: MetricKey) {
  focusedMetric.value = focusedMetric.value === key ? null : key
}

const hudMetrics = computed<HudMetricItem[]>(() => [
  { key: 'time', label: '時間', value: fmtDuration(totalSec.value), unit: '', tone: 'default' },
  { key: 'speed', label: '即時', value: currentSpeedKmh.value.toFixed(1), unit: 'km/h', tone: 'emerald' },
  { key: 'distance', label: '距離', value: fmtDistanceKm(distanceM.value), unit: 'km', tone: 'default' },
  {
    key: 'hr',
    label: '❤ 心率',
    value: hrConnected.value && currentHr.value > 0 ? String(currentHr.value) : '--',
    unit: 'bpm',
    tone: hrConnected.value || currentHr.value > 0 ? 'hr' : 'hr-idle',
  },
  {
    key: 'cadence',
    label: '⚡ 踏頻',
    value: bleConnected.value || currentCadence.value > 0 ? String(currentCadence.value) : '--',
    unit: 'rpm',
    tone: bleConnected.value || currentCadence.value > 0 ? 'cad' : 'cad-idle',
  },
  {
    key: 'power',
    label: powerConnected.value ? '🔥 瓦數' : '🔥 瓦數(估)',
    value: powerConnected.value
      ? String(currentBlePower.value)
      : (estimatedPower.value > 0 ? `~${estimatedPower.value}` : '--'),
    unit: 'W',
    tone: powerConnected.value || estimatedPower.value > 0 ? 'pwr' : 'pwr-idle',
  },
  { key: 'avgSpeed', label: '均速', value: avgSpeedKmh.value.toFixed(1), unit: 'km/h', tone: 'default' },
  { key: 'maxSpeed', label: '極速', value: maxSpeedKmh.value.toFixed(1), unit: 'km/h', tone: 'default' },
  { key: 'elevation', label: '爬升', value: String(Math.round(elevationGainM.value)), unit: 'm', tone: 'default' },
])

const activeFocusItem = computed<HudMetricItem | null>(() => (
  focusedMetric.value ? (hudMetrics.value.find(m => m.key === focusedMetric.value) ?? null) : null
))
const otherMetricsTop = computed(() =>
  hudMetrics.value.filter(m => m.key !== focusedMetric.value).slice(0, 4),
)
const otherMetricsBottom = computed(() =>
  hudMetrics.value.filter(m => m.key !== focusedMetric.value).slice(4),
)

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
  let hSum = 0
  let hCnt = 0
  let hMax = 0
  let pSum = 0
  let pCnt = 0
  let pMax = 0
  for (const pt of d.points) {
    const c = pt[4]
    if (typeof c === 'number' && c > 0) {
      cSum += c
      cCnt += 1
      if (c > cMax) cMax = c
    }
    const h = pt[5]
    if (typeof h === 'number' && h >= 30) {
      hSum += h
      hCnt += 1
      if (h > hMax) hMax = h
    }
    const p = pt[6]
    if (typeof p === 'number' && p > 0) {
      pSum += p
      pCnt += 1
      if (p > pMax) pMax = p
    }
  }
  cadenceSum.value = cSum
  cadenceSamples.value = cCnt
  maxCadence.value = cMax
  hrSum.value = hSum
  hrSamples.value = hCnt
  maxHr.value = hMax
  powerSum.value = pSum
  powerSamples.value = pCnt
  maxPower.value = pMax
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
  const hr = hrConnected.value && currentHr.value >= 30 ? currentHr.value : null
  const last = points.value[points.value.length - 1]

  if (!last) {
    const pwr0 = powerConnected.value ? currentBlePower.value : null
    points.value.push([Math.round(lat * 1e6) / 1e6, Math.round(lng * 1e6) / 1e6, ele, now, cad, hr, pwr0])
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
    if (last[2] !== null && segM >= 12) {
      const rawGrade = (ele - last[2]) / segM
      const clampedGrade = Math.max(-0.12, Math.min(0.2, rawGrade))
      currentGrade.value = currentGrade.value * 0.7 + clampedGrade * 0.3
    }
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

  const estW = estimateCyclingWatts(currentSpeedKmh.value, currentGrade.value, riderMassKg.value)
  const pwr = powerConnected.value ? currentBlePower.value : (estW > 0 ? estW : null)
  if (!powerConnected.value && estW > 0) {
    powerSum.value += estW
    powerSamples.value += 1
    if (estW > maxPower.value) maxPower.value = estW
  }

  points.value.push([Math.round(lat * 1e6) / 1e6, Math.round(lng * 1e6) / 1e6, ele, now, cad, hr, pwr])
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
    maxHr.value = 0
    hrSum.value = 0
    hrSamples.value = 0
    maxPower.value = 0
    powerSum.value = 0
    powerSamples.value = 0
    currentGrade.value = 0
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
  maxHr.value = 0
  hrSum.value = 0
  hrSamples.value = 0
  maxPower.value = 0
  powerSum.value = 0
  powerSamples.value = 0
  currentGrade.value = 0
  points.value = []
  redrawRoute(false)
  clearDraft()
}

onMounted(() => {
  bleSupported.value = isWebBluetoothSupported()
  refreshSavedDevices()
  riderMassKg.value = loadRiderMassKg()
  loadSavedLayout()
  loadSavedDraft()
  initMap()
  document.addEventListener('visibilitychange', onVisibilityChange)
})

onUnmounted(() => {
  if (tickTimer) clearInterval(tickTimer)
  if (resizeRaf) cancelAnimationFrame(resizeRaf)
  stopWatch()
  releaseWakeLock()
  bleConnected.value = false
  bleClient.disconnect()
  hrConnected.value = false
  hrClient.disconnect()
  powerConnected.value = false
  powerClient.disconnect()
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

        <div
          ref="mapEl"
          :style="mapCanvasStyle"
          :class="['map-canvas', { 'map-dark': mapTheme === 'dark' }]"
        />

        <!-- 上下拖拉調整地圖高度（雙擊可重設預設） -->
        <div
          :class="['map-resizer', { active: resizingMap }]"
          title="上下拖拉調整地圖大小（雙擊重設）"
          @pointerdown="startResizeMap"
          @dblclick="resetMapHeight"
        >
          <span class="resizer-pill" />
          <span class="resizer-hint">
            <template v-if="resizingMap">地圖高度 · {{ customMapHeight }}px</template>
            <template v-else>↕ 拉動調地圖大小</template>
          </span>
        </div>

        <p v-if="gpsError" class="gps-err">⚠ {{ gpsError }}</p>
      </div>

      <!-- 儀表板 + 控制列 -->
      <div class="hud-col">
        <div class="hud-card" :style="hudCardStyle">
          <div class="hud-head">
            <div class="hud-head-left">
              <span class="kicker">LIVE · {{ points.length }} pts</span>
              <button type="button" class="tip-ico-btn" title="操作提示" @click="tipOpen = true">?</button>
            </div>
            <div class="hud-badges">
              <span v-if="wakeLockActive" class="wake-badge" title="螢幕已防休眠">☀</span>
              <button
                type="button"
                :class="['ble-btn', { connected: bleConnected, unsupported: !bleSupported && !bleConnected }]"
                :disabled="bleConnecting"
                :title="bleConnected ? '點擊查看踏頻狀態或改名' : '連線藍牙踏頻感測器'"
                @click="onQuickCadenceClick"
              >
                <span class="ble-dot" />
                <template v-if="bleConnecting">連線中…</template>
                <template v-else-if="bleConnected">
                  {{ bleDisplayName }}<template v-if="bleBattery !== null"> · {{ bleBattery }}%</template>
                </template>
                <template v-else>⚡ 踏頻</template>
              </button>
              <button
                type="button"
                :class="['ble-btn mgr-btn', { connected: connectedSensorCount > 0 }]"
                title="管理踏頻、心率、功率計（記憶裝置／自訂車友名稱／封包診斷）"
                @click="sensorModalOpen = true"
              >
                <span v-if="hrConnected" class="mini-dot hr" />
                <span v-if="powerConnected" class="mini-dot pwr" />
                ⚙ 感測器<template v-if="connectedSensorCount > 0"> ({{ connectedSensorCount }})</template>
              </button>
            </div>
          </div>

          <!-- 單項數據放大模式：點擊任一格放大成超大看板，其餘 8 項以 4+4 排列 -->
          <template v-if="activeFocusItem">
            <button
              type="button"
              :class="['hero-metric', `tone-${activeFocusItem.tone}`, { 'hero-time': activeFocusItem.key === 'time' }]"
              title="點擊還原標準配置"
              @click="focusedMetric = null"
            >
              <div class="hero-top">
                <span class="hero-lbl">{{ activeFocusItem.label }}</span>
                <span class="hero-back">⤡ 還原</span>
              </div>
              <div class="hero-val">
                {{ activeFocusItem.value }}<small v-if="activeFocusItem.unit">{{ activeFocusItem.unit }}</small>
              </div>
            </button>

            <div class="hud-mini-4">
              <button
                v-for="m in otherMetricsTop"
                :key="m.key"
                type="button"
                :class="['metric mini', `tone-${m.tone}`, { 'mini-time': m.key === 'time' }]"
                @click="toggleFocusMetric(m.key)"
              >
                <span class="m-lbl">{{ m.label }}</span>
                <span class="m-val">{{ m.value }}<small v-if="m.unit">{{ m.unit }}</small></span>
              </button>
            </div>
            <div class="hud-mini-4">
              <button
                v-for="m in otherMetricsBottom"
                :key="m.key"
                type="button"
                :class="['metric mini', `tone-${m.tone}`, { 'mini-time': m.key === 'time' }]"
                @click="toggleFocusMetric(m.key)"
              >
                <span class="m-lbl">{{ m.label }}</span>
                <span class="m-val">{{ m.value }}<small v-if="m.unit">{{ m.unit }}</small></span>
              </button>
            </div>
          </template>

          <!-- 標準 3 + 3 + 3 配置（點擊任一格皆可放大） -->
          <template v-else>
            <div class="hud-primary">
              <button type="button" class="metric big" @click="toggleFocusMetric('time')">
                <span class="m-lbl">時間</span>
                <span class="m-val">{{ fmtDuration(totalSec) }}</span>
              </button>
              <button type="button" class="metric big tone-emerald" @click="toggleFocusMetric('speed')">
                <span class="m-lbl">即時</span>
                <span class="m-val">{{ currentSpeedKmh.toFixed(1) }}<small>km/h</small></span>
              </button>
              <button type="button" class="metric big" @click="toggleFocusMetric('distance')">
                <span class="m-lbl">距離</span>
                <span class="m-val">{{ fmtDistanceKm(distanceM) }}<small>km</small></span>
              </button>
            </div>

            <div class="hud-sensors">
              <button
                type="button"
                :class="['metric sensor', hrConnected || currentHr > 0 ? 'hr-active' : 'hr-idle']"
                @click="toggleFocusMetric('hr')"
              >
                <span class="m-lbl">❤ 心率</span>
                <span class="m-val">{{ hrConnected && currentHr > 0 ? currentHr : '--' }}<small>bpm</small></span>
              </button>
              <button
                type="button"
                :class="['metric sensor', bleConnected || currentCadence > 0 ? 'cadence' : 'cadence-idle']"
                @click="toggleFocusMetric('cadence')"
              >
                <span class="m-lbl">⚡ 踏頻</span>
                <span class="m-val">{{ bleConnected || currentCadence > 0 ? currentCadence : '--' }}<small>rpm</small></span>
              </button>
              <button
                type="button"
                :class="['metric sensor', powerConnected || estimatedPower > 0 ? 'pwr-active' : 'pwr-idle']"
                @click="toggleFocusMetric('power')"
              >
                <span class="m-lbl">{{ powerConnected ? '🔥 瓦數' : '🔥 瓦數(估)' }}</span>
                <span class="m-val">
                  {{ powerConnected ? currentBlePower : (estimatedPower > 0 ? `~${estimatedPower}` : '--') }}<small>W</small>
                </span>
              </button>
            </div>

            <div class="hud-sub">
              <button type="button" class="metric" @click="toggleFocusMetric('avgSpeed')">
                <span class="m-lbl">均速</span>
                <span class="m-val">{{ avgSpeedKmh.toFixed(1) }}<small>km/h</small></span>
              </button>
              <button type="button" class="metric" @click="toggleFocusMetric('maxSpeed')">
                <span class="m-lbl">極速</span>
                <span class="m-val">{{ maxSpeedKmh.toFixed(1) }}<small>km/h</small></span>
              </button>
              <button type="button" class="metric" @click="toggleFocusMetric('elevation')">
                <span class="m-lbl">爬升</span>
                <span class="m-val">{{ Math.round(elevationGainM) }}<small>m</small></span>
              </button>
            </div>
          </template>

          <!-- 上下拖拉調整資訊欄位大小（雙擊重設 100%） -->
          <div
            :class="['hud-resizer', { active: resizingHud }]"
            title="上下拖拉調整資訊欄大小（雙擊重設）"
            @pointerdown="startResizeHud"
            @dblclick="resetHudScale"
          >
            <span class="resizer-pill" />
            <span class="resizer-hint">
              <template v-if="resizingHud">資訊大小 · {{ Math.round(hudScale * 100) }}%</template>
              <template v-else>↕ 拉動調資訊大小</template>
            </span>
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
      </div>
    </div>

    <!-- 操作說明彈窗（點 ? 開啟） -->
    <Teleport to="body">
      <div v-if="tipOpen" class="modal-overlay" @click.self="tipOpen = false">
        <div class="save-modal tip-modal">
          <header class="modal-head">
            <div>
              <p class="kicker">CYCLING HUD GUIDE</p>
              <h3>即時騎乘小提示</h3>
            </div>
            <button type="button" class="ico-close" @click="tipOpen = false">×</button>
          </header>
          <div class="modal-body">
            <ul class="tip-list">
              <li><strong>單項放大顯示</strong>：直接點擊任一數據方塊（如即時速度、踏頻、心率），可放大成超大看板；再點一次即可還原。</li>
              <li><strong>自由調整大小</strong>：地圖底部與資訊欄底部都各有拖拉條，可分別上下拖拉調整高度與字體大小（雙擊即可重設預設）。</li>
              <li><strong>藍牙感測器與記憶改名</strong>：點右上角「⚙ 感測器」可連接踏頻（紅燈模式）、心率、功率計；連過的裝置會自動記在這支手機並可改名為車友名字，下次點「重連」只鎖定自己那顆不怕互搶。</li>
              <li><strong>即時瓦數（功率）</strong>：有連藍牙功率計時顯示精準瓦數；未連線時騎乘中會自動依速度、坡度與總重（可在 ⚙ 感測器調整）物理估算 <code>~W</code>。</li>
              <li><strong>防休眠與省電</strong>：錄製中已自動啟用螢幕常亮；若習慣放口袋鎖屏，建議用碼錶／App 錄完後切到「⬆ 匯入 GPX」。</li>
            </ul>
          </div>
          <footer class="modal-foot">
            <button type="button" class="btn-primary small" @click="tipOpen = false">知道了</button>
          </footer>
        </div>
      </div>
    </Teleport>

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
              <span v-if="avgHr > 0">均心率 <strong>{{ avgHr }}</strong> bpm</span>
              <span v-if="avgPower > 0">均瓦數 <strong>{{ avgPower }}</strong> W</span>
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
    <!-- 藍牙感測器管理彈窗（記憶裝置、改名、診斷、體重設定） -->
    <SensorManagerModal
      :open="sensorModalOpen"
      :ble-supported="bleSupported"
      :saved-devices="savedDevices"
      :cadence="cadenceLiveInfo"
      :hr="hrLiveInfo"
      :power="powerLiveInfo"
      :rider-mass-kg="riderMassKg"
      @close="sensorModalOpen = false"
      @connect="handleSensorConnect"
      @disconnect="handleSensorDisconnect"
      @rename="handleSensorRename"
      @remove="handleSensorRemove"
      @update-mass="handleUpdateMass"
    />
  </section>
</template>

<style scoped>
.live-wrap { display: flex; flex-direction: column; gap: 12px; max-width: 100%; overflow-x: hidden; }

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
.live-grid > * { min-width: 0; }
@media (max-width: 900px) {
  .live-grid { grid-template-columns: minmax(0, 1fr); }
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
.map-resizer {
  position: relative;
  z-index: 10;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  height: 24px;
  background: #141414;
  border-top: 1px solid rgba(255,255,255,.10);
  cursor: ns-resize;
  touch-action: none;
  user-select: none;
  transition: background .12s;
}
.map-resizer:hover, .map-resizer.active {
  background: rgba(0, 209, 138, .12);
}
.resizer-pill {
  width: 34px;
  height: 4px;
  border-radius: 999px;
  background: rgba(255,255,255,.32);
  transition: background .12s, width .12s;
}
.map-resizer.active .resizer-pill {
  width: 48px;
  background: var(--success);
}
.resizer-hint {
  font-size: 10px;
  letter-spacing: .06em;
  color: rgba(255,255,255,.46);
  font-family: 'JetBrains Mono', ui-monospace, monospace;
}
.map-resizer.active .resizer-hint {
  color: #34d399;
}
@media (max-width: 767px) {
  .live-wrap { gap: 8px; }
  .live-grid { gap: 8px; }
  .map-topbar { padding: 6px 8px; gap: 6px; }
  .gps-pill { padding: 3px 8px; font-size: 10.5px; }
  .theme-btn { padding: 3px 7px; font-size: 10.5px; }
  .locate-btn { width: 26px; height: 26px; font-size: 13px; }
  .map-canvas { height: clamp(205px, 33dvh, 320px); }
  .map-resizer { height: 26px; }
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
  --hud-k: 1;
  background: #121212;
  border: 1px solid rgba(255,255,255,.14);
  border-radius: var(--r-md);
  padding: 13px 14px 0;
  display: flex; flex-direction: column; gap: calc(9px * var(--hud-k));
  overflow: hidden;
}
.hud-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.hud-head-left { display: inline-flex; align-items: center; gap: 6px; min-width: 0; }
.tip-ico-btn {
  width: 19px; height: 19px;
  border-radius: 50%;
  border: 1px solid rgba(255,255,255,.22);
  background: rgba(255,255,255,.06);
  color: rgba(255,255,255,.72);
  font-size: 11px;
  font-weight: 700;
  line-height: 1;
  display: inline-grid;
  place-items: center;
  flex-shrink: 0;
  transition: background .12s, color .12s, border-color .12s;
}
.tip-ico-btn:hover { background: rgba(255,255,255,.16); color: #fff; border-color: rgba(255,255,255,.45); }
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
  display: inline-flex; align-items: center; gap: 4px;
  padding: 3px 8px;
  border-radius: 999px;
  font-size: 10.5px;
  font-weight: 600;
  letter-spacing: .02em;
  background: rgba(56, 189, 248, .12);
  border: 1px solid rgba(56, 189, 248, .42);
  color: #7dd3fc;
  white-space: nowrap;
  max-width: 130px;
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
.ble-btn.hr-btn {
  background: rgba(251, 113, 133, .12);
  border-color: rgba(251, 113, 133, .42);
  color: #fda4af;
}
.ble-btn.hr-btn:hover:not(:disabled) { background: rgba(251, 113, 133, .22); color: #ffe4e6; }
.ble-btn.hr-btn .ble-dot { background: rgba(253, 164, 175, .55); }
.ble-btn.hr-btn.connected {
  background: rgba(251, 113, 133, .22);
  border-color: #fb7185;
  color: #ffe4e6;
}
.ble-btn.hr-btn.connected .ble-dot {
  background: #fb7185;
  box-shadow: 0 0 6px #fb7185;
  animation: hr-beat 1.1s infinite;
}
@keyframes hr-beat {
  0%, 100% { transform: scale(1); opacity: 1; }
  35% { transform: scale(1.35); opacity: .9; }
}

.ble-btn.mgr-btn {
  background: rgba(255,255,255,.06);
  border-color: rgba(255,255,255,.20);
  color: rgba(255,255,255,.82);
}
.ble-btn.mgr-btn:hover { background: rgba(255,255,255,.14); color: #fff; }
.ble-btn.mgr-btn.connected {
  background: rgba(0, 209, 138, .14);
  border-color: rgba(0, 209, 138, .45);
  color: #6ee7b7;
}
.mini-dot { width: 5px; height: 5px; border-radius: 50%; flex-shrink: 0; }
.mini-dot.hr { background: #fb7185; box-shadow: 0 0 5px #fb7185; }
.mini-dot.pwr { background: #f59e0b; box-shadow: 0 0 5px #f59e0b; }

.metric.cadence {
  border-color: rgba(56, 189, 248, .42);
  background: rgba(56, 189, 248, .08);
}
.metric.cadence .m-lbl { color: #7dd3fc; }
.metric.cadence .m-val { color: #38bdf8; }
.metric.cadence-idle .m-lbl { color: rgba(125, 211, 252, .72); }
.metric.cadence-idle .m-val { color: rgba(255, 255, 255, .45); }

.metric.hr-active {
  border-color: rgba(251, 113, 133, .45);
  background: rgba(251, 113, 133, .08);
}
.metric.hr-active .m-lbl { color: #fda4af; }
.metric.hr-active .m-val { color: #fb7185; }
.metric.hr-idle .m-lbl { color: rgba(253, 164, 175, .72); }
.metric.hr-idle .m-val { color: rgba(255, 255, 255, .45); }

.metric.pwr-active {
  border-color: rgba(245, 158, 11, .45);
  background: rgba(245, 158, 11, .08);
}
.metric.pwr-active .m-lbl { color: #fcd34d; }
.metric.pwr-active .m-val { color: #f59e0b; }
.metric.pwr-idle .m-lbl { color: rgba(252, 211, 77, .72); }
.metric.pwr-idle .m-val { color: rgba(255, 255, 255, .45); }

.hud-primary {
  display: grid;
  grid-template-columns: 1.2fr 1fr 1fr;
  gap: 7px;
}
.hud-sensors {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 7px;
}
.hud-sub {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 7px;
}
.metric {
  min-width: 0;
  width: 100%;
  background: #090909;
  border: 1px solid rgba(255,255,255,.10);
  border-radius: var(--r-sm);
  padding: calc(10px * var(--hud-k)) 10px;
  display: flex; flex-direction: column; gap: calc(3px * var(--hud-k));
  text-align: left;
  cursor: pointer;
  transition: border-color .12s, background .12s, transform .06s;
}
.metric:hover { border-color: rgba(255,255,255,.28); }
.metric:active { transform: scale(.97); }
.metric.big { padding: calc(11px * var(--hud-k)) 10px; }
.metric.tone-emerald { border-color: rgba(0, 209, 138, .28); }
.metric.tone-emerald .m-val { color: #34d399; }
.metric.sensor {
  align-items: center;
  text-align: center;
  padding: calc(10px * var(--hud-k)) 6px;
}
.metric.sensor .m-lbl { font-size: min(calc(10.5px * var(--hud-k)), 14px); }
.metric.sensor .m-val { font-size: min(calc(20px * var(--hud-k)), 28px); }
.m-lbl { font-size: min(calc(10.5px * var(--hud-k)), 14px); color: rgba(255,255,255,.60); letter-spacing: .06em; }
.m-val {
  font-family: 'JetBrains Mono', ui-monospace, monospace;
  font-size: min(calc(18px * var(--hud-k)), 26px);
  font-weight: 600;
  color: var(--tx-1);
  line-height: 1.1;
  white-space: nowrap;
}
.metric.big .m-val { font-size: min(calc(20px * var(--hud-k)), 26px); }
.m-val small { font-size: min(calc(10px * var(--hud-k)), 13px); font-weight: 400; color: rgba(255,255,255,.55); margin-left: 2px; }

/* 資訊欄底部拖拉條 */
.hud-resizer {
  margin: 2px -14px 0;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  height: 24px;
  background: #151515;
  border-top: 1px solid rgba(255,255,255,.09);
  cursor: ns-resize;
  touch-action: none;
  user-select: none;
  transition: background .12s;
}
.hud-resizer:hover, .hud-resizer.active { background: rgba(56, 189, 248, .12); }
.hud-resizer.active .resizer-pill { width: 48px; background: #38bdf8; }
.hud-resizer.active .resizer-hint { color: #7dd3fc; }

/* 單項數據放大看板 */
.hero-metric {
  width: 100%;
  background: #090909;
  border: 1px solid rgba(255,255,255,.22);
  border-radius: var(--r-md);
  padding: calc(12px * var(--hud-k)) 16px calc(15px * var(--hud-k));
  display: flex;
  flex-direction: column;
  gap: calc(6px * var(--hud-k));
  text-align: left;
  cursor: pointer;
  transition: transform .06s, border-color .12s;
}
.hero-metric:active { transform: scale(.985); }
.hero-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.hero-lbl {
  font-size: min(calc(13px * var(--hud-k)), 18px);
  font-weight: 600;
  letter-spacing: .08em;
  color: rgba(255,255,255,.72);
}
.hero-back {
  font-size: 10.5px;
  color: rgba(255,255,255,.48);
  padding: 2px 7px;
  border-radius: 999px;
  border: 1px solid rgba(255,255,255,.14);
}
.hero-val {
  font-family: 'JetBrains Mono', ui-monospace, monospace;
  font-size: min(calc(48px * var(--hud-k)), 15.5vw, 72px);
  font-weight: 700;
  line-height: 1.02;
  color: var(--tx-1);
  text-align: center;
  white-space: nowrap;
  overflow: hidden;
}
.hero-metric.hero-time .hero-val {
  font-size: min(calc(42px * var(--hud-k)), 13vw, 62px);
}
.hero-val small {
  font-size: min(calc(16px * var(--hud-k)), 4.5vw, 22px);
  font-weight: 500;
  color: rgba(255,255,255,.58);
  margin-left: 6px;
}
.hero-metric.tone-emerald { border-color: rgba(0, 209, 138, .5); background: rgba(0, 209, 138, .07); }
.hero-metric.tone-emerald .hero-lbl, .hero-metric.tone-emerald .hero-val { color: #34d399; }
.hero-metric.tone-hr { border-color: rgba(251, 113, 133, .55); background: rgba(251, 113, 133, .08); }
.hero-metric.tone-hr .hero-lbl { color: #fda4af; }
.hero-metric.tone-hr .hero-val { color: #fb7185; }
.hero-metric.tone-hr-idle .hero-lbl { color: rgba(253, 164, 175, .75); }
.hero-metric.tone-cad { border-color: rgba(56, 189, 248, .55); background: rgba(56, 189, 248, .08); }
.hero-metric.tone-cad .hero-lbl { color: #7dd3fc; }
.hero-metric.tone-cad .hero-val { color: #38bdf8; }
.hero-metric.tone-cad-idle .hero-lbl { color: rgba(125, 211, 252, .75); }
.hero-metric.tone-pwr { border-color: rgba(245, 158, 11, .55); background: rgba(245, 158, 11, .08); }
.hero-metric.tone-pwr .hero-lbl { color: #fcd34d; }
.hero-metric.tone-pwr .hero-val { color: #f59e0b; }
.hero-metric.tone-pwr-idle .hero-lbl { color: rgba(252, 211, 77, .75); }

.hud-mini-4 { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 6px; }
.metric.mini { padding: calc(7px * var(--hud-k)) 4px; align-items: center; text-align: center; gap: 2px; overflow: hidden; }
.metric.mini .m-lbl { font-size: min(calc(9.5px * var(--hud-k)), 12.5px); }
.metric.mini .m-val { font-size: min(calc(14px * var(--hud-k)), 3.7vw, 18px); }
.metric.mini.mini-time .m-val { font-size: min(calc(12.5px * var(--hud-k)), 3.2vw, 16px); }
.metric.mini .m-val small { font-size: 8.5px; }
.metric.mini.tone-hr .m-val { color: #fb7185; }
.metric.mini.tone-cad .m-val { color: #38bdf8; }
.metric.mini.tone-pwr .m-val { color: #f59e0b; }
.metric.mini.tone-hr-idle .m-val, .metric.mini.tone-cad-idle .m-val, .metric.mini.tone-pwr-idle .m-val { color: rgba(255,255,255,.45); }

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
  .hud-col { gap: 8px; }
  .hud-card { padding: 10px 10px 0; gap: calc(7px * var(--hud-k)); }
  .hud-resizer { margin: 2px -10px 0; height: 26px; }
  .hud-primary { grid-template-columns: 1.24fr minmax(0, 1fr) minmax(0, 1fr); gap: 6px; }
  .metric.big { padding: calc(10px * var(--hud-k)) 5px; gap: calc(4px * var(--hud-k)); align-items: center; text-align: center; overflow: hidden; }
  .metric.big .m-lbl { font-size: min(calc(10.5px * var(--hud-k)), 14px); }
  .metric.big .m-val { font-size: min(calc(18px * var(--hud-k)), 4.8vw, 22px); }
  .metric.big .m-val small { font-size: min(calc(9.5px * var(--hud-k)), 12px); }
  .hud-sensors { grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 6px; }
  .metric.sensor { padding: calc(9px * var(--hud-k)) 4px; gap: calc(3px * var(--hud-k)); overflow: hidden; }
  .metric.sensor .m-lbl { font-size: min(calc(10px * var(--hud-k)), 13.5px); }
  .metric.sensor .m-val { font-size: min(calc(19px * var(--hud-k)), 5.4vw, 26px); }
  .hud-sub { grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 6px; }
  .hud-sub .metric { padding: calc(9px * var(--hud-k)) 4px; align-items: center; text-align: center; gap: calc(3px * var(--hud-k)); overflow: hidden; }
  .hud-sub .m-lbl { font-size: min(calc(10.5px * var(--hud-k)), 14px); }
  .hud-sub .m-val { font-size: min(calc(18px * var(--hud-k)), 5.2vw, 24px); }
  .hud-sub .m-val small { font-size: min(calc(9.5px * var(--hud-k)), 12px); }
  .ctrl-btn { height: 48px; font-size: 15.5px; }
}

.tip-list {
  margin: 0;
  padding-left: 18px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  font-size: 13px;
  line-height: 1.65;
  color: rgba(255,255,255,.82);
}
.tip-list strong { color: var(--tx-1); }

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
