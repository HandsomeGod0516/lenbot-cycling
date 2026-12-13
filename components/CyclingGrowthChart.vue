<script setup lang="ts">
// 純 SVG 自繪騎乘成長折線圖（參考 fitness/GrowthChart 風格）
// x = 騎乘日期/序號，y = 對應指標數值；每個車友一條線，點擊任一資料點可查看該趟詳情並跳轉地圖
import { ref, computed, onMounted, onUnmounted } from 'vue'

export interface CyclingChartPoint {
  rideId: number
  day: string        // YYYY-MM-DD
  label: string      // 顯示用（含同日多趟時的序號或標題）
  title: string
  value: number
  riderName: string
  userId: number
}

export interface CyclingChartSeries {
  userId: number
  riderName: string
  color: string
  points: CyclingChartPoint[]
}

const props = withDefaults(defineProps<{
  series: CyclingChartSeries[]
  unit: string
  decimals?: number
  emptyText?: string
  selectedRideId?: number | null
}>(), {
  decimals: 1,
  emptyText: '尚無足夠資料',
  selectedRideId: null,
})

const emit = defineEmits<{
  (e: 'select', point: CyclingChartPoint): void
}>()

const wrapper = ref<HTMLElement | null>(null)
const containerW = ref(680)
let ro: ResizeObserver | null = null

onMounted(() => {
  if (!wrapper.value) return
  containerW.value = Math.max(280, Math.floor(wrapper.value.clientWidth || 680))
  ro = new ResizeObserver(entries => {
    for (const e of entries) {
      if (e.contentRect.width > 0) {
        containerW.value = Math.max(280, Math.floor(e.contentRect.width))
      }
    }
  })
  ro.observe(wrapper.value)
})
onUnmounted(() => ro?.disconnect())

const dims = computed(() => {
  const W = containerW.value
  const isMobile = W < 480
  const H = Math.min(Math.max(W * (isMobile ? 0.62 : 0.34), 185), 250)
  const pad = isMobile
    ? { l: 40, r: 14, t: 22, b: 30 }
    : { l: 48, r: 22, t: 22, b: 34 }
  return { W, H, pad, isMobile }
})

const fs = computed(() => (dims.value.isMobile ? 11 : 11))
const ptR = computed(() => (dims.value.isMobile ? 5 : 4.2))

// 把所有點按時間順序排成 X 軸槽位（同一天若有多筆也各自保留，避免被覆蓋）
const plot = computed(() => {
  const { W, H, pad } = dims.value
  const all = props.series.flatMap(s => s.points)
  if (!all.length) return null

  // 依 (day, rideId) 排序產生唯一時間槽
  const slotKeys = Array.from(
    new Map(
      [...all]
        .sort((a, b) => a.day.localeCompare(b.day) || a.rideId - b.rideId)
        .map(p => [`${p.day}#${p.rideId}`, p.day] as const),
    ).entries(),
  )
  const slotIdx = new Map<string, number>(slotKeys.map(([k], i) => [k, i]))

  const vals = all.map(p => p.value)
  const minV = Math.min(...vals)
  const maxV = Math.max(...vals)
  const span = maxV - minV
  const padY = span > 0 ? Math.max(span * 0.16, 1) : Math.max(maxV * 0.25, 2)
  const yMin = Math.max(0, minV - padY)
  const yMax = maxV + padY

  const innerW = W - pad.l - pad.r
  const innerH = H - pad.t - pad.b
  const xOf = (pt: CyclingChartPoint) => {
    const idx = slotIdx.get(`${pt.day}#${pt.rideId}`) ?? 0
    return slotKeys.length === 1
      ? pad.l + innerW / 2
      : pad.l + (idx / (slotKeys.length - 1)) * innerW
  }
  const yOf = (v: number) => pad.t + innerH - ((v - yMin) / (yMax - yMin || 1)) * innerH

  return { slotKeys, yMin, yMax, xOf, yOf }
})

const yTicks = computed(() => {
  const p = plot.value
  if (!p) return [] as { key: string; y: number; label: string }[]
  const steps = dims.value.isMobile ? 3 : 4
  const out: { key: string; y: number; label: string }[] = []
  for (let i = 0; i <= steps; i++) {
    const v = p.yMin + (p.yMax - p.yMin) * (i / steps)
    const label = props.decimals === 0 || v >= 100 ? Math.round(v).toString() : v.toFixed(1)
    out.push({ key: `yt${i}`, y: p.yOf(v), label })
  }
  return out
})

const xTicks = computed(() => {
  const p = plot.value
  if (!p) return [] as { key: string; x: number; label: string }[]
  const { W, pad } = dims.value
  const innerW = W - pad.l - pad.r
  const maxTicks = dims.value.isMobile ? 4 : 6
  const total = p.slotKeys.length
  const showEvery = Math.max(1, Math.ceil(total / maxTicks))
  const out: { key: string; x: number; label: string }[] = []
  p.slotKeys.forEach(([, day], i) => {
    if (i % showEvery !== 0 && i !== total - 1) return
    const x = total === 1 ? pad.l + innerW / 2 : pad.l + (i / (total - 1)) * innerW
    out.push({ key: `xt${i}`, x, label: day.slice(5) })
  })
  return out
})

