/**
 * Weekly opening hours, evaluated in the branch's city time zone.
 *
 * A slot is `{ weekday, opens, closes }` in local "HH:MM" (weekday 0 = Sunday). When `closes` is
 * not after `opens` the slot runs past midnight into the next day (a 18:00–02:00 suya spot). "24:00"
 * closes at the end of the day. A weekday with no slot is closed.
 */
export interface HoursSlot {
  readonly weekday: number;
  readonly opens: string;
  readonly closes: string;
}

export interface OpenState {
  readonly open: boolean;
  /** Local "HH:MM" when the current slot ends (open only). */
  readonly closesAt?: string; // absent when open around the clock
  /** Next opening within 7 days (closed only). */
  readonly opensAt?: { readonly weekday: number; readonly time: string };
}

const DAY = 24 * 60;
const WEEK = 7 * DAY;
const WEEKDAYS: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

export function parseHhMm(s: string): number {
  const m = /^(\d{2}):(\d{2})$/.exec(s);
  const h = Number(m?.[1]);
  const min = Number(m?.[2]);
  if (!m || min > 59 || h > 24 || (h === 24 && min !== 0)) throw new Error(`Invalid time "${s}", expected HH:MM`);
  return h * 60 + min;
}

const hhmm = (minutes: number) => {
  const m = ((minutes % DAY) + DAY) % DAY;
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
};

/** Minutes since local Sunday 00:00 for an instant in a time zone. */
export function localWeekMinute(at: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(at);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  const weekday = WEEKDAYS[get('weekday')];
  if (weekday === undefined) throw new Error(`Unexpected weekday for ${timeZone}`);
  return weekday * DAY + Number(get('hour')) * 60 + Number(get('minute'));
}

/** Each slot as a [start, end) interval in minutes since Sunday 00:00; overnight slots extend past the day. */
function intervals(slots: readonly HoursSlot[]): Array<[number, number]> {
  return slots.map((s) => {
    if (!Number.isInteger(s.weekday) || s.weekday < 0 || s.weekday > 6) throw new Error(`Invalid weekday ${s.weekday}`);
    const start = s.weekday * DAY + parseHhMm(s.opens);
    let close = parseHhMm(s.closes);
    const opens = parseHhMm(s.opens);
    if (close === opens) throw new Error('A slot cannot open and close at the same time');
    if (close < opens) close += DAY;
    return [start, s.weekday * DAY + close] as [number, number];
  });
}

export function openState(slots: readonly HoursSlot[], at: Date, timeZone: string): OpenState {
  const now = localWeekMinute(at, timeZone);
  const iv = intervals(slots);
  // Saturday's overnight slot spills into Sunday morning: test each interval this week and shifted a week back.
  let closesAt: number | undefined;
  for (const [s, e] of iv) {
    for (const shift of [0, -WEEK]) {
      if (now >= s + shift && now < e + shift) closesAt = Math.max(closesAt ?? 0, e + shift);
    }
  }
  if (closesAt !== undefined) {
    // Contiguous slots (Mon 10:00–24:00 then Tue 00:00–02:00) read as one: report the final close.
    let extended = true;
    while (extended) {
      extended = false;
      for (const [s, e] of iv) {
        for (const shift of [0, WEEK]) {
          if (s + shift <= closesAt && e + shift > closesAt) { closesAt = e + shift; extended = true; }
        }
      }
    }
    // Open around the clock: there is no closing time to show.
    if (closesAt - now >= WEEK) return { open: true };
    return { open: true, closesAt: hhmm(closesAt) };
  }
  let next: number | undefined;
  for (const [s] of iv) {
    const ahead = s > now ? s : s + WEEK;
    if (next === undefined || ahead < next) next = ahead;
  }
  if (next === undefined) return { open: false };
  return { open: false, opensAt: { weekday: Math.floor(next / DAY) % 7, time: hhmm(next) } };
}
