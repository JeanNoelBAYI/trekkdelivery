/**
 * Double-entry postings. Every money movement produces one balanced set of entries
 * (Σ debits = Σ credits). Balances are derived from entries and never edited.
 * The DB enforces the same invariant with a deferred constraint trigger.
 */
import type { Quote } from './pricing';

export type LedgerAccount =
  | 'psp_clearing' // money held by the tenant's PSP, not yet settled to the bank
  | 'courier_cash_held' // COD cash in the courier's hands (asset owed by courier)
  | 'tenant_cash' // COD cash the courier has handed in (bank deposit / cash office), before settlement
  | 'customer_prepayment' // paid online for an order not yet delivered (liability until completion or refund)
  | 'promo_expense'
  | 'compensation_expense' // refunds after delivery (goodwill, failed delivery after completion), borne by the platform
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
    // Can be negative: a merchant-funded discount larger than the items (e.g. free delivery on a tiny order)
    // means the merchant owes the platform; the posting then debits merchant_payable.
    merchantNet: quote.subtotal - quote.merchantFundedDiscount - commissionAmount - commissionVat,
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
 * Online payments were captured earlier (`paymentCapturePostings`), so completion releases the customer
 * prepayment. COD: the courier holds the cash.
 */
export function orderCompletionPostings(quote: Quote, split: OrderSplit, paymentMethod: 'online' | 'cod'): Posting[] {
  const p: Posting[] = [];
  push(p, paymentMethod === 'cod' ? 'courier_cash_held' : 'customer_prepayment', paymentMethod === 'cod' ? 'courier' : 'customer', 'dr', quote.total);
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

const positive = (amount: number) => {
  if (!Number.isSafeInteger(amount) || amount <= 0) throw new Error(`Amount must be a positive integer, got ${amount}`);
};

/** Online payment captured by the tenant's PSP: the money is held for the customer until the order completes. */
export function paymentCapturePostings(amount: number): Posting[] {
  positive(amount);
  const p: Posting[] = [];
  push(p, 'psp_clearing', 'platform', 'dr', amount);
  push(p, 'customer_prepayment', 'customer', 'cr', amount);
  assertBalanced(p);
  return p;
}

/** Money returned to the customer through the PSP (before completion: the prepayment is released). */
export function refundPostings(amount: number): Posting[] {
  positive(amount);
  const p: Posting[] = [];
  push(p, 'customer_prepayment', 'customer', 'dr', amount);
  push(p, 'psp_clearing', 'platform', 'cr', amount);
  assertBalanced(p);
  return p;
}

/** A courier hands in COD cash (deposit or cash office): their cash-held balance goes down by the amount. */
export function cashRemittancePostings(amount: number): Posting[] {
  positive(amount);
  const p: Posting[] = [];
  push(p, 'tenant_cash', 'platform', 'dr', amount);
  push(p, 'courier_cash_held', 'courier', 'cr', amount);
  assertBalanced(p);
  return p;
}

/** Money returned to a customer after the order was completed (revenue already recognised): a platform expense. */
export function compensationRefundPostings(amount: number): Posting[] {
  positive(amount);
  const p: Posting[] = [];
  push(p, 'compensation_expense', 'platform', 'dr', amount);
  push(p, 'psp_clearing', 'platform', 'cr', amount);
  assertBalanced(p);
  return p;
}

/** A store is paid out of the tenant's PSP balance: what the platform owed the store goes down. */
export function merchantPayoutPostings(amount: number): Posting[] {
  positive(amount);
  const p: Posting[] = [];
  push(p, 'merchant_payable', 'merchant', 'dr', amount);
  push(p, 'psp_clearing', 'platform', 'cr', amount);
  assertBalanced(p);
  return p;
}

export interface CourierBalances { readonly earnings: number; readonly tips: number; readonly cashHeld: number }

/** What a courier is paid: earnings + tips − cash they still hold. Zero or less means nothing to pay (they owe cash). */
export const courierNetPayout = (b: CourierBalances): number => b.earnings + b.tips - Math.max(0, b.cashHeld);

/** Courier payout with cash netting: earnings and tips are settled, the cash they hold is cleared, the rest is transferred. */
export function courierPayoutPostings(b: CourierBalances): Posting[] {
  const net = courierNetPayout(b);
  positive(net);
  const p: Posting[] = [];
  push(p, 'courier_payable', 'courier', 'dr', b.earnings);
  push(p, 'courier_tips_payable', 'courier', 'dr', b.tips);
  push(p, 'courier_cash_held', 'courier', 'cr', Math.max(0, b.cashHeld));
  push(p, 'psp_clearing', 'platform', 'cr', net);
  assertBalanced(p);
  return p;
}

/** Undo postings (a transfer that failed or was reversed): same entries, opposite directions. */
export function reversePostings(postings: readonly Posting[]): Posting[] {
  const p = postings.map((x) => ({ ...x, direction: x.direction === 'dr' ? 'cr' as const : 'dr' as const }));
  assertBalanced(p);
  return p;
}

/** Normal balance side of each account (assets and expenses are debit-normal). */
export const NORMAL_SIDE: Record<LedgerAccount, 'dr' | 'cr'> = {
  psp_clearing: 'dr', courier_cash_held: 'dr', tenant_cash: 'dr', promo_expense: 'dr', compensation_expense: 'dr', delivery_subsidy_expense: 'dr',
  customer_prepayment: 'cr', merchant_payable: 'cr', commission_revenue: 'cr', delivery_fee_revenue: 'cr',
  service_fee_revenue: 'cr', vat_payable: 'cr', courier_payable: 'cr', courier_tips_payable: 'cr',
};
