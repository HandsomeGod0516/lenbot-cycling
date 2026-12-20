/**
 * 標準藍牙自行車功率計 (BLE Cycling Power Service, UUID 0x1818) 連線模組
 * 相容：Magene PES P505 / P325、Favero Assioma、Garmin Rally、Stages、4iiii、Wahoo 等標準 BLE 功率計。
 *
 * GATT 規範：
 *   - Service 0x1818 (cycling_power)
 *     - Characteristic 0x2A63 (cycling_power_measurement)
 *       - Bytes 0-1: uint16 LE flags
 *       - Bytes 2-3: int16 LE instantaneous power (Watts)
 *       - 若 flags bit5 (0x0020) = 1，還內含曲柄迴轉數（可順便讀踏頻！）
 */
import { toDataView, dataViewToHex, tryGetAuthorizedDevice, type BleConnectTarget } from './bleStorage'

const POWER_SERVICE_UUID = '00001818-0000-1000-8000-00805f9b34fb'
const POWER_MEASUREMENT_UUID = '00002a63-0000-1000-8000-00805f9b34fb'
const BATTERY_SERVICE_UUID = '0000180f-0000-1000-8000-00805f9b34fb'
const BATTERY_LEVEL_UUID = '00002a19-0000-1000-8000-00805f9b34fb'

async function getServiceCompat(server: any, uuids: Array<string | number>) {
  let lastErr: any = null
  for (const u of uuids) {
    try { return await server.getPrimaryService(u) } catch (e) { lastErr = e }
  }
  throw lastErr || new Error('找不到藍牙功率服務 (0x1818)')
}

async function getCharCompat(service: any, uuids: Array<string | number>) {
  let lastErr: any = null
  for (const u of uuids) {
    try { return await service.getCharacteristic(u) } catch (e) { lastErr = e }
  }
  throw lastErr || new Error('找不到藍牙功率特徵值 (0x2A63)')
}

export interface BlePowerCallbacks {
  onWatts: (watts: number) => void
  onCadenceFromPower?: (rpm: number) => void
  onBattery?: (pct: number | null) => void
  onPacket?: (info: { packets: number; lastHex: string }) => void
  onStatus: (state: { connected: boolean; deviceId: string; deviceName: string }) => void
  onError?: (msg: string) => void
}

export class BlePowerClient {
  private device: any = null
  private char: any = null
  private lastSignalMs = 0
  private packetCount = 0
  private prevCrankRevs: number | null = null
  private prevCrankTime: number | null = null
  private idleTimer: ReturnType<typeof setInterval> | null = null
  private cb: BlePowerCallbacks

  constructor(cb: BlePowerCallbacks) {
    this.cb = cb
  }

  async connect(target?: BleConnectTarget): Promise<boolean> {
    if (typeof navigator === 'undefined' || typeof (navigator as any).bluetooth?.requestDevice !== 'function') {
      this.cb.onError?.('此瀏覽器不支援網頁藍牙。iPhone 請使用 Bluefy；Android 請用 Chrome。')
      return false
    }

    try {
      const bt = (navigator as any).bluetooth
      let device = await tryGetAuthorizedDevice(target?.id)

      if (!device) {
        const filters = target?.rawName
          ? [{ name: target.rawName }]
          : [
              { services: [POWER_SERVICE_UUID] },
              { namePrefix: 'PES' },
              { namePrefix: 'P505' },
              { namePrefix: 'P325' },
              { namePrefix: 'Magene' },
              { namePrefix: 'MAGENE' },
              { namePrefix: 'Assioma' },
              { namePrefix: 'Stages' },
              { namePrefix: '4iiii' },
              { namePrefix: 'Rally' },
              { namePrefix: 'Vector' },
              { namePrefix: 'KICKR' },
              { namePrefix: 'Tacx' },
              { namePrefix: 'PWR' },
            ]
        device = await bt.requestDevice({
          filters,
          optionalServices: [POWER_SERVICE_UUID, BATTERY_SERVICE_UUID],
        })
      }

      this.device = device
      device.addEventListener('gattserverdisconnected', this.handleDisconnected)

      const server = await device.gatt.connect()
      const service = await getServiceCompat(server, [POWER_SERVICE_UUID, 'cycling_power', 0x1818])
      const char = await getCharCompat(service, [POWER_MEASUREMENT_UUID, 'cycling_power_measurement', 0x2a63])
      this.char = char

      this.packetCount = 0
      this.prevCrankRevs = null
      this.prevCrankTime = null
      this.lastSignalMs = Date.now()

      char.addEventListener('characteristicvaluechanged', this.handleMeasurement)
      await char.startNotifications()

      try {
        const batSvc = await getServiceCompat(server, [BATTERY_SERVICE_UUID, 'battery_service', 0x180f])
        const batChar = await getCharCompat(batSvc, [BATTERY_LEVEL_UUID, 'battery_level', 0x2a19])
        const batVal = toDataView(await batChar.readValue())
        if (batVal && batVal.byteLength >= 1) {
          this.cb.onBattery?.(batVal.getUint8(0))
        }
      } catch {
        this.cb.onBattery?.(null)
      }

      this.startIdleWatch()
      this.cb.onStatus({
        connected: true,
        deviceId: device.id || '',
        deviceName: device.name || 'BLE 功率計',
      })
      return true
    } catch (e: any) {
      if (e?.name === 'NotFoundError') return false
      this.cb.onError?.(`功率計藍牙連線失敗：${e?.message || '請踩動曲柄喚醒功率計後再試'}`)
      return false
    }
  }

