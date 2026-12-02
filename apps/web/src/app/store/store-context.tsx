'use client';

import { isApiError, type Schemas } from '@trekk/api-client';
import { format } from '@trekk/domain';
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { useSession } from '@/lib/session';

export type MyMerchant = Schemas['MyMerchantList']['data'][number];
export type Money = Schemas['Money'];
export const money = (m: Money) => format(m);

interface StoreState {
  merchants: MyMerchant[];
  merchant: MyMerchant | null;
  branch: MyMerchant['branches'][number] | null;
  choose: (merchantId: string) => void;
  reload: () => Promise<void>;
  loading: boolean;
}

const Ctx = createContext<StoreState | null>(null);
const KEY = 'trekk.store.merchant';

/** The stores this login may act for (merchant owner/staff scope). One branch per store in the portal for now. */
export function StoreProvider({ children }: { children: ReactNode }) {
  const { client } = useSession();
  const [merchants, setMerchants] = useState<MyMerchant[]>([]);
  const [chosen, setChosen] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const reload = useCallback(async () => {
    try {
      // A new application grants the owner scope: refresh the token so it applies.
      await client.refresh().catch(() => undefined);
      const r = await client.call(client.api.GET('/merchant/merchants'));
      setMerchants(r.data);
    } catch (e) {
      if (!isApiError(e, 'FORBIDDEN')) throw e;
      setMerchants([]);
    } finally {
      setLoading(false);
    }
  }, [client]);

  useEffect(() => {
    setChosen(window.localStorage.getItem(KEY));
    void reload().catch(() => setLoading(false));
  }, [reload]);

  const merchant = useMemo(() => merchants.find((m) => m.id === chosen) ?? merchants[0] ?? null, [merchants, chosen]);
  const value = useMemo<StoreState>(() => ({
    merchants, merchant, branch: merchant?.branches[0] ?? null, loading, reload,
    choose: (id) => { setChosen(id); window.localStorage.setItem(KEY, id); },
  }), [merchants, merchant, loading, reload]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useStore(): StoreState {
  const s = useContext(Ctx);
  if (!s) throw new Error('useStore outside StoreProvider');
  return s;
}

/** Customer-facing wording for API error codes used in the portal. */
const MESSAGES: Record<string, string> = {
  ORDER_INVALID_TRANSITION: 'This order changed. The board has been refreshed.',
  ORDER_CONFLICT: 'This order changed at the same time. Try again.',
  ITEM_CHANGE_NOT_ALLOWED: 'Items can only be changed after accepting and before the rider picks up.',
  ITEM_ALREADY_CHANGED: 'This item was already changed.',
  LAST_ITEM: 'This is the last item. Cancel the order instead: the customer is refunded in full.',
  SUBSTITUTE_TOO_EXPENSIVE: 'The replacement costs more than the original. Choose a cheaper item.',
  SUBSTITUTE_INVALID: 'Choose another available item from your store.',
  VALIDATION_FAILED: 'Check the highlighted fields.',
  ALREADY_APPLIED: 'You already have a store application in review.',
  BRANCH_OUTSIDE_CITY: 'That location is outside our delivery areas.',
};
export const describe = (e: unknown, fallback = 'Something went wrong. Try again.') =>
  isApiError(e) ? (MESSAGES[e.code] ?? (e.status < 500 ? e.message : fallback)) : 'No connection. Check your internet and try again.';
