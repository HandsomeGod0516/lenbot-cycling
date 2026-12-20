/**
 * 標準藍牙心率廣播感測器 (BLE Heart Rate Service, UUID 0x180D) 連線模組
 * 相容：Apple Watch 心率廣播 App、Garmin / Coros / Amazfit 手錶心率廣播、Polar / Magene / Coospo 心率帶。
 */
import { toDataView, dataViewToHex, tryGetAuthorizedDevice, type BleConnectTarget } from './bleStorage'

const HR_SERVICE_UUID = '0000180d-0000-1000-8000-00805f9b34fb'
const HR_MEASUREMENT_UUID = '00002a37-0000-1000-8000-00805f9b34fb'
const BATTERY_SERVICE_UUID = '0000180f-0000-1000-8000-00805f9b34fb'
const BATTERY_LEVEL_UUID = '00002a19-0000-1000-8000-00805f9b34fb'

async function getServiceCompat(server: any, uuids: Array<string | number>) {
  let lastErr: any = null
  for (const u of uuids) {
    try { return await server.getPrimaryService(u) } catch (e) { lastErr = e }
  }
  throw lastErr || new Error('找不到藍牙心率服務 (0x180D)')
}

async function getCharCompat(service: any, uuids: Array<string | number>) {
  let lastErr: any = null
  for (const u of uuids) {
    try { return await service.getCharacteristic(u) } catch (e) { lastErr = e }
  }
  throw lastErr || new Error('找不到藍牙心率特徵值 (0x2A37)')
}

export interface BleHeartRateCallbacks {
  onBpm: (bpm: number) => void
  onBattery?: (pct: number | null) => void
  onPacket?: (info: { packets: number; lastHex: string }) => void
  onStatus: (state: { connected: boolean; deviceId: string; deviceName: string }) => void
  onError?: (msg: string) => void
}

export function isWebBluetoothHrSupported(): boolean {
  return typeof navigator !== 'undefined' && typeof (navigator as any).bluetooth?.requestDevice === 'function'
}

export class BleHeartRateClient {
  private device: any = null
  private char: any = null
  private lastSignalMs = 0
  private packetCount = 0
  private staleTimer: ReturnType<typeof setInterval> | null = null
  private cb: BleHeartRateCallbacks

  constructor(cb: BleHeartRateCallbacks) {
    this.cb = cb
  }

  async connect(target?: BleConnectTarget): Promise<boolean> {
    if (!isWebBluetoothHrSupported()) {
      this.cb.onError?.('此瀏覽器不支援網頁藍牙。iPhone 請使用免費的 Bluefy 瀏覽器開啟本站；Android 請用 Chrome。')
      return false
    }

    try {
      const bt = (navigator as any).bluetooth
      let device = await tryGetAuthorizedDevice(target?.id)

      if (!device) {
        const filters = target?.rawName
          ? [{ name: target.rawName }]
          : [
              { services: [HR_SERVICE_UUID] },
              { namePrefix: 'HR' },
              { namePrefix: 'H3' },
              { namePrefix: 'H6' },
              { namePrefix: 'H8' },
              { namePrefix: 'Magene' },
              { namePrefix: 'Polar' },
              { namePrefix: 'Wahoo' },
              { namePrefix: 'TICKR' },
              { namePrefix: 'Garmin' },
              { namePrefix: 'Coospo' },
            ]
        device = await bt.requestDevice({
          filters,
          optionalServices: [HR_SERVICE_UUID, BATTERY_SERVICE_UUID],
        })
      }

      this.device = device
      device.addEventListener('gattserverdisconnected', this.handleDisconnected)

      const server = await device.gatt.connect()
      const service = await getServiceCompat(server, [HR_SERVICE_UUID, 'heart_rate', 0x180d])
      const char = await getCharCompat(service, [HR_MEASUREMENT_UUID, 'heart_rate_measurement', 0x2a37])
      this.char = char

      this.packetCount = 0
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

      this.startStaleWatch()
      this.cb.onStatus({
        connected: true,
        deviceId: device.id || '',
        deviceName: device.name || '心率感測器',
      })
      return true
    } catch (e: any) {
      if (e?.name === 'NotFoundError') return false
      this.cb.onError?.(`心率藍牙連線失敗：${e?.message || '請確認裝置已開啟心率廣播後再試'}`)
      return false
    }
  }

  disconnect() {
    this.stopStaleWatch()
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
    this.packetCount = 0
    this.cb.onBpm(0)
    this.cb.onBattery?.(null)
    this.cb.onStatus({ connected: false, deviceId: '', deviceName: '' })
  }

  private handleDisconnected = () => {
    this.stopStaleWatch()
    this.packetCount = 0
    this.cb.onBpm(0)
    this.cb.onBattery?.(null)
    this.cb.onStatus({ connected: false, deviceId: '', deviceName: '' })
  }

  private startStaleWatch() {
    this.stopStaleWatch()
    this.staleTimer = setInterval(() => {
      if (Date.now() - this.lastSignalMs > 8000) {
        this.cb.onBpm(0)
      }
    }, 2000)
  }

  private stopStaleWatch() {
    if (this.staleTimer) {
      clearInterval(this.staleTimer)
      this.staleTimer = null
    }
  }

  private handleMeasurement = (event: any) => {
    const dv = toDataView(event?.target?.value ?? this.char?.value)
    if (!dv || dv.byteLength < 2) return

    this.packetCount += 1
    this.cb.onPacket?.({ packets: this.packetCount, lastHex: dataViewToHex(dv) })

    const flags = dv.getUint8(0)
    const is16Bit = (flags & 0x01) !== 0
    if (is16Bit && dv.byteLength < 3) return

    const bpm = is16Bit ? dv.getUint16(1, true) : dv.getUint8(1)
    if (bpm >= 30 && bpm <= 240) {
      this.lastSignalMs = Date.now()
      this.cb.onBpm(bpm)
    }
  }
}
