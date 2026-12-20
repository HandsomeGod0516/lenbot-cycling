<script setup lang="ts">
import { ref, computed, onMounted } from 'vue'
import type { RideSummary } from '../types'
import { fmtDistanceKm, fmtDuration, fmtDateTime } from '../utils'
import CyclingGrowthChart, { type CyclingChartPoint, type CyclingChartSeries } from './CyclingGrowthChart.vue'

const emit = defineEmits<{
  (e: 'open-ride', rideId: number): void
  (e: 'toast', payload: { type: 'ok' | 'err'; msg: string }): void
}>()

const rides = ref<RideSummary[]>([])
const loading = ref(false)
const mineOnly = ref(false)
const range = ref<'all' | '30d' | '90d' | 'year'>('all')
const metricFilter = ref<'all' | 'distance' | 'speed' | 'elevation' | 'cadence' | 'hr' | 'power'>('all')
const activeRideId = ref<number | null>(null)

const PALETTE = ['#00d18a', '#38bdf8', '#f59e0b', '#f472b6', '#a78bfa', '#fb7185', '#2dd4bf']
function colorFor(name: string, fallbackColor?: string): string {
  if (fallbackColor) return fallbackColor
  let h = 0
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0
  return PALETTE[h % PALETTE.length]!
}

async function loadRides() {
  loading.value = true
  try {
    const url = mineOnly.value ? '/api/cycling/rides?mine=1&limit=200' : '/api/cycling/rides?limit=200'
    const r = await fetch(url, { credentials: 'include' })
    if (!r.ok) throw new Error(`HTTP ${r.status}`)
    const d = await r.json()
    rides.value = d.rides || []
  } catch (e: any) {
    emit('toast', { type: 'err', msg: e?.message || '載入成長曲線失敗' })
  } finally {
    loading.value = false
  }
}

function setMineOnly(v: boolean) {
  if (mineOnly.value === v) return
  mineOnly.value = v
  activeRideId.value = null
  loadRides()
}

// 依日期區間過濾並按時間正序排列
const filteredRides = computed(() => {
  const now = Date.now()
  const yearStart = new Date(new Date().getFullYear(), 0, 1).getTime()
  return [...rides.value]
    .filter(r => {
      const ts = new Date(r.started_at).getTime()
      if (!Number.isFinite(ts)) return true
      if (range.value === '30d') return now - ts <= 30 * 86400_000
      if (range.value === '90d') return now - ts <= 90 * 86400_000
      if (range.value === 'year') return ts >= yearStart
      return true
    })
    .sort((a, b) => new Date(a.started_at).getTime() - new Date(b.started_at).getTime())
})

const distinctRiders = computed(() => {
  const map = new Map<number, string>()
  for (const r of filteredRides.value) {
    if (!map.has(r.user_id)) map.set(r.user_id, r.rider_name)
  }
  return Array.from(map.entries()).map(([userId, riderName]) => ({
    userId,
    riderName,
    color: colorFor(riderName),
  }))
})

// 個人紀錄 / 區間最佳
const bestDistanceKm = computed(() => {
  if (!filteredRides.value.length) return 0
  return Math.max(...filteredRides.value.map(r => Number(r.distance_m) || 0)) / 1000
})
const bestAvgSpeed = computed(() => {
  if (!filteredRides.value.length) return 0
  return Math.max(...filteredRides.value.map(r => Number(r.avg_speed_kmh) || 0))
})
const bestElevation = computed(() => {
  if (!filteredRides.value.length) return 0
  return Math.max(...filteredRides.value.map(r => Number(r.elevation_gain_m) || 0))
})
const bestCadence = computed(() => {
  const vals = filteredRides.value.map(r => r.avg_cadence).filter((v): v is number => typeof v === 'number' && v > 0)
  return vals.length ? Math.max(...vals) : null
})

