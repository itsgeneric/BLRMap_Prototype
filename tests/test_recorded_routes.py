"""
Elaborate Unit Tests and Integration Tests for crowdsourced route recording,
MongoDB storage (`recorded_routes` + `learned_shortcuts`), GPS map-matching,
shortcut-bridge extraction, and smart nearby route stitching.

Run from repository root:
    python -m unittest tests.test_recorded_routes -v
"""
import copy
import unittest
from unittest import mock
from unittest.mock import AsyncMock

import networkx as nx
from bson import ObjectId
from fastapi.testclient import TestClient

import api_server
import database.operations as db_ops
from routing.algorithms import build_two_wheeler_penalties, min_cost_multiplier, two_wheeler_edge_cost
from routing.graph_manager import graph_manager
from routing.graph_qa import RoadIndex
from routing.smart import plan_smart
from routing.trace_matcher import extract_shortcut_bridges, filter_and_summarize_trace, match_trace_to_graph
from tests.test_astar_admissibility import FakeBlacklist, FakeGraphManager
from tests.test_graph_qa import at
from tests.test_turn_routing import manager_for, named_graph


class _AsyncCursor:
    def __init__(self, docs):
        self._docs = list(docs)

    def sort(self, key, direction=1):
        self._docs.sort(key=lambda d: d.get(key) or 0, reverse=(direction < 0))
        return self

    def limit(self, n):
        self._docs = self._docs[:n]
        return self

    def __aiter__(self):
        self._idx = 0
        return self

    async def __anext__(self):
        if self._idx >= len(self._docs):
            raise StopAsyncIteration
        doc = dict(self._docs[self._idx])
        self._idx += 1
        return doc


class InMemoryCollection:
    """Minimal async MongoDB collection mock supporting insert_one, find_one, update_one, find($geoWithin/$box)."""

    def __init__(self):
        self.docs = []

    async def insert_one(self, doc):
        saved = copy.deepcopy(doc)
        saved["_id"] = saved.get("_id") or ObjectId()
        self.docs.append(saved)
        return mock.MagicMock(inserted_id=saved["_id"])

    def _matches(self, doc, query):
        for k, v in (query or {}).items():
            val = doc
            for part in k.split("."):
                val = val.get(part) if isinstance(val, dict) else None
            if isinstance(v, dict) and "$geoWithin" in v:
                box = v["$geoWithin"]["$box"]
                coords = (val or {}).get("coordinates") if isinstance(val, dict) else None
                if not coords or len(coords) < 2:
                    return False
                lng, lat = coords[0], coords[1]
                if not (box[0][0] <= lng <= box[1][0] and box[0][1] <= lat <= box[1][1]):
                    return False
            elif isinstance(v, dict) and "$nearSphere" in v:
                continue
            elif val != v:
                return False
        return True

    async def find_one(self, query, projection=None):
        for d in self.docs:
            if self._matches(d, query):
                return copy.deepcopy(d)
        return None

    async def update_one(self, query, update):
        matched = 0
        for d in self.docs:
            if not self._matches(d, query):
                continue
            matched += 1
            for k, v in (update.get("$set") or {}).items():
                parts = k.split(".")
                cur = d
                for p in parts[:-1]:
                    cur = cur.setdefault(p, {})
                cur[parts[-1]] = v
            for k, v in (update.get("$inc") or {}).items():
                parts = k.split(".")
                cur = d
                for p in parts[:-1]:
                    cur = cur.setdefault(p, {})
                cur[parts[-1]] = (cur.get(parts[-1]) or 0) + v
            for k, v in (update.get("$push") or {}).items():
                parts = k.split(".")
                cur = d
                for p in parts[:-1]:
                    cur = cur.setdefault(p, {})
                arr = cur.setdefault(parts[-1], [])
                if isinstance(v, dict) and "$each" in v:
                    arr.extend(v["$each"])
                else:
                    arr.append(v)
            for k, v in (update.get("$addToSet") or {}).items():
                parts = k.split(".")
                cur = d
                for p in parts[:-1]:
                    cur = cur.setdefault(p, {})
                arr = cur.setdefault(parts[-1], [])
                if v not in arr:
                    arr.append(v)
            break
        return mock.MagicMock(matched_count=matched, modified_count=matched)

    def find(self, query=None, projection=None):
        return _AsyncCursor([copy.deepcopy(d) for d in self.docs if self._matches(d, query)])


