/**
 * Road-following paths for collection routes.
 *
 * Straight lines between bins cut through buildings, so after routes are planned we ask an
 * OSRM-compatible routing server for the real driving path. If the server is unreachable or
 * answers with an error, callers keep the straight-line estimate and the route is marked
 * `distanceSource: 'straight-line'`.
 *
 * OSRM /table supplies pairwise road distances; a local TSP optimizer uses those distances to
 * choose the stop order. OSRM /route then returns the road geometry, distance and drive time.
 * If the matrix is unavailable, /trip is used as a road-following fallback.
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

type RawLeg = { distance?: number; duration?: number; geometry?: { coordinates?: number[][] } }

export interface RoadTable {
  distances: number[][]
  durations: number[][]
}

/** OSRM Table response, with distance and duration in metres and seconds. */
export function parseOsrmTableResponse(payload: unknown, pointCount: number): RoadTable | null {
  const p = payload as { code?: string; distances?: unknown; durations?: unknown } | null
  if (!p || p.code !== 'Ok' || !Array.isArray(p.distances) || !Array.isArray(p.durations)) return null
  const isMatrix = (matrix: unknown): matrix is number[][] =>
    Array.isArray(matrix) &&
    matrix.length === pointCount &&
    matrix.every(
      (row) =>
        Array.isArray(row) &&
        row.length === pointCount &&
        row.every((value) => typeof value === 'number' && Number.isFinite(value)),
    )
  if (!isMatrix(p.distances) || !isMatrix(p.durations)) return null
  return { distances: p.distances, durations: p.durations }
}

function toRoadRoute(r: RawLeg | undefined): RoadRoute | null {
  const coords = r?.geometry?.coordinates
  if (!r || !coords || coords.length < 2 || typeof r.distance !== 'number' || typeof r.duration !== 'number') return null
  return {
    // GeoJSON is [lng, lat]; Leaflet wants [lat, lng].
    // ~1 m precision keeps the route small enough to store in localStorage.
    path: coords.map(([lng, lat]) => [Math.round(lat * 1e5) / 1e5, Math.round(lng * 1e5) / 1e5] as LatLng),
    distanceKm: r.distance / 1000,
    durationMin: r.duration / 60,
  }
}

/** Turns an OSRM /route response (geometries=geojson) into a RoadRoute, or null if unusable. */
export function parseOsrmResponse(payload: unknown): RoadRoute | null {
  const p = payload as { code?: string; routes?: RawLeg[] } | null
  if (!p || p.code !== 'Ok' || !p.routes?.length) return null
  return toRoadRoute(p.routes[0])
}

/** A road route plus the order OSRM chose: `order` holds indexes into the stops (0 = first stop). */
export interface RoadTrip extends RoadRoute {
  order: number[]
}

/**
 * Turns an OSRM /trip response into a RoadTrip. The request lists the depot first, then the stops;
 * each waypoint reports its position in the trip, so stops are sorted by that position.
 */
export function parseOsrmTripResponse(payload: unknown, stopCount: number): RoadTrip | null {
  const p = payload as { code?: string; trips?: RawLeg[]; waypoints?: { waypoint_index?: number }[] } | null
  if (!p || p.code !== 'Ok' || !p.trips?.length || !p.waypoints || p.waypoints.length !== stopCount + 1) return null
  const road = toRoadRoute(p.trips[0])
  if (!road) return null
  const pos = p.waypoints.map((w) => w.waypoint_index)
  if (pos.some((n) => typeof n !== 'number') || pos[0] !== 0) return null // the depot must be the start
  const order = pos
    .slice(1)
    .map((position, stopIndex) => ({ position: position as number, stopIndex }))
    .sort((a, b) => a.position - b.position)
    .map((x) => x.stopIndex)
  if (new Set(order).size !== stopCount) return null
  return { ...road, order }
}

const coordString = (points: LatLng[]) => points.map(([lat, lng]) => `${lng.toFixed(6)},${lat.toFixed(6)}`).join(';')

export function buildRouteUrl(points: LatLng[]) {
  return `${ROUTING_URL}/route/v1/driving/${coordString(points)}?overview=full&geometries=geojson&steps=false`
}

/** points[0] is the depot: the trip starts there, visits every other point and returns. */
export function buildTripUrl(points: LatLng[]) {
  return `${ROUTING_URL}/trip/v1/driving/${coordString(points)}?roundtrip=true&source=first&overview=full&geometries=geojson&steps=false`
}

export function buildTableUrl(points: LatLng[]) {
  return `${ROUTING_URL}/table/v1/driving/${coordString(points)}?annotations=distance,duration`
}

export const RETRY_DELAY_MS = 1200
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

type Attempt<T> = { value: T | null; retry: boolean; reason?: string }

