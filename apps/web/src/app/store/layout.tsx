'use client';

import { Badge, Spinner } from '@trekk/ui-web';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useEffect, useState, type ReactNode } from 'react';
import { useSession } from '@/lib/session';
import { StoreProvider, useStore } from './store-context';

const NAV = [
  { href: '/store', label: 'Orders' },
  { href: '/store/menu', label: 'Menu' },
  { href: '/store/settings', label: 'Store' },
  { href: '/store/reports', label: 'Reports' },
];

export default function StoreLayout({ children }: { children: ReactNode }) {
  const { restore } = useSession();
  const router = useRouter();
  const [ready, setReady] = useState(false);
  useEffect(() => {
    (async () => {
      if (!(await restore())) router.replace(`/sign-in?next=${encodeURIComponent(window.location.pathname)}`);
      else setReady(true);
    })();
  }, [restore, router]);
  if (!ready) return <div className="flex justify-center py-16"><Spinner label="Loading the store portal" /></div>;
  return <StoreProvider><Shell>{children}</Shell></StoreProvider>;
}

function Shell({ children }: { children: ReactNode }) {
  const { merchants, merchant, choose, loading } = useStore();
  const path = usePathname();
  const router = useRouter();
  const applying = path === '/store/apply';

  useEffect(() => {
    if (!loading && !merchants.length && !applying) router.replace('/store/apply');
  }, [loading, merchants.length, applying, router]);

  if (loading) return <div className="flex justify-center py-16"><Spinner label="Loading your stores" /></div>;
  return (
    <div className="flex flex-col gap-6">
      {merchant && !applying ? (
        <div className="flex flex-col gap-3 border-b border-border pb-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-center gap-3">
            {merchants.length > 1 ? (
              <label className="flex items-center gap-2 text-sm">
                <span className="sr-only">Store</span>
                <select className="rounded-md border border-border-strong bg-surface px-3 py-2 text-base text-text" value={merchant.id} onChange={(e) => choose(e.target.value)}>
                  {merchants.map((m) => <option key={m.id} value={m.id}>{m.brandName}</option>)}
                </select>
              </label>
            ) : <h1 className="text-xl font-bold text-text">{merchant.brandName}</h1>}
            {merchant.status !== 'approved' ? <Badge tone="warning">{merchant.status === 'pending' ? 'In review' : merchant.status}</Badge> : null}
          </div>
          <nav aria-label="Store portal">
            <ul className="flex gap-1">
              {NAV.map((n) => {
                const active = n.href === '/store' ? path === '/store' : path.startsWith(n.href);
                return (
                  <li key={n.href}>
                    <Link
                      href={n.href} aria-current={active ? 'page' : undefined}
                      className={`inline-flex min-h-11 items-center rounded-md px-4 text-base font-semibold ${active ? 'bg-primary text-on-primary' : 'text-text hover:bg-surface-sunken'}`}
                    >
                      {n.label}
                    </Link>
                  </li>
                );
              })}
            </ul>
          </nav>
        </div>
      ) : null}
      {children}
    </div>
  );
}