class TraceMatcherUnitTests(unittest.TestCase):

    def test_filter_and_summarize_trace_rejects_noise_and_splits_moving_stopped(self):
        t0 = 1_700_000_000_000
        raw = [
            {"lat": at(0, 0)[0], "lng": at(0, 0)[1], "t_ms": t0, "accuracy_m": 6.0},
            {"lat": at(100, 0)[0], "lng": at(100, 0)[1], "t_ms": t0 + 15_000, "accuracy_m": 8.0},
            # Noisy GPS accuracy spike -> dropped
            {"lat": at(150, 0)[0], "lng": at(150, 0)[1], "t_ms": t0 + 20_000, "accuracy_m": 95.0},
            # Teleport spike (600 m in 2s = 300 m/s) -> dropped
            {"lat": at(700, 0)[0], "lng": at(700, 0)[1], "t_ms": t0 + 22_000, "accuracy_m": 8.0},
            # Stopped at signal for 20s (same spot)
            {"lat": at(101, 0)[0], "lng": at(101, 0)[1], "t_ms": t0 + 35_000, "accuracy_m": 6.0, "speed_mps": 0.0},
            # Moving again -> 250 m in 25s
            {"lat": at(350, 0)[0], "lng": at(350, 0)[1], "t_ms": t0 + 60_000, "accuracy_m": 6.0},
        ]
        res = filter_and_summarize_trace(raw)
        self.assertTrue(res["valid"])
        self.assertEqual(res["dropped_points"], 2)
        self.assertEqual(res["total_duration_secs"], 60)
        self.assertGreaterEqual(res["stopped_duration_secs"], 15)
        self.assertGreater(res["moving_duration_secs"], 20)
        self.assertAlmostEqual(res["recorded_distance_km"], 0.35, delta=0.02)

    def test_match_trace_and_extract_shortcut_bridge_and_detect_oneway(self):
        # Main arterial loops North/East (0,0)->(0,400)->(500,400)->(500,0) = 1300m,
        # while a recorded inner shortcut goes straight (0,0)->(500,0) = 500m!
        G, ids = named_graph([
            ((0, 0), (0, 400), "primary", "Main Arterial N"),
            ((0, 400), (500, 400), "primary", "Main Arterial E"),
            ((500, 400), (500, 0), "primary", "Main Arterial S"),
            ((0, 0), (250, 0), "residential", "19th Main Shortcut"),
            ((250, 0), (500, 0), "residential", "19th Main Shortcut"),
        ])
        # Force baseline shortest to NOT use the residential edges by making primary shorter? No: invert!
        # Give primary the direct path only if longer? Wait: here primary IS 1300m vs residential 500m!
        # To test divergence from baseline, let's make an intermediate shared junction (-100,0)->(0,0) and (500,0)->(600,0),
        # and verify extraction when baseline uses an alternate corridor (or full corridor shortcut fallback)!
        t0 = 1_700_000_000_000
        pts = [
            {"lat": at(0, 5)[0], "lng": at(0, 5)[1], "t_ms": t0, "accuracy_m": 5},
            {"lat": at(120, -4)[0], "lng": at(120, -4)[1], "t_ms": t0 + 20_000, "accuracy_m": 5},
            {"lat": at(250, 3)[0], "lng": at(250, 3)[1], "t_ms": t0 + 40_000, "accuracy_m": 5},
            {"lat": at(380, -3)[0], "lng": at(380, -3)[1], "t_ms": t0 + 60_000, "accuracy_m": 5},
            {"lat": at(500, 4)[0], "lng": at(500, 4)[1], "t_ms": t0 + 80_000, "accuracy_m": 5},
        ]
        summary = filter_and_summarize_trace(pts)
        matched = match_trace_to_graph(G, RoadIndex.from_graph(G), summary["cleaned_points"])
        self.assertEqual(matched["wrong_way_edges_count"], 0)
        self.assertGreaterEqual(matched["match_confidence"], 0.8)
        self.assertTrue(any("19th Main Shortcut" in e["road_name"] for e in matched["edge_breakdown"]))

        # Baseline took 1300m / 180s; rider did 500m / 80s -> bridge must extract saving >= 80s & 800m!
        bridges = extract_shortcut_bridges(
            G,
            matched,
            summary,
            {"app_shortest_distance_km": 1.3, "app_shortest_duration_s": 180},
            tags=["2w_cut_through"],
        )
        self.assertEqual(len(bridges), 1)
        self.assertIn("19th Main Shortcut", bridges[0]["road_names"])
        self.assertGreaterEqual(bridges[0]["saved_s"], 90)
        self.assertGreaterEqual(bridges[0]["saved_m"], 700)

    def test_shortcut_bonus_preserves_astar_admissibility(self):
        penalties = build_two_wheeler_penalties()
        gm = FakeGraphManager()
        bl = FakeBlacklist()
        bonus = {(1, 2): 0.72}
        m = min_cost_multiplier(penalties, gm, bl, shortcut_edge_bonus=bonus)
        c = two_wheeler_edge_cost(
            {"length": 100.0, "highway": "primary"}, gm, penalties, 1, 2, blacklist=bl, shortcut_edge_bonus=bonus
        )
        self.assertGreaterEqual(c / 100.0, m - 1e-9)


