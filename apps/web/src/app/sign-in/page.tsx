'use client';

import { isApiError } from '@trekk/api-client';
import { Alert, Button, Card, TextField } from '@trekk/ui-web';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { SessionError, useSession } from '@/lib/session';

const MESSAGES: Record<string, string> = {
  OTP_INVALID: 'That code is wrong or has expired. Check the SMS and try again.',
  OTP_LOCKED: 'Too many wrong codes. Request a new code.',
  RATE_LIMITED: 'Too many attempts. Please wait a few minutes and try again.',
  ACCOUNT_SUSPENDED: 'This account is suspended. Please contact support.',
};

export default function SignInPage() {
  const { client, verifyOtp } = useSession();
  const router = useRouter();
  const [step, setStep] = useState<'phone' | 'code'>('phone');
  const [phone, setPhone] = useState('');
  const [code, setCode] = useState('');
  const [sentTo, setSentTo] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldError, setFieldError] = useState<string | null>(null);
  const codeRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (step === 'code') codeRef.current?.focus();
  }, [step]);

  const fail = (code: string, fallback: string, field?: string) => {
    if (code === 'VALIDATION_FAILED' && field) setFieldError(field);
    else setError(MESSAGES[code] ?? fallback);
  };

  async function sendCode(e: FormEvent) {
    e.preventDefault();
    setBusy(true); setError(null); setFieldError(null);
    try {
      const r = await client.auth.requestOtp(phone);
      setSentTo(r.sentTo);
      setStep('code');
    } catch (err) {
      if (isApiError(err)) fail(err.code, 'Could not send the code. Try again.', err.problem.errors?.[0] ? 'Enter a valid Nigerian mobile number' : undefined);
      else setError('No connection. Check your internet and try again.');
    } finally {
      setBusy(false);
    }
  }

  async function confirm(e: FormEvent) {
    e.preventDefault();
    setBusy(true); setError(null); setFieldError(null);
    try {
      await verifyOtp(phone, code);
      // Only same-site paths: never redirect to another origin after sign-in.
      const next = new URLSearchParams(window.location.search).get('next');
      router.replace(next && next.startsWith('/') && !next.startsWith('//') ? next : '/account');
    } catch (err) {
      if (err instanceof SessionError) fail(err.code, err.message, err.fieldErrors.length ? 'Enter the 6-digit code' : undefined);
      else setError('No connection. Check your internet and try again.');
      setBusy(false);
    }
  }

  return (
    <div className="mx-auto max-w-sm">
      <Card title={step === 'phone' ? 'Sign in or create an account' : 'Enter your code'}>
        {step === 'phone' ? (
          <form onSubmit={sendCode} className="flex flex-col gap-4" noValidate>
            <TextField
              label="Phone number" name="phone" type="tel" inputMode="tel" autoComplete="tel" required
              placeholder="0803 123 4567" value={phone} onChange={(e) => setPhone(e.target.value)}
              hint="We will text you a 6-digit code." error={fieldError}
            />
            {error && <Alert tone="danger">{error}</Alert>}
            <Button type="submit" loading={busy} fullWidth>Send code</Button>
          </form>
        ) : (
          <form onSubmit={confirm} className="flex flex-col gap-4" noValidate>
            <p className="text-sm text-text-muted">We sent a code to <span className="font-semibold text-text">{sentTo}</span>.</p>
            <TextField
              ref={codeRef} label="6-digit code" name="code" inputMode="numeric" autoComplete="one-time-code" required
              maxLength={6} pattern="[0-9]{6}" value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))} error={fieldError}
            />
            {error && <Alert tone="danger">{error}</Alert>}
            <Button type="submit" loading={busy} fullWidth disabled={code.length !== 6}>Continue</Button>
            <Button variant="ghost" onClick={() => { setStep('phone'); setCode(''); setError(null); }}>Use a different number</Button>
          </form>
        )}
      </Card>
    </div>
  );
}
