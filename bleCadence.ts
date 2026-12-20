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
import { toDataView, dataViewToHex, tryGetAuthorizedDevice, type BleConnectTarget } from './bleStorage'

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

export interface CadencePacketInfo {
  packets: number
  lastHex: string
  mode: 'cadence' | 'speed' | 'both' | 'unknown'
}

export interface BleCadenceCallbacks {
  onRpm: (rpm: number) => void
  onBattery?: (pct: number | null) => void
  onPacket?: (info: CadencePacketInfo) => void
  onStatus: (state: { connected: boolean; deviceId: string; deviceName: string }) => void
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
  private packetCount = 0
  private wrongModeWarned = false
  private idleTimer: ReturnType<typeof setInterval> | null = null
  private cb: BleCadenceCallbacks

  constructor(cb: BleCadenceCallbacks) {
    this.cb = cb
  }

  async connect(target?: BleConnectTarget): Promise<boolean> {
    if (!isWebBluetoothSupported()) {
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
            ]
        device = await bt.requestDevice({
          filters,
          optionalServices: [CSC_SERVICE_UUID, BATTERY_SERVICE_UUID],
        })
      }

      this.device = device
      device.addEventListener('gattserverdisconnected', this.handleDisconnected)

      const server = await device.gatt.connect()
      const service = await getServiceCompat(server, [CSC_SERVICE_UUID, 'cycling_speed_and_cadence', 0x1816])
      const char = await getCharCompat(service, [CSC_MEASUREMENT_UUID, 'csc_measurement', 0x2a5b])
      this.char = char

      this.prevRevs = null
      this.prevTime = null
      this.packetCount = 0
      this.wrongModeWarned = false
      this.lastMovingMs = Date.now()

      char.addEventListener('characteristicvaluechanged', this.handleMeasurement)
      await char.startNotifications()

      // 嘗試讀取電池電量（非所有感測器都有開放，失敗不影響踏頻）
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
        deviceName: device.name || 'BLE 踏頻器',
      })
      return true
    } catch (e: any) {
      if (e?.name === 'NotFoundError') return false
      const detail = e?.message || String(e || '')
      this.cb.onError?.(`藍牙踏頻連線失敗：${detail || '請先關閉邁金 App、轉動曲柄喚醒感測器後再試'}`)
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
    this.packetCount = 0
    this.cb.onRpm(0)
    this.cb.onBattery?.(null)
    this.cb.onStatus({ connected: false, deviceId: '', deviceName: '' })
  }

  private handleDisconnected = () => {
    this.stopIdleWatch()
    this.prevRevs = null
    this.prevTime = null
    this.packetCount = 0
    this.cb.onRpm(0)
    this.cb.onBattery?.(null)
    this.cb.onStatus({ connected: false, deviceId: '', deviceName: '' })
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
    const dv = toDataView(event?.target?.value ?? this.char?.value)
    if (!dv || dv.byteLength < 1) return

    const flags = dv.getUint8(0)
    const hasWheel = (flags & 0x01) !== 0
    const hasCrank = (flags & 0x02) !== 0
    const mode = hasWheel && hasCrank ? 'both' : hasCrank ? 'cadence' : hasWheel ? 'speed' : 'unknown'

    this.packetCount += 1
    this.cb.onPacket?.({
      packets: this.packetCount,
      lastHex: dataViewToHex(dv),
      mode,
    })

    if (!hasCrank) {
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