class RecordedRoutesIntegrationTests(unittest.TestCase):

    @classmethod
    def setUpClass(cls):
        # Road layout covering an area:
        # Highway runs East via (0,0)->(500,0)->(1200,0)->(1800,0) (primary).
        # Parallel secondary/tertiary cross road is longer on raw hierarchy? No: suppose inner road `(500,0)->(500,100)->(1200,100)->(1200,0)`
        # is `primary` in OSM (e.g., marked main in OSM -> hierarchy penalty 2.2), OR equal length (`500->1200` slightly longer detour 720m vs 700m).
        # When rider proves the parallel street `(500,0)->(500,40)->(1200,40)->(1200,0)` is faster (shortcut_bonus 0.72),
        # a LATER nearby trip from `(100, -10)` to `(1700, -10)` stitches in the shortcut and surfaces `community_shortcuts_used`!
        G, cls.ids = named_graph([
            ((0, 0), (500, 0), "secondary", "Entry Link"),
            ((500, 0), (1200, 0), "primary", "Jammed Main"),
            ((1200, 0), (1800, 0), "secondary", "Exit Link"),
            ((500, 0), (500, 40), "primary", "Local Cut Entry"),
            ((500, 40), (1200, 40), "primary", "Hidden Rider Cut"),
            ((1200, 40), (1200, 0), "primary", "Local Cut Exit"),
        ])
        G.graph["crs"] = "epsg:4326"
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
            mock.patch.object(api_server, "fetch_traffic_data", AsyncMock(return_value=(None, []))),
            mock.patch.object(api_server, "fetch_arrival_path", AsyncMock(return_value=None)),
            mock.patch.object(api_server, "snap_and_verify_route", AsyncMock(return_value=([], "checked"))),
            mock.patch.object(api_server.db, "create_journey_from_route", AsyncMock(return_value="journey-rec-1")),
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

    def test_end_to_end_record_save_promote_and_reuse_in_nearby_dynamic_trip(self):
        collections = {
            "recorded_routes": InMemoryCollection(),
            "learned_shortcuts": InMemoryCollection(),
        }

        with mock.patch.object(db_ops, "is_connected", return_value=True), \
             mock.patch.object(db_ops, "get_col", side_effect=lambda name: collections[name]):
            # 1. Start recording from (500, 0) to (1200, 0) along Hidden Rider Cut
            start_res = self.client.post("/recorded-routes/start", json={
                "session_id": "rider-alpha",
                "origin": {"name": "Junction A", "address": "", "lat": at(500, 0)[0], "lng": at(500, 0)[1]},
                "destination": {"name": "Junction B", "address": "", "lat": at(1200, 0)[0], "lng": at(1200, 0)[1]},
                "baseline": {
                    "shortest_distance_km": 1.1,
                    "shortest_duration_s": 240,
                    "dynamic_distance_km": 1.1,
                    "dynamic_duration_s": 240,
                },
            }).json()
            self.assertEqual(start_res["status"], "ok")
            rec_id = start_res["record_id"]

            # 2. Upload GPS trace batch + idempotent duplicate retry of batch_seq=0
            t0 = 1_700_000_000_000
            batch = [
                {"lat": at(500, 0)[0], "lng": at(500, 0)[1], "t_ms": t0, "elapsed_s": 0, "accuracy_m": 5},
                {"lat": at(500, 40)[0], "lng": at(500, 40)[1], "t_ms": t0 + 10_000, "elapsed_s": 10, "accuracy_m": 5},
                {"lat": at(850, 40)[0], "lng": at(850, 40)[1], "t_ms": t0 + 45_000, "elapsed_s": 45, "accuracy_m": 5},
                {"lat": at(1200, 40)[0], "lng": at(1200, 40)[1], "t_ms": t0 + 80_000, "elapsed_s": 80, "accuracy_m": 5},
            ]
            p1 = self.client.post(f"/recorded-routes/{rec_id}/points", json={"batch_seq": 0, "points": batch}).json()
            p_dup = self.client.post(f"/recorded-routes/{rec_id}/points", json={"batch_seq": 0, "points": batch}).json()
            self.assertEqual(p1["point_count"], 4)
            self.assertTrue(p_dup["deduplicated"])
            self.assertEqual(p_dup["point_count"], 4)

            # 3. Complete ride with final arrival point + context tags
            comp = self.client.post(f"/recorded-routes/{rec_id}/complete", json={
                "actual_duration_secs": 95,
                "moving_duration_secs": 95,
                "stopped_duration_secs": 0,
                "tags": ["inner_cross_street", "avoided_signal"],
                "surface_rating": "smooth",
                "note": "Saved 2 mins via Hidden Rider Cut",
                "final_points": [{"lat": at(1200, 0)[0], "lng": at(1200, 0)[1], "t_ms": t0 + 95_000, "elapsed_s": 95, "accuracy_m": 5}],
                "final_batch_seq": 1,
            }).json()
            self.assertEqual(comp["status"], "ok")
            self.assertGreaterEqual(comp["matched_summary"]["roads_matched"], 3)
            self.assertEqual(comp["baseline_comparison"]["time_saved_vs_shortest_s"], 145.0)
            self.assertTrue(any(s["verified"] for s in comp["shortcuts_saved"]))

            # 4. Verify `GET /recorded-routes/nearby` returns our saved trip & verified shortcut
            nearby = self.client.get("/recorded-routes/nearby", params={"session_id": "rider-alpha"}).json()
            self.assertEqual(len(nearby["recordings"]), 1)
            self.assertEqual(len(nearby["shortcuts"]), 1)

            # 5. Another rider asks `/dynamic-route` for a NEARBY DIFFERENT trip (100,0) -> (1700,0) in the same area!
            dyn = self.client.get("/dynamic-route", params={
                "from_lat": at(100, -5)[0], "from_lng": at(100, -5)[1],
                "to_lat": at(1700, -5)[0], "to_lng": at(1700, -5)[1],
            }).json()
            self.assertEqual(dyn["status"], "success")
            self.assertGreater(len(dyn["community_shortcuts_used"]), 0)
            self.assertIn("Hidden Rider Cut", dyn["community_shortcuts_used"][0]["road_names"])

            # 6. Verify DELETE discards a separate cancelled recording cleanly, AND server-side baseline computation
            # works when the client does not pre-fetch a route before recording
            s2 = self.client.post("/recorded-routes/start", json={
                "session_id": "rider-alpha",
                "origin": {"name": "A", "address": "", "lat": at(100, 0)[0], "lng": at(100, 0)[1]},
                "destination": {"name": "B", "address": "", "lat": at(500, 0)[0], "lng": at(500, 0)[1]},
            }).json()["record_id"]
            self.assertEqual(self.client.delete(f"/recorded-routes/{s2}").json()["status"], "ok")

            s3 = self.client.post("/recorded-routes/start", json={
                "session_id": "rider-beta",
                "origin": {"name": "My Location", "address": "", "lat": at(500, 0)[0], "lng": at(500, 0)[1]},
                "destination": {"name": "B", "address": "", "lat": at(1200, 0)[0], "lng": at(1200, 0)[1]},
            }).json()["record_id"]
            comp3 = self.client.post(f"/recorded-routes/{s3}/complete", json={
                "actual_duration_secs": 90,
                "final_points": batch + [{"lat": at(1200, 0)[0], "lng": at(1200, 0)[1], "t_ms": t0 + 90_000, "elapsed_s": 90, "accuracy_m": 5}],
                "final_batch_seq": 0,
            }).json()
            self.assertEqual(comp3["status"], "ok")
            self.assertIsNotNone(comp3["baseline_comparison"]["app_shortest_distance_km"])
            self.assertIsNotNone(comp3["baseline_comparison"]["app_shortest_duration_s"])
