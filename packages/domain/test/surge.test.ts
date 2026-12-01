import { describe, expect, it } from 'vitest';
import { NO_SURGE, surgeBpsAt, validateSurgeWindow, type SurgeWindow } from '../src/surge';

const LAGOS = 'Africa/Lagos';
const lagos = (isoLocal: string) => new Date(`${isoLocal}+01:00`); // 2026-12-07 is a Monday

const lunch: SurgeWindow = { weekdays: [1, 2, 3, 4, 5], from: '12:00', to: '14:00', bps: 12_000 };
const rain: SurgeWindow = { weekdays: [1], from: '13:00', to: '15:00', bps: 15_000 };
const saturdayNight: SurgeWindow = { weekdays: [6], from: '22:00', to: '02:00', bps: 13_000 };

describe('surge windows', () => {
  it('no windows or outside every window: no surge', () => {
    expect(surgeBpsAt([], lagos('2026-12-07T12:30:00'), LAGOS)).toBe(NO_SURGE);
    expect(surgeBpsAt([lunch], lagos('2026-12-07T11:59:00'), LAGOS)).toBe(NO_SURGE);
    expect(surgeBpsAt([lunch], lagos('2026-12-07T14:00:00'), LAGOS)).toBe(NO_SURGE); // end is exclusive
    expect(surgeBpsAt([lunch], lagos('2026-12-12T12:30:00'), LAGOS)).toBe(NO_SURGE); // Saturday
  });

  it('uses local city time and the highest overlapping multiplier', () => {
    expect(surgeBpsAt([lunch, rain], lagos('2026-12-07T12:30:00'), LAGOS)).toBe(12_000);
    expect(surgeBpsAt([lunch, rain], lagos('2026-12-07T13:30:00'), LAGOS)).toBe(15_000);
    // 11:30 UTC is 12:30 in Lagos.
    expect(surgeBpsAt([lunch], new Date('2026-12-07T11:30:00Z'), LAGOS)).toBe(12_000);
  });

  it('overnight windows run into the next day, including Saturday into Sunday', () => {
    expect(surgeBpsAt([saturdayNight], lagos('2026-12-12T23:00:00'), LAGOS)).toBe(13_000);
    expect(surgeBpsAt([saturdayNight], lagos('2026-12-13T01:30:00'), LAGOS)).toBe(13_000); // Sunday 01:30
    expect(surgeBpsAt([saturdayNight], lagos('2026-12-13T02:00:00'), LAGOS)).toBe(NO_SURGE);
  });

  it('rejects multipliers outside 1× to 3× and empty windows', () => {
    expect(() => validateSurgeWindow({ ...lunch, bps: 9_000 })).toThrow();
    expect(() => validateSurgeWindow({ ...lunch, bps: 40_000 })).toThrow();
    expect(() => validateSurgeWindow({ ...lunch, weekdays: [] })).toThrow();
    expect(() => validateSurgeWindow({ ...lunch, to: '12:00' })).toThrow();
  });
});