const lines = computed(() => {
  const p = plot.value
  if (!p) return [] as { userId: number; d: string; area: string; color: string }[]
  const baseY = dims.value.H - dims.value.pad.b
  return props.series.map(s => {
    const sorted = [...s.points].sort((a, b) => a.day.localeCompare(b.day) || a.rideId - b.rideId)
    const coords = sorted.map(pt => ({ x: p.xOf(pt), y: p.yOf(pt.value) }))
    const d = coords.map((c, i) => `${i === 0 ? 'M' : 'L'} ${c.x.toFixed(1)} ${c.y.toFixed(1)}`).join(' ')
    const area = coords.length >= 2
      ? `${d} L ${coords[coords.length - 1]!.x.toFixed(1)} ${baseY.toFixed(1)} L ${coords[0]!.x.toFixed(1)} ${baseY.toFixed(1)} Z`
      : ''
    return { userId: s.userId, d, area, color: s.color }
  })
})

const renderPoints = computed(() => {
  const p = plot.value
  if (!p) return [] as (CyclingChartPoint & { cx: number; cy: number; color: string })[]
  const out: (CyclingChartPoint & { cx: number; cy: number; color: string })[] = []
  for (const s of props.series) {
    for (const pt of s.points) {
      out.push({ ...pt, cx: p.xOf(pt), cy: p.yOf(pt.value), color: s.color })
    }
  }
  return out
})
</script>

<template>
  <div ref="wrapper" class="chart-wrap">
    <div v-if="!plot" class="chart-empty">{{ emptyText }}</div>
    <svg
      v-else
      width="100%"
      :height="dims.H"
      class="chart-svg"
      :viewBox="`0 0 ${dims.W} ${dims.H}`"
      preserveAspectRatio="xMidYMid meet"
    >
      <!-- Y 軸格線 -->
      <g v-for="yt in yTicks" :key="yt.key">
        <line
          :x1="dims.pad.l" :x2="dims.W - dims.pad.r" :y1="yt.y" :y2="yt.y"
          stroke="rgba(255,255,255,.06)" stroke-dasharray="2 4"
        />
        <line
          :x1="dims.pad.l - 4" :x2="dims.pad.l" :y1="yt.y" :y2="yt.y"
          stroke="rgba(255,255,255,.4)" stroke-width="1"
        />
        <text
          :x="dims.pad.l - 7" :y="yt.y + 4"
          text-anchor="end" fill="rgba(255,255,255,.58)" :font-size="fs"
        >{{ yt.label }}</text>
      </g>

      <!-- X 軸日期 -->
      <g v-for="xt in xTicks" :key="xt.key">
        <line
          :x1="xt.x" :x2="xt.x" :y1="dims.H - dims.pad.b" :y2="dims.H - dims.pad.b + 4"
          stroke="rgba(255,255,255,.4)" stroke-width="1"
        />
        <text
          :x="xt.x" :y="dims.H - dims.pad.b + 16"
          text-anchor="middle" fill="rgba(255,255,255,.58)" :font-size="fs"
        >{{ xt.label }}</text>
      </g>

      <!-- 座標軸 -->
      <line
        :x1="dims.pad.l" :y1="dims.pad.t" :x2="dims.pad.l" :y2="dims.H - dims.pad.b"
        stroke="rgba(255,255,255,.22)" stroke-width="1"
      />
      <line
        :x1="dims.pad.l" :y1="dims.H - dims.pad.b" :x2="dims.W - dims.pad.r" :y2="dims.H - dims.pad.b"
        stroke="rgba(255,255,255,.22)" stroke-width="1"
      />
      <text :x="dims.pad.l - 4" :y="dims.pad.t - 8" text-anchor="end" fill="rgba(255,255,255,.68)" font-size="11" font-weight="600">
        {{ unit }}
      </text>

      <!-- 單人時畫淡漸層面積，多人時避免互遮只畫折線 -->
      <template v-if="lines.length === 1 && lines[0]?.area">
        <path :d="lines[0].area" :fill="lines[0].color" fill-opacity="0.12" />
      </template>

      <!-- 折線 -->
      <path
        v-for="ln in lines"
        :key="'l' + ln.userId"
        :d="ln.d"
        fill="none"
        :stroke="ln.color"
        stroke-width="2.2"
        stroke-linecap="round"
        stroke-linejoin="round"
      />

      <!-- 資料點（大透明熱區方便手機點擊） -->
      <g v-for="pt in renderPoints" :key="`${pt.userId}-${pt.rideId}`">
        <circle
          :cx="pt.cx" :cy="pt.cy" :r="ptR + 10" fill="transparent"
          style="cursor: pointer"
          @click="emit('select', pt)"
        >
          <title>{{ pt.riderName }} · {{ pt.day }} · {{ pt.title }}：{{ pt.value.toFixed(decimals) }} {{ unit }}</title>
        </circle>
        <circle
          v-if="selectedRideId === pt.rideId"
          :cx="pt.cx" :cy="pt.cy" :r="ptR + 4"
          fill="none" :stroke="pt.color" stroke-width="1.6" stroke-opacity="0.7"
          style="pointer-events: none"
        />
        <circle
          :cx="pt.cx" :cy="pt.cy" :r="selectedRideId === pt.rideId ? ptR + 1.2 : ptR"
          :fill="pt.color" stroke="#0d0d0d" stroke-width="1.5"
          style="pointer-events: none"
        />
      </g>
    </svg>
  </div>
</template>

<style scoped>
.chart-wrap { width: 100%; }
.chart-svg { display: block; width: 100%; height: auto; max-width: 100%; }
.chart-empty {
  color: rgba(255, 255, 255, .48);
  padding: 32px 12px;
  text-align: center;
  font-size: 12.5px;
}
</style>
