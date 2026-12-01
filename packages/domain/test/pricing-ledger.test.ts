import { describe, expect, it } from 'vitest';
import {
  computeCourierEarning,
  computeDeliveryFee,
  computeQuote,
  orderCompletionPostings,
  paymentCapturePostings,
  refundPostings,
  PricingError,
  splitOrder,
  type DeliveryFeeRule,
  type FeeRule,
  type QuoteInput,
} from '../src';

const flatDelivery: DeliveryFeeRule = { baseFee: 150_000, perKm: 0, perMinute: 0, minFee: 0, maxFee: null, surgeBps: 10_000, roundTo: 1 };
const noVatFees: FeeRule = { serviceFeeBps: 300, serviceFeeMin: 0, serviceFeeMax: null, smallOrderThreshold: 0, smallOrderFee: 0, feeVatBps: 0 };

const docExample: QuoteInput = {
  currency: 'NGN',
  lines: [{ variantId: 'v1', unitPrice: 500_000, quantity: 2 }], // ₦10,000
  route: { distanceMeters: 4_200, durationSeconds: 1_080 },
  deliveryFee: flatDelivery, // ₦1,500
  fees: noVatFees, // 3% = ₦300
  tip: 50_000, // ₦500
};

describe('quote engine', () => {
  it('matches the worked example in docs/02-architecture.md §8', () => {
    const q = computeQuote(docExample);
    expect(q).toMatchObject({ subtotal: 1_000_000, deliveryFee: 150_000, serviceFee: 30_000, tip: 50_000, total: 1_230_000 });
  });

  it('prices delivery by road distance and time, with surge, clamps and rounding', () => {
    const rule: DeliveryFeeRule = { baseFee: 50_000, perKm: 15_000, perMinute: 1_000, minFee: 80_000, maxFee: 400_000, surgeBps: 12_000, roundTo: 5_000 };
    // (500 + 150*6.3 + 10*20) * 1.2 = 1645 * 1.2 = 1974 -> ₦1,950 after rounding to ₦50
    expect(computeDeliveryFee('NGN', rule, { distanceMeters: 6_300, durationSeconds: 1_200 }).amount).toBe(195_000);
    expect(computeDeliveryFee('NGN', rule, { distanceMeters: 100, durationSeconds: 60 }).amount).toBe(80_000); // min
    expect(computeDeliveryFee('NGN', rule, { distanceMeters: 60_000, durationSeconds: 7_200 }).amount).toBe(400_000); // max
  });

  it('adds Nigerian VAT on platform fees only, and a small-order fee', () => {
    const q = computeQuote({
      ...docExample,
      lines: [{ variantId: 'v1', unitPrice: 200_000, quantity: 1 }], // ₦2,000
      fees: { ...noVatFees, smallOrderThreshold: 300_000, smallOrderFee: 20_000, feeVatBps: 750 },
      tip: 0,
    });
    // fees: 1500 + 60 + 200 = 1760 -> VAT 132
    expect(q.smallOrderFee).toBe(20_000);
    expect(q.feeVat).toBe(13_200);
    expect(q.total).toBe(200_000 + 150_000 + 6_000 + 20_000 + 13_200);
  });

  it('applies promotions with caps, minimums and funding split', () => {
    const pct = computeQuote({
      ...docExample,
      promotion: { id: 'p', type: 'percent', percentBps: 2_000, maxDiscount: 150_000, funding: 'split', merchantShareBps: 5_000 },
    });
    expect(pct.itemDiscount).toBe(150_000); // 20% of 10k = 2k, capped at 1.5k
    expect(pct.merchantFundedDiscount + pct.platformFundedDiscount).toBe(150_000);
    expect(pct.total).toBe(1_230_000 - 150_000);

    const free = computeQuote({ ...docExample, promotion: { id: 'f', type: 'free_delivery', funding: 'platform' } });
    expect(free.deliveryDiscount).toBe(150_000);

    const rejected = computeQuote({ ...docExample, promotion: { id: 'm', type: 'fixed', amount: 100_000, minSubtotal: 2_000_000, funding: 'platform' } });
    expect(rejected.promotion).toEqual({ id: 'm', applied: false, rejection: 'min_subtotal_not_met' });
    expect(rejected.total).toBe(1_230_000);

    const huge = computeQuote({ ...docExample, promotion: { id: 'h', type: 'fixed', amount: 99_000_000, funding: 'platform' } });
    expect(huge.itemDiscount).toBe(1_000_000); // never more than the items
  });

  it('rejects invalid carts', () => {
    expect(() => computeQuote({ ...docExample, lines: [] })).toThrow(PricingError);
    expect(() => computeQuote({ ...docExample, lines: [{ variantId: 'x', unitPrice: 100, quantity: 0 }] })).toThrow(PricingError);
    expect(() => computeQuote({ ...docExample, tip: -1 })).toThrow(PricingError);
  });
});

