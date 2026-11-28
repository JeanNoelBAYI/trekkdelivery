/**
 * Money is always an integer number of minor units (kobo for NGN) plus an ISO-4217 code.
 * Never use floating point for money. All arithmetic here rejects mixed currencies
 * and non-safe integers.
 */

export type CurrencyCode = string;

export interface Money {
  readonly amount: number; // minor units, safe integer
  readonly currency: CurrencyCode;
}

/** Minor-unit exponent per currency. Extend when a new market is enabled. */
const MINOR_UNITS: Record<string, number> = {
  NGN: 2, GHS: 2, KES: 2, ZAR: 2, EGP: 2, MAD: 2, USD: 2, EUR: 2, GBP: 2,
  XOF: 0, XAF: 0, RWF: 0, UGX: 0,
};

export class MoneyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MoneyError';
  }
}

export function minorUnits(currency: CurrencyCode): number {
  const exp = MINOR_UNITS[currency];
  if (exp === undefined) throw new MoneyError(`Unsupported currency ${currency}`);
  return exp;
}

function assertAmount(amount: number): void {
  if (!Number.isSafeInteger(amount)) throw new MoneyError(`Amount must be a safe integer of minor units, got ${amount}`);
}

export function money(amount: number, currency: CurrencyCode): Money {
  assertAmount(amount);
  minorUnits(currency);
  return Object.freeze({ amount, currency });
}

export const zero = (currency: CurrencyCode): Money => money(0, currency);

function same(a: Money, b: Money): void {
  if (a.currency !== b.currency) throw new MoneyError(`Currency mismatch ${a.currency} vs ${b.currency}`);
}

export function add(a: Money, ...rest: Money[]): Money {
  let total = a.amount;
  for (const m of rest) {
    same(a, m);
    total += m.amount;
  }
  return money(total, a.currency);
}

export function subtract(a: Money, b: Money): Money {
  same(a, b);
  return money(a.amount - b.amount, a.currency);
}

export const isNegative = (m: Money) => m.amount < 0;
export const isZero = (m: Money) => m.amount === 0;

export function min(a: Money, b: Money): Money {
  same(a, b);
  return a.amount <= b.amount ? a : b;
}

export function max(a: Money, b: Money): Money {
  same(a, b);
  return a.amount >= b.amount ? a : b;
}

export function clamp(m: Money, lo?: Money, hi?: Money): Money {
  let r = m;
  if (lo) r = max(r, lo);
  if (hi) r = min(r, hi);
  return r;
}

/** Round half away from zero. */
function roundHalfUp(x: number): number {
  return x < 0 ? -Math.round(-x) : Math.round(x);
}

/** Multiply by basis points (10000 = 100%), rounding half up to the minor unit. */
export function multiplyBps(m: Money, bps: number): Money {
  if (!Number.isInteger(bps)) throw new MoneyError(`bps must be an integer, got ${bps}`);
  return money(roundHalfUp((m.amount * bps) / 10_000), m.currency);
}

/** Multiply by a plain rational factor (e.g. distance in km). Rounds half up. */
export function multiply(m: Money, factor: number): Money {
  if (!Number.isFinite(factor)) throw new MoneyError(`Invalid factor ${factor}`);
  return money(roundHalfUp(m.amount * factor), m.currency);
}

/** Round to a cash-friendly increment, e.g. NGN 50.00 = 5000 kobo. Half rounds up. */
export function roundTo(m: Money, increment: number): Money {
  if (!Number.isSafeInteger(increment) || increment <= 0) throw new MoneyError(`Invalid increment ${increment}`);
  if (increment === 1) return m;
  return money(roundHalfUp(m.amount / increment) * increment, m.currency);
}

/**
 * Split an amount across weights without losing or creating a single minor unit
 * (largest-remainder method). Used for split-funded promotions and multi-order refunds.
 */
export function allocate(m: Money, weights: readonly number[]): Money[] {
  if (weights.length === 0) throw new MoneyError('allocate needs at least one weight');
  if (weights.some((w) => w < 0 || !Number.isFinite(w))) throw new MoneyError('weights must be finite and >= 0');
  const totalWeight = weights.reduce((s, w) => s + w, 0);
  if (totalWeight === 0) throw new MoneyError('weights must not all be zero');

  const sign = m.amount < 0 ? -1 : 1;
  const abs = Math.abs(m.amount);
  const raw = weights.map((w) => (abs * w) / totalWeight);
  const floors = raw.map(Math.floor);
  let remainder = abs - floors.reduce((s, f) => s + f, 0);
  const order = raw
    .map((r, i) => ({ i, frac: r - Math.floor(r) }))
    .sort((a, b) => b.frac - a.frac || a.i - b.i);
  for (const { i } of order) {
    if (remainder === 0) break;
    floors[i] = (floors[i] ?? 0) + 1;
    remainder--;
  }
  return floors.map((f) => money(sign * f, m.currency));
}

/** Display formatting, e.g. "₦12,300.00". Display only: never parse this back. */
export function format(m: Money, locale = 'en-NG'): string {
  const exp = minorUnits(m.currency);
  return new Intl.NumberFormat(locale, {
    style: 'currency',
    currency: m.currency,
    minimumFractionDigits: exp,
    maximumFractionDigits: exp,
  }).format(m.amount / 10 ** exp);
}

/** Convert a major-unit decimal string ("1500.50") to Money without float error. */
export function parseMajor(value: string, currency: CurrencyCode): Money {
  const exp = minorUnits(currency);
  const match = /^(-)?(\d+)(?:\.(\d+))?$/.exec(value.trim());
  if (!match) throw new MoneyError(`Invalid amount "${value}"`);
  const [, neg, whole, frac = ''] = match;
  if (frac.length > exp) throw new MoneyError(`Too many decimals for ${currency}: "${value}"`);
  const minor = Number(whole) * 10 ** exp + Number(frac.padEnd(exp, '0') || '0');
  return money(neg ? -minor : minor, currency);
}
