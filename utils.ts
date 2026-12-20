import type { MapTheme, RideDetail, RoutePoint } from './types'

const R_EARTH_M = 6371000

export function haversineMeters(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const toRad = (d: number) => (d * Math.PI) / 180
  const dLat = toRad(lat2 - lat1)
  const dLng = toRad(lng2 - lng1)
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2
  return 2 * R_EARTH_M * Math.asin(Math.min(1, Math.sqrt(a)))
}

export function fmtDuration(totalSec: number): string {
  const s = Math.max(0, Math.floor(totalSec))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const sec = s % 60
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(h)}:${pad(m)}:${pad(sec)}`
}

export function fmtDistanceKm(meters: number): string {
  return (Math.max(0, meters) / 1000).toFixed(2)
}

export function fmtDateTime(iso: string | null | undefined): string {
  if (!iso) return '—'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return String(iso)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

export function defaultRideTitle(d = new Date()): string {
  const h = d.getHours()
  const period = h < 6 ? '清晨' : h < 12 ? '上午' : h < 18 ? '下午' : '夜騎'
  return `${d.getMonth() + 1}/${d.getDate()} ${period}騎乘`
}

export const MAP_THEMES: Record<MapTheme, { label: string; url: string; attribution: string; maxZoom: number }> = {
  dark: {
    label: '深色',
    url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
    attribution: '&copy; OpenStreetMap',
    maxZoom: 19,
  },
  street: {
    label: '街道',
    url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
    attribution: '&copy; OpenStreetMap',
    maxZoom: 19,
  },
  topo: {
    label: '地形',
    url: 'https://tile.opentopomap.org/{z}/{x}/{y}.png',
    attribution: '&copy; OpenStreetMap &copy; OpenTopoMap',
    maxZoom: 17,
  },
  satellite: {
    label: '衛星',
    url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
    attribution: '&copy; Esri',
    maxZoom: 19,
  },
}

/** 將單筆騎乘紀錄匯出成標準 GPX 1.1 檔案內容（含踏頻 gpxtpx:cad、心率 gpxtpx:hr 與功率 power） */
export function buildGpxXml(ride: RideDetail): string {
  const esc = (s: string) =>
    s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
  const pts = ride.points
    .map((p: RoutePoint) => {
      const ele = p[2] !== null ? `<ele>${p[2]}</ele>` : ''
      const time = p[3] !== null ? `<time>${new Date(p[3]).toISOString()}</time>` : ''
      const tpxParts: string[] = []
      if (p[5] != null) tpxParts.push(`<gpxtpx:hr>${p[5]}</gpxtpx:hr>`)
      if (p[4] != null) tpxParts.push(`<gpxtpx:cad>${p[4]}</gpxtpx:cad>`)
      const extParts: string[] = []
      if (p[6] != null) extParts.push(`<power>${p[6]}</power>`)
      if (tpxParts.length) extParts.push(`<gpxtpx:TrackPointExtension>${tpxParts.join('')}</gpxtpx:TrackPointExtension>`)
      const ext = extParts.length ? `<extensions>${extParts.join('')}</extensions>` : ''
      return `      <trkpt lat="${p[0]}" lon="${p[1]}">${ele}${time}${ext}</trkpt>`
    })
    .join('\n')

  return `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="LenBot Cycling" xmlns="http://www.topografix.com/GPX/1/1" xmlns:gpxtpx="http://www.garmin.com/xmlschemas/TrackPointExtension/v1">
  <metadata>
    <name>${esc(ride.title)}</name>
    <time>${new Date(ride.started_at).toISOString()}</time>
  </metadata>
  <trk>
    <name>${esc(ride.title)}</name>
    <type>cycling</type>
    <trkseg>
${pts}
    </trkseg>
  </trk>
</gpx>
`
}
