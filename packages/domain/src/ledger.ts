/**
 * Double-entry postings. Every money movement produces one balanced set of entries
 * (Σ debits = Σ credits). Balances are derived from entries and never edited.
 * The DB enforces the same invariant with a deferred constraint trigger.
 */
import type { Quote } from './pricing';

export type LedgerAccount =
  | 'psp_clearing' // money held by the tenant's PSP, not yet settled to the bank
  | 'courier_cash_held' // COD cash in the courier's hands (asset owed by courier)
  | 'promo_expense'
  | 'delivery_subsidy_expense'
  | 'merchant_payable'
  | 'commission_revenue'
  | 'delivery_fee_revenue'
  | 'service_fee_revenue'
  | 'vat_payable'
  | 'courier_payable'
  | 'courier_tips_payable';

export type LedgerOwner = 'platform' | 'merchant' | 'courier' | 'customer';

export interface Posting {
  readonly account: LedgerAccount;
  readonly owner: LedgerOwner;
  readonly direction: 'dr' | 'cr';
  readonly amount: number; // > 0, minor units
}

export class UnbalancedPostingError extends Error {
  constructor(readonly debits: number, readonly credits: number) {
    super(`Unbalanced posting: debits ${debits} != credits ${credits}`);
    this.name = 'UnbalancedPostingError';
  }
}

export function assertBalanced(postings: readonly Posting[]): void {
  let dr = 0;
  let cr = 0;
  for (const p of postings) {
    if (!Number.isSafeInteger(p.amount) || p.amount <= 0) throw new Error(`Posting amount must be a positive integer, got ${p.amount}`);
    if (p.direction === 'dr') dr += p.amount;
    else cr += p.amount;
  }
  if (dr !== cr) throw new UnbalancedPostingError(dr, cr);
}

/** Adds a signed amount in its normal direction. Negative amounts flip direction; zero is dropped. */
function push(list: Posting[], account: LedgerAccount, owner: LedgerOwner, normal: 'dr' | 'cr', signed: number): void {
  if (signed === 0) return;
  const flip = normal === 'dr' ? 'cr' : 'dr';
  list.push({ account, owner, direction: signed > 0 ? normal : flip, amount: Math.abs(signed) });
}

export interface CommissionRule {
  readonly rateBps: number;
  readonly fixed: number;
  /** VAT the platform charges the merchant on its commission (Nigeria: 750). */
  readonly vatBps: number;
}

export interface OrderSplit {
  readonly commissionBase: number;
  readonly commission: number;
  readonly commissionVat: number;
  readonly merchantNet: number;
  readonly courierEarning: number;
  readonly platformDeliveryMargin: number;
  readonly serviceRevenue: number;
  readonly feeVat: number;
  readonly tips: number;
  readonly promoExpense: number;
}

const bps = (amount: number, rate: number) => Math.round((amount * rate) / 10_000);

/** Who gets what from a captured order. Amounts in minor units. */
export function splitOrder(quote: Quote, commission: CommissionRule, courierEarning: number): OrderSplit {
  if (!Number.isSafeInteger(courierEarning) || courierEarning < 0) throw new Error('courierEarning must be >= 0');
  const commissionBase = Math.max(0, quote.subtotal - quote.merchantFundedDiscount);
  const commissionAmount = Math.min(commissionBase, bps(commissionBase, commission.rateBps) + commission.fixed);
  const commissionVat = bps(commissionAmount, commission.vatBps);
  return {
    commissionBase,
    commission: commissionAmount,
    commissionVat,
    merchantNet: commissionBase - commissionAmount - commissionVat,
    courierEarning,
    platformDeliveryMargin: quote.deliveryFee - courierEarning,
    serviceRevenue: quote.serviceFee + quote.smallOrderFee,
    feeVat: quote.feeVat,
    tips: quote.tip,
    promoExpense: quote.platformFundedDiscount,
  };
}

/**
 * Postings when an order is delivered (revenue is recognised at completion).
 * Card/transfer/USSD: funds sit in psp_clearing. COD: the courier holds the cash.
 */
export function orderCompletionPostings(quote: Quote, split: OrderSplit, paymentMethod: 'online' | 'cod'): Posting[] {
  const p: Posting[] = [];
  push(p, paymentMethod === 'cod' ? 'courier_cash_held' : 'psp_clearing', paymentMethod === 'cod' ? 'courier' : 'platform', 'dr', quote.total);
  push(p, 'promo_expense', 'platform', 'dr', split.promoExpense);
  push(p, 'merchant_payable', 'merchant', 'cr', split.merchantNet);
  push(p, 'commission_revenue', 'platform', 'cr', split.commission);
  push(p, 'vat_payable', 'platform', 'cr', split.commissionVat + split.feeVat);
  push(p, 'courier_payable', 'courier', 'cr', split.courierEarning);
  // Negative margin means the platform subsidises delivery: book it as an expense, not negative revenue.
  if (split.platformDeliveryMargin >= 0) push(p, 'delivery_fee_revenue', 'platform', 'cr', split.platformDeliveryMargin);
  else push(p, 'delivery_subsidy_expense', 'platform', 'dr', -split.platformDeliveryMargin);
  push(p, 'service_fee_revenue', 'platform', 'cr', split.serviceRevenue);
  push(p, 'courier_tips_payable', 'courier', 'cr', split.tips);
  assertBalanced(p);
  return p;
}
