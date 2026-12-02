import { describe, expect, it } from 'vitest';
import {
  assertBalanced, cashRemittancePostings, etaSeconds, handoverCode, haversineMeters, rankCandidates, searchRadiusMeters, withinCashFloat,
  type Candidate,
} from '../src';

const STORE = { lat: 6.4445, lng: 3.47 };
const near = { lat: 6.4455, lng: 3.471 }; // ~150 m
const far = { lat: 6.47, lng: 3.5 }; // ~4.4 km
const c = (id: string, position = near, extra: Partial<Candidate> = {}): Candidate => ({
  courierId: id, position, activeJobs: 0, acceptanceRate: 1, idleMinutes: 0, ...extra,
});

describe('dispatch scoring', () => {
  it('measures distance and a motorbike ETA', () => {
    expect(haversineMeters(STORE, STORE)).toBe(0);
    expect(haversineMeters(STORE, far)).toBeGreaterThan(4000);
    expect(haversineMeters(STORE, far)).toBeLessThan(5000);
    expect(etaSeconds(STORE, far)).toBeGreaterThan(15 * 60);
  });

  it('when the food is ready now, the nearest available courier wins', () => {
    const r = rankCandidates(STORE, 0, [c('far', far), c('near', near)]);
    expect(r.map((x) => x.courierId)).toEqual(['near', 'far']);
  });

  it('when the food needs 20 minutes, arriving just in time beats waiting at the store', () => {
    const r = rankCandidates(STORE, 20 * 60, [c('near', near), c('far', far)]);
    expect(r[0]!.courierId).toBe('far');
  });

  it('busy, unreliable couriers rank lower; long-idle couriers get a fair turn', () => {
    expect(rankCandidates(STORE, 0, [c('busy', near, { activeJobs: 1 }), c('free', near)])[0]!.courierId).toBe('free');
    expect(rankCandidates(STORE, 0, [c('flaky', near, { acceptanceRate: 0.3 }), c('steady', near)])[0]!.courierId).toBe('steady');
    expect(rankCandidates(STORE, 0, [c('a', near), c('b', near, { idleMinutes: 25 })])[0]!.courierId).toBe('b');
  });

  it('is deterministic for equal scores', () => {
    expect(rankCandidates(STORE, 0, [c('b'), c('a')]).map((x) => x.courierId)).toEqual(['a', 'b']);
  });

  it('widens the search after unanswered offers, up to a cap', () => {
    expect(searchRadiusMeters(0)).toBe(5000);
    expect(searchRadiusMeters(3)).toBe(7500);
    expect(searchRadiusMeters(100)).toBe(12_000);
  });

  it('cash orders respect the courier float cap', () => {
    expect(withinCashFloat(1_500_000, 500_000, 2_000_000)).toBe(true);
    expect(withinCashFloat(1_500_001, 500_000, 2_000_000)).toBe(false);
  });

  it('hand-over codes are four digits', () => {
    expect(handoverCode(() => 0)).toBe('0000');
    expect(handoverCode(() => 0.0427)).toBe('0427');
    expect(handoverCode(() => 0.99999)).toBe('9999');
  });

  it('handing in cash moves it from the courier to the tenant, balanced', () => {
    const p = cashRemittancePostings(700_000);
    assertBalanced(p);
    expect(p).toEqual([
      { account: 'tenant_cash', owner: 'platform', direction: 'dr', amount: 700_000 },
      { account: 'courier_cash_held', owner: 'courier', direction: 'cr', amount: 700_000 },
    ]);
    expect(() => cashRemittancePostings(0)).toThrow();
  });
});

describe('payout and compensation postings', () => {
  it('courier payout nets the cash they hold against earnings and tips', async () => {
    const { courierPayoutPostings, courierNetPayout, merchantPayoutPostings, compensationRefundPostings, reversePostings, assertBalanced: ok } = await import('../src');
    expect(courierNetPayout({ earnings: 300_000, tips: 50_000, cashHeld: 120_000 })).toBe(230_000);
    const p = courierPayoutPostings({ earnings: 300_000, tips: 50_000, cashHeld: 120_000 });
    ok(p);
    expect(p).toEqual([
      { account: 'courier_payable', owner: 'courier', direction: 'dr', amount: 300_000 },
      { account: 'courier_tips_payable', owner: 'courier', direction: 'dr', amount: 50_000 },
      { account: 'courier_cash_held', owner: 'courier', direction: 'cr', amount: 120_000 },
      { account: 'psp_clearing', owner: 'platform', direction: 'cr', amount: 230_000 },
    ]);
    expect(() => courierPayoutPostings({ earnings: 100, tips: 0, cashHeld: 500 })).toThrow(); // owes cash: nothing to pay
    expect(merchantPayoutPostings(9_000)[0]).toMatchObject({ account: 'merchant_payable', direction: 'dr' });
    expect(compensationRefundPostings(2_000)[0]).toMatchObject({ account: 'compensation_expense', direction: 'dr' });
    const back = reversePostings(p);
    expect(back[0]).toMatchObject({ account: 'courier_payable', direction: 'cr', amount: 300_000 });
  });
});
