"""
Elaborate Unit Tests and Integration Tests for live traffic timing and Bengaluru peak-hour simulation.

Run from repository root:
    python -m unittest tests.test_traffic_simulation -v
"""
from datetime import datetime, timezone
import unittest
from unittest import mock
from unittest.mock import AsyncMock

import networkx as nx
from fastapi.testclient import TestClient

import api_server
import services.external_api as external_api
from core.config import FREE_FLOW_SPEED_KMH, ROUTES_KEY
from routing.algorithms import build_two_wheeler_penalties, min_cost_multiplier, two_wheeler_edge_cost
from routing.graph_manager import graph_manager
from routing.graph_qa import RoadIndex
from routing.smart import detour_budget_m, plan_smart
from routing.traffic_sim import (
    TrafficSnapshot,
    build_congested_node_weights,
    compute_route_timing,
    next_peak_departure_iso,
    parse_duration_s,
    resolve_peak_active,
    sample_heading_waypoints,
)
from tests.test_astar_admissibility import FakeBlacklist, FakeGraphManager
from tests.test_graph_qa import at
from tests.test_smart_routing import road_map, snaps
from tests.test_turn_routing import manager_for, named_graph


class TrafficSimulationUnitTests(unittest.TestCase):

    def test_parse_duration_variants(self):
        self.assertEqual(parse_duration_s("1234s"), 1234.0)
        self.assertEqual(parse_duration_s("45.5s"), 45.5)
        self.assertEqual(parse_duration_s(600), 600.0)
        self.assertIsNone(parse_duration_s("0s"))
        self.assertIsNone(parse_duration_s(None))
        self.assertIsNone(parse_duration_s("bad"))

    def test_resolve_peak_active_ist_windows_and_overrides(self):
        # 18:15 IST = 12:45 UTC (evening peak)
        eve_peak_utc = datetime(2026, 12, 22, 12, 45, tzinfo=timezone.utc)
        # 09:30 IST = 04:00 UTC (morning peak)
        morn_peak_utc = datetime(2026, 12, 22, 4, 0, tzinfo=timezone.utc)
        # 14:00 IST = 08:30 UTC (mid-day off-peak)
        midday_utc = datetime(2026, 12, 22, 8, 30, tzinfo=timezone.utc)

        self.assertEqual(resolve_peak_active("auto", eve_peak_utc), (True, "auto"))
        self.assertEqual(resolve_peak_active("auto", morn_peak_utc), (True, "auto"))
        self.assertEqual(resolve_peak_active("auto", midday_utc), (False, "auto"))
        self.assertEqual(resolve_peak_active("peak", midday_utc), (True, "peak"))
        self.assertEqual(resolve_peak_active("off", eve_peak_utc), (False, "off"))
        # Invalid mode safely normalizes to auto
        self.assertEqual(resolve_peak_active("invalid", midday_utc), (False, "auto"))

    def test_next_peak_departure_iso_picks_future_weekday_evening_peak(self):
        # Saturday 10:00 UTC (15:30 IST) -> should advance to Monday 18:30 IST = 13:00 UTC
        sat_utc = datetime(2026, 12, 26, 10, 0, tzinfo=timezone.utc)
        iso = next_peak_departure_iso(sat_utc)
        parsed = datetime.strptime(iso, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)
        self.assertEqual(parsed.weekday(), 0)  # Monday
        self.assertEqual((parsed.hour, parsed.minute), (13, 0))  # 18:30 IST

    def test_sample_heading_waypoints_smooths_micro_jogs_and_skips_short_paths(self):
        short = [list(at(0, 0)), list(at(0, 80)), list(at(0, 120))]
        self.assertEqual(sample_heading_waypoints(short), [])

        route = [
            list(at(0, 0)),
            list(at(0, 600)),   # North 600 m
            list(at(6, 600)),   # tiny 6 m corner jog East
            list(at(6, 1500)),  # continues North 900 m
        ]
        wps = sample_heading_waypoints(route, max_points=5)
        self.assertGreater(len(wps), 0)
        for wp in wps:
            self.assertTrue(wp["heading"] <= 20 or wp["heading"] >= 340, f"unexpected heading {wp['heading']}")

    def test_graduated_congestion_weights_keep_astar_admissible(self):
        penalties = build_two_wheeler_penalties()
        gm = FakeGraphManager()
        bl = FakeBlacklist()
        m = min_cost_multiplier(penalties, gm, bl)
        weights = build_congested_node_weights(slow_nodes={1}, jam_nodes={2}, severe_nodes={3}, peak_active=True)
        self.assertLess(weights[1], weights[2])
        self.assertLess(weights[2], weights[3])
        for hw in ("motorway", "trunk", "primary", "secondary", "residential", "living_street"):
            c = two_wheeler_edge_cost(
                {"length": 100.0, "highway": hw}, gm, penalties, 1, 2,
                congested_node_weights=weights, blacklist=bl
            )
            self.assertGreaterEqual(c / 100.0, m - 1e-9)

    def test_peak_simulation_widens_detour_budget_and_bypasses_jammed_arterial(self):
        # Main primary road = 1000m (with jam at midpoint); inner residential bypass = 1240m (+24% detour).
        # Off-peak budget is 1150m (+15% / +300m -> 1300m on 1000m, or on 1100m -> 1400m).
        # Build a 2200m direct main road and a 2700m inner road (+22.7%: over 1.15x = 2530m, under 1.28x = 2816m!)
        G, ids = road_map([
            ([(-100, 0), (0, 0)], "residential", {}),
            ([(0, 0), (1000, 0), (2000, 0)], "primary", {}),
            ([(0, 0), (0, 250), (2000, 250), (2000, 0)], "residential", {}),
            ([(2000, 0), (2100, 0)], "residential", {}),
        ])
        index = RoadIndex.from_graph(G)
        gm = manager_for(G)
        bl = FakeBlacklist({})
        penalties = build_two_wheeler_penalties()
        # No explicit jam nodes: off-peak hierarchy preference 1.0 exceeds 1.15 budget (2700m > 2530m for 2200m trip),
        # so off-peak drops back toward direct primary; peak sim opens budget to 1.28x (2816m) and takes residential!
        jam_mid = {ids[(1000, 0)]}
        o_snaps = snaps(G, index, (-80, 0))
        d_snaps = snaps(G, index, (2080, 0))

        self.assertGreater(detour_budget_m(2200, peak_active=True), detour_budget_m(2200, peak_active=False))
        plan_off = plan_smart(G, gm, o_snaps, d_snaps, penalties, congested_nodes=None, blacklist=bl, peak_active=False)
        plan_peak = plan_smart(G, gm, o_snaps, d_snaps, penalties, congested_nodes=jam_mid, blacklist=bl, peak_active=True)

        self.assertLess(plan_off["distance_m"], 2200)
        self.assertGreater(plan_peak["distance_m"], 2500)
        self.assertFalse(plan_peak["through_traffic"])

    def test_compute_route_timing_corridor_jam_does_not_penalize_clear_inner_dynamic_route(self):
        # Corridor with primary road along y=0 (jammed in Google snapshot) and residential parallel along y=300 (clear)
        G, ids = named_graph([
            ((0, 0), (600, 0), "primary", "Main Arterial"),
            ((600, 0), (1200, 0), "primary", "Main Arterial"),
            ((0, 0), (0, 300), "residential", "Inner Cross"),
            ((0, 300), (1200, 300), "residential", "Inner Main"),
            ((1200, 300), (1200, 0), "residential", "Inner Cross"),
        ])
        G.nodes[ids[(600, 0)]]["highway"] = "traffic_signals"

        shortest_nodes = [ids[(0, 0)], ids[(600, 0)], ids[(1200, 0)]]
        dynamic_nodes = [ids[(0, 0)], ids[(0, 300)], ids[(1200, 300)], ids[(1200, 0)]]
        shortest_coords = [[G.nodes[n]["y"], G.nodes[n]["x"]] for n in shortest_nodes]
        dynamic_coords = [[G.nodes[n]["y"], G.nodes[n]["x"]] for n in dynamic_nodes]

        snap = TrafficSnapshot(
            duration_s=480.0,
            static_duration_s=210.0,
            distance_m=1200.0,
            poly_coords=shortest_coords,
            jam_coords=[list(at(600, 0)), list(at(300, 0)), list(at(900, 0))],
        )
        jam_set = {ids[(600, 0)]}

        t_short = compute_route_timing(
            G, shortest_nodes, shortest_coords, mode="shortest",
            static_duration_s=215.0, snapshot=snap, congested_nodes=jam_set, sim_peak="auto"
        )
        t_dyn = compute_route_timing(
            G, dynamic_nodes, dynamic_coords, mode="dynamic",
            static_duration_s=400.0, snapshot=snap, congested_nodes=jam_set, sim_peak="auto"
        )

        self.assertEqual(t_short["time_source"], "live")
        self.assertEqual(t_dyn["time_source"], "live")
        self.assertGreaterEqual(t_short["jams_count"], 1)
        self.assertEqual(t_dyn["jams_count"], 0)
        self.assertIn(t_short["traffic_status"], ("heavy", "severe"))
        self.assertEqual(t_dyn["traffic_status"], "clear")
        self.assertIn("Bypassing 1 jam point", t_dyn["traffic_label"])
        self.assertGreater(t_short["peak_max_duration_s"], t_short["duration_s"])
        self.assertLess(t_dyn["duration_s"], t_short["duration_s"])
        self.assertLess(t_dyn["peak_max_duration_s"], t_short["peak_max_duration_s"])

    def test_peak_sim_mode_computes_higher_peak_eta_even_offline(self):
        G, ids = named_graph([
            ((0, 0), (1000, 0), "primary", "Main Road"),
            ((1000, 0), (2000, 0), "primary", "Main Road"),
        ])
        G.nodes[ids[(1000, 0)]]["highway"] = "traffic_signals"
        nodes = [ids[(0, 0)], ids[(1000, 0)], ids[(2000, 0)]]
        coords = [[G.nodes[n]["y"], G.nodes[n]["x"]] for n in nodes]
        base_s = 2000.0 / (FREE_FLOW_SPEED_KMH["primary"] / 3.6)

        off = compute_route_timing(G, nodes, coords, mode="shortest", static_duration_s=base_s, sim_peak="off")
        peak = compute_route_timing(G, nodes, coords, mode="shortest", static_duration_s=base_s, sim_peak="peak")

        self.assertEqual(off["time_source"], "estimate")
        self.assertEqual(peak["time_source"], "peak_sim")
        self.assertTrue(peak["peak_active"])
        self.assertGreater(peak["duration_s"], off["duration_s"] * 1.6)
        self.assertGreaterEqual(peak["peak_max_duration_s"], peak["duration_s"])
        self.assertIn(peak["traffic_status"], ("heavy", "severe"))


