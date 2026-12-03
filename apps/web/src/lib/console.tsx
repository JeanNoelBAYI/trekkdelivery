'use client';

import { isApiError } from '@trekk/api-client';
import { format } from '@trekk/domain';
import { Spinner } from '@trekk/ui-web';
import { usePathname, useRouter } from 'next/navigation';
import { useEffect, useState, type ReactNode } from 'react';
import { SessionProvider, useSession } from './session';

/** The staff consoles remember which tenant they work on (the platform, or a tenant). */
export const CONSOLE_TENANT_KEY = 'trekk.console.tenant';
export const PLATFORM_SLUG = 'platform';

export function consoleTenant(fallback: string): string {
  if (typeof window === 'undefined') return fallback;
  return window.localStorage.getItem(CONSOLE_TENANT_KEY) || fallback;
}

/** Wraps a console in a session for its tenant and sends signed-out staff to the staff sign-in. */
export function ConsoleSession({ fallbackTenant, children }: { fallbackTenant: string; children: ReactNode }) {
  const [tenant, setTenant] = useState<string | null>(null);
  useEffect(() => { setTenant(consoleTenant(fallbackTenant)); }, [fallbackTenant]);
  if (!tenant) return <div className="flex justify-center py-16"><Spinner label="Loading" /></div>;
  return <SessionProvider tenant={tenant}><Gate>{children}</Gate></SessionProvider>;
}

function Gate({ children }: { children: ReactNode }) {
  const { restore, tenant } = useSession();
  const router = useRouter();
  const path = usePathname();
  const [ready, setReady] = useState(false);
  useEffect(() => {
    (async () => {
      if (await restore()) setReady(true);
      else router.replace(`/staff/sign-in?tenant=${encodeURIComponent(tenant)}&next=${encodeURIComponent(path)}`);
    })();
  }, [restore, router, path, tenant]);
  if (!ready) return <div className="flex justify-center py-16"><Spinner label="Checking your sign-in" /></div>;
  return <>{children}</>;
}

export const money = (m: { amount: number; currency: string }) => format(m);
export const naira = (kobo: number) => format({ amount: kobo, currency: 'NGN' });

const MESSAGES: Record<string, string> = {
  FORBIDDEN: 'Your role does not allow this. Staff powers need an authenticator: sign in again if you just set it up.',
  MAKER_CHECKER: 'Another finance user must approve this batch.',
  NOTHING_TO_PAY: 'Nobody has a balance to pay out right now.',
  GOODS_ON_BOARD: 'The rider already has the order: reassigning is only possible before pickup.',
  NOT_REFUNDABLE: 'This order cannot be refunded here.',
  SLUG_TAKEN: 'That address is already used by another tenant.',
  KYC_NOT_VERIFIED: 'The identity check has not passed.',
  MERCHANT_NOT_READY: 'The store is not ready for approval yet.',
  PAYMENTS_NOT_CONFIGURED: 'Add the Paystack keys first (Setup).',
};
export const describe = (e: unknown, fallback = 'Something went wrong. Try again.') =>
  isApiError(e) ? (MESSAGES[e.code] ?? (e.status < 500 ? e.message : fallback)) : 'No connection. Check your internet and try again.';

/** A circle as a GeoJSON MultiPolygon (24 points): zones are drawn on a map once the Maps key exists. */
export function circleZone(center: { lat: number; lng: number }, radiusKm: number) {
  const pts: Array<[number, number]> = [];
  for (let i = 0; i < 24; i++) {
    const a = (i / 24) * 2 * Math.PI;
    const dLat = (radiusKm / 111.32) * Math.cos(a);
    const dLng = (radiusKm / (111.32 * Math.cos((center.lat * Math.PI) / 180))) * Math.sin(a);
    pts.push([Number((center.lng + dLng).toFixed(6)), Number((center.lat + dLat).toFixed(6))]);
  }
  pts.push(pts[0]!);
  return { type: 'MultiPolygon' as const, coordinates: [[pts]] };
}