  disconnect() {
    this.stopIdleWatch()
    if (this.char) {
      try { this.char.removeEventListener('characteristicvaluechanged', this.handleMeasurement) } catch {}
      try { this.char.stopNotifications() } catch {}
      this.char = null
    }
    if (this.device) {
      try { this.device.removeEventListener('gattserverdisconnected', this.handleDisconnected) } catch {}
      try {
        if (this.device.gatt?.connected) this.device.gatt.disconnect()
      } catch {}
      this.device = null
    }
    this.prevCrankRevs = null
    this.prevCrankTime = null
    this.cb.onWatts(0)
    this.cb.onBattery?.(null)
    this.cb.onStatus({ connected: false, deviceId: '', deviceName: '' })
  }

  private handleDisconnected = () => {
    this.stopIdleWatch()
    this.prevCrankRevs = null
    this.prevCrankTime = null
    this.cb.onWatts(0)
    this.cb.onBattery?.(null)
    this.cb.onStatus({ connected: false, deviceId: '', deviceName: '' })
  }

  private startIdleWatch() {
    this.stopIdleWatch()
    this.idleTimer = setInterval(() => {
      if (Date.now() - this.lastSignalMs > 3800) {
        this.cb.onWatts(0)
      }
    }, 1000)
  }

  private stopIdleWatch() {
    if (this.idleTimer) {
      clearInterval(this.idleTimer)
      this.idleTimer = null
    }
  }

  private handleMeasurement = (event: any) => {
    const dv = toDataView(event?.target?.value)
    if (!dv || dv.byteLength < 4) return

    this.packetCount += 1
    this.cb.onPacket?.({ packets: this.packetCount, lastHex: dataViewToHex(dv) })

    const flags = dv.getUint16(0, true)
    const rawWatts = dv.getInt16(2, true)
    const watts = Math.max(0, Math.min(2500, rawWatts))
    this.lastSignalMs = Date.now()
    this.cb.onWatts(watts)

    // 若功率計封包內同時帶有曲柄迴轉數（bit 5 = 0x0020），順便解析踏頻
    if (this.cb.onCadenceFromPower && (flags & 0x0020) !== 0) {
      let offset = 4
      if (flags & 0x0001) offset += 1 // Pedal Power Balance
      if (flags & 0x0004) offset += 2 // Accumulated Torque
      if (flags & 0x0010) offset += 6 // Wheel Revolution Data
      if (dv.byteLength >= offset + 4) {
        const crankRevs = dv.getUint16(offset, true)
        const crankTime = dv.getUint16(offset + 2, true)
        if (this.prevCrankRevs !== null && this.prevCrankTime !== null) {
          const dRevs = (crankRevs - this.prevCrankRevs + 65536) % 65536
          const dTicks = (crankTime - this.prevCrankTime + 65536) % 65536
          if (dRevs > 0 && dTicks > 0) {
            const rpm = Math.round((dRevs / (dTicks / 1024)) * 60)
            if (rpm >= 1 && rpm <= 240) this.cb.onCadenceFromPower(rpm)
          }
        }
        this.prevCrankRevs = crankRevs
        this.prevCrankTime = crankTime
      }
    }
  }
}