class TrafficSimulationIntegrationTests(unittest.TestCase):

    @classmethod
    def setUpClass(cls):
        # Parallel network: arterial along y=0 (total ~1200m, signal at midpoint) and inner residential bypass y=100
        G, _ = named_graph([
            ((0, 0), (600, 0), "primary", "Outer Ring Rd"),
            ((600, 0), (1200, 0), "primary", "Outer Ring Rd"),
            ((0, 0), (0, 100), "residential", "1st Cross"),
            ((0, 100), (1200, 100), "residential", "2nd Main"),
            ((1200, 100), (1200, 0), "residential", "3rd Cross"),
        ])
        G.graph["crs"] = "epsg:4326"
        # Add traffic signal on the midpoint arterial node
        mid_node = min(G.nodes, key=lambda n: abs(G.nodes[n]["y"] - LAT_600_ZERO_Y) if False else abs(G.nodes[n]["x"] - at(600, 0)[1]) + abs(G.nodes[n]["y"] - at(600, 0)[0]))
        G.nodes[mid_node]["highway"] = "traffic_signals"

        cls._saved = (
            graph_manager.G,
            graph_manager.major_nodes,
            graph_manager.surface_penalties,
            dict(api_server._road_index_state),
            dict(api_server._landmark_state),
        )
        graph_manager.G = G
        graph_manager.major_nodes = set()
        graph_manager.surface_penalties = {}
        api_server._road_index_state.update(index=RoadIndex.from_graph(G), building=False, error=None)
        api_server._landmark_state.update(lm=None, building=False, error=None)

        cls.patches = [
            mock.patch.object(api_server, "fetch_arrival_path", AsyncMock(return_value=None)),
            mock.patch.object(api_server, "snap_and_verify_route", AsyncMock(return_value=([], "checked"))),
            mock.patch.object(api_server.db, "create_journey_from_route", AsyncMock(return_value="journey-sim-1")),
            mock.patch.object(api_server.db, "get_active_incident_penalties", AsyncMock(return_value={})),
        ]
        for p in cls.patches:
            p.start()
        cls.client = TestClient(api_server.app)

    @classmethod
    def tearDownClass(cls):
        for p in cls.patches:
            p.stop()
        (
            graph_manager.G,
            graph_manager.major_nodes,
            graph_manager.surface_penalties,
            road_state,
            landmark_state,
        ) = cls._saved
        api_server._road_index_state.clear()
        api_server._road_index_state.update(road_state)
        api_server._landmark_state.clear()
        api_server._landmark_state.update(landmark_state)

    def setUp(self):
        external_api.reset_traffic_caches()

    def test_unmocked_corridor_live_traffic_marks_shortest_as_live_and_caches_requests(self):
        from_pt = at(20, -10)
        to_pt = at(1180, -10)
        # Encoded polyline with 3 points: at(0,0), at(600,0), at(1200,0) -> encode manually or mock decode_polyline
        fake_coords = [list(at(0, 0)), list(at(600, 0)), list(at(1200, 0))]
        calls = []

        async def fake_post(url, json=None, headers=None, timeout=None):
            calls.append(json)
            resp = mock.MagicMock()
            resp.status_code = 200
            resp.raise_for_status = lambda: None
            if "departureTime" in (json or {}):
                resp.json.return_value = {"routes": [{"duration": "900s"}]}
            elif "intermediates" in (json or {}):
                # Path-matched response for Shortest along Outer Ring Rd
                dist = 1200 if len(json["intermediates"]) > 0 else 1200
                resp.json.return_value = {
                    "routes": [{
                        "duration": "660s",
                        "staticDuration": "210s",
                        "distanceMeters": dist,
                        "polyline": {"encodedPolyline": "fake"},
                        "travelAdvisory": {
                            "speedReadingIntervals": [
                                {"startPolylinePointIndex": 0, "endPolylinePointIndex": 1, "speed": "TRAFFIC_JAM"},
                                {"startPolylinePointIndex": 1, "endPolylinePointIndex": 2, "speed": "SLOW"},
                            ]
                        },
                    }]
                }
            else:
                resp.json.return_value = {
                    "routes": [{
                        "duration": "640s",
                        "staticDuration": "210s",
                        "distanceMeters": 1200,
                        "polyline": {"encodedPolyline": "fake"},
                        "travelAdvisory": {
                            "speedReadingIntervals": [
                                {"startPolylinePointIndex": 0, "endPolylinePointIndex": 2, "speed": "TRAFFIC_JAM"},
                            ]
                        },
                    }]
                }
            return resp

        fake_client = mock.MagicMock()
        fake_client.__aenter__ = AsyncMock(return_value=fake_client)
        fake_client.__aexit__ = AsyncMock(return_value=False)
        fake_client.post = fake_post

        with mock.patch.object(external_api, "ROUTES_KEY", "test-server-key"), \
             mock.patch.object(external_api, "decode_polyline", return_value=fake_coords), \
             mock.patch.object(api_server.httpx, "AsyncClient", return_value=fake_client), \
             mock.patch.object(external_api.httpx, "AsyncClient", return_value=fake_client):
            r_short = self.client.get("/route", params={
                "from_lat": from_pt[0], "from_lng": from_pt[1],
                "to_lat": to_pt[0], "to_lng": to_pt[1],
            }).json()

            self.assertEqual(r_short["status"], "success")
            self.assertEqual(r_short["time_source"], "live")
            self.assertEqual(r_short["duration_s"], 660.0)
            self.assertGreaterEqual(r_short["peak_max_duration_s"], 900.0)
            self.assertIn(r_short["traffic_status"], ("heavy", "severe"))
            self.assertGreaterEqual(r_short["jams_count"], 1)
            self.assertTrue(r_short["traffic_intervals"])

            # Now call /compare-routes for the same corridor: snapshot + peak caches should reuse corridor calls!
            calls_before = len(calls)
            cmp_res = self.client.get("/compare-routes", params={
                "from_lat": from_pt[0], "from_lng": from_pt[1],
                "to_lat": to_pt[0], "to_lng": to_pt[1],
            }).json()
            self.assertEqual(cmp_res["status"], "success")
            self.assertIsNotNone(cmp_res["shortest"])
            self.assertIsNotNone(cmp_res["dynamic"])
            # Dynamic should bypass the jammed midpoint and have fewer/no jams & lower peak max
            self.assertEqual(cmp_res["dynamic"]["jams_count"], 0)
            # Reused snapshot + peak cache means no extra uncached corridor+peak calls for compare!
            corridor_calls = [c for c in calls[calls_before:] if "intermediates" not in c and "departureTime" not in c]
            peak_calls = [c for c in calls[calls_before:] if "departureTime" in c]
            self.assertEqual(len(corridor_calls), 0)
            self.assertEqual(len(peak_calls), 0)

    def test_compare_routes_with_sim_peak_shows_clear_dynamic_advantage(self):
        from_pt = at(20, -10)
        to_pt = at(1180, -10)
        with mock.patch.object(external_api, "ROUTES_KEY", ""):
            res = self.client.get("/compare-routes", params={
                "from_lat": from_pt[0], "from_lng": from_pt[1],
                "to_lat": to_pt[0], "to_lng": to_pt[1],
                "sim_peak": "peak",
            }).json()

        self.assertEqual(res["status"], "success")
        s, d = res["shortest"], res["dynamic"]
        self.assertEqual(s["time_source"], "peak_sim")
        self.assertEqual(d["time_source"], "peak_sim")
        self.assertTrue(s["peak_active"])
        self.assertTrue(d["peak_active"])
        self.assertIn(s["traffic_status"], ("heavy", "severe"))
        self.assertLess(d["duration_s"], s["duration_s"])
        self.assertLess(d["peak_max_duration_s"], s["peak_max_duration_s"])
        self.assertEqual(res["fastest_choice"], "dynamic")
        self.assertGreaterEqual(res["time_diff_mins"], 1)
        self.assertGreaterEqual(res["peak_time_diff_mins"], 1)
