/**
 * Makes the server's turn list match what the rider sees (pure, testable with `node --test`).
 *
 * The server measures a turn between straight lines from junction to junction, so a curving road can be announced as
 * "Turn right" where there is nothing to turn at. Each turn is checked against the drawn line itself:
 *  - the line barely bends there, or it only bends gently while staying on the same road: no instruction at all;
 *  - otherwise the direction and sharpness are taken from the line.
 * The app has no junction data, so a SHARP bend of a road is still announced.
 */
import type { TurnManeuver } from './types';
import { buildRoute, projectOnRoute, LatLngTuple, RouteGeometry } from './mapMatching';

const KY = 110574;
const WINDOW_M = 30;
const SKIP_M = 4; // the corner itself is left out of both measurements
const NO_TURN_DEG = 22; // less than this is straight on
const UNNAMED_TURN_DEG = 35; // an unnamed road must bend this much to be worth a turn instruction
const SAME_ROAD_TURN_DEG = 60; // staying on the same road, less than this is just the road bending
const SHARP_DEG = 60;
const U_TURN_DEG = 150;

/** Beyond this distance the banner says to carry on, rather than showing the far-off turn as if it were next. */
export const CONTINUE_BEYOND_M = 400;

const named = (road: string | null | undefined) => (road && road !== 'Unnamed Road' && road !== 'Destination' ? road : null);

function pointAt(route: RouteGeometry, alongM: number): [number, number] {
  const s = Math.max(0, Math.min(route.total, alongM));
  let lo = 0;
  let hi = route.cum.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (route.cum[mid] <= s) lo = mid;
    else hi = mid;
  }
  const span = route.cum[hi] - route.cum[lo];
  const t = span > 0 ? (s - route.cum[lo]) / span : 0;
  return [route.x[lo] + t * (route.x[hi] - route.x[lo]), route.y[lo] + t * (route.y[hi] - route.y[lo])];
}

/** How far the line turns at `alongM`, degrees, positive = to the right. null when there is not enough line to tell. */
export function bendDeg(route: RouteGeometry, alongM: number, beforeM = WINDOW_M, afterM = WINDOW_M): number | null {
  const bearing = (from: number, to: number) => {
    const a = pointAt(route, from);
    const b = pointAt(route, to);
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    return Math.hypot(dx, dy) < 1 ? null : (Math.atan2(dx, dy) * 180) / Math.PI;
  };
  const incoming = bearing(alongM - beforeM, alongM - SKIP_M);
  const outgoing = bearing(alongM + SKIP_M, alongM + afterM);
  return incoming === null || outgoing === null ? null : ((outgoing - incoming + 540) % 360) - 180;
}

export function refineManeuvers(maneuvers: TurnManeuver[], path: LatLngTuple[]): TurnManeuver[] {
  if (maneuvers.length < 3 || path.length < 2) return maneuvers;
  const route = buildRoute(path);
  let floor = 0;
  const along = maneuvers.map((m) => (floor = Math.max(floor, projectOnRoute(route, m.lat, m.lng).alongM)));

  const out: TurnManeuver[] = [{ ...maneuvers[0] }];
  let road = named(maneuvers[0].road_name);
  const drop = (m: TurnManeuver) => {
    out[out.length - 1].distance_m += m.distance_m; // the distance to the next instruction grows
  };

  for (let i = 1; i < maneuvers.length; i++) {
    const m = maneuvers[i];
    const next = named(m.road_name);
    const sameRoad = next !== null && next === road;
    road = next;
    if (m.type === 'arrive' || m.type === 'depart' || m.type === 'u_turn') {
      out.push({ ...m });
      continue;
    }
    // measure no further than half way to the neighbouring instructions, so one turn does not colour the next
    const room = (gap: number) => Math.max(10, Math.min(WINDOW_M, gap / 2));
    const bend = bendDeg(route, along[i], room(along[i] - along[i - 1]), room((along[i + 1] ?? route.total) - along[i]));
    if (bend === null) {
      out.push({ ...m });
      continue;
    }
    const size = Math.abs(bend);
    const turning = size >= NO_TURN_DEG && !(sameRoad && size < SAME_ROAD_TURN_DEG) && !(!next && size < UNNAMED_TURN_DEG);
    if (!turning) {
      // a new road name straight ahead is still worth saying; a bend is not
      if (next && !sameRoad && size < NO_TURN_DEG) {
        out.push({ ...m, type: 'straight', instruction: `Continue straight onto ${next}` });
      } else drop(m);
      continue;
    }
    const side = bend > 0 ? 'right' : 'left';
    const type: TurnManeuver['type'] =
      size >= U_TURN_DEG ? 'u_turn' : size >= SHARP_DEG ? `turn_${side}` : `slight_${side}`;
    const verb = type === 'u_turn' ? 'Make a U-turn' : size >= SHARP_DEG ? `Turn ${side}` : `Bear ${side}`;
    out.push({ ...m, type, instruction: next ? `${verb} onto ${next}` : verb });
  }
  return out;
}

/** The short stretch of the route through a turn, drawn on the map as an arrow. */
export function turnArrowPath(path: LatLngTuple[], lat: number, lng: number, reachM = 28): LatLngTuple[] {
  if (path.length < 2) return [];
  const route = buildRoute(path);
  const at = projectOnRoute(route, lat, lng).alongM;
  const from = Math.max(0, at - reachM);
  const to = Math.min(route.total, at + reachM);
  if (to - from < 5) return [];
  const back = (alongM: number): LatLngTuple => {
    const [x, y] = pointAt(route, alongM);
    return [route.lat0 + y / KY, route.lng0 + x / route.kx];
  };
  return [back(from), ...path.filter((_, i) => route.cum[i] > from && route.cum[i] < to), back(to)];
}
