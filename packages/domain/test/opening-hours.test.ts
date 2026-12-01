import { describe, expect, it } from 'vitest';
import { localWeekMinute, openState, parseHhMm, type HoursSlot } from '../src/opening-hours';

const LAGOS = 'Africa/Lagos'; // UTC+1, no daylight saving
// 2026-12-07 is a Monday. Lagos local = UTC + 1h.
const lagos = (isoLocal: string) => new Date(`${isoLocal}+01:00`);
const weekdays = (opens: string, closes: string, days = [1, 2, 3, 4, 5]): HoursSlot[] => days.map((weekday) => ({ weekday, opens, closes }));

describe('opening hours', () => {
  it('reads local time in the city time zone, not UTC', () => {
    // 23:30 UTC Sunday is 00:30 Monday in Lagos.
    expect(localWeekMinute(new Date('2026-12-06T23:30:00Z'), LAGOS)).toBe(1 * 1440 + 30);
  });

  it('is open inside a slot and closed outside it, with the next opening', () => {
    const h = weekdays('09:00', '21:00');
    expect(openState(h, lagos('2026-12-07T09:00:00'), LAGOS)).toEqual({ open: true, closesAt: '21:00' });
    expect(openState(h, lagos('2026-12-07T20:59:00'), LAGOS).open).toBe(true);
    expect(openState(h, lagos('2026-12-07T21:00:00'), LAGOS)).toEqual({ open: false, opensAt: { weekday: 2, time: '09:00' } });
    expect(openState(h, lagos('2026-12-07T08:00:00'), LAGOS)).toEqual({ open: false, opensAt: { weekday: 1, time: '09:00' } });
    // Friday night → opens Monday.
    expect(openState(h, lagos('2026-12-11T22:00:00'), LAGOS).opensAt).toEqual({ weekday: 1, time: '09:00' });
  });

  it('handles slots that run past midnight, including Saturday into Sunday', () => {
    const suya: HoursSlot[] = [{ weekday: 5, opens: '18:00', closes: '02:00' }, { weekday: 6, opens: '18:00', closes: '03:00' }];
    expect(openState(suya, lagos('2026-12-12T01:30:00'), LAGOS)).toEqual({ open: true, closesAt: '02:00' }); // Sat 01:30, Friday's slot
    expect(openState(suya, lagos('2026-12-13T02:30:00'), LAGOS)).toEqual({ open: true, closesAt: '03:00' }); // Sun 02:30, Saturday's slot
    expect(openState(suya, lagos('2026-12-13T03:00:00'), LAGOS)).toEqual({ open: false, opensAt: { weekday: 5, time: '18:00' } });
  });

  it('several slots per day (lunch and dinner)', () => {
    const h: HoursSlot[] = [{ weekday: 1, opens: '11:00', closes: '15:00' }, { weekday: 1, opens: '18:00', closes: '22:00' }];
    expect(openState(h, lagos('2026-12-07T16:00:00'), LAGOS)).toEqual({ open: false, opensAt: { weekday: 1, time: '18:00' } });
    expect(openState(h, lagos('2026-12-07T19:00:00'), LAGOS)).toEqual({ open: true, closesAt: '22:00' });
  });

  it('reports the final close when slots touch, and no close at all when open around the clock', () => {
    const late: HoursSlot[] = [{ weekday: 1, opens: '10:00', closes: '24:00' }, { weekday: 2, opens: '00:00', closes: '02:00' }];
    expect(openState(late, lagos('2026-12-07T23:00:00'), LAGOS)).toEqual({ open: true, closesAt: '02:00' });
    const always = [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, opens: '00:00', closes: '24:00' }));
    expect(openState(always, lagos('2026-12-09T03:00:00'), LAGOS)).toEqual({ open: true });
  });

  it('no slots means closed with no next opening', () => {
    expect(openState([], new Date(), LAGOS)).toEqual({ open: false });
  });

  it('rejects malformed times and empty slots', () => {
    expect(() => parseHhMm('9:00')).toThrow();
    expect(() => parseHhMm('24:30')).toThrow();
    expect(() => parseHhMm('12:60')).toThrow();
    expect(() => openState([{ weekday: 1, opens: '10:00', closes: '10:00' }], new Date(), LAGOS)).toThrow();
    expect(() => openState([{ weekday: 7, opens: '10:00', closes: '11:00' }], new Date(), LAGOS)).toThrow();
  });
});
