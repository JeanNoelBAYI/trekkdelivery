import { ThemeStyle } from '@trekk/ui-web';
import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { tenantProfile, TENANT_SLUG } from '@/lib/server';
import { SessionProvider } from '@/lib/session';
import './globals.css';

export async function generateMetadata(): Promise<Metadata> {
  const t = await tenantProfile();
  return { title: { default: t.name, template: `%s · ${t.name}` } };
}

export default async function RootLayout({ children }: { children: ReactNode }) {
  const tenant = await tenantProfile();
  return (
    <html lang="en">
      <head>
        <ThemeStyle brand={{ primary: tenant.branding.primaryColor }} />
      </head>
      <body>
        <a href="#main" className="sr-only focus:not-sr-only focus:absolute focus:left-4 focus:top-4 focus:rounded-md focus:bg-surface focus:px-3 focus:py-2">
          Skip to content
        </a>
        <header className="border-b border-border bg-surface">
          <div className="mx-auto flex h-14 max-w-6xl items-center px-4">
            <span className="text-lg font-bold text-text">{tenant.name}</span>
          </div>
        </header>
        <SessionProvider tenant={TENANT_SLUG}>
          <main id="main" className="mx-auto max-w-6xl px-4 py-8">{children}</main>
        </SessionProvider>
      </body>
    </html>
  );
}
