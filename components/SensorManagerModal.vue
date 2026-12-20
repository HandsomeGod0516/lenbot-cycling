<script setup lang="ts">
import { ref, computed } from 'vue'
import type { BleSensorType, SavedBleDevice } from '../bleStorage'

export interface SensorLiveInfo {
  connected: boolean
  connecting: boolean
  deviceId: string
  rawName: string
  displayName: string
  battery: number | null
  valueText: string
  packets: number
  lastHex: string
  extraNote?: string
  warn?: boolean
}

const props = defineProps<{
  open: boolean
  bleSupported: boolean
  savedDevices: SavedBleDevice[]
  cadence: SensorLiveInfo
  hr: SensorLiveInfo
  power: SensorLiveInfo
  riderMassKg: number
}>()

const emit = defineEmits<{
  (e: 'close'): void
  (e: 'connect', payload: { type: BleSensorType; target?: { id: string; rawName: string } }): void
  (e: 'disconnect', type: BleSensorType): void
  (e: 'rename', payload: { type: BleSensorType; id: string; alias: string }): void
  (e: 'remove', payload: { type: BleSensorType; id: string }): void
  (e: 'update-mass', kg: number): void
}>()

const editingKey = ref<string | null>(null)
const editAlias = ref('')

const sections = computed(() => [
  {
    type: 'cadence' as BleSensorType,
    icon: '⚡',
    title: '踏頻感測器',
    accent: '#38bdf8',
    hint: 'Magene S3+ / S314（紅燈＝踏頻模式，需持續轉動曲柄 ≥30 RPM 才會送數值）',
    info: props.cadence,
    saved: props.savedDevices.filter(d => d.type === 'cadence'),
  },
  {
    type: 'hr' as BleSensorType,
    icon: '❤',
    title: '心率感測器',
    accent: '#fb7185',
    hint: '標準 BLE 心率帶／臂帶／獨立手錶心率廣播（0x180D）',
    info: props.hr,
    saved: props.savedDevices.filter(d => d.type === 'hr'),
  },
  {
    type: 'power' as BleSensorType,
    icon: '🔥',
    title: '功率計（瓦數）',
    accent: '#f59e0b',
    hint: '標準 BLE 功率計（0x1818）；未連線時騎乘中會自動依速度與坡度物理估算瓦數 (~W)',
    info: props.power,
    saved: props.savedDevices.filter(d => d.type === 'power'),
  },
])

function startRename(d: SavedBleDevice) {
  editingKey.value = `${d.type}:${d.id}`
  editAlias.value = d.alias || d.rawName
}

function confirmRename(d: SavedBleDevice) {
  emit('rename', { type: d.type, id: d.id, alias: editAlias.value })
  editingKey.value = null
}

function cancelRename() {
  editingKey.value = null
}

function stepMass(delta: number) {
  emit('update-mass', Math.max(35, Math.min(180, props.riderMassKg + delta)))
}
</script>

