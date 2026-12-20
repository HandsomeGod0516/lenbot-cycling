/**
 * 各別手機本機藍牙感測器記憶與別名管理（localStorage）
 * + Bluefy / Chrome 跨瀏覽器 DataView 正規化工具
 * + 物理估算瓦數（無實體功率計時使用）
 */

export type BleSensorType = 'cadence' | 'hr' | 'power'

export interface SavedBleDevice {
  id: string
  rawName: string
  alias: string
  type: BleSensorType
  lastConnectedAt: number
}

export interface BleConnectTarget {
  id?: string
  rawName?: string
}

const DEVICES_KEY = 'lenbot_cycling_ble_devices_v1'
const RIDER_MASS_KEY = 'lenbot_cycling_rider_mass_v1'

/** 安全把 Bluefy / Chrome 回傳的 characteristic value 轉成標準 DataView */
export function toDataView(raw: any): DataView | null {
  if (!raw) return null
  if (raw instanceof DataView) return raw
  if (raw instanceof ArrayBuffer) return new DataView(raw)
  if (ArrayBuffer.isView(raw)) {
    return new DataView(raw.buffer, raw.byteOffset, raw.byteLength)
  }
  if (raw.buffer instanceof ArrayBuffer) {
    const offset = typeof raw.byteOffset === 'number' ? raw.byteOffset : 0
    const len = typeof raw.byteLength === 'number' ? raw.byteLength : raw.buffer.byteLength - offset
    return new DataView(raw.buffer, offset, len)
  }
  if (Array.isArray(raw) || (typeof raw.length === 'number' && raw.length > 0)) {
    try {
      const u8 = new Uint8Array(raw)
      return new DataView(u8.buffer)
    } catch {
      return null
    }
  }
  return null
}

/** 將 DataView 轉成十六進位字串供感測器診斷顯示 */
export function dataViewToHex(dv: DataView): string {
  const bytes: string[] = []
  for (let i = 0; i < Math.min(dv.byteLength, 12); i++) {
    bytes.push(dv.getUint8(i).toString(16).padStart(2, '0'))
  }
  return bytes.join(' ')
}

/** 若瀏覽器支援 bluetooth.getDevices()，嘗試直接取回先前授權的裝置（免開選單） */
export async function tryGetAuthorizedDevice(deviceId?: string): Promise<any | null> {
  if (!deviceId || typeof navigator === 'undefined') return null
  const bt = (navigator as any).bluetooth
  if (typeof bt?.getDevices !== 'function') return null
  try {
    const list = await bt.getDevices()
    if (!Array.isArray(list)) return null
    return list.find((d: any) => d?.id === deviceId) || null
  } catch {
    return null
  }
}

export function loadSavedDevices(): SavedBleDevice[] {
  try {
    const raw = localStorage.getItem(DEVICES_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter((x: any) => x && typeof x.id === 'string' && typeof x.type === 'string')
      .sort((a: SavedBleDevice, b: SavedBleDevice) => (b.lastConnectedAt || 0) - (a.lastConnectedAt || 0))
  } catch {
    return []
  }
}

function writeSavedDevices(list: SavedBleDevice[]) {
  try {
    localStorage.setItem(DEVICES_KEY, JSON.stringify(list.slice(0, 24)))
  } catch { /* quota ignore */ }
}

/** 連線成功後自動記住此感測器（若已改過自訂名稱則完整保留） */
export function rememberDevice(type: BleSensorType, id: string, rawName: string): SavedBleDevice {
  const cleanName = (rawName || '').trim() || (type === 'cadence' ? 'BLE 踏頻器' : type === 'hr' ? '心率感測器' : 'BLE 功率計')
  const keyId = id || `${type}:${cleanName}`
  const list = loadSavedDevices()
  const idx = list.findIndex(d => d.type === type && (d.id === keyId || (cleanName && d.rawName === cleanName)))
  const now = Date.now()
  let saved: SavedBleDevice
  if (idx !== -1) {
    const prev = list[idx]!
    saved = {
      ...prev,
      id: keyId,
      rawName: cleanName || prev.rawName,
      lastConnectedAt: now,
    }
    list.splice(idx, 1)
  } else {
    saved = {
      id: keyId,
      rawName: cleanName,
      alias: '',
      type,
      lastConnectedAt: now,
    }
  }
  list.unshift(saved)
  writeSavedDevices(list)
  return saved
}

export function renameSavedDevice(type: BleSensorType, id: string, alias: string): SavedBleDevice[] {
  const list = loadSavedDevices()
  const target = list.find(d => d.type === type && d.id === id)
  if (target) {
    target.alias = alias.trim().slice(0, 32)
    writeSavedDevices(list)
  }
  return list
}

export function removeSavedDevice(type: BleSensorType, id: string): SavedBleDevice[] {
  const list = loadSavedDevices().filter(d => !(d.type === type && d.id === id))
  writeSavedDevices(list)
  return list
}

export function getDeviceDisplayName(type: BleSensorType, id: string, rawName: string): string {
  const list = loadSavedDevices()
  const found = list.find(d => d.type === type && (d.id === id || (rawName && d.rawName === rawName)))
  if (found?.alias) return found.alias
  return rawName || found?.rawName || (type === 'cadence' ? 'BLE 踏頻器' : type === 'hr' ? '心率感測器' : 'BLE 功率計')
}

export function loadRiderMassKg(): number {
  try {
    const v = Number(localStorage.getItem(RIDER_MASS_KEY))
    if (Number.isFinite(v) && v >= 35 && v <= 180) return Math.round(v)
  } catch { /* ignore */ }
  return 78 // 預設騎士 + 單車總重 78 kg
}

export function saveRiderMassKg(kg: number) {
  try {
    const clamped = Math.round(Math.max(35, Math.min(180, kg)))
    localStorage.setItem(RIDER_MASS_KEY, String(clamped))
  } catch { /* ignore */ }
}

/**
 * 依公路車物理模型估算即時輸出瓦數（當未連線實體藍牙功率計時使用）
 * P = (F_roll + F_gravity + F_aero) * v / drivetrain_eff
 */
export function estimateCyclingWatts(speedKmh: number, gradeRatio = 0, totalMassKg = 78): number {
  if (!Number.isFinite(speedKmh) || speedKmh < 1.5) return 0
  const v = speedKmh / 3.6 // m/s
  const g = 9.80665
  const crr = 0.005        // 公路胎滾動阻力係數
  const rho = 1.225        // 空氣密度 kg/m^3
  const cda = 0.36         // 握上把等效迎風面積 m^2
  const eff = 0.97         // 傳動效率
  const clampedGrade = Math.max(-0.15, Math.min(0.25, gradeRatio))

  const fRoll = crr * totalMassKg * g
  const fGrav = totalMassKg * g * clampedGrade
  const fAero = 0.5 * rho * cda * v * v
  const watts = ((fRoll + fGrav + fAero) * v) / eff
  if (!Number.isFinite(watts) || watts <= 0) return 0
  return Math.round(Math.min(1500, watts))
}
