/**
 * Centralized data-access layer. Every function returns a Promise so the mock
 * implementations (backed by localStorage) can be swapped for HTTP calls to a
 * real backend without touching UI components. Set NEXT_PUBLIC_ECOTRACK_API_URL
 * and replace the bodies below with `request(...)` calls when the backend is ready.
 */
import { CITY_CENTER, STORAGE_KEY } from './constants'
import { applyFillLevel, clampFill, makeId, optimizeRoutes, reconcileAlerts } from './logic'
import { createSeedDatabase } from './mock-data'
import { withRoadPath } from './roads'
import { buildAnalytics, type AnalyticsQuery } from './analytics'
import type {
  CollectionRoute,
  Complaint,
  ComplaintCategory,
  ComplaintStatus,
  Database,
  Settings,
  SmartBin,
  Vehicle
} from './types'

export const API_BASE_URL = (process.env.NEXT_PUBLIC_ECOTRACK_API_URL ?? 'http://localhost:8000/api/v1')
    .replace(/\/$/, '')

export async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers)
  headers.set('Accept', 'application/json')
  if (init.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json')
  }

  const response = await fetch(`${API_BASE_URL}${path}`, { ...init, headers })
  if (!response.ok) {
    throw new Error(`API ${response.status}: ${await response.text()}`)
  }
  return response.json() as Promise<T>
}
type ApiBin = {
  id: string
  latitude: number
  longitude: number
  location: string
  area: string
  category: string
  fillLevel: number
  status: 'normal' | 'moderate' | 'almost_full' | 'full'
  lastUpdated: string
}

type ApiVehicle = {
  id: string
  name: string
  driver: string
  status: 'available' | 'active' | 'maintenance'
  latitude: number
  longitude: number
  capacityKg: number
}
type BackendRouteOut = {
  id: number
  vehicle: { id: string }
  status: 'planned' | 'in_progress' | 'completed'
  stops: Array<{
    binId: string
    location: string
    area: string
    latitude: number
    longitude: number
    collected: boolean
  }>
  distanceKm: number
  estimatedMinutes: number
  baselineDistanceKm: number
  baselineMinutes: number
  geometry: number[][] | null
  distanceSource: 'road' | 'straight-line'
  createdAt: string
}

function mapBackendRoute(r: BackendRouteOut): CollectionRoute {
  return {
    id: String(r.id),
    vehicleId: r.vehicle.id,
    binIds: r.stops.map((s) => s.binId),
    orderedStops: r.stops.map((s) => ({
      binId: s.binId,
      location: `${s.location}, ${s.area}`,
      latitude: s.latitude,
      longitude: s.longitude,
      collected: s.collected,
    })),
    estimatedDistance: r.distanceKm,
    estimatedTime: r.estimatedMinutes,
    baselineDistance: r.baselineDistanceKm,
    baselineTime: r.baselineMinutes,
    roadPath: r.geometry?.map(([lat, lng]) => [lat, lng] as [number, number]),
    distanceSource: r.distanceSource,
    status:
      r.status === 'in_progress'
        ? 'in-progress'
        : r.status === 'completed'
          ? 'completed'
          : 'scheduled',
    createdAt: r.createdAt,
  }
}

async function fetchBackendRoutes(): Promise<CollectionRoute[]> {
  const routes = await request<BackendRouteOut[]>('/routes')
  return routes.map(mapBackendRoute)
}

export async function startRoute(routeId: string): Promise<Database> {
  await request<BackendRouteOut>(
    `/routes/${encodeURIComponent(routeId)}/start`,
    { method: 'POST' },
  )

  const routes = await fetchBackendRoutes()
  const routeByVehicle = new Map(
    routes.map((route) => [route.vehicleId, route.id]),
  )
  const mapData = await fetchBackendMapData(routeByVehicle)

  return mutate((db) => ({
    ...db,
    ...mapData,
    routes,
  }))
}

async function fetchBackendMapData(routeByVehicle = new Map<string, string>()) {
  const [binResult, apiVehicles] = await Promise.all([
    request<{ items: ApiBin[]; total: number }>('/bins?limit=500'),
    request<ApiVehicle[]>('/vehicles'),
  ])

  const bins: SmartBin[] = binResult.items.map((b) => ({
    id: b.id,
    latitude: b.latitude,
    longitude: b.longitude,
    location: b.location,
    area: b.area,
    fillLevel: b.fillLevel,
    wasteCategory: b.category,
    status: b.status === 'almost_full' ? 'almost-full' : b.status,
    lastUpdated: b.lastUpdated,
    alertTier: 0,
  }))

  const vehicles: Vehicle[] = apiVehicles.map((v) => ({
    id: v.id,
    vehicleName: v.name,
    driver: v.driver,
    latitude: v.latitude,
    longitude: v.longitude,
    depotLatitude: v.latitude,
    depotLongitude: v.longitude,
    status:
      routeByVehicle.has(v.id) || v.status === 'active'
        ? 'on-route'
        : v.status,
    capacityKg: v.capacityKg,
    assignedRoute: routeByVehicle.get(v.id) ?? null,
  }))

  return { bins, vehicles }
}

