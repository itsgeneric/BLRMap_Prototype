/** What the notification says during a trip (pure, testable). Same wording rules as the turn banner. */
import type { TurnManeuver } from './types';
import type { Notice } from './background';
import { maneuverTitle, formatManeuverDistance, formatDistance } from './geo';
import { formatClock, formatRemaining } from './eta';
import { CONTINUE_BEYOND_M } from './instructions';

export interface NoticeInput {
  rerouting: boolean;
  maneuver: TurnManeuver | null;
  distanceToManeuverM: number;
  currentRoadName: string | null;
  remainingS: number;
  remainingM: number;
  /** 0 = not known yet */
  arrivalMs: number;
}

export function navNotice(p: NoticeInput): Notice {
  const text = p.arrivalMs
    ? `${formatRemaining(p.remainingS)} · ${formatDistance(p.remainingM)} · arrive ${formatClock(p.arrivalMs)}`
    : '';
  if (p.rerouting) return { title: 'Rerouting…', text };
  const onward = p.currentRoadName ? `Continue on ${p.currentRoadName}` : 'Continue in the same direction';
  if (!p.maneuver) return { title: onward, text };
  const distance = formatManeuverDistance(p.distanceToManeuverM);
  const carryOn = p.maneuver.type !== 'arrive' && p.distanceToManeuverM > CONTINUE_BEYOND_M;
  return { title: `${distance} · ${carryOn ? onward : maneuverTitle(p.maneuver)}`, text };
}