<template>
  <Teleport to="body">
    <div v-if="open" class="modal-overlay" @click.self="emit('close')">
      <div class="sensor-modal">
        <header class="modal-head">
          <div>
            <p class="kicker">BLUETOOTH SENSORS · 本機記憶</p>
            <h3>藍牙感測器與名稱管理</h3>
          </div>
          <button type="button" class="ico-close" @click="emit('close')">×</button>
        </header>

        <div class="modal-body">
          <p v-if="!bleSupported" class="ble-warn">
            ⚠ 此瀏覽器不支援網頁藍牙。iPhone 請用免費的 <strong>Bluefy</strong> 開啟本站；Android 請用 Chrome。
          </p>

          <div v-for="sec in sections" :key="sec.type" class="sec-card">
            <div class="sec-top">
              <div class="sec-title-wrap">
                <span class="sec-title" :style="{ color: sec.accent }">{{ sec.icon }} {{ sec.title }}</span>
                <span v-if="sec.info.connected" class="sec-live">
                  {{ sec.info.displayName }}
                  <template v-if="sec.info.battery !== null"> · {{ sec.info.battery }}%</template>
                  · <strong>{{ sec.info.valueText }}</strong>
                </span>
              </div>
              <div class="sec-actions">
                <button
                  v-if="sec.info.connected"
                  type="button"
                  class="btn-ghost tiny danger"
                  @click="emit('disconnect', sec.type)"
                >中斷</button>
                <button
                  v-else
                  type="button"
                  class="btn-primary tiny"
                  :disabled="sec.info.connecting"
                  @click="emit('connect', { type: sec.type })"
                >{{ sec.info.connecting ? '連線中…' : '＋ 掃描連線' }}</button>
              </div>
            </div>

            <!-- 即時封包診斷狀態（幫助一眼確認有沒有收到訊號或模式是否正確） -->
            <div v-if="sec.info.connected" :class="['diag-line', { warn: sec.info.warn }]">
              <template v-if="sec.info.packets > 0">
                ✓ 已收到 {{ sec.info.packets }} 筆藍牙封包
                <template v-if="sec.info.extraNote"> · {{ sec.info.extraNote }}</template>
                <code class="hex-tag">{{ sec.info.lastHex }}</code>
              </template>
              <template v-else>
                ⏳ 已連線但尚未收到數據封包 — {{ sec.info.extraNote || '請持續轉動曲柄／確認感測器模式' }}
              </template>
            </div>
            <p v-else class="sec-hint">{{ sec.hint }}</p>

            <!-- 此手機記住的歷史感測器（可改名為車友名稱、點重連只鎖定這顆） -->
            <div v-if="sec.saved.length" class="saved-list">
              <div v-for="d in sec.saved" :key="d.id" class="saved-row">
                <template v-if="editingKey === `${d.type}:${d.id}`">
                  <form class="rename-form" @submit.prevent="confirmRename(d)">
                    <input
                      v-model="editAlias"
                      type="text"
                      maxlength="32"
                      placeholder="輸入自訂名稱（如：駱董的車）"
                      autofocus
                    />
                    <button type="submit" class="btn-primary tiny">存</button>
                    <button type="button" class="btn-ghost tiny" @click="cancelRename">取消</button>
                  </form>
                </template>
                <template v-else>
                  <div class="saved-info">
                    <strong class="saved-name">{{ d.alias || d.rawName }}</strong>
                    <span v-if="d.alias && d.alias !== d.rawName" class="saved-raw">原名：{{ d.rawName }}</span>
                    <span v-if="sec.info.connected && (sec.info.deviceId === d.id || sec.info.rawName === d.rawName)" class="now-tag">連線中</span>
                  </div>
                  <div class="saved-btns">
                    <button
                      v-if="!sec.info.connected"
                      type="button"
                      class="btn-ghost tiny accent"
                      :disabled="sec.info.connecting"
                      title="鎖定只連這顆感測器，避免誤連車友"
                      @click="emit('connect', { type: sec.type, target: { id: d.id, rawName: d.rawName } })"
                    >重連</button>
                    <button type="button" class="btn-ghost tiny" title="修改顯示名稱（僅存於此手機）" @click="startRename(d)">✎ 改名</button>
                    <button type="button" class="btn-ghost tiny danger" title="從本機記憶移除" @click="emit('remove', { type: d.type, id: d.id })">×</button>
                  </div>
                </template>
              </div>
            </div>

            <!-- 功率估算體重設定 -->
            <div v-if="sec.type === 'power'" class="mass-row">
              <span class="mass-lbl">物理估算總重（騎士＋單車）</span>
              <div class="mass-ctrl">
                <button type="button" class="mass-btn" @click="stepMass(-2)">−</button>
                <strong class="mass-val">{{ riderMassKg }} kg</strong>
                <button type="button" class="mass-btn" @click="stepMass(2)">＋</button>
              </div>
            </div>
          </div>

          <p class="foot-note">
            🔒 裝置記憶與自訂名稱只存在<strong>這支手機</strong>；藍牙為 1 對 1 獨佔連線，連上後不會與旁邊車友互搶，下次點「重連」只會鎖定你自己這顆。
          </p>
        </div>

        <footer class="modal-foot">
          <button type="button" class="btn-primary small" @click="emit('close')">完成</button>
        </footer>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.modal-overlay {
  position: fixed; inset: 0; z-index: 130;
  display: grid; place-items: center;
  background: rgba(0, 0, 0, .75);
  backdrop-filter: blur(6px);
  padding: 14px;
}
.sensor-modal {
  width: 100%; max-width: 480px;
  max-height: 88dvh;
  display: flex; flex-direction: column;
  background: #161616;
  border: 1px solid rgba(255,255,255,.18);
  border-radius: var(--r-md);
  overflow: hidden;
}
.modal-head {
  display: flex; justify-content: space-between; align-items: flex-start;
  padding: 14px 18px;
  border-bottom: 1px solid rgba(255,255,255,.12);
  flex-shrink: 0;
}
.kicker { font-size: 10px; letter-spacing: .2em; color: rgba(255,255,255,.52); margin: 0; font-weight: 600; }
.modal-head h3 { margin: 4px 0 0; font-size: 17px; font-weight: 600; color: var(--tx-1); }
.ico-close { width: 30px; height: 30px; border: 1px solid rgba(255,255,255,.16); border-radius: 6px; color: var(--tx-2); font-size: 18px; }

