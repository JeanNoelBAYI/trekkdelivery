/**
 * Rule-based surge (PRD §6: by zone and time window; no ML in v1). A pricing rule carries a list
 * of windows in the city's local time; the highest multiplier among the windows covering "now"
 * applies. Windows may run past midnight (22:00–02:00 belongs to the day it starts).
 */
import { localWeekMinute, parseHhMm } from './opening-hours';

export interface SurgeWindow {
  /** Local weekdays the window starts on, 0 = Sunday. */
  readonly weekdays: readonly number[];
  readonly from: string;
  readonly to: string;
  /** Multiplier in bps, at least 10000 (no surge) and at most 30000 (3×). */
  readonly bps: number;
}

export const NO_SURGE = 10_000;
export const MAX_SURGE = 30_000;

const DAY = 24 * 60;
const WEEK = 7 * DAY;

export function validateSurgeWindow(w: SurgeWindow): void {
  if (!Number.isInteger(w.bps) || w.bps < NO_SURGE || w.bps > MAX_SURGE) throw new Error(`Surge must be between ${NO_SURGE} and ${MAX_SURGE} bps`);
  if (!w.weekdays.length || w.weekdays.some((d) => !Number.isInteger(d) || d < 0 || d > 6)) throw new Error('weekdays must be 0..6');
  if (parseHhMm(w.from) === parseHhMm(w.to)) throw new Error('A surge window cannot start and end at the same time');
}

/** The surge multiplier (bps) at an instant. 10000 when no window applies. */
export function surgeBpsAt(windows: readonly SurgeWindow[], at: Date, timeZone: string): number {
  if (!windows.length) return NO_SURGE;
  const now = localWeekMinute(at, timeZone);
  let best = NO_SURGE;
  for (const w of windows) {
    validateSurgeWindow(w);
    const from = parseHhMm(w.from);
    let to = parseHhMm(w.to);
    if (to < from) to += DAY;
    for (const d of w.weekdays) {
      const s = d * DAY + from;
      const e = d * DAY + to;
      // Saturday-night windows spill into Sunday morning: also test the interval shifted a week back.
      if ((now >= s && now < e) || (now >= s - WEEK && now < e - WEEK)) best = Math.max(best, w.bps);
    }
  }
  return best;
}
