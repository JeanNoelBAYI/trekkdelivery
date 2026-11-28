/**
 * Price quote engine: pure and deterministic. The API stores the result as an immutable
 * price_quote, and orders reference it. Clients never send prices.
 *
 * All amounts are integer minor units in `currency`. Rates are basis points (10000 = 100%).
 * Distance is ROAD distance from the routing provider, never straight-line.
 */
import { add, clamp, money, multiply, multiplyBps, roundTo, subtract, min, max, zero, type Money } from './money';

export interface QuoteLine {
  readonly variantId: string;
  /** Unit price including selected option deltas. */
  readonly unitPrice: number;
  readonly quantity: number;
}

export interface Route {
  readonly distanceMeters: number;
  readonly durationSeconds: number;
}

export interface DeliveryFeeRule {
  readonly baseFee: number;
  readonly perKm: number;
  readonly perMinute: number;
  readonly minFee: number;
  readonly maxFee: number | null;
  /** Surge multiplier in bps; 10000 = no surge. */
  readonly surgeBps: number;
  /** Round the final delivery fee to this increment (e.g. 5000 = ₦50). 1 = no rounding. */
  readonly roundTo: number;
}

export interface FeeRule {
  readonly serviceFeeBps: number;
  readonly serviceFeeMin: number;
  readonly serviceFeeMax: number | null;
  /** Below this subtotal a small-order fee applies. 0 disables it. */
  readonly smallOrderThreshold: number;
  readonly smallOrderFee: number;
  /** VAT charged on top of platform fees (delivery, service, small-order). Nigeria: 750. */
  readonly feeVatBps: number;
}

export type PromotionFunding = 'platform' | 'merchant' | 'split';

export interface PromotionInput {
  readonly id: string;
  readonly type: 'percent' | 'fixed' | 'free_delivery';
  readonly percentBps?: number;
  readonly amount?: number;
  readonly maxDiscount?: number | null;
  readonly minSubtotal?: number;
  readonly funding: PromotionFunding;
  /** For split funding: the merchant's share in bps. */
  readonly merchantShareBps?: number;
}

export interface QuoteInput {
  readonly currency: string;
  readonly lines: readonly QuoteLine[];
  readonly route: Route;
  readonly deliveryFee: DeliveryFeeRule;
  readonly fees: FeeRule;
  readonly tip: number;
  readonly promotion?: PromotionInput | null;
}

export type PromoRejection = 'min_subtotal_not_met' | 'no_discount';

export interface Quote {
  readonly currency: string;
  readonly subtotal: number;
  readonly deliveryFee: number;
  readonly serviceFee: number;
  readonly smallOrderFee: number;
  readonly itemDiscount: number;
  readonly deliveryDiscount: number;
  readonly merchantFundedDiscount: number;
  readonly platformFundedDiscount: number;
  readonly feeVat: number;
  readonly tip: number;
  readonly total: number;
  readonly promotion: { readonly id: string; readonly applied: boolean; readonly rejection?: PromoRejection } | null;
  readonly route: Route;
}

export class PricingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PricingError';
  }
}

function nonNegInt(name: string, v: number): void {
  if (!Number.isSafeInteger(v) || v < 0) throw new PricingError(`${name} must be a non-negative integer, got ${v}`);
}

export function computeSubtotal(currency: string, lines: readonly QuoteLine[]): Money {
  if (lines.length === 0) throw new PricingError('Cart is empty');
  let total = zero(currency);
  for (const l of lines) {
    nonNegInt('unitPrice', l.unitPrice);
    if (!Number.isSafeInteger(l.quantity) || l.quantity <= 0) throw new PricingError(`quantity must be a positive integer`);
    total = add(total, money(l.unitPrice * l.quantity, currency));
  }
  return total;
}

export function computeDeliveryFee(currency: string, rule: DeliveryFeeRule, route: Route): Money {
  nonNegInt('distanceMeters', route.distanceMeters);
  nonNegInt('durationSeconds', route.durationSeconds);
  if (!Number.isInteger(rule.surgeBps) || rule.surgeBps < 10_000) throw new PricingError('surgeBps must be >= 10000');
  const base = money(rule.baseFee, currency);
  const distance = multiply(money(rule.perKm, currency), route.distanceMeters / 1000);
  const time = multiply(money(rule.perMinute, currency), route.durationSeconds / 60);
  const raw = multiplyBps(add(base, distance, time), rule.surgeBps);
  const clamped = clamp(
    raw,
    money(rule.minFee, currency),
    rule.maxFee == null ? undefined : money(rule.maxFee, currency),
  );
  return roundTo(clamped, rule.roundTo);
}

export function computeServiceFee(subtotal: Money, rule: FeeRule): Money {
  const c = subtotal.currency;
  return clamp(
    multiplyBps(subtotal, rule.serviceFeeBps),
    money(rule.serviceFeeMin, c),
    rule.serviceFeeMax == null ? undefined : money(rule.serviceFeeMax, c),
  );
}

