'use client';

import type { Schemas } from '@trekk/api-client';
import { Alert, Button, Card, TextField } from '@trekk/ui-web';
import Link from 'next/link';
import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { CONSOLE_TENANT_KEY, PLATFORM_SLUG } from '@/lib/console';
import { SessionError, SessionProvider, useSession } from '@/lib/session';

const MESSAGES: Record<string, string> = {
  INVALID_CREDENTIALS: 'Wrong email or password.',
  MFA_REQUIRED: 'Enter the 6-digit code from your authenticator app.',
  TOTP_INVALID: 'That code is wrong. Check the time on your phone and try again.',
  RATE_LIMITED: 'Too many attempts. Wait a few minutes.',
  TENANT_UNKNOWN: 'No organisation with that address.',
  TENANT_SUSPENDED: 'This organisation is suspended.',
  NOT_FOUND: 'No organisation with that address.',
};

/** Staff sign-in for the consoles: organisation, email + password, then an authenticator code (set up on first sign-in). */
export default function StaffSignInPage() {
  const [tenant, setTenant] = useState<string | null>(null);
  useEffect(() => {
    const q = new URLSearchParams(window.location.search).get('tenant');
    setTenant(q || window.localStorage.getItem(CONSOLE_TENANT_KEY) || 'demo-lagos');
  }, []);
  if (!tenant) return null;
  return (
    <div className="mx-auto max-w-md">
      <SessionProvider key={tenant} tenant={tenant}><Form tenant={tenant} onTenant={setTenant} /></SessionProvider>
    </div>
  );
}

function Form({ tenant, onTenant }: { tenant: string; onTenant: (t: string) => void }) {
  const { client, login, useAccessToken } = useSession();
  const [org, setOrg] = useState(tenant);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [needCode, setNeedCode] = useState(false);
  const [enroll, setEnroll] = useState<Schemas['TotpEnrollment'] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const next = useMemo(() => (typeof window === 'undefined' ? null : new URLSearchParams(window.location.search).get('next')), []);

  const go = () => {
    window.localStorage.setItem(CONSOLE_TENANT_KEY, tenant);
    const dest = next && next.startsWith('/') && !next.startsWith('//') ? next : tenant === PLATFORM_SLUG ? '/platform' : '/admin';
    window.location.assign(dest);
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (org.trim() !== tenant) { onTenant(org.trim().toLowerCase()); return; }
    setBusy(true); setError(null);
    try {
      const r = await login(email.trim(), password, needCode ? code : undefined);
      if (r.mfaEnrollmentRequired) setEnroll(await client.call(client.api.POST('/auth/totp/enroll')));
      else go();
    } catch (err) {
      if (err instanceof SessionError && err.code === 'MFA_REQUIRED') setNeedCode(true);
      setError(err instanceof SessionError ? (MESSAGES[err.code] ?? err.message) : 'No connection. Try again.');
    } finally {
      setBusy(false);
    }
  };

  const confirm = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true); setError(null);
    try {
      const r = await client.call(client.api.POST('/auth/totp/confirm', { body: { code } }));
      await useAccessToken(r.accessToken, r.accessTokenExpiresAt);
      go();
    } catch {
      setError(MESSAGES.TOTP_INVALID!);
    } finally {
      setBusy(false);
    }
  };

  if (enroll) {
    return (
      <Card title="Set up your authenticator">
        <form onSubmit={confirm} className="flex flex-col gap-4">
          <p className="text-text">Staff accounts need a second step. In Google Authenticator, Microsoft Authenticator or 1Password, add an account with this key:</p>
          <p className="break-all rounded-md bg-surface-sunken p-3 font-mono text-lg text-text" aria-label="Authenticator key">{enroll.secret}</p>
          <a className="text-link underline" href={enroll.otpauthUri}>Open in an authenticator app on this device</a>
          <TextField label="6-digit code from the app" inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))} />
          {error ? <Alert tone="danger">{error}</Alert> : null}
          <Button type="submit" loading={busy} disabled={code.length !== 6} fullWidth>Confirm and continue</Button>
        </form>
      </Card>
    );
  }
  return (
    <Card title="Staff sign-in">
      <form onSubmit={submit} className="flex flex-col gap-4" noValidate>
        <TextField label="Organisation" value={org} onChange={(e) => setOrg(e.target.value)} hint="Your company's address, e.g. demo-lagos (platform staff: platform)" />
        <TextField label="Email" type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} />
        <TextField label="Password" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
        {needCode ? <TextField label="Authenticator code" inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))} /> : null}
        {error ? <Alert tone={needCode && !code ? 'info' : 'danger'}>{error}</Alert> : null}
        <Button type="submit" loading={busy} fullWidth disabled={!email || !password}>{org.trim() !== tenant ? 'Continue' : 'Sign in'}</Button>
      </form>
      <Link href={`/staff/forgot?tenant=${encodeURIComponent(org.trim())}`} className="mt-3 inline-flex min-h-11 items-center text-base font-semibold text-primary underline">Forgot your password?</Link>
    </Card>
  );
}
