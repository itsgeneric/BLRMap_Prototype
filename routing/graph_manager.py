import os
import json
import pickle
import osmnx as ox
import networkx as nx
from core.config import (
    BASE_DIR, GRAPH_FILE_PATH, GRAPH_PKL_PATH, SURFACE_QUALITY_FILE,
    INNER_ROAD_TYPES, MAIN_ROAD_TYPES,
    RESTRICTED_ACCESS_VALUES, GRAPH_CLEANUP_VERSION,
)
from routing.algorithms import haversine_m

class GraphManager:
    def __init__(self):
        self.G = None
        self.G_inner = None
        self.surface_penalties = {}
        self.bounds = {}
        self.center = {}
        self.major_nodes = set()

    def load_surface_penalties(self, path=SURFACE_QUALITY_FILE):
        if not os.path.exists(path):
            self.surface_penalties = {}
            return
        try:
            with open(path) as f:
                raw = json.load(f)
            self.surface_penalties = {k: float(v) for k, v in raw.items()}
        except Exception as exc:
            print(f"Could not load surface quality file: {exc}")
            self.surface_penalties = {}

    def get_surface_penalty(self, u, v) -> float:
        key_fwd = f"{u}_{v}"
        key_rev = f"{v}_{u}"
        return self.surface_penalties.get(key_fwd, self.surface_penalties.get(key_rev, 1.0))

    def load_graph(self):
        pkl_path = GRAPH_PKL_PATH
        if os.path.exists(pkl_path):
            print(f"Loading compiled road network directly from binary PKL: {pkl_path}...")
            with open(pkl_path, 'rb') as f:
                data = pickle.load(f)

            compiled = isinstance(data, dict) and 'major_nodes' in data and 'G_inner' in data
            # A compiled PKL holds the graph AFTER cleanup, so it cannot be re-cleaned with new rules: rebuild from GraphML.
            stale = compiled and data.get('cleanup_version') != GRAPH_CLEANUP_VERSION and os.path.exists(GRAPH_FILE_PATH)
            if stale:
                print("Road-cleanup rules changed since this PKL was built: rebuilding from the GraphML source "
                      "(about a minute, once)...")

            # Fast binary path: If PKL already contains pre-compiled, strongly-connected graph with indexes
            if compiled and not stale:
                self.G = data['G']
                self.G_inner = data.get('G_inner')
                self.major_nodes = data.get('major_nodes', set())
                self.bounds = data.get('bounds', {})
                self.center = data.get('center', {})
                print(f"Fast binary load complete: {len(self.G.nodes):,} nodes, {len(self.G.edges):,} edges (instant boot)")
                self.load_surface_penalties()
                from routing.edge_blacklist import edge_blacklist
                edge_blacklist.load()
                return

            if stale:
                self.G = ox.load_graphml(GRAPH_FILE_PATH)
                print(f"GraphML loaded: {len(self.G.nodes):,} nodes, {len(self.G.edges):,} edges (raw)")
            else:
                self.G = data['G'] if isinstance(data, dict) else data
                print(f"PKL loaded: {len(self.G.nodes):,} nodes, {len(self.G.edges):,} edges (raw)")
        else:
            print(f"Loading full road network directly from GraphML file: {GRAPH_FILE_PATH}...")
            self.G = ox.load_graphml(GRAPH_FILE_PATH)
            print(f"GraphML loaded: {len(self.G.nodes):,} nodes, {len(self.G.edges):,} edges (raw)")

        for u, v, key, data in self.G.edges(keys=True, data=True):
            data['length'] = float(data.get('length', 1.0))

        # ── Strip private, service, and non-public drivable roads ───────────
        # In OpenStreetMap, compound alleys, driveways, parking lanes, and paths
        # are tagged highway=service, track, path, footway, etc. Google Maps deliberately
        # hides these because they are not public drivable thoroughfares.
        # Routing through them makes the polyline cut through buildings or private plots.
        EXCLUDED_HIGHWAYS = {
            'service', 'track', 'path', 'footway', 'pedestrian',
            'steps', 'cycleway', 'corridor', 'bridleway', 'proposed',
            'construction', 'abandoned', 'platform', 'raceway', 'escape'
        }
        RESTRICTED_ACCESS = RESTRICTED_ACCESS_VALUES      # core/config.py ('permissive' roads are public: kept)
        RESTRICTED_SERVICE = {
            'parking_aisle', 'driveway', 'emergency_access', 'alley',
            'parking', 'drive-through', 'ground'
        }

        edges_to_remove = []
        for u, v, k, data in self.G.edges(keys=True, data=True):
            hw = data.get('highway', '')
            access = data.get('access', '')
            service = data.get('service', '')
            mv = data.get('motor_vehicle', '')
            mc = data.get('motorcycle', '')

            if isinstance(hw, list): hw = hw[0] if hw else ''
            if isinstance(access, list): access = access[0] if access else ''
            if isinstance(service, list): service = service[0] if service else ''
            if isinstance(mv, list): mv = mv[0] if mv else ''
            if isinstance(mc, list): mc = mc[0] if mc else ''

            hw_str = str(hw).lower()
            access_str = str(access).lower()
            service_str = str(service).lower()
            mv_str = str(mv).lower()
            mc_str = str(mc).lower()

            if hw_str in EXCLUDED_HIGHWAYS:
                edges_to_remove.append((u, v, k))
            elif access_str in RESTRICTED_ACCESS:
                edges_to_remove.append((u, v, k))
            elif service_str in RESTRICTED_SERVICE:
                edges_to_remove.append((u, v, k))
            elif mv_str in {'no', 'private', 'destination'}:
                edges_to_remove.append((u, v, k))
            elif mc_str in {'no', 'private'}:
                edges_to_remove.append((u, v, k))

        self.G.remove_edges_from(edges_to_remove)
        print(f"Removed {len(edges_to_remove):,} non-public/restricted road segments (service alleys, driveways, tracks, compound paths)")

        # ── Keep only the largest strongly connected component ──────────────
        # This removes any disconnected fragments or dead-end paper layout roads
        largest_scc = max(nx.strongly_connected_components(self.G), key=len)
        self.G = self.G.subgraph(largest_scc).copy()
        print(f"After cleanup: {len(self.G.nodes):,} nodes, {len(self.G.edges):,} edges (verified public drivable roads only)")
        # ───────────────────────────────────────────────────────────────────

        # Dynamically calculate map bounds & center point
        lats = [data['y'] for _, data in self.G.nodes(data=True)]
        lngs = [data['x'] for _, data in self.G.nodes(data=True)]
        self.bounds = {
            "min_lat": min(lats), "max_lat": max(lats),
            "min_lng": min(lngs), "max_lng": max(lngs)
        }
        self.center = {"lat": sum(lats) / len(lats), "lng": sum(lngs) / len(lngs)}

        self.G_inner = self.G.edge_subgraph(
            [(u, v, k) for u, v, k, d in self.G.edges(keys=True, data=True) if self._is_inner(d)]
        ).copy()

        # ── Index major arterial nodes for anti-rat-running transition penalties ──
        from core.config import MAJOR_HIGHWAY_TYPES
        self.major_nodes = set()
        for u, v, data in self.G.edges(data=True):
            hw = data.get('highway', '')
            if isinstance(hw, list): hw = hw[0] if hw else ''
            if hw in MAJOR_HIGHWAY_TYPES:
                self.major_nodes.add(u)
                self.major_nodes.add(v)
        print(f"Indexed {len(self.major_nodes):,} major corridor nodes for transition penalties")
        # ──────────────────────────────────────────────────────────────────────────

        self.load_surface_penalties()
        from routing.edge_blacklist import edge_blacklist
        edge_blacklist.load()

        # ── Auto-cache fully compiled graph binary for instant boots next time ──
        try:
            print(f"Caching optimized graph binary for instant boots next time to: {pkl_path}...")
            with open(pkl_path, 'wb') as f:
                pickle.dump({
                    'G': self.G,
                    'G_inner': self.G_inner,
                    'major_nodes': self.major_nodes,
                    'bounds': self.bounds,
                    'center': self.center,
                    'version': 2,
                    'cleanup_version': GRAPH_CLEANUP_VERSION,
                }, f, protocol=pickle.HIGHEST_PROTOCOL)
            print("Optimized binary PKL saved successfully.")
        except Exception as exc:
            print(f"Warning: Could not auto-cache optimized graph: {exc}")

    def _is_inner(self, data):
        hw = data.get('highway', 'unclassified')
        if isinstance(hw, list): hw = hw[0]
        return hw in INNER_ROAD_TYPES

    def route_nodes_to_coords(self, route):
        if not route: return []
        coords = [[self.G.nodes[route[0]]['y'], self.G.nodes[route[0]]['x']]]
        for i in range(len(route) - 1):
            u, v = route[i], route[i + 1]
            edge_pts = None

            if v in self.G[u]:
                best_edge = min(self.G[u][v].values(), key=lambda d: float(d.get('length', 1.0)))
                geom = best_edge.get('geometry')
                if geom is not None:
                    xs, ys = geom.xy
                    pts = list(zip(ys, xs))
                    u_lat, u_lng = self.G.nodes[u]['y'], self.G.nodes[u]['x']
                    if haversine_m(pts[-1][0], pts[-1][1], u_lat, u_lng) < haversine_m(pts[0][0], pts[0][1], u_lat, u_lng):
                        pts = pts[::-1]
                    edge_pts = [list(p) for p in pts[1:]]

            if edge_pts is None:
                edge_pts = [[self.G.nodes[v]['y'], self.G.nodes[v]['x']]]

            coords.extend(edge_pts)
        return coords

graph_manager = GraphManager()