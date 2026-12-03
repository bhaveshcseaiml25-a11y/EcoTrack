"""Road-following geometry from an OSRM-compatible routing server.

Why: straight lines between bins cut through buildings. This asks a routing engine for the
real driving path, distance and duration. If the server is disabled, unreachable or returns
an error, `road_route` returns None and callers fall back to straight-line estimates.

Default server is the public OSRM demo (https://router.project-osrm.org): free, no key, but
for light demo use only and with no uptime guarantee. For heavier use, run your own OSRM or
Valhalla and set ECOTRACK_ROUTING_URL. Any OSRM-compatible /route/v1/driving API works.
"""

import json
import logging
import urllib.error
import urllib.request
from dataclasses import dataclass

from app.config import settings

log = logging.getLogger("ecotrack.roads")

MAX_WAYPOINTS = 90  # the public demo server rejects very long coordinate lists


@dataclass(frozen=True)
class RoadRoute:
    geometry: list[list[float]]  # [[lat, lng], ...] following the roads
    distance_km: float
    duration_minutes: float


def parse_osrm_response(payload: dict) -> RoadRoute | None:
    """Turn an OSRM /route response (geometries=geojson) into a RoadRoute."""
    if not isinstance(payload, dict) or payload.get("code") != "Ok":
        return None
    routes = payload.get("routes") or []
    if not routes:
        return None
    r = routes[0]
    coords = (r.get("geometry") or {}).get("coordinates") or []
    if len(coords) < 2:
        return None
    return RoadRoute(
        geometry=[[round(lat, 6), round(lng, 6)] for lng, lat in coords],  # GeoJSON is [lng, lat]
        distance_km=round(float(r["distance"]) / 1000, 2),
        duration_minutes=round(float(r["duration"]) / 60, 1),
    )


def build_url(points: list[tuple[float, float]]) -> str:
    coords = ";".join(f"{lng:.6f},{lat:.6f}" for lat, lng in points)
    return f"{settings.routing_url}/route/v1/driving/{coords}?overview=full&geometries=geojson&steps=false"


def road_route(points: list[tuple[float, float]]) -> RoadRoute | None:
    """points = [(lat, lng), ...] in visiting order. None if roads could not be fetched."""
    if not settings.routing_enabled or len(points) < 2 or len(points) > MAX_WAYPOINTS:
        return None
    req = urllib.request.Request(build_url(points), headers={"User-Agent": "EcoTrack-demo/1.0"})
    try:
        with urllib.request.urlopen(req, timeout=settings.routing_timeout_seconds) as resp:
            return parse_osrm_response(json.loads(resp.read().decode("utf-8")))
    except (urllib.error.URLError, TimeoutError, ValueError, KeyError, OSError) as exc:
        log.warning("road routing unavailable, using straight-line estimate: %s", exc)
        return None