function toDayStr(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return String(iso).slice(0, 10)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function buildSeries(
  extractor: (r: RideSummary) => number | null,
  singleRiderColor: string,
): CyclingChartSeries[] {
  const byUser = new Map<number, CyclingChartSeries>()
  const multiRider = distinctRiders.value.length > 1
  for (const r of filteredRides.value) {
    const val = extractor(r)
    if (val === null || !Number.isFinite(val)) continue
    let s = byUser.get(r.user_id)
    if (!s) {
      s = {
        userId: r.user_id,
        riderName: r.rider_name,
        color: multiRider ? colorFor(r.rider_name) : singleRiderColor,
        points: [],
      }
      byUser.set(r.user_id, s)
    }
    const day = toDayStr(r.started_at)
    s.points.push({
      rideId: r.id,
      day,
      label: day.slice(5),
      title: r.title,
      value: val,
      riderName: r.rider_name,
      userId: r.user_id,
    })
  }
  return Array.from(byUser.values())
}

interface MetricCardDef {
  key: 'distance' | 'speed' | 'elevation' | 'cadence' | 'hr' | 'power'
  kicker: string
  title: string
  unit: string
  decimals: number
  accent: string
  emptyText: string
  series: CyclingChartSeries[]
}

const chartCards = computed<MetricCardDef[]>(() => {
  const all: MetricCardDef[] = [
    {
      key: 'distance',
      kicker: 'DISTANCE',
      title: '單次騎乘距離',
      unit: 'km',
      decimals: 2,
      accent: '#00d18a',
      emptyText: '尚無距離紀錄',
      series: buildSeries(r => Math.round(((Number(r.distance_m) || 0) / 1000) * 100) / 100, '#00d18a'),
    },
    {
      key: 'speed',
      kicker: 'AVG SPEED',
      title: '平均時速成長',
      unit: 'km/h',
      decimals: 1,
      accent: '#f59e0b',
      emptyText: '尚無時速紀錄',
      series: buildSeries(r => {
        const v = Number(r.avg_speed_kmh)
        return v > 0 ? Math.round(v * 10) / 10 : null
      }, '#f59e0b'),
    },
    {
      key: 'elevation',
      kicker: 'ELEVATION GAIN',
      title: '單次累計爬升',
      unit: 'm',
      decimals: 0,
      accent: '#a78bfa',
      emptyText: '尚無爬升資料',
      series: buildSeries(r => {
        const v = Number(r.elevation_gain_m)
        return Number.isFinite(v) ? Math.round(v) : null
      }, '#a78bfa'),
    },
    {
      key: 'power',
      kicker: 'AVG POWER',
      title: '平均瓦數成長',
      unit: 'W',
      decimals: 0,
      accent: '#f59e0b',
      emptyText: '連上功率計、騎乘自動估瓦或匯入含功率 GPX 後即顯示曲線',
      series: buildSeries(r => (typeof r.avg_power === 'number' && r.avg_power > 0 ? r.avg_power : null), '#f59e0b'),
    },
    {
      key: 'hr',
      kicker: 'AVG HEART RATE',
      title: '平均心率曲線',
      unit: 'bpm',
      decimals: 0,
      accent: '#fb7185',
      emptyText: '連上手錶心率廣播或匯入含心率 GPX 後即顯示曲線',
      series: buildSeries(r => (typeof r.avg_hr === 'number' && r.avg_hr >= 30 ? r.avg_hr : null), '#fb7185'),
    },
    {
      key: 'cadence',
      kicker: 'AVG CADENCE',
      title: '平均踏頻曲線',
      unit: 'rpm',
      decimals: 0,
      accent: '#38bdf8',
      emptyText: '連上藍牙踏頻器或匯入含踏頻 GPX 後即顯示曲線',
      series: buildSeries(r => (typeof r.avg_cadence === 'number' && r.avg_cadence > 0 ? r.avg_cadence : null), '#38bdf8'),
    },
  ]
  if (metricFilter.value === 'all') return all
  return all.filter(c => c.key === metricFilter.value)
})

const activeRide = computed<RideSummary | null>(() => {
  if (!activeRideId.value) return null
  return filteredRides.value.find(r => r.id === activeRideId.value) ?? null
})

function onSelectPoint(pt: CyclingChartPoint) {
  activeRideId.value = pt.rideId
}

onMounted(loadRides)
</script>

<template>
  <section class="stats-wrap">
    <!-- 區間個人最佳紀錄 (PR) -->
    <div class="pr-grid">
      <div class="pr-card">
        <span class="pr-lbl">最遠單趟</span>
        <span class="pr-val" style="color: #00d18a">{{ bestDistanceKm.toFixed(2) }}<small>km</small></span>
      </div>
      <div class="pr-card">
        <span class="pr-lbl">最快均速</span>
        <span class="pr-val" style="color: #f59e0b">{{ bestAvgSpeed.toFixed(1) }}<small>km/h</small></span>
      </div>
      <div class="pr-card">
        <span class="pr-lbl">最高爬升</span>
        <span class="pr-val" style="color: #a78bfa">{{ Math.round(bestElevation) }}<small>m</small></span>
      </div>
      <div class="pr-card">
        <span class="pr-lbl">{{ bestCadence !== null ? '最高均踏頻' : '區間騎乘' }}</span>
        <span class="pr-val" style="color: #38bdf8">
          <template v-if="bestCadence !== null">{{ bestCadence }}<small>rpm</small></template>
          <template v-else>{{ filteredRides.length }}<small>次</small></template>
        </span>
      </div>
    </div>

    <!-- 篩選列 -->
    <div class="filter-bar">
      <div class="filter-group">
        <div class="seg">
          <button type="button" :class="['seg-btn', { active: !mineOnly }]" @click="setMineOnly(false)">全部車友</button>
          <button type="button" :class="['seg-btn', { active: mineOnly }]" @click="setMineOnly(true)">只看自己</button>
        </div>

        <div class="seg">
          <button type="button" :class="['seg-btn', { active: range === '30d' }]" @click="range = '30d'">30天</button>
          <button type="button" :class="['seg-btn', { active: range === '90d' }]" @click="range = '90d'">90天</button>
          <button type="button" :class="['seg-btn', { active: range === 'year' }]" @click="range = 'year'">今年</button>
          <button type="button" :class="['seg-btn', { active: range === 'all' }]" @click="range = 'all'">全部</button>
        </div>
      </div>

      <div class="filter-group">
        <div class="seg">
          <button type="button" :class="['seg-btn', { active: metricFilter === 'all' }]" @click="metricFilter = 'all'">全部</button>
          <button type="button" :class="['seg-btn', { active: metricFilter === 'distance' }]" @click="metricFilter = 'distance'">距離</button>
          <button type="button" :class="['seg-btn', { active: metricFilter === 'speed' }]" @click="metricFilter = 'speed'">均速</button>
          <button type="button" :class="['seg-btn', { active: metricFilter === 'elevation' }]" @click="metricFilter = 'elevation'">爬升</button>
          <button type="button" :class="['seg-btn', { active: metricFilter === 'power' }]" @click="metricFilter = 'power'">瓦數</button>
          <button type="button" :class="['seg-btn', { active: metricFilter === 'hr' }]" @click="metricFilter = 'hr'">心率</button>
          <button type="button" :class="['seg-btn', { active: metricFilter === 'cadence' }]" @click="metricFilter = 'cadence'">踏頻</button>
        </div>
        <button type="button" class="btn-ghost small" @click="loadRides">↻</button>
      </div>
    </div>

    <!-- 點選資料點後的該趟詳情快覽 -->
    <div v-if="activeRide" class="spot-bar">
      <div class="spot-info">
        <div class="spot-top">
          <strong>{{ activeRide.title }}</strong>
          <span class="spot-meta">{{ activeRide.rider_name }} · {{ fmtDateTime(activeRide.started_at) }}</span>
        </div>
        <div class="spot-nums">
          <span><strong>{{ fmtDistanceKm(activeRide.distance_m) }}</strong> km</span>
          <span><strong>{{ fmtDuration(activeRide.duration_sec) }}</strong></span>
          <span>均速 <strong>{{ Number(activeRide.avg_speed_kmh).toFixed(1) }}</strong> km/h</span>
          <span>爬升 <strong>{{ activeRide.elevation_gain_m }}</strong> m</span>
          <span v-if="activeRide.avg_cadence" style="color: #38bdf8">⚡ <strong>{{ activeRide.avg_cadence }}</strong> rpm</span>
          <span v-if="activeRide.avg_hr" style="color: #fb7185">❤ <strong>{{ activeRide.avg_hr }}</strong> bpm</span>
          <span v-if="activeRide.avg_power" style="color: #f59e0b">🔥 <strong>{{ activeRide.avg_power }}</strong> W</span>
        </div>
      </div>
      <div class="spot-actions">
        <button type="button" class="btn-primary small" @click="emit('open-ride', activeRide.id)">🗺 看地圖</button>
        <button type="button" class="btn-ghost small" @click="activeRideId = null">×</button>
      </div>
    </div>

    <div v-if="loading && !rides.length" class="empty">LOADING…</div>
    <div v-else-if="!filteredRides.length" class="empty">
      這個時間區間尚無騎乘紀錄。先去騎一趟或匯入 GPX，成長曲線就會自動長出來！
    </div>

    <!-- 成長曲線卡片網格 -->
    <div v-else :class="['charts-grid', { single: metricFilter !== 'all' }]">
      <article v-for="c in chartCards" :key="c.key" class="chart-card">
        <header class="cc-head">
          <div>
            <p class="kicker">{{ c.kicker }}</p>
            <h3>{{ c.title }}</h3>
          </div>
          <div v-if="c.series.length" class="legend">
            <span v-for="s in c.series" :key="s.userId" class="leg-item">
              <span class="leg-dot" :style="{ background: s.color }" />
              <span>{{ s.riderName }}</span>
              <strong class="leg-last">
                {{ s.points[s.points.length - 1]?.value.toFixed(c.decimals) }} {{ c.unit }}
              </strong>
            </span>
          </div>
        </header>

        <CyclingGrowthChart
          :series="c.series"
          :unit="c.unit"
          :decimals="c.decimals"
          :empty-text="c.emptyText"
          :selected-ride-id="activeRideId"
          @select="onSelectPoint"
        />
      </article>
    </div>

    <p v-if="filteredRides.length" class="hint">
      💡 點擊圖表上的任一個圓點，可快速查看該趟詳細數據並一鍵跳轉到路線地圖。
    </p>
  </section>
</template>

<style scoped>
.stats-wrap { display: flex; flex-direction: column; gap: 12px; }

.pr-grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 10px; }
.pr-card {
  background: #121212;
  border: 1px solid rgba(255,255,255,.14);
  border-radius: var(--r-md);
  padding: 13px 15px;
  display: flex; flex-direction: column; gap: 4px;
}
.pr-lbl { font-size: 11px; color: rgba(255,255,255,.62); letter-spacing: .08em; }
.pr-val {
  font-family: 'JetBrains Mono', ui-monospace, monospace;
  font-size: 22px;
  font-weight: 600;
  line-height: 1.1;
}
.pr-val small { font-size: 11px; color: rgba(255,255,255,.55); margin-left: 3px; font-weight: 400; }

