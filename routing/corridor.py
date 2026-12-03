"""
"Why did we leave the highway only to come back to it?"  Every detour must pay for itself.

The inner-road preference makes a main road look expensive per metre, so the search may step off it, wander through
small roads and rejoin it. The whole-trip detour budget (routing/smart.py) cannot stop that: on a 22 km trip, 15% allows
3 km of pointless wandering anywhere along the way.

So the chosen route is compared, SECTION BY SECTION, with the sensible route: the quickest one by riding time (road speed,
sharp turns, jams and reported incidents). Where the two part and meet again, the chosen section is kept only if it costs
a limited amount of extra time. Otherwise the sensible section replaces it. The limit depends on what is being left:

  * a HIGHWAY (motorway / trunk): strict. A flowing highway is not left just to wander and come back to it;
  * any other road: lenient, so inner roads are still preferred over ordinary main roads when they make sense.
  * A jammed road is slow, so the sensible route itself leaves it (and the jam doubles its time): the inner roads stay.
"""
from core.config import (
    FREE_FLOW_SPEED_KMH, JAM_COST_MULTIPLIER, TURN_THRESHOLD_SHARP_DEG,
    HIGHWAY_EXTRA_TIME_RATIO, HIGHWAY_EXTRA_TIME_S, ROAD_EXTRA_TIME_RATIO, ROAD_EXTRA_TIME_S,
)
from routing.algorithms import turn_angle_deg
from routing.graph_qa import edge_class_group
from routing.snapping import DEFAULT_SPEED_KMH, SHARP_TURN_DELAY_S


def _edge(G, u, v):
    return min(G[u][v].values(), key=lambda d: float(d.get('length', 1.0)))


def section_length_m(G, nodes):
    return sum(float(_edge(G, u, v).get('length', 0.0)) for u, v in zip(nodes, nodes[1:]))


def section_time_s(G, nodes, before=None, after=None, congested_nodes=None, incident_nodes=None):
    """
    Riding time of a run of junctions. `before` / `after` are the junctions on either side of the section, so the turns
    needed to leave and rejoin a road are counted too.
    """
    seconds = 0.0
    for u, v in zip(nodes, nodes[1:]):
        edge = _edge(G, u, v)
        speed = FREE_FLOW_SPEED_KMH.get(edge_class_group(edge.get('highway')), DEFAULT_SPEED_KMH) / 3.6
        t = float(edge.get('length', 0.0)) / speed
        if congested_nodes and (u in congested_nodes or v in congested_nodes):
            t *= JAM_COST_MULTIPLIER
        if incident_nodes:
            t *= max(1.0, incident_nodes.get(u, 1.0), incident_nodes.get(v, 1.0))
        seconds += t
    around = ([before] if before is not None else []) + list(nodes) + ([after] if after is not None else [])
    sharp = sum(1 for a, b, c in zip(around, around[1:], around[2:])
                if a != c and turn_angle_deg(G, a, b, c) >= TURN_THRESHOLD_SHARP_DEG)
    return seconds + sharp * SHARP_TURN_DELAY_S


def is_highway_section(G, nodes):
    """True when at least half of the section's length is motorway or trunk road."""
    total = highway = 0.0
    for u, v in zip(nodes, nodes[1:]):
        edge = _edge(G, u, v)
        length = float(edge.get('length', 0.0))
        total += length
        if edge_class_group(edge.get('highway')) in ('motorway', 'trunk'):
            highway += length
    return total > 0 and highway >= 0.5 * total


def allowed_time_s(G, sensible_nodes, sensible_time_s):
    """The most time the route's own section may take in place of this sensible one."""
    if is_highway_section(G, sensible_nodes):
        return sensible_time_s * (1.0 + HIGHWAY_EXTRA_TIME_RATIO) + HIGHWAY_EXTRA_TIME_S
    return sensible_time_s * (1.0 + ROAD_EXTRA_TIME_RATIO) + ROAD_EXTRA_TIME_S


def shared_anchors(route, reference):
    """[(index in route, index in reference), ...]: the junctions both pass through, in the same order."""
    position = {node: i for i, node in enumerate(reference)}
    anchors, last = [], -1
    for i, node in enumerate(route):
        j = position.get(node)
        if j is not None and j > last:
            anchors.append((i, j))
            last = j
    return anchors


def without_loops(nodes):
    """Cuts out any loop left where two sections were joined (a junction visited twice)."""
    out, seen = [], {}
    for node in nodes:
        if node in seen:
            for dropped in out[seen[node] + 1:]:
                del seen[dropped]
            del out[seen[node] + 1:]
        else:
            seen[node] = len(out)
            out.append(node)
    return out


def remove_unjustified_detours(G, route, reference, congested_nodes=None, incident_nodes=None, max_length_m=None):
    """
    Returns (nodes, replaced): `route` with every section that is not worth its extra time replaced by the same stretch of
    `reference`. A replacement that would push the whole route past `max_length_m` is skipped.
    """
    anchors = shared_anchors(route, reference)
    if len(anchors) < 2:
        return list(route), 0

    length = section_length_m(G, route)
    out = list(route[:anchors[0][0] + 1])
    replaced = 0
    for (i, j), (next_i, next_j) in zip(anchors, anchors[1:]):
        mine = route[i:next_i + 1]
        theirs = reference[j:next_j + 1]
        if mine != theirs:
            before = route[i - 1] if i > 0 else None
            after = route[next_i + 1] if next_i + 1 < len(route) else None
            my_time = section_time_s(G, mine, before, after, congested_nodes, incident_nodes)
            their_time = section_time_s(G, theirs, before, after, congested_nodes, incident_nodes)
            if my_time > allowed_time_s(G, theirs, their_time):
                change = section_length_m(G, theirs) - section_length_m(G, mine)
                if max_length_m is None or length + change <= max_length_m:
                    mine, length, replaced = theirs, length + change, replaced + 1
        out.extend(mine[1:])
    out.extend(route[anchors[-1][0] + 1:])
    return without_loops(out), replaced
