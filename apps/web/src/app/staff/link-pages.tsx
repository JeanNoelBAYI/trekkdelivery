'use client';

import { Alert, Button, Card, TextField } from '@trekk/ui-web';
import Link from 'next/link';
import { useEffect, useState, type FormEvent } from 'react';

/** Public pages reached from emails: the tenant and token come from the link. */
function useLinkParams() {
  const [p, setP] = useState<{ tenant: string; token: string } | null>(null);
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    setP({ tenant: q.get('tenant') ?? '', token: q.get('token') ?? '' });
  }, []);
  return p;
}

async function post(tenant: string, path: string, body: unknown): Promise<{ ok: boolean; status: number; body: Record<string, unknown> }> {
  const r = await fetch(`/v1${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Tenant': tenant }, body: JSON.stringify(body) });
  return { ok: r.ok, status: r.status, body: (await r.json().catch(() => ({}))) as Record<string, unknown> };
}

const problem = (r: { status: number; body: Record<string, unknown> }) => {
  if (r.body['code'] === 'LINK_INVALID') return 'This link has expired or was already used. Ask for a new one.';
  if (r.body['code'] === 'PASSWORD_WEAK') return String(r.body['detail'] ?? r.body['title'] ?? 'Choose a stronger password.');
  if (r.status === 429) return 'Too many attempts. Wait a few minutes.';
  if (r.status === 404) return 'This organisation was not found. Check the link.';
  return 'Something went wrong. Try again.';
};

/** Choose a password from an invite or a reset email. */
export function PasswordFromLink({ purpose }: { purpose: 'accept' | 'reset' }) {
  const params = useLinkParams();
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  if (!params) return null;
  const title = purpose === 'accept' ? 'Welcome: choose your password' : 'Choose a new password';
  if (!params.tenant || !params.token) return <Alert tone="danger">This link is incomplete. Open it again from the email.</Alert>;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (password !== confirm) { setError('The two passwords are different.'); return; }
    setBusy(true); setError(null);
    try {
      const r = await post(params.tenant, purpose === 'accept' ? '/auth/invites/accept' : '/auth/password/reset', { token: params.token, password });
      if (r.ok) setDone(String(r.body['signInUrl'] ?? `/staff/sign-in?tenant=${params.tenant}`));
      else setError(problem(r));
    } catch { setError('Could not reach the server. Try again.'); } finally { setBusy(false); }
  };

  if (done) {
    return (
      <Card title={purpose === 'accept' ? 'Password chosen' : 'Password changed'}>
        <p className="text-base text-text">{purpose === 'accept'
          ? 'Sign in now. You will then set up an authenticator app, which staff accounts always need.'
          : 'You were signed out on every device. Sign in with your new password.'}</p>
        <Link href={done} className="mt-3 inline-flex min-h-11 items-center rounded-md bg-primary px-4 font-semibold text-on-primary">Go to sign-in</Link>
      </Card>
    );
  }
  return (
    <Card title={title}>
      <form className="flex flex-col gap-3" onSubmit={submit} noValidate>
        <p className="text-sm text-text-muted">At least 10 characters. A short sentence is easy to remember and hard to guess.</p>
        <TextField label="New password" type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} />
        <TextField label="Type it again" type="password" autoComplete="new-password" value={confirm} onChange={(e) => setConfirm(e.target.value)} />
        {error ? <Alert tone="danger">{error}</Alert> : null}
        <Button type="submit" loading={busy} disabled={password.length < 10 || !confirm}>Save password</Button>
      </form>
    </Card>
  );
}

/** "Forgot password?": always the same answer, whether or not the email has an account. */
export function ForgotPassword() {
  const [tenant, setTenant] = useState('');
  const [email, setEmail] = useState('');
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { setTenant(new URLSearchParams(window.location.search).get('tenant') ?? ''); }, []);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true); setError(null);
    try {
      const r = await post(tenant.trim().toLowerCase(), '/auth/password/forgot', { email: email.trim() });
      if (r.ok) setSent(true); else setError(problem(r));
    } catch { setError('Could not reach the server. Try again.'); } finally { setBusy(false); }
  };
  if (sent) {
    return (
      <Card title="Check your email">
        <p className="text-base text-text">If {email.trim()} has an account, a link to choose a new password is on its way. It works once, for 1 hour.</p>
        <Link href={`/staff/sign-in?tenant=${encodeURIComponent(tenant)}`} className="mt-3 inline-flex min-h-11 items-center text-base font-semibold text-primary underline">Back to sign-in</Link>
      </Card>
    );
  }
  return (
    <Card title="Forgot your password?">
      <form className="flex flex-col gap-3" onSubmit={submit} noValidate>
        <TextField label="Organisation" value={tenant} onChange={(e) => setTenant(e.target.value)} hint="Your company's address, e.g. demo-lagos" />
        <TextField label="Email" type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} />
        {error ? <Alert tone="danger">{error}</Alert> : null}
        <Button type="submit" loading={busy} disabled={!tenant.trim() || !email.includes('@')}>Email me a link</Button>
      </form>
    </Card>
  );
}
