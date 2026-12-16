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

// 使用完整 128-bit 小寫 UUID 字串以相容 iOS Bluefy 與各版 Chrome
const CSC_SERVICE_UUID = '00001816-0000-1000-8000-00805f9b34fb'
const CSC_MEASUREMENT_UUID = '00002a5b-0000-1000-8000-00805f9b34fb'
const BATTERY_SERVICE_UUID = '0000180f-0000-1000-8000-00805f9b34fb'
const BATTERY_LEVEL_UUID = '00002a19-0000-1000-8000-00805f9b34fb'

async function getServiceCompat(server: any, uuids: Array<string | number>) {
  let lastErr: any = null
  for (const u of uuids) {
    try { return await server.getPrimaryService(u) } catch (e) { lastErr = e }
  }
  throw lastErr || new Error('找不到藍牙踏頻服務 (0x1816)')
}

async function getCharCompat(service: any, uuids: Array<string | number>) {
  let lastErr: any = null
  for (const u of uuids) {
    try { return await service.getCharacteristic(u) } catch (e) { lastErr = e }
  }
  throw lastErr || new Error('找不到藍牙踏頻特徵值 (0x2A5B)')
}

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
      // 同時篩選標準 CSC 128-bit UUID 與常見踏頻器名稱前綴，過濾掉附近大量無名 Apple UUID
      const device = await bt.requestDevice({
        filters: [
          { services: [CSC_SERVICE_UUID] },
          { namePrefix: 'CAD' },
          { namePrefix: 'SPD' },
          { namePrefix: 'S3' },
          { namePrefix: 'Magene' },
          { namePrefix: 'MAGENE' },
          { namePrefix: 'XOSS' },
          { namePrefix: 'Coospo' },
          { namePrefix: 'BK' },
          { namePrefix: 'CYC' },
          { namePrefix: 'IGP' },
          { namePrefix: 'Gemini' },
        ],
        optionalServices: [CSC_SERVICE_UUID, BATTERY_SERVICE_UUID],
      })

      this.device = device
      device.addEventListener('gattserverdisconnected', this.handleDisconnected)

      const server = await device.gatt.connect()
      const service = await getServiceCompat(server, [CSC_SERVICE_UUID, 'cycling_speed_and_cadence', 0x1816])
      const char = await getCharCompat(service, [CSC_MEASUREMENT_UUID, 'csc_measurement', 0x2a5b])
      this.char = char

      this.prevRevs = null
      this.prevTime = null
      this.wrongModeWarned = false
      this.lastMovingMs = Date.now()

      char.addEventListener('characteristicvaluechanged', this.handleMeasurement)
      await char.startNotifications()

      // 嘗試讀取電池電量（非所有感測器都有開放，失敗不影響踏頻）
      try {
        const batSvc = await getServiceCompat(server, [BATTERY_SERVICE_UUID, 'battery_service', 0x180f])
        const batChar = await getCharCompat(batSvc, [BATTERY_LEVEL_UUID, 'battery_level', 0x2a19])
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
      const detail = e?.message || String(e || '')
      this.cb.onError?.(`藍牙踏頻連線失敗：${detail || '請先關閉邁金 App、搖晃/轉動感測器喚醒後再試'}`)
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
      // 使用者可能把 Magene S3+/S314 留在「速度模式 (綠燈)」而非「踏頻模式 (紅燈)」
      if (!this.wrongModeWarned) {
        this.wrongModeWarned = true
        this.cb.onError?.('此感測器目前為「速度模式（綠燈）」，請切換為「紅燈＝踏頻模式」（重裝電池或在邁金 App 切換）')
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
