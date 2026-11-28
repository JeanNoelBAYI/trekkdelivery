import { describe, expect, it } from 'vitest';
import { add, allocate, format, money, MoneyError, multiplyBps, parseMajor, roundTo, subtract } from '../src';

describe('money', () => {
  it('rejects floats and unknown currencies', () => {
    expect(() => money(10.5, 'NGN')).toThrow(MoneyError);
    expect(() => money(100, 'XYZ')).toThrow(MoneyError);
  });

  it('refuses to mix currencies', () => {
    expect(() => add(money(1, 'NGN'), money(1, 'GHS'))).toThrow(/mismatch/);
  });

  it('applies basis points with half-up rounding', () => {
    expect(multiplyBps(money(1_000_000, 'NGN'), 750).amount).toBe(75_000);
    expect(multiplyBps(money(5, 'NGN'), 1_000).amount).toBe(1); // 0.5 -> 1
    expect(multiplyBps(money(-5, 'NGN'), 1_000).amount).toBe(-1);
  });

  it('rounds to cash increments', () => {
    expect(roundTo(money(123_400, 'NGN'), 5_000).amount).toBe(125_000);
    expect(roundTo(money(122_400, 'NGN'), 5_000).amount).toBe(120_000);
  });

  it('allocates without losing a kobo', () => {
    for (const total of [1, 100, 999, 1_000_001, -7]) {
      const parts = allocate(money(total, 'NGN'), [1, 1, 1]);
      expect(parts.reduce((s, p) => s + p.amount, 0)).toBe(total);
    }
    expect(allocate(money(100, 'NGN'), [3, 1]).map((m) => m.amount)).toEqual([75, 25]);
  });

  it('parses major-unit strings exactly', () => {
    expect(parseMajor('1500.50', 'NGN').amount).toBe(150_050);
    expect(parseMajor('0.1', 'NGN').amount).toBe(10);
    expect(parseMajor('2500', 'XOF').amount).toBe(2500);
    expect(() => parseMajor('1.234', 'NGN')).toThrow();
    expect(() => parseMajor('1e5', 'NGN')).toThrow();
  });

  it('formats for display', () => {
    expect(format(money(1_230_000, 'NGN'))).toContain('12,300.00');
    expect(subtract(money(5, 'NGN'), money(7, 'NGN')).amount).toBe(-2);
  });
});
