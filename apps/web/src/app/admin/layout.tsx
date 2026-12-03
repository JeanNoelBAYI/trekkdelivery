'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import type { ReactNode } from 'react';
import { ConsoleSession } from '@/lib/console';
import { useSession } from '@/lib/session';

const NAV = [
  { href: '/admin', label: 'Live' },
  { href: '/admin/couriers', label: 'Riders' },
  { href: '/admin/stores', label: 'Stores' },
  { href: '/admin/finance', label: 'Finance' },
  { href: '/admin/staff', label: 'Staff' },
  { href: '/admin/setup', label: 'Setup' },
];

/** Tenant admin console: operations, approvals, finance and setup (each page needs its own permission). */
export default function AdminLayout({ children }: { children: ReactNode }) {
  return <ConsoleSession fallbackTenant="demo-lagos"><Shell>{children}</Shell></ConsoleSession>;
}

function Shell({ children }: { children: ReactNode }) {
  const path = usePathname();
  const { tenant, signOut } = useSession();
  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col gap-3 border-b border-border pb-3 md:flex-row md:items-center md:justify-between">
        <p className="text-sm text-text-muted">Admin console · <span className="font-semibold text-text">{tenant}</span></p>
        <nav aria-label="Admin console">
          <ul className="flex flex-wrap gap-1">
            {NAV.map((n) => {
              const active = n.href === '/admin' ? path === '/admin' || path.startsWith('/admin/orders') : path.startsWith(n.href);
              return (
                <li key={n.href}>
                  <Link href={n.href} aria-current={active ? 'page' : undefined}
                    className={`inline-flex min-h-11 items-center rounded-md px-4 text-base font-semibold ${active ? 'bg-primary text-on-primary' : 'text-text hover:bg-surface-sunken'}`}>
                    {n.label}
                  </Link>
                </li>
              );
            })}
            <li>
              <button type="button" className="inline-flex min-h-11 items-center rounded-md px-4 text-base text-text hover:bg-surface-sunken"
                onClick={async () => { await signOut(); window.location.assign(`/staff/sign-in?tenant=${tenant}`); }}>Sign out</button>
            </li>
          </ul>
        </nav>
      </div>
      {children}
    </div>
  );
}
