export type RoutePoint = [
  number,
  number,
  number | null,
  number | null,
  (number | null)?,
  (number | null)?,
  (number | null)?,
]

export type MapTheme = 'dark' | 'street' | 'topo' | 'satellite'

export interface RideSummary {
  id: number
  user_id: number
  rider_name: string
  title: string
  source: 'gps' | 'gpx'
  started_at: string
  ended_at: string | null
  duration_sec: number
  distance_m: number
  avg_speed_kmh: number
  max_speed_kmh: number
  elevation_gain_m: number
  avg_cadence: number | null
  max_cadence: number | null
  avg_hr: number | null
  max_hr: number | null
  avg_power: number | null
  max_power: number | null
  point_count: number
  start_lat: number | null
  start_lng: number | null
  notes: string | null
  created_at: string
}

export interface RideDetail extends RideSummary {
  points: RoutePoint[]
}

export interface DraftRide {
  startedAt: string
  elapsedMs: number
  distanceM: number
  maxSpeedKmh: number
  elevationGainM: number
  lastEleRef: number | null
  points: RoutePoint[]
}
