"""Pure-logic tests (no FastAPI/SQLAlchemy needed): `python -m pytest tests/test_logic.py`."""

from app.services.routing import Point, VehicleSpec, haversine_km, plan_routes
from app.services.status import alert_severity, bin_status, clamp_fill


def test_bin_status_boundaries():
    assert [bin_status(x) for x in (0, 49, 50, 79, 80, 99, 100)] == [
        "normal", "normal", "moderate", "moderate", "almost_full", "almost_full", "full",
    ]


def test_alert_severity_boundaries():
    assert alert_severity(79) is None
    assert alert_severity(80) == "warning"
    assert alert_severity(89) == "warning"
    assert alert_severity(90) == "high"
    assert alert_severity(99) == "high"
    assert alert_severity(100) == "critical"


def test_alert_severity_custom_thresholds():
    th = {"warning": 70, "high": 85, "critical": 100}
    assert alert_severity(70, th) == "warning"
    assert alert_severity(85, th) == "high"


def test_clamp():
    assert clamp_fill(-5) == 0 and clamp_fill(140) == 100


def test_haversine_zero_and_symmetry():
    assert haversine_km(10, 10, 10, 10) == 0
    assert abs(haversine_km(12.9, 77.5, 13.0, 77.6) - haversine_km(13.0, 77.6, 12.9, 77.5)) < 1e-9


def _bins(n):
    return [Point(f"BIN-{i:03d}", 12.9 + (i % 5) * 0.01, 77.5 + (i // 5) * 0.01, load_kg=50, fill=90) for i in range(n)]


def test_every_bin_assigned_once_when_capacity_allows():
    bins = _bins(12)
    vehicles = [VehicleSpec("V1", 12.9, 77.5, 1000), VehicleSpec("V2", 13.0, 77.6, 1000)]
    plan = plan_routes(bins, vehicles, depot=(12.95, 77.55))
    ids = [s.id for r in plan.routes for s in r.stops]
    assert sorted(ids) == sorted(b.id for b in bins)
    assert not plan.unassigned


def test_capacity_respected_and_overflow_reported():
    bins = _bins(10)  # 10 * 50kg = 500kg
    plan = plan_routes(bins, [VehicleSpec("V1", 12.9, 77.5, 200)], depot=(12.9, 77.5))
    assert sum(r.load_kg for r in plan.routes) <= 200
    assert len(plan.unassigned) == 6


def test_optimised_never_worse_than_baseline():
    plan = plan_routes(_bins(15), [VehicleSpec("V1", 12.9, 77.5, 5000)], depot=(12.9, 77.5))
    for r in plan.routes:
        assert r.distance_km <= r.baseline_distance_km + 1e-9


def test_no_vehicles_means_all_unassigned():
    plan = plan_routes(_bins(3), [], depot=(0, 0))
    assert plan.routes == [] and len(plan.unassigned) == 3


# ---- road routing -----------------------------------------------------------
import io
import json
import urllib.error
from unittest import mock

from app.services import roads
from app.services.routing import PlannedRoute, road_estimates

OSRM_OK = {
    "code": "Ok",
    "routes": [{
        "distance": 5200.0,
        "duration": 780.0,
        "geometry": {"type": "LineString", "coordinates": [[77.5946, 12.9716], [77.60, 12.975], [77.61, 12.98]]},
    }],
}


def test_parse_osrm_swaps_lng_lat_and_converts_units():
    r = roads.parse_osrm_response(OSRM_OK)
    assert r.geometry[0] == [12.9716, 77.5946]  # [lat, lng] for the map, not GeoJSON order
    assert r.distance_km == 5.2 and r.duration_minutes == 13.0


def test_parse_osrm_rejects_bad_payloads():
    assert roads.parse_osrm_response({"code": "NoRoute", "routes": []}) is None
    assert roads.parse_osrm_response({"code": "Ok", "routes": []}) is None
    assert roads.parse_osrm_response({"code": "Ok", "routes": [{"distance": 1, "duration": 1,
                                                                  "geometry": {"coordinates": [[1, 1]]}}]}) is None
    assert roads.parse_osrm_response("nonsense") is None


def test_url_uses_lng_lat_order():
    assert "77.594600,12.971600;77.600000,12.980000" in roads.build_url([(12.9716, 77.5946), (12.98, 77.6)])


class _Resp(io.BytesIO):
    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


def test_road_route_success_and_network_failure_fallback():
    pts = [(12.9716, 77.5946), (12.98, 77.60)]
    with mock.patch.object(roads, "settings", mock.Mock(routing_enabled=True, routing_url="http://x",
                                                        routing_timeout_seconds=1)):
        with mock.patch("urllib.request.urlopen", return_value=_Resp(json.dumps(OSRM_OK).encode())):
            assert roads.road_route(pts).distance_km == 5.2
        with mock.patch("urllib.request.urlopen", side_effect=urllib.error.URLError("down")):
            assert roads.road_route(pts) is None  # caller falls back to straight-line numbers
    with mock.patch.object(roads, "settings", mock.Mock(routing_enabled=False)):
        assert roads.road_route(pts) is None


def test_road_estimates_uses_road_numbers_and_never_negative_savings():
    stops = _bins(4)
    pr = PlannedRoute("V1", stops, distance_km=4.0, est_minutes=20, baseline_distance_km=6.0, baseline_minutes=30)
    dist, mins, base_km, base_min = road_estimates(pr, road_km=5.0, road_minutes=15.0, minutes_per_stop=4)
    assert dist == 5.0 and mins == 31            # 15 driving + 4 stops * 4 min
    assert base_km == 7.5 and base_min >= mins   # baseline scaled by road/straight ratio (5/4)
