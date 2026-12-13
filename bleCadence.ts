/**
 * 標準藍牙自行車踏頻感測器 (BLE Cycling Speed and Cadence, UUID 0x1816) 連線模組
 * 相容：邁金 Magene S3+ / S314、Coospo、XOSS、Garmin、Wahoo、Bryton 等所有標準 BLE 踏頻器。
 *
 * GATT 規範：
 *   - Service 0x1816 (cycling_speed_and_cadence)
 *     - Characteristic 0x2A5B (csc_measurement)
 *       - Byte 0 flags: bit0=Wheel(6B), bit1=Crank(4B: uint16 crankRevs + uint16 lastCrankEventTime[1/1024s])
 *   - Optional Service 0x180F (battery_service)
 *     - Characteristic 0x2A19 (battery_level): uint8 (0..100%)
 */

const CSC_SERVICE = 0x1816
const CSC_MEASUREMENT = 0x2a5b
const BATTERY_SERVICE = 0x180f
const BATTERY_LEVEL = 0x2a19

export interface BleCadenceCallbacks {
  onRpm: (rpm: number) => void
  onBattery?: (pct: number | null) => void
  onStatus: (state: { connected: boolean; deviceName: string }) => void
  onError?: (msg: string) => void
}

export function isWebBluetoothSupported(): boolean {
  return typeof navigator !== 'undefined' && typeof (navigator as any).bluetooth?.requestDevice === 'function'
}

export class BleCadenceClient {
  private device: any = null
  private char: any = null
  private prevRevs: number | null = null
  private prevTime: number | null = null
  private lastMovingMs = 0
  private wrongModeWarned = false
  private idleTimer: ReturnType<typeof setInterval> | null = null
  private cb: BleCadenceCallbacks

  constructor(cb: BleCadenceCallbacks) {
    this.cb = cb
  }

  async connect(): Promise<boolean> {
    if (!isWebBluetoothSupported()) {
      this.cb.onError?.('此瀏覽器不支援網頁藍牙。iPhone 請使用免費的 Bluefy 瀏覽器開啟本站；Android 請用 Chrome。')
      return false
    }

    try {
      const bt = (navigator as any).bluetooth
      const device = await bt.requestDevice({
        filters: [{ services: [CSC_SERVICE] }],
        optionalServices: [BATTERY_SERVICE],
      })

      this.device = device
      device.addEventListener('gattserverdisconnected', this.handleDisconnected)

      const server = await device.gatt.connect()
      const service = await server.getPrimaryService(CSC_SERVICE)
      const char = await service.getCharacteristic(CSC_MEASUREMENT)
      this.char = char

      this.prevRevs = null
      this.prevTime = null
      this.wrongModeWarned = false
      this.lastMovingMs = Date.now()

      char.addEventListener('characteristicvaluechanged', this.handleMeasurement)
      await char.startNotifications()

      // 嘗試讀取電池電量（非所有感測器都有開放，失敗不影響踏頻）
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

      // 超過 3.2 秒沒踩踏時自動歸零，避免停腳還卡在最後一個 RPM
      this.startIdleWatch()
      this.cb.onStatus({ connected: true, deviceName: device.name || 'BLE 踏頻器' })
      return true
    } catch (e: any) {
      // 使用者主動取消選取視窗不算錯誤
      if (e?.name === 'NotFoundError') return false
      this.cb.onError?.(e?.message || '藍牙連線失敗，請轉動曲柄喚醒感測器後再試')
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
    this.prevRevs = null
    this.prevTime = null
    this.cb.onRpm(0)
    this.cb.onBattery?.(null)
    this.cb.onStatus({ connected: false, deviceName: '' })
  }

  private handleDisconnected = () => {
    this.stopIdleWatch()
    this.prevRevs = null
    this.prevTime = null
    this.cb.onRpm(0)
    this.cb.onBattery?.(null)
    this.cb.onStatus({ connected: false, deviceName: '' })
  }

  private startIdleWatch() {
    this.stopIdleWatch()
    this.idleTimer = setInterval(() => {
      if (Date.now() - this.lastMovingMs > 3200) {
        this.cb.onRpm(0)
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
    const dv: DataView | undefined = event?.target?.value
    if (!dv || dv.byteLength < 1) return

    const flags = dv.getUint8(0)
    const hasWheel = (flags & 0x01) !== 0
    const hasCrank = (flags & 0x02) !== 0
    if (!hasCrank) {
      // 使用者可能把 S3+/S314 切成「速度模式 (紅燈)」而非「踏頻模式 (綠燈)」
      if (!this.wrongModeWarned) {
        this.wrongModeWarned = true
        this.cb.onError?.('此感測器目前未送出踏頻訊號（請確認已切為綠燈「踏頻模式」）')
      }
      return
    }

    const offset = 1 + (hasWheel ? 6 : 0)
    if (dv.byteLength < offset + 4) return

    const crankRevs = dv.getUint16(offset, true)
    const crankTime = dv.getUint16(offset + 2, true) // 1/1024 sec

    if (this.prevRevs !== null && this.prevTime !== null) {
      const dRevs = (crankRevs - this.prevRevs + 65536) % 65536
      const dTicks = (crankTime - this.prevTime + 65536) % 65536
      if (dRevs > 0 && dTicks > 0) {
        const rpm = Math.round((dRevs / (dTicks / 1024)) * 60)
        if (rpm >= 1 && rpm <= 240) {
          this.lastMovingMs = Date.now()
          this.cb.onRpm(rpm)
        }
      }
    }

    this.prevRevs = crankRevs
    this.prevTime = crankTime
  }
}
