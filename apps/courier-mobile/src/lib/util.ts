import { isApiError, type Schemas } from '@trekk/api-client';
import { format } from '@trekk/domain';
import { useCallback, useEffect, useRef, useState } from 'react';

export type Money = Schemas['Money'];
export const money = (m: Money) => format(m);

/** Customer-facing wording for API error codes. Anything not listed falls back to the API's own title. */
const MESSAGES: Record<string, string> = {
  OTP_INVALID: 'That code is wrong or has expired. Check the SMS and try again.',
  OTP_LOCKED: 'Too many wrong codes. Request a new code.',
  RATE_LIMITED: 'Too many attempts. Please wait a few minutes and try again.',
  ACCOUNT_SUSPENDED: 'This account is suspended. Please contact support.',
  BRANCH_CLOSED: 'This store is not taking orders right now.',
  OUT_OF_ZONE: 'We do not deliver to that address yet.',
  OUT_OF_DELIVERY_RANGE: 'This store does not deliver that far. Pick a closer address or another store.',
  BELOW_MINIMUM_ORDER: 'Add a little more to reach the store minimum.',
  CART_HAS_ISSUES: 'Some items changed. Review your cart.',
  CART_EMPTY: 'Your cart is empty.',
  CART_NOT_ACTIVE: 'This cart was already used. Start a new one from the store.',
  QUOTE_EXPIRED: 'Prices were refreshed. Check the new total and place the order again.',
  QUOTE_STALE: 'Your cart changed. Check the new total and place the order again.',
  QUOTE_USED: 'This order was already placed.',
  PROMO_INVALID: 'That promo code is not valid.',
  PROMO_NO_LONGER_VALID: 'That promo code can no longer be used.',
  PAYMENTS_NOT_CONFIGURED: 'Card payments are not available yet. Pay with cash on delivery.',
  PAYMENT_PROVIDER_UNAVAILABLE: 'The payment service is not responding. Try again in a moment.',
  PAYMENT_WINDOW_CLOSED: 'The time to pay for this order has passed. Please order again.',
  ROUTE_UNAVAILABLE: 'We could not find a road route to that address.',
  ORDER_CANCEL_NOT_ALLOWED: 'This order can no longer be cancelled in the app. Contact support.',
  ALREADY_APPLIED: 'You have already applied.',
  NIN_IN_USE: 'This NIN is already registered. Contact support if this is your NIN.',
  COURIER_NOT_APPROVED: 'Your account is not approved yet.',
  COURIER_HAS_ACTIVE_JOB: 'Finish your current job first.',
  OFFER_EXPIRED: 'Too late: this job went to someone else.',
  PICKUP_CODE_INVALID: 'Wrong code. Ask the store for the 4-digit order code.',
  DROPOFF_CODE_INVALID: 'Wrong code. Ask the customer for the 4-digit code in their app.',
  DELIVERY_INVALID_TRANSITION: 'That step is not possible right now. Pull down to refresh.',
  NOT_A_COURIER: 'This account is not an approved rider.',
};

export function describe(err: unknown, fallback = 'Something went wrong. Try again.'): string {
  if (isApiError(err)) return MESSAGES[err.code] ?? (err.status < 500 && err.message ? err.message : fallback);
  return 'No connection. Check your internet and try again.';
}

/** Loads data for a screen, with reload and a cancelled-on-unmount guard. */
export function useLoad<T>(fn: () => Promise<T>, deps: unknown[] = []) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);
  const reload = useCallback(async () => {
    setLoading(true);
    try {
      const d = await fn();
      if (alive.current) { setData(d); setError(null); }
    } catch (e) {
      if (alive.current) setError(describe(e, 'Could not load. Pull to retry.'));
    } finally {
      if (alive.current) setLoading(false);
    }
  }, deps); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { void reload(); }, [reload]);
  return { data, error, loading, reload, setData };
}

export const CATEGORY_LABEL: Record<string, string> = { food: 'Food', grocery: 'Grocery', pharmacy: 'Pharmacy', retail: 'Shops' };

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
export function openingText(s: { orderable: boolean; closesAt: string | null; opensAt: { weekday: number; time: string } | null; pausedUntil: string | null }): string | null {
  if (s.orderable) return s.closesAt ? `Open until ${s.closesAt}` : 'Open';
  if (s.pausedUntil) return 'Paused for a moment';
  if (s.opensAt) return `Closed · opens ${DAYS[s.opensAt.weekday]} ${s.opensAt.time}`;
  return 'Closed';
}

export const km = (m: number) => (m < 1000 ? `${m} m` : `${(m / 1000).toFixed(1)} km`);