.filter-bar {
  display: flex; align-items: center; justify-content: space-between;
  flex-wrap: wrap; gap: 8px;
}
.filter-group { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.seg {
  display: inline-flex;
  background: #121212;
  border: 1px solid rgba(255,255,255,.14);
  border-radius: var(--r-sm);
  padding: 2px;
}
.seg-btn { padding: 5px 10px; font-size: 12px; color: rgba(255,255,255,.72); border-radius: 4px; white-space: nowrap; }
.seg-btn.active { background: var(--tx-1); color: #000; font-weight: 600; }

.spot-bar {
  display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 10px;
  padding: 12px 15px;
  background: rgba(0, 209, 138, .08);
  border: 1px solid rgba(0, 209, 138, .42);
  border-radius: var(--r-md);
}
.spot-info { display: flex; flex-direction: column; gap: 5px; min-width: 0; }
.spot-top { display: flex; align-items: baseline; flex-wrap: wrap; gap: 8px; }
.spot-top strong { font-size: 14.5px; color: var(--tx-1); }
.spot-meta { font-size: 11.5px; color: rgba(255,255,255,.62); }
.spot-nums { display: flex; flex-wrap: wrap; gap: 10px; font-size: 12px; color: rgba(255,255,255,.82); }
.spot-nums strong { font-family: 'JetBrains Mono', ui-monospace, monospace; }
.spot-actions { display: flex; align-items: center; gap: 6px; }

.empty {
  text-align: center; padding: 48px 20px;
  background: #121212; border: 1px dashed rgba(255,255,255,.18); border-radius: var(--r-md);
  color: rgba(255,255,255,.62); font-size: 13.5px;
}

.charts-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
}
.charts-grid.single { grid-template-columns: 1fr; }

.chart-card {
  background: #121212;
  border: 1px solid rgba(255,255,255,.14);
  border-radius: var(--r-md);
  padding: 14px 16px 12px;
  display: flex; flex-direction: column; gap: 8px;
}
.cc-head {
  display: flex; justify-content: space-between; align-items: flex-start;
  flex-wrap: wrap; gap: 8px;
}
.kicker { font-size: 10px; letter-spacing: .2em; color: rgba(255,255,255,.52); margin: 0; font-weight: 600; }
.cc-head h3 { margin: 3px 0 0; font-size: 15.5px; font-weight: 600; color: var(--tx-1); }

.legend { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.leg-item {
  display: inline-flex; align-items: center; gap: 5px;
  font-size: 11.5px; color: rgba(255,255,255,.78);
  background: #0a0a0a; border: 1px solid rgba(255,255,255,.1);
  padding: 2px 8px; border-radius: 999px;
}
.leg-dot { width: 7px; height: 7px; border-radius: 50%; flex-shrink: 0; }
.leg-last { font-family: 'JetBrains Mono', ui-monospace, monospace; color: var(--tx-1); font-size: 11px; }

.hint {
  margin: 0;
  font-size: 12px;
  color: rgba(255,255,255,.55);
  text-align: center;
}

@media (max-width: 900px) {
  .charts-grid { grid-template-columns: 1fr; }
}
@media (max-width: 767px) {
  .stats-wrap { gap: 10px; }
  .pr-grid { grid-template-columns: 1fr 1fr; gap: 7px; }
  .pr-card { padding: 10px 12px; gap: 2px; }
  .pr-val { font-size: 18px; }
  .seg-btn { padding: 4px 8px; font-size: 11.5px; }
  .chart-card { padding: 12px 12px 10px; }
}
</style>