.modal-body {
  padding: 14px 16px;
  display: flex; flex-direction: column; gap: 10px;
  overflow-y: auto;
}
.ble-warn {
  margin: 0; padding: 9px 11px; border-radius: var(--r-sm);
  background: rgba(245, 158, 11, .12); border: 1px solid rgba(245, 158, 11, .38);
  color: #fcd34d; font-size: 12px; line-height: 1.5;
}

.sec-card {
  background: #0d0d0d;
  border: 1px solid rgba(255,255,255,.12);
  border-radius: var(--r-sm);
  padding: 11px 12px;
  display: flex; flex-direction: column; gap: 8px;
}
.sec-top { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
.sec-title-wrap { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.sec-title { font-size: 13.5px; font-weight: 600; }
.sec-live { font-size: 11.5px; color: rgba(255,255,255,.8); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.sec-live strong { font-family: 'JetBrains Mono', ui-monospace, monospace; color: var(--tx-1); }
.sec-actions { display: flex; gap: 6px; flex-shrink: 0; }
.sec-hint { margin: 0; font-size: 11.5px; color: rgba(255,255,255,.55); line-height: 1.5; }

.diag-line {
  font-size: 11px;
  padding: 6px 8px;
  border-radius: 5px;
  background: rgba(0, 209, 138, .08);
  border: 1px solid rgba(0, 209, 138, .28);
  color: #6ee7b7;
  line-height: 1.5;
}
.diag-line.warn {
  background: rgba(245, 158, 11, .12);
  border-color: rgba(245, 158, 11, .4);
  color: #fcd34d;
}
.hex-tag {
  display: inline-block;
  margin-left: 6px;
  padding: 0 5px;
  border-radius: 4px;
  background: rgba(0,0,0,.45);
  font-family: 'JetBrains Mono', ui-monospace, monospace;
  font-size: 10px;
  color: rgba(255,255,255,.72);
}

.saved-list {
  display: flex; flex-direction: column; gap: 6px;
  border-top: 1px dashed rgba(255,255,255,.10);
  padding-top: 8px;
}
.saved-row {
  display: flex; align-items: center; justify-content: space-between; gap: 8px;
  padding: 6px 8px;
  background: rgba(255,255,255,.03);
  border: 1px solid rgba(255,255,255,.08);
  border-radius: 6px;
}
.saved-info { display: flex; align-items: baseline; flex-wrap: wrap; gap: 6px; min-width: 0; }
.saved-name { font-size: 12.5px; color: var(--tx-1); }
.saved-raw { font-size: 10.5px; color: rgba(255,255,255,.45); font-family: 'JetBrains Mono', ui-monospace, monospace; }
.now-tag {
  font-size: 10px; padding: 1px 6px; border-radius: 999px;
  background: rgba(0,209,138,.18); color: #34d399; border: 1px solid rgba(0,209,138,.4);
}
.saved-btns { display: flex; align-items: center; gap: 4px; flex-shrink: 0; }
.rename-form { display: flex; align-items: center; gap: 6px; width: 100%; }
.rename-form input {
  flex: 1; min-width: 0;
  padding: 5px 8px;
  background: #080808;
  border: 1px solid rgba(255,255,255,.28);
  border-radius: 5px;
  color: var(--tx-1);
  font-size: 12.5px;
  outline: none;
}

.mass-row {
  display: flex; align-items: center; justify-content: space-between; gap: 8px;
  border-top: 1px dashed rgba(255,255,255,.10);
  padding-top: 8px;
}
.mass-lbl { font-size: 11.5px; color: rgba(255,255,255,.68); }
.mass-ctrl { display: inline-flex; align-items: center; gap: 8px; }
.mass-btn {
  width: 26px; height: 26px; border-radius: 5px;
  background: rgba(255,255,255,.08); border: 1px solid rgba(255,255,255,.16);
  color: var(--tx-1); font-size: 14px; font-weight: 600;
}
.mass-val { font-family: 'JetBrains Mono', ui-monospace, monospace; font-size: 13px; color: #fbbf24; min-width: 48px; text-align: center; }

.foot-note {
  margin: 2px 0 0;
  font-size: 11.5px;
  line-height: 1.55;
  color: rgba(255,255,255,.55);
}
.foot-note strong { color: rgba(255,255,255,.82); }

.btn-ghost.tiny, .btn-primary.tiny {
  padding: 4px 8px;
  font-size: 11px;
  border-radius: 5px;
  white-space: nowrap;
}
.btn-ghost.tiny.accent { color: #34d399; border-color: rgba(0,209,138,.4); }
.btn-ghost.tiny.danger { color: #ff8a8b; }

.modal-foot {
  display: flex; justify-content: flex-end; gap: 10px;
  padding: 12px 16px;
  border-top: 1px solid rgba(255,255,255,.12);
  background: rgba(0,0,0,.3);
  flex-shrink: 0;
}
</style>