async function attempt<T>(url: string, parse: (payload: unknown) => T | null): Promise<Attempt<T>> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
  try {
    const res = await fetch(url, { signal: controller.signal })
    // Busy or overloaded server: worth one more try. Other HTTP errors are final.
    if (res.status === 429 || res.status >= 500) return { value: null, retry: true, reason: `HTTP ${res.status}` }
    if (!res.ok) return { value: null, retry: false, reason: `HTTP ${res.status}` }
    const value = parse(await res.json())
    return value ? { value, retry: false } : { value: null, retry: false, reason: 'no road route found for these stops' }
  } catch (e) {
    // Network error, blocked request (CORS, ad blocker, offline) or timeout.
    return { value: null, retry: true, reason: (e as Error)?.message || 'request failed' }
  } finally {
    clearTimeout(timer)
  }
}

/** Fetch with one retry after a short pause; the reason for a final failure goes to the console. */
async function fetchOsrm<T>(url: string, parse: (payload: unknown) => T | null, what: string): Promise<T | null> {
  let result = await attempt(url, parse)
  if (!result.value && result.retry) {
    await sleep(RETRY_DELAY_MS)
    result = await attempt(url, parse)
  }
  if (!result.value) console.warn(`[EcoTrack] Road routing (${what}) failed: ${result.reason}.`, ROUTING_URL)
  return result.value
}

/** points = [lat, lng] pairs in visiting order. Resolves to null on any failure (never throws). */
export async function fetchRoadRoute(points: LatLng[]): Promise<RoadRoute | null> {
  if (points.length < 2 || points.length > MAX_WAYPOINTS) return null
  return fetchOsrm(buildRouteUrl(points), parseOsrmResponse, 'route')
}

/**
 * Asks OSRM for the best round trip depot -> every stop -> depot on the road network.
 * `stops` are [lat, lng]; the result's `order` lists them as indexes. Null on any failure.
 */
export async function fetchRoadTrip(depot: LatLng, stops: LatLng[]): Promise<RoadTrip | null> {
  if (stops.length < 2 || stops.length + 1 > MAX_WAYPOINTS) return null
  return fetchOsrm(buildTripUrl([depot, ...stops]), (p) => parseOsrmTripResponse(p, stops.length), 'trip')
}

export async function fetchRoadTable(points: LatLng[]): Promise<RoadTable | null> {
  if (points.length < 2 || points.length > MAX_WAYPOINTS) return null
  return fetchOsrm(buildTableUrl(points), (p) => parseOsrmTableResponse(p, points.length), 'distance table')
}

/**
 * Choose a round-trip stop order that minimizes OSRM road distance, using time as a tie-breaker.
 * Small tours are solved exactly with Held-Karp; larger tours use nearest-neighbour + 2-opt.
 * Matrix index 0 is the depot; returned indexes refer to the stops (0 = first stop).
 */
