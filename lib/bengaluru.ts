/** The app serves Bengaluru only: search is limited to this area (pure, testable). */
import type { SearchResult } from './types';

/** Bengaluru urban area, a little generous so places on its edge (airport side, Electronic City) are included. */
export const BENGALURU_BOUNDS = { south: 12.73, west: 77.34, north: 13.24, east: 77.85 };

export const inBengaluru = (p: { lat: number; lng: number } | null | undefined): boolean =>
  !!p &&
  p.lat >= BENGALURU_BOUNDS.south && p.lat <= BENGALURU_BOUNDS.north &&
  p.lng >= BENGALURU_BOUNDS.west && p.lng <= BENGALURU_BOUNDS.east;

/** Only places in Bengaluru, without repeats, in the order the search service ranked them. */
export function onlyBengaluru(results: SearchResult[]): SearchResult[] {
  const seen = new Set<string>();
  return results.filter((r) => {
    const key = `${r.name}|${r.lat.toFixed(4)}|${r.lng.toFixed(4)}`;
    if (!inBengaluru(r) || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
