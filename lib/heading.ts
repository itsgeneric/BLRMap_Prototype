/**
 * Which way the map faces while navigating (pure, testable with `node --test`).
 *
 * The phone's compass is NEVER used here: turning the phone in the hand or on its mount must not turn the map.
 *  - On the route: the direction of the ROAD a little way ahead, so a turn rotates the map as the rider goes through it.
 *  - Off the route (or riding against it): the direction the rider is actually moving, measured over real distance.
 *  - Standing still: the direction is held.
 * easeHeading then turns the camera there gradually instead of jumping.
 */
import type { RouteGeometry } from './mapMatching';

const KY = 110574; // metres per degree of latitude (Bengaluru)

const START_MOVING_MPS = 1.5;
const STOP_MOVING_MPS = 0.8; // lower than the start value, so crawling traffic does not flicker between the two
const MIN_LOOKAHEAD_M = 18;
const MAX_LOOKAHEAD_M = 40;
const LOOKAHEAD_S = 3;
const COURSE_MIN_M = 8; // movement needed before it says which way the rider is going (less is GPS noise)
const WRONG_WAY_DEG = 120;
const WRONG_WAY_FIXES = 2; // one disagreeing measurement can be the lag of a sharp bend
const DEADBAND_DEG = 3; // smaller changes are ignored: no constant twitching

const TURN_TIME_CONSTANT_S = 0.45;
export const MAX_TURN_DEG_PER_S = 100;

const norm = (deg: number) => ((deg % 360) + 360) % 360;
/** Signed shortest turn from `from` to `to`, -180..180. */
export const turnDeg = (from: number, to: number) => ((to - from + 540) % 360) - 180;

/** The point `alongM` metres along the route, in the route's local metres. */
function pointAt(route: RouteGeometry, alongM: number): { x: number; y: number } {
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
  return {
    x: route.x[lo] + t * (route.x[hi] - route.x[lo]),
    y: route.y[lo] + t * (route.y[hi] - route.y[lo]),
  };
}

/** Compass direction of the road from `alongM` to `lookaheadM` further on (the last stretch when near the end). */
export function routeBearing(route: RouteGeometry, alongM: number, lookaheadM: number): number | null {
  const from = Math.max(0, Math.min(alongM, route.total - lookaheadM));
  const a = pointAt(route, from);
  const b = pointAt(route, from + lookaheadM);
  if (Math.hypot(b.x - a.x, b.y - a.y) < 0.5) return null;
  return norm((Math.atan2(b.x - a.x, b.y - a.y) * 180) / Math.PI);
}

export interface HeadingInput {
  route: RouteGeometry;
  alongM: number;
  /** the rider is on the route (RouteMatcher) */
  snapped: boolean;
  /** the filtered position, NOT the snapped one */
  lat: number;
  lng: number;
  speedMps: number;
  accuracy: number;
}

export class NavHeading {
  private heading: number | null = null;
  private moving = false;
  private anchor: { lat: number; lng: number } | null = null;
  private course: number | null = null;
  private against = 0;

  /** A new trip. A reroute does NOT reset: the map keeps facing the way it did. */
  reset(): void {
    this.heading = null;
    this.moving = false;
    this.anchor = null;
    this.course = null;
    this.against = 0;
  }

  /** One GPS fix. Returns the direction the map should face (degrees clockwise from north), or null if not yet known. */
  update(p: HeadingInput): number | null {
    this.moving = p.speedMps >= (this.moving ? STOP_MOVING_MPS : START_MOVING_MPS);
    const measured = this.updateCourse(p);

    if (this.heading !== null && !this.moving) return this.heading; // standing still: hold

    const lookahead = Math.max(MIN_LOOKAHEAD_M, Math.min(MAX_LOOKAHEAD_M, p.speedMps * LOOKAHEAD_S));
    const road = routeBearing(p.route, p.alongM, lookahead);
    let target: number | null;

    if (p.snapped && road !== null) {
      if (measured && this.course !== null) {
        this.against = Math.abs(turnDeg(road, this.course)) > WRONG_WAY_DEG ? this.against + 1 : 0;
      }
      target = this.against >= WRONG_WAY_FIXES && this.course !== null ? this.course : road;
    } else {
      this.against = 0;
      target = this.moving && this.course !== null ? this.course : this.heading ?? road;
    }

    if (target !== null && (this.heading === null || Math.abs(turnDeg(this.heading, target)) >= DEADBAND_DEG)) {
      this.heading = target;
    }
    return this.heading;
  }

  /** Direction of travel from real movement. Returns true when this fix produced a new measurement. */
  private updateCourse(p: HeadingInput): boolean {
    if (!this.moving) {
      this.anchor = { lat: p.lat, lng: p.lng };
      this.course = null;
      return false;
    }
    if (!this.anchor) {
      this.anchor = { lat: p.lat, lng: p.lng };
      return false;
    }
    const dx = (p.lng - this.anchor.lng) * 111320 * Math.cos((p.lat * Math.PI) / 180);
    const dy = (p.lat - this.anchor.lat) * KY;
    if (Math.hypot(dx, dy) < Math.max(COURSE_MIN_M, Math.min(20, p.accuracy))) return false;
    this.course = norm((Math.atan2(dx, dy) * 180) / Math.PI);
    this.anchor = { lat: p.lat, lng: p.lng };
    return true;
  }
}

/**
 * One animation frame of turning from `current` toward `target`: quick at first, settling gently, never faster than
 * MAX_TURN_DEG_PER_S, the short way round, and the same on a 60 Hz or a 120 Hz screen.
 */
export function easeHeading(current: number, target: number, dtS: number): number {
  const diff = turnDeg(current, target);
  if (Math.abs(diff) < 0.1) return norm(target);
  const dt = Math.max(0, Math.min(0.1, dtS));
  const eased = diff * (1 - Math.exp(-dt / TURN_TIME_CONSTANT_S));
  const limit = MAX_TURN_DEG_PER_S * dt;
  return norm(current + Math.max(-limit, Math.min(limit, eased)));
}
