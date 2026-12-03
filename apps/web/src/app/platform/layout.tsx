'use client';

import type { ReactNode } from 'react';
import { ConsoleSession, PLATFORM_SLUG } from '@/lib/console';
import { useSession } from '@/lib/session';

/** Platform console (SaaS owner). Signs in on the platform tenant. */
export default function PlatformLayout({ children }: { children: ReactNode }) {
  return <ConsoleSession fallbackTenant={PLATFORM_SLUG}><Shell>{children}</Shell></ConsoleSession>;
}

function Shell({ children }: { children: ReactNode }) {
  const { tenant, signOut } = useSession();
  return (
    <div className="flex flex-col gap-6">
      <div className="flex items-center justify-between border-b border-border pb-3">
        <p className="text-sm text-text-muted">Platform console · <span className="font-semibold text-text">{tenant}</span></p>
        <button type="button" className="min-h-11 rounded-md px-4 text-base text-text hover:bg-surface-sunken"
          onClick={async () => { await signOut(); window.location.assign(`/staff/sign-in?tenant=${tenant}`); }}>Sign out</button>
      </div>
      {children}
    </div>
  );
}