interface PromoResult {
  itemDiscount: Money;
  deliveryDiscount: Money;
  merchantFunded: Money;
  platformFunded: Money;
  applied: boolean;
  rejection?: PromoRejection;
}

function applyPromotion(promo: PromotionInput | null | undefined, subtotal: Money, deliveryFee: Money): PromoResult | null {
  if (!promo) return null;
  const c = subtotal.currency;
  const none: PromoResult = { itemDiscount: zero(c), deliveryDiscount: zero(c), merchantFunded: zero(c), platformFunded: zero(c), applied: false };

  if (promo.minSubtotal && subtotal.amount < promo.minSubtotal) return { ...none, rejection: 'min_subtotal_not_met' };

  let itemDiscount = zero(c);
  let deliveryDiscount = zero(c);
  const cap = promo.maxDiscount == null ? null : money(promo.maxDiscount, c);

  if (promo.type === 'percent') {
    itemDiscount = multiplyBps(subtotal, promo.percentBps ?? 0);
  } else if (promo.type === 'fixed') {
    itemDiscount = money(promo.amount ?? 0, c);
  } else {
    deliveryDiscount = deliveryFee;
  }
  if (cap) {
    itemDiscount = min(itemDiscount, cap);
    deliveryDiscount = min(deliveryDiscount, cap);
  }
  itemDiscount = min(itemDiscount, subtotal); // never below zero items
  const totalDiscount = add(itemDiscount, deliveryDiscount);
  if (totalDiscount.amount <= 0) return { ...none, rejection: 'no_discount' };

  let merchantFunded = zero(c);
  if (promo.funding === 'merchant') merchantFunded = totalDiscount;
  else if (promo.funding === 'split') merchantFunded = multiplyBps(totalDiscount, promo.merchantShareBps ?? 0);
  const platformFunded = subtract(totalDiscount, merchantFunded);

  return { itemDiscount, deliveryDiscount, merchantFunded, platformFunded, applied: true };
}

export function computeQuote(input: QuoteInput): Quote {
  const c = input.currency;
  nonNegInt('tip', input.tip);

  const subtotal = computeSubtotal(c, input.lines);
  const deliveryFee = computeDeliveryFee(c, input.deliveryFee, input.route);
  const serviceFee = computeServiceFee(subtotal, input.fees);
  const smallOrderFee =
    input.fees.smallOrderThreshold > 0 && subtotal.amount < input.fees.smallOrderThreshold
      ? money(input.fees.smallOrderFee, c)
      : zero(c);

  const promo = applyPromotion(input.promotion, subtotal, deliveryFee);
  const itemDiscount = promo?.itemDiscount ?? zero(c);
  const deliveryDiscount = promo?.deliveryDiscount ?? zero(c);

  // VAT on the fees the customer actually pays (after any delivery discount).
  const taxableFees = max(zero(c), add(subtract(deliveryFee, deliveryDiscount), serviceFee, smallOrderFee));
  const feeVat = multiplyBps(taxableFees, input.fees.feeVatBps);
  const tip = money(input.tip, c);

  const total = subtract(
    add(subtotal, deliveryFee, serviceFee, smallOrderFee, feeVat, tip),
    add(itemDiscount, deliveryDiscount),
  );

  return {
    currency: c,
    subtotal: subtotal.amount,
    deliveryFee: deliveryFee.amount,
    serviceFee: serviceFee.amount,
    smallOrderFee: smallOrderFee.amount,
    itemDiscount: itemDiscount.amount,
    deliveryDiscount: deliveryDiscount.amount,
    merchantFundedDiscount: promo?.merchantFunded.amount ?? 0,
    platformFundedDiscount: promo?.platformFunded.amount ?? 0,
    feeVat: feeVat.amount,
    tip: tip.amount,
    total: total.amount,
    promotion: input.promotion
      ? { id: input.promotion.id, applied: !!promo?.applied, ...(promo?.rejection ? { rejection: promo.rejection } : {}) }
      : null,
    route: input.route,
  };
}

/** Courier pay is its own rule, independent of the fee charged to the customer. */
export interface CourierPayRule {
  readonly base: number;
  readonly perKm: number;
  readonly perMinute: number;
  readonly minimum: number;
  /** Incentive multiplier (boost zones / peak), bps, 10000 = none. */
  readonly boostBps: number;
}

export function computeCourierEarning(currency: string, rule: CourierPayRule, route: Route): Money {
  const raw = add(
    money(rule.base, currency),
    multiply(money(rule.perKm, currency), route.distanceMeters / 1000),
    multiply(money(rule.perMinute, currency), route.durationSeconds / 60),
  );
  return multiplyBps(max(raw, money(rule.minimum, currency)), rule.boostBps);
}