export function optimizeStopOrderByRoadDistance(distances: number[][], durations?: number[][]): number[] | null {
  const pointCount = distances.length
  const stopCount = pointCount - 1
  if (
    stopCount < 1 ||
    distances.some((row) => row.length !== pointCount || row.some((value) => !Number.isFinite(value))) ||
    (durations !== undefined &&
      (durations.length !== pointCount ||
        durations.some((row) => row.length !== pointCount || row.some((value) => !Number.isFinite(value)))))
  ) return null
  if (stopCount === 1) return [0]

  const tourTotal = (matrix: number[][], order: number[]) => {
    let total = matrix[0][order[0] + 1]
    for (let i = 1; i < order.length; i++) total += matrix[order[i - 1] + 1][order[i] + 1]
    return total + matrix[order[order.length - 1] + 1][0]
  }
  const tourDistance = (order: number[]) => tourTotal(distances, order)
  const tourDuration = (order: number[]) => durations ? tourTotal(durations, order) : 0
  const isBetter = (distance: number, duration: number, bestDistance: number, bestDuration: number) =>
    distance < bestDistance - 1e-6 || (Math.abs(distance - bestDistance) <= 1e-6 && duration < bestDuration)

  if (stopCount <= 16) {
    const stateCount = 1 << stopCount
    const costs = new Float64Array(stateCount * stopCount)
    costs.fill(Number.POSITIVE_INFINITY)
    const times = new Float64Array(stateCount * stopCount)
    times.fill(Number.POSITIVE_INFINITY)
    const parent = new Int8Array(stateCount * stopCount)
    parent.fill(-1)
    for (let last = 0; last < stopCount; last++) {
      costs[(1 << last) * stopCount + last] = distances[0][last + 1]
      times[(1 << last) * stopCount + last] = durations?.[0][last + 1] ?? 0
    }
    for (let mask = 1; mask < stateCount; mask++) {
      for (let last = 0; last < stopCount; last++) {
        if (!(mask & (1 << last))) continue
        const cost = costs[mask * stopCount + last]
        if (!Number.isFinite(cost)) continue
        for (let next = 0; next < stopCount; next++) {
          if (mask & (1 << next)) continue
          const nextMask = mask | (1 << next)
          const index = nextMask * stopCount + next
          const candidate = cost + distances[last + 1][next + 1]
          const candidateTime = times[mask * stopCount + last] + (durations?.[last + 1][next + 1] ?? 0)
          if (isBetter(candidate, candidateTime, costs[index], times[index])) {
            costs[index] = candidate
            times[index] = candidateTime
            parent[index] = last
          }
        }
      }
    }

    const fullMask = stateCount - 1
    let last = -1
    let bestDistance = Number.POSITIVE_INFINITY
    let bestDuration = Number.POSITIVE_INFINITY
    for (let i = 0; i < stopCount; i++) {
      const cost = costs[fullMask * stopCount + i] + distances[i + 1][0]
      const duration = times[fullMask * stopCount + i] + (durations?.[i + 1][0] ?? 0)
      if (isBetter(cost, duration, bestDistance, bestDuration)) {
        bestDistance = cost
        bestDuration = duration
        last = i
      }
    }
    if (last < 0 || !Number.isFinite(bestDistance)) return null
    const reversed: number[] = []
    let mask = fullMask
    while (last >= 0) {
      reversed.push(last)
      const previous = parent[mask * stopCount + last]
      mask ^= 1 << last
      last = previous
    }
    return reversed.reverse()
  }

  const remaining = new Set(Array.from({ length: stopCount }, (_, i) => i))
  const order: number[] = []
  let current = 0
  while (remaining.size) {
    let nearest = -1
    let nearestDistance = Number.POSITIVE_INFINITY
    let nearestDuration = Number.POSITIVE_INFINITY
    for (const stop of remaining) {
      const distance = distances[current][stop + 1]
      const duration = durations?.[current][stop + 1] ?? 0
      if (isBetter(distance, duration, nearestDistance, nearestDuration)) {
        nearest = stop
        nearestDistance = distance
        nearestDuration = duration
      }
    }
    if (nearest < 0 || !Number.isFinite(nearestDistance)) return null
    order.push(nearest)
    remaining.delete(nearest)
    current = nearest + 1
  }

  let improved = true
  let passes = 0
  while (improved && passes++ < 50) {
    improved = false
    for (let start = 0; start < order.length - 1; start++) {
      for (let end = start + 1; end < order.length; end++) {
        const candidate = [...order.slice(0, start), ...order.slice(start, end + 1).reverse(), ...order.slice(end + 1)]
        if (isBetter(tourDistance(candidate), tourDuration(candidate), tourDistance(order), tourDuration(order))) {
          order.splice(0, order.length, ...candidate)
          improved = true
        }
      }
    }
  }
  return order
}

const round1 = (n: number) => Math.round(n * 10) / 10

/**
 * Re-plans a route on the road network and replaces its straight-line numbers with road numbers.
 *
 * 1. OSRM /trip chooses the visiting order by road distance and returns the road path.
 * 2. If that fails, OSRM /route draws the road path for the order we already had.
 * 3. If that fails too, the route keeps its straight-line plan and is marked 'straight-line'.
 *
 * The unoptimized baseline is scaled by the same road/estimate ratio, so "saved" figures remain
 * estimates, not measured values.
 */
export async function withRoadPath(route: CollectionRoute, depot: LatLng): Promise<CollectionRoute> {
  const stopPoints = route.orderedStops.map((s) => [s.latitude, s.longitude] as LatLng)

  let orderedStops = route.orderedStops
  let road: RoadRoute | null = null

  // Minimize measured road distance (a useful fuel-consumption proxy); use estimated drive time
  // to break distance ties. The final /route response supplies displayed distance and time.
  const table = await fetchRoadTable([depot, ...stopPoints])
  if (table) {
    const order = optimizeStopOrderByRoadDistance(table.distances, table.durations)
    if (order) {
      orderedStops = order.map((i) => route.orderedStops[i])
      road = await fetchRoadRoute([depot, ...orderedStops.map((s) => [s.latitude, s.longitude] as LatLng), depot])
    }
  }

  // Keep a road-following fallback if the matrix or ordered-route request is unavailable.
  if (!road) {
    const trip = await fetchRoadTrip(depot, stopPoints)
    if (trip) {
      road = trip
      orderedStops = trip.order.map((i) => route.orderedStops[i])
    } else {
      road = await fetchRoadRoute([depot, ...stopPoints, depot])
    }
  }

  if (!road || road.distanceKm <= 0 || route.estimatedDistance <= 0) {
    return { ...route, distanceSource: 'straight-line' }
  }
  const stops = orderedStops.length
  const baselineKm = Math.max(route.baselineDistance * (road.distanceKm / route.estimatedDistance), road.distanceKm)
  const minutesPerKm = road.durationMin / road.distanceKm
  return {
    ...route,
    orderedStops,
    binIds: orderedStops.map((s) => s.binId),
    roadPath: road.path,
    distanceSource: 'road',
    estimatedDistance: round1(road.distanceKm),
    estimatedTime: Math.round(road.durationMin + stops * MINUTES_PER_STOP),
    baselineDistance: round1(baselineKm),
    baselineTime: Math.round(baselineKm * minutesPerKm + stops * MINUTES_PER_STOP),
  }
}
