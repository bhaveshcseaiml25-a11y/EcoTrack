/**
 * Road-following paths for collection routes.
 *
 * Straight lines between bins cut through buildings, so after routes are planned we ask an
 * OSRM-compatible routing server for the real driving path. If the server is unreachable or
 * answers with an error, callers keep the straight-line estimate and the route is marked
 * `distanceSource: 'straight-line'`.
 *
 * The default is the public OSRM demo server: free, no key, meant for light demo use only and
 * with no uptime guarantee. For heavier use run your own OSRM/Valhalla and set
 * NEXT_PUBLIC_ROUTING_URL.
 */
import { MINUTES_PER_STOP } from './logic'
import type { CollectionRoute } from './types'

export type LatLng = [number, number]

export interface RoadRoute {
  path: LatLng[]
  distanceKm: number
  durationMin: number
}

const ROUTING_URL = (process.env.NEXT_PUBLIC_ROUTING_URL ?? 'https://router.project-osrm.org').replace(/\/$/, '')
const TIMEOUT_MS = 8000
const MAX_WAYPOINTS = 90

/** Turns an OSRM /route response (geometries=geojson) into a RoadRoute, or null if unusable. */
export function parseOsrmResponse(payload: unknown): RoadRoute | null {
  const p = payload as {
    code?: string
    routes?: { distance?: number; duration?: number; geometry?: { coordinates?: number[][] } }[]
  } | null
  if (!p || p.code !== 'Ok' || !p.routes?.length) return null
  const r = p.routes[0]
  const coords = r.geometry?.coordinates
  if (!coords || coords.length < 2 || typeof r.distance !== 'number' || typeof r.duration !== 'number') return null
  return {
    // GeoJSON is [lng, lat]; Leaflet wants [lat, lng].
    // ~1 m precision keeps the route small enough to store in localStorage.
    path: coords.map(([lng, lat]) => [Math.round(lat * 1e5) / 1e5, Math.round(lng * 1e5) / 1e5] as LatLng),
    distanceKm: r.distance / 1000,
    durationMin: r.duration / 60,
  }
}

export function buildRouteUrl(points: LatLng[]) {
  const coords = points.map(([lat, lng]) => `${lng.toFixed(6)},${lat.toFixed(6)}`).join(';')
  return `${ROUTING_URL}/route/v1/driving/${coords}?overview=full&geometries=geojson&steps=false`
}

export const RETRY_DELAY_MS = 1200
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

type Attempt = { route: RoadRoute | null; retry: boolean; reason?: string }

async function attempt(url: string): Promise<Attempt> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
  try {
    const res = await fetch(url, { signal: controller.signal })
    // Busy or overloaded server: worth one more try. Other HTTP errors are final.
    if (res.status === 429 || res.status >= 500) return { route: null, retry: true, reason: `HTTP ${res.status}` }
    if (!res.ok) return { route: null, retry: false, reason: `HTTP ${res.status}` }
    const route = parseOsrmResponse(await res.json())
    return route ? { route, retry: false } : { route: null, retry: false, reason: 'no road route found for these stops' }
  } catch (e) {
    // Network error, blocked request (CORS, ad blocker, offline) or timeout.
    return { route: null, retry: true, reason: (e as Error)?.message || 'request failed' }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * points = [lat, lng] pairs in visiting order. Resolves to null on any failure (never throws).
 * Retries once after a short pause if the server is busy or the request failed; the reason for
 * a final failure is written to the browser console.
 */
export async function fetchRoadRoute(points: LatLng[]): Promise<RoadRoute | null> {
  if (points.length < 2 || points.length > MAX_WAYPOINTS) return null
  const url = buildRouteUrl(points)
  let result = await attempt(url)
  if (!result.route && result.retry) {
    await sleep(RETRY_DELAY_MS)
    result = await attempt(url)
  }
  if (!result.route) console.warn(`[EcoTrack] Road routing failed (${result.reason}). Using straight-line estimate.`, ROUTING_URL)
  return result.route
}

const round1 = (n: number) => Math.round(n * 10) / 10

/**
 * Adds the road path to a planned route and replaces its straight-line numbers with road numbers.
 * The route is drawn depot -> stops -> depot, so that is also the path requested here.
 *
 * Only the planned order is routed on roads. The unoptimized baseline is scaled by the same
 * road/estimate ratio, so "saved" figures remain estimates, not measured values.
 */
export async function withRoadPath(route: CollectionRoute, depot: LatLng): Promise<CollectionRoute> {
  const points: LatLng[] = [depot, ...route.orderedStops.map((s) => [s.latitude, s.longitude] as LatLng), depot]
  const road = await fetchRoadRoute(points)
  if (!road || road.distanceKm <= 0 || route.estimatedDistance <= 0) {
    return { ...route, distanceSource: 'straight-line' }
  }
  const stops = route.orderedStops.length
  const baselineKm = Math.max(route.baselineDistance * (road.distanceKm / route.estimatedDistance), road.distanceKm)
  const minutesPerKm = road.durationMin / road.distanceKm
  return {
    ...route,
    roadPath: road.path,
    distanceSource: 'road',
    estimatedDistance: round1(road.distanceKm),
    estimatedTime: Math.round(road.durationMin + stops * MINUTES_PER_STOP),
    baselineDistance: round1(baselineKm),
    baselineTime: Math.round(baselineKm * minutesPerKm + stops * MINUTES_PER_STOP),
  }
}