const LATENCY_MS = 180
const delay = <T,>(value: T, ms = LATENCY_MS) => new Promise<T>((r) => setTimeout(() => r(value), ms))

function load(): Database {
  if (typeof window === 'undefined') return createSeedDatabase()
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY)
    if (raw) {
      const parsed = JSON.parse(raw) as Database
      if (parsed.version === 1) return parsed
    }
  } catch {
    // Corrupt storage falls through to a fresh seed.
  }
  const seed = createSeedDatabase()
  save(seed)
  return seed
}

function save(db: Database) {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(db))
  } catch {
    throw new Error('Unable to save data locally. Storage may be full — try removing large image attachments.')
  }
}

function mutate(fn: (db: Database) => Database): Promise<Database> {
  const next = fn(load())
  save(next)
  return delay(next)
}

/* ---------------- Database snapshot ---------------- */

export async function fetchDatabase() {
  const db = load()
  const routeByVehicle = new Map<string, string>(
    db.routes.map((r) => [r.vehicleId, r.id]),
  )
  const mapData = await fetchBackendMapData(routeByVehicle)
  return delay({ ...db, ...mapData })
}

export function resetSimulation() {
  return mutate(() => createSeedDatabase())
}

/* ---------------- Smart bins ---------------- */

export function fetchBins() {
  return delay(load().bins)
}

export function updateBinFillLevels(updates: { id: string; fillLevel: number }[]) {
  return mutate((db) => {
    const now = new Date().toISOString()
    let alerts = db.alerts
    const byId = new Map(updates.map((u) => [u.id, u.fillLevel]))
    const bins = db.bins.map((bin) => {
      const level = byId.get(bin.id)
      if (level === undefined) return bin
      const { bin: next, alert } = applyFillLevel(bin, level, db.settings.thresholds, now)
      alerts = reconcileAlerts(alerts, next, alert, now)
      return next
    })
    return { ...db, bins, alerts }
  })
}

export function simulateBinActivity() {
  const db = load()
  const updates = db.bins
    .filter(() => Math.random() < 0.6)
    .map((b) => ({ id: b.id, fillLevel: clampFill(b.fillLevel + 3 + Math.random() * 14) }))
  return updateBinFillLevels(updates)
}

/* ---------------- Alerts ---------------- */

export function fetchAlerts() {
  return delay(load().alerts)
}

export function markAlertsRead(ids: string[] | 'all') {
  return mutate((db) => ({
    ...db,
    alerts: db.alerts.map((a) => (ids === 'all' || ids.includes(a.id) ? { ...a, isRead: true } : a)),
  }))
}

export function resolveAlert(id: string) {
  return mutate((db) => ({
    ...db,
    alerts: db.alerts.map((a) =>
      a.id === id ? { ...a, isResolved: true, isRead: true, resolvedAt: new Date().toISOString(), note: 'Resolved by administrator' } : a,
    ),
  }))
}

/* ---------------- Routes ---------------- */

type BackendOptimizeResult = {
  routes: Array<{
    id: number
    vehicle: { id: string }
    status: 'planned' | 'in_progress' | 'completed'
    stops: Array<{
      binId: string
      location: string
      area: string
      latitude: number
      longitude: number
      collected: boolean
    }>
    distanceKm: number
    estimatedMinutes: number
    baselineDistanceKm: number
    baselineMinutes: number
    geometry: number[][] | null
    distanceSource: 'road' | 'straight-line'
    createdAt: string
  }>
}