describe('ledger postings', () => {
  it('reproduces the worked example', () => {
    const q = computeQuote(docExample);
    const split = splitOrder(q, { rateBps: 2_000, fixed: 0, vatBps: 0 }, 150_000);
    expect(split).toMatchObject({ merchantNet: 800_000, commission: 200_000, platformDeliveryMargin: 0, serviceRevenue: 30_000, tips: 50_000 });
    const postings = orderCompletionPostings(q, split, 'online');
    // The card money was captured earlier into psp_clearing; completion releases the customer prepayment.
    expect(postings.find((p) => p.account === 'customer_prepayment')).toMatchObject({ direction: 'dr', amount: 1_230_000 });
    expect(postings.some((p) => p.account === 'psp_clearing')).toBe(false);
    // Capture, then completion: clearing holds the total, the prepayment nets to zero.
    const all = [...paymentCapturePostings(q.total), ...postings];
    const net = (a: string) => all.filter((p) => p.account === a).reduce((s, p) => s + (p.direction === 'dr' ? p.amount : -p.amount), 0);
    expect(net('customer_prepayment')).toBe(0);
    expect(net('psp_clearing')).toBe(1_230_000);
  });

  it('capture then full refund leaves nothing behind', () => {
    const all = [...paymentCapturePostings(738_250), ...refundPostings(738_250)];
    for (const a of ['psp_clearing', 'customer_prepayment']) {
      expect(all.filter((p) => p.account === a).reduce((s, p) => s + (p.direction === 'dr' ? p.amount : -p.amount), 0)).toBe(0);
    }
    expect(() => paymentCapturePostings(0)).toThrow(/positive/);
    expect(() => refundPostings(-5)).toThrow(/positive/);
  });

  it('books a delivery subsidy as an expense, and COD as courier cash', () => {
    const q = computeQuote(docExample);
    const split = splitOrder(q, { rateBps: 2_000, fixed: 0, vatBps: 750 }, 250_000);
    const postings = orderCompletionPostings(q, split, 'cod');
    expect(postings.find((p) => p.account === 'delivery_subsidy_expense')).toMatchObject({ direction: 'dr', amount: 100_000 });
    expect(postings.find((p) => p.account === 'courier_cash_held')).toMatchObject({ direction: 'dr', amount: 1_230_000 });
  });

  it('balances when a merchant-funded discount exceeds the items (merchant ends up owing)', () => {
    // Found by the ledger property test on Postgres: free delivery (₦1,500, merchant-funded) on a ₦500 order.
    const q = computeQuote({ ...docExample, lines: [{ variantId: 'x', unitPrice: 50_000, quantity: 1 }], promotion: { id: 'fd', type: 'free_delivery', funding: 'merchant' } });
    expect(q.merchantFundedDiscount).toBeGreaterThan(q.subtotal);
    const split = splitOrder(q, { rateBps: 2_000, fixed: 0, vatBps: 750 }, 100_000);
    expect(split.merchantNet).toBeLessThan(0);
    const postings = orderCompletionPostings(q, split, 'online');
    expect(postings.find((p) => p.account === 'merchant_payable')).toMatchObject({ direction: 'dr', amount: -split.merchantNet });
  });

  it('always balances across thousands of random orders', () => {
    let seed = 42;
    const rnd = (n: number) => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed % n;
    };
    const fundings = ['platform', 'merchant', 'split'] as const;
    const types = ['percent', 'fixed', 'free_delivery'] as const;
    for (let i = 0; i < 5_000; i++) {
      const q = computeQuote({
        currency: 'NGN',
        lines: Array.from({ length: 1 + rnd(5) }, (_, k) => ({ variantId: `v${k}`, unitPrice: rnd(2_000_000), quantity: 1 + rnd(4) })),
        route: { distanceMeters: rnd(25_000), durationSeconds: rnd(4_000) },
        deliveryFee: { baseFee: rnd(100_000), perKm: rnd(20_000), perMinute: rnd(2_000), minFee: 0, maxFee: null, surgeBps: 10_000 + rnd(10_000), roundTo: [1, 1_000, 5_000][rnd(3)]! },
        fees: { serviceFeeBps: rnd(1_000), serviceFeeMin: rnd(10_000), serviceFeeMax: null, smallOrderThreshold: rnd(500_000), smallOrderFee: rnd(50_000), feeVatBps: 750 },
        tip: rnd(200_000),
        promotion: rnd(2)
          ? { id: 'p', type: types[rnd(3)]!, percentBps: rnd(10_001), amount: rnd(1_000_000), maxDiscount: rnd(2) ? rnd(500_000) : null, funding: fundings[rnd(3)]!, merchantShareBps: rnd(10_001) }
          : null,
      });
      expect(q.total).toBeGreaterThanOrEqual(0);
      const earning = computeCourierEarning('NGN', { base: rnd(80_000), perKm: rnd(10_000), perMinute: rnd(500), minimum: 50_000, boostBps: 10_000 }, q.route).amount;
      const split = splitOrder(q, { rateBps: rnd(3_500), fixed: rnd(20_000), vatBps: 750 }, earning);
      expect(() => orderCompletionPostings(q, split, rnd(2) ? 'cod' : 'online')).not.toThrow();
    }
  });
});
