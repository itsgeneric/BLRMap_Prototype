"""
Choose the route that SAVES THE RIDER TIME, and show a time that can be compared with Google Maps.

The road weights only SUGGEST routes. Which one is ridden is decided by time:
  * Google's live-traffic time for each of OUR routes (services/external_api.fetch_route_eta), the same clock Google Maps
    uses for its own route, so "you save N minutes" is a like-for-like comparison;
  * when Google cannot measure them, our own estimate, scaled to today's traffic.

The rule that stops weights from forcing long rides: starting from the shortest candidate, a LONGER one replaces it only
if it saves enough time:   at least MIN_TIME_SAVING_S, at least MIN_TIME_SAVING_RATIO of the trip, and at least
SAVING_PER_EXTRA_KM_S for every extra kilometre (a longer ride costs fuel and effort).

Pure functions (no network, no graph search), so they can be tested exhaustively.
"""
from core.config import (
    MIN_TIME_SAVING_S, MIN_TIME_SAVING_RATIO, SAVING_PER_EXTRA_KM_S, FASTER_MAX_LENGTH_RATIO, FASTER_MAX_EXTRA_M,
    ETA_VIA_POINTS, CALIBRATION_RANGE, UNPROVEN_EXPRESSWAY_M,
)
from routing.algorithms import haversine_m

SAME_ROUTE_SHARE = 0.92      # two candidates sharing this much of their length are the same ride: measured once


def via_points(coords, count=ETA_VIA_POINTS):
    """`count` points spread evenly ALONG a route (never its two ends), so Google can be asked to follow it."""
    if len(coords) < 3 or count <= 0:
        return []
    along = [0.0]
    for (a_lat, a_lng), (b_lat, b_lng) in zip(coords, coords[1:]):
        along.append(along[-1] + haversine_m(a_lat, a_lng, b_lat, b_lng))
    total = along[-1]
    if total <= 0:
        return []
    count = min(count, max(1, int(total // 200)))          # never closer together than about 200 m
    points, i = [], 0
    for n in range(1, count + 1):
        target = total * n / (count + 1)
        while along[i + 1] < target:
            i += 1
        span = along[i + 1] - along[i]
        t = (target - along[i]) / span if span > 0 else 0.0
        (a_lat, a_lng), (b_lat, b_lng) = coords[i], coords[i + 1]
        points.append((a_lat + t * (b_lat - a_lat), a_lng + t * (b_lng - a_lng)))
    return points


def required_saving_s(extra_m, shorter_time_s):
    """How much time a route that is `extra_m` longer must save to be chosen over a shorter one."""
    return max(MIN_TIME_SAVING_S, MIN_TIME_SAVING_RATIO * shorter_time_s, SAVING_PER_EXTRA_KM_S * max(0.0, extra_m) / 1000.0)


def choose(options):
    """
    options: [{'distance_m': float, 'time_s': float, ...}]. Returns the index of the route to ride.
    Options much longer than the shortest (beyond FASTER_MAX_LENGTH_RATIO / FASTER_MAX_EXTRA_M) are never chosen.
    """
    if not options:
        raise ValueError("no route to choose from")
    order = sorted(range(len(options)), key=lambda i: (options[i]['distance_m'], options[i]['time_s']))
    shortest_m = options[order[0]]['distance_m']
    limit = max(shortest_m * FASTER_MAX_LENGTH_RATIO, shortest_m + FASTER_MAX_EXTRA_M)
    best = order[0]
    for i in order[1:]:
        candidate, current = options[i], options[best]
        if candidate['distance_m'] > limit:
            continue
        saving = current['time_s'] - candidate['time_s']
        if saving >= required_saving_s(candidate['distance_m'] - current['distance_m'], current['time_s']):
            best = i
    return best


def distinct(plans):
    """
    [(label, plan), ...] without near-duplicates: a plan whose road length is mostly shared with an earlier one is dropped.
    """
    kept = []
    for label, plan in plans:
        edges = set(zip(plan['nodes'], plan['nodes'][1:]))
        same = False
        for _, other in kept:
            other_edges = set(zip(other['nodes'], other['nodes'][1:]))
            union = len(edges | other_edges)
            if (union == 0 and abs(plan['distance_m'] - other['distance_m']) < 1) or (
                    union and len(edges & other_edges) / union >= SAME_ROUTE_SHARE):
                same = True
                break
        if not same:
            kept.append((label, plan))
    return kept


def traffic_factor(google_traffic_s, our_estimate_s):
    """Today's traffic as a multiple of our no-traffic estimate (Google's time / ours for a comparable route), bounded."""
    if not google_traffic_s or not our_estimate_s or our_estimate_s <= 0:
        return 1.0
    low, high = CALIBRATION_RANGE
    return min(high, max(low, google_traffic_s / our_estimate_s))


def allowed_on_estimates(expressway_m):
    """
    Which candidates may compete when only OUR ESTIMATE is available. expressway_m: motorway-class metres per candidate,
    the first being the inner-road one. One that adds more than UNPROVEN_EXPRESSWAY_M of it is left out: we cannot tell
    whether a two-wheeler may ride there, and the speed we assume for it would decide the choice.
    """
    limit = expressway_m[0] + UNPROVEN_EXPRESSWAY_M
    return [i for i, metres in enumerate(expressway_m) if metres <= limit]


def time_options(estimates, measured, factor=1.0):
    """
    Which clock to compare candidates with. estimates: our time per candidate; measured: Google's time per candidate or None.
    Times from different clocks are never compared with each other:
      * two or more candidates measured by Google (or the only candidate): only measured ones compete, on Google's clock;
      * otherwise every candidate competes on our estimate scaled by today's traffic.
    Returns (indices that compete, {index: seconds}, source).
    """
    known = [i for i, value in enumerate(measured) if value]
    if len(known) >= 2 or (len(estimates) == 1 and known):
        return known, {i: float(measured[i]) for i in known}, 'google_traffic'
    source = 'estimate_traffic_adjusted' if factor != 1.0 else 'estimate'
    return list(range(len(estimates))), {i: estimates[i] * factor for i in range(len(estimates))}, source