export async function generateCollectionRoutes(): Promise<Database> {
  const result = await request<BackendOptimizeResult>('/routes/optimize', {
    method: 'POST',
  })

  const routes: CollectionRoute[] = result.routes.map((r) => ({
    id: String(r.id),
    vehicleId: r.vehicle.id,
    binIds: r.stops.map((s) => s.binId),
    orderedStops: r.stops.map((s) => ({
      binId: s.binId,
      location: `${s.location}, ${s.area}`,
      latitude: s.latitude,
      longitude: s.longitude,
      collected: s.collected,
    })),
    estimatedDistance: r.distanceKm,
    estimatedTime: r.estimatedMinutes,
    baselineDistance: r.baselineDistanceKm,
    baselineTime: r.baselineMinutes,
    roadPath: r.geometry?.map(([lat, lng]) => [lat, lng] as [number, number]),
    distanceSource: r.distanceSource,
    status:
      r.status === 'in_progress'
        ? 'in-progress'
        : r.status === 'completed'
          ? 'completed'
          : 'scheduled',
    createdAt: r.createdAt,
  }))

  const routeByVehicle = new Map<string, string>(
  routes.map((r) => [r.vehicleId, r.id]),
)
const mapData = await fetchBackendMapData(routeByVehicle)

return mutate((db) => ({
  ...db,
  ...mapData,
  routes,
}))
}

/** Simulates the vehicle reaching its next stop and emptying that bin. */
export async function advanceRoute(routeId: string): Promise<Database> {
  const route = (await fetchBackendRoutes()).find((r) => r.id === routeId)
  if (!route) {
    throw new Error(`Route ${routeId} was not found in FastAPI`)
  }

  const stop = route.orderedStops.find((s) => !s.collected)
  if (!stop) return mutate((db) => db)

  const result = await request<{ route: BackendRouteOut }>(
    `/routes/${encodeURIComponent(routeId)}/stops/${encodeURIComponent(stop.binId)}/collect`,
    { method: 'POST' },
  )

  const updatedRoute = mapBackendRoute(result.route)
  const activeRoutes = await fetchBackendRoutes()
  const routes = activeRoutes.filter((r) => r.id !== updatedRoute.id)
  routes.push(updatedRoute)

  const routeByVehicle = new Map(
    activeRoutes.map((r) => [r.vehicleId, r.id]),
  )
  const mapData = await fetchBackendMapData(routeByVehicle)

  return mutate((db) => ({
    ...db,
    ...mapData,
    routes: [
      ...routes,
      ...db.routes.filter(
        (r) =>
          r.status === 'completed' &&
          r.id !== updatedRoute.id &&
          !routes.some((active) => active.id === r.id),
      ),
    ],
  }))
}

export async function clearRoutes(): Promise<Database> {
  await request<{ deleted: number }>('/routes/planned', {
    method: 'DELETE',
  })

  const routes = await fetchBackendRoutes()
  const routeByVehicle = new Map<string, string>(
    routes.map((route) => [route.vehicleId, route.id]),
  )
  const mapData = await fetchBackendMapData(routeByVehicle)

  return mutate((db) => ({
    ...db,
    ...mapData,
    routes,
  }))
}

/* ---------------- Complaints ---------------- */

export interface ComplaintInput {
  citizenName: string
  contact: string
  category: ComplaintCategory
  description: string
  image: string | null
  latitude: number
  longitude: number
  address: string
}

export async function submitComplaint(input: ComplaintInput): Promise<{ db: Database; complaint: Complaint }> {
  const now = new Date().toISOString()
  const complaint: Complaint = {
    ...input,
    id: `CMP-${String(Math.floor(10000 + Math.random() * 89999))}`,
    status: 'submitted',
    assignedTo: null,
    createdAt: now,
    history: [{ status: 'submitted', at: now }],
  }
  const db = await mutate((d) => ({ ...d, complaints: [complaint, ...d.complaints] }))
  return { db, complaint }
}

export function fetchComplaints() {
  return delay(load().complaints)
}

export function fetchComplaintById(id: string) {
  const found = load().complaints.find((c) => c.id.toLowerCase() === id.trim().toLowerCase()) ?? null
  return delay(found, 400)
}

export function updateComplaint(id: string, patch: { status?: ComplaintStatus; assignedTo?: string | null; note?: string }) {
  return mutate((db) => ({
    ...db,
    complaints: db.complaints.map((c) => {
      if (c.id !== id) return c
      const status = patch.status ?? (patch.assignedTo ? 'assigned' : c.status)
      const history = status !== c.status ? [...c.history, { status, at: new Date().toISOString(), note: patch.note }] : c.history
      return { ...c, status, assignedTo: patch.assignedTo !== undefined ? patch.assignedTo : c.assignedTo, history }
    }),
  }))
}

/* ---------------- Settings ---------------- */

export function updateSettings(patch: Partial<Settings>) {
  return mutate((db) => ({ ...db, settings: { ...db.settings, ...patch } }))
}

/* ---------------- Analytics ---------------- */

export function fetchAnalytics(query: AnalyticsQuery) {
  return delay(buildAnalytics(load(), query), 250)
}

export { makeId }
