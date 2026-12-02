import { Alert, Body, Button, Card, Heading, TextField } from '@trekk/ui-native';
import { isApiError } from '@trekk/api-client';
import { useRef, useState, type ComponentRef } from 'react';
import { TextInput } from 'react-native';
import { describe } from '../lib/util';
import { client, deviceId } from '../session';
import { useApp } from '../state';
import { Page } from '../ui';

export function SignInScreen({ tenantName }: { tenantName: string }) {
  const { setUser } = useApp();
  const [step, setStep] = useState<'phone' | 'code'>('phone');
  const [phone, setPhone] = useState('');
  const [code, setCode] = useState('');
  const [sentTo, setSentTo] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldError, setFieldError] = useState<string | null>(null);
  const codeRef = useRef<ComponentRef<typeof TextInput>>(null);

  const send = async () => {
    setBusy(true); setError(null); setFieldError(null);
    try {
      const r = await client.auth.requestOtp(phone);
      setSentTo(r.sentTo);
      setStep('code');
      setTimeout(() => codeRef.current?.focus(), 50);
    } catch (err) {
      if (isApiError(err, 'VALIDATION_FAILED')) setFieldError('Enter a valid Nigerian mobile number');
      else setError(describe(err, 'Could not send the code. Try again.'));
    } finally {
      setBusy(false);
    }
  };

  const verify = async () => {
    setBusy(true); setError(null);
    try {
      const r = await client.auth.verifyOtp(phone, code, deviceId);
      setUser(r.user);
    } catch (err) {
      setError(describe(err, 'Sign-in failed. Try again.'));
      setBusy(false);
    }
  };

  return (
    <Page>
      {tenantName ? <Heading>{tenantName}</Heading> : null}
      <Body muted>Deliver with us. Choose when you work, get paid per delivery.</Body>
      <Card title={step === 'phone' ? 'Sign in or create an account' : 'Enter your code'}>
        {step === 'phone' ? (
          <>
            <TextField
              label="Phone number" value={phone} onChangeText={setPhone} keyboardType="phone-pad" autoComplete="tel"
              textContentType="telephoneNumber" placeholder="0803 123 4567" hint="We will text you a 6-digit code." error={fieldError}
              returnKeyType="send" onSubmitEditing={send}
            />
            {error ? <Alert tone="danger" message={error} /> : null}
            <Button title="Send code" onPress={send} loading={busy} />
          </>
        ) : (
          <>
            <Body muted>We sent a code to {sentTo}.</Body>
            <TextField
              ref={codeRef} label="6-digit code" value={code} onChangeText={(t) => setCode(t.replace(/\D/g, '').slice(0, 6))}
              keyboardType="number-pad" autoComplete="sms-otp" textContentType="oneTimeCode" maxLength={6}
              returnKeyType="done" onSubmitEditing={verify}
            />
            {error ? <Alert tone="danger" message={error} /> : null}
            <Button title="Continue" onPress={verify} loading={busy} disabled={code.length !== 6} />
            <Button title="Use a different number" variant="ghost" onPress={() => { setStep('phone'); setCode(''); setError(null); }} />
          </>
        )}
      </Card>
    </Page>
  );
}
