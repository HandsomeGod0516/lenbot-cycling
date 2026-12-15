/**
 * 標準藍牙心率廣播感測器 (BLE Heart Rate Service, UUID 0x180D) 連線模組
 * 相容：Apple Watch 心率廣播 App（HeartCast / ECHO / BlueHeart 等）、
 *       Garmin / Coros / Amazfit 手錶心率廣播、Polar / Magene / Coospo 心率帶。
 *
 * GATT 規範：
 *   - Service 0x180D (heart_rate)
 *     - Characteristic 0x2A37 (heart_rate_measurement)
 *       - Byte 0 flags: bit0 = 0 → uint8 BPM at offset 1; bit0 = 1 → uint16 LE BPM at offset 1
 *   - Optional Service 0x180F (battery_service)
 *     - Characteristic 0x2A19 (battery_level): uint8 (0..100%)
 */

const HR_SERVICE = 0x180d
const HR_MEASUREMENT = 0x2a37
const BATTERY_SERVICE = 0x180f
const BATTERY_LEVEL = 0x2a19

export interface BleHeartRateCallbacks {
  onBpm: (bpm: number) => void
  onBattery?: (pct: number | null) => void
  onStatus: (state: { connected: boolean; deviceName: string }) => void
  onError?: (msg: string) => void
}

export function isWebBluetoothHrSupported(): boolean {
  return typeof navigator !== 'undefined' && typeof (navigator as any).bluetooth?.requestDevice === 'function'
}

export class BleHeartRateClient {
  private device: any = null
  private char: any = null
  private lastSignalMs = 0
  private staleTimer: ReturnType<typeof setInterval> | null = null
  private cb: BleHeartRateCallbacks

  constructor(cb: BleHeartRateCallbacks) {
    this.cb = cb
  }

  async connect(): Promise<boolean> {
    if (!isWebBluetoothHrSupported()) {
      this.cb.onError?.('此瀏覽器不支援網頁藍牙。iPhone 請使用免費的 Bluefy 瀏覽器開啟本站；Android 請用 Chrome。')
      return false
    }

    try {
      const bt = (navigator as any).bluetooth
      const device = await bt.requestDevice({
        filters: [{ services: [HR_SERVICE] }],
        optionalServices: [BATTERY_SERVICE],
      })

      this.device = device
      device.addEventListener('gattserverdisconnected', this.handleDisconnected)

      const server = await device.gatt.connect()
      const service = await server.getPrimaryService(HR_SERVICE)
      const char = await service.getCharacteristic(HR_MEASUREMENT)
      this.char = char

      this.lastSignalMs = Date.now()
      char.addEventListener('characteristicvaluechanged', this.handleMeasurement)
      await char.startNotifications()

      try {
        const batSvc = await server.getPrimaryService(BATTERY_SERVICE)
        const batChar = await batSvc.getCharacteristic(BATTERY_LEVEL)
        const batVal: DataView = await batChar.readValue()
        if (batVal.byteLength >= 1) {
          this.cb.onBattery?.(batVal.getUint8(0))
        }
      } catch {
        this.cb.onBattery?.(null)
      }

      this.startStaleWatch()
      this.cb.onStatus({ connected: true, deviceName: device.name || '心率感測器' })
      return true
    } catch (e: any) {
      if (e?.name === 'NotFoundError') return false
      this.cb.onError?.(e?.message || '心率藍牙連線失敗，請確認手錶已開啟「心率廣播」後再試')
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
    this.cb.onBpm(0)
    this.cb.onBattery?.(null)
    this.cb.onStatus({ connected: false, deviceName: '' })
  }

  private handleDisconnected = () => {
    this.stopStaleWatch()
    this.cb.onBpm(0)
    this.cb.onBattery?.(null)
    this.cb.onStatus({ connected: false, deviceName: '' })
  }

  private startStaleWatch() {
    this.stopStaleWatch()
    this.staleTimer = setInterval(() => {
      // 超過 8 秒完全沒收到心率封包時歸零提示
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
    const dv: DataView | undefined = event?.target?.value
    if (!dv || dv.byteLength < 2) return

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
