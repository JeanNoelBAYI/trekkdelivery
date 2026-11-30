import { isApiError, type Schemas } from '@trekk/api-client';
import { Alert, Badge, Body, Button, Card, Heading, Screen, TextField, ThemeProvider, useTheme } from '@trekk/ui-native';
import { StatusBar } from 'expo-status-bar';
import { useCallback, useEffect, useRef, useState, type ComponentRef } from 'react';
import { ActivityIndicator, KeyboardAvoidingView, Platform, ScrollView, TextInput, View } from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { client, deviceId, setSessionExpiredHandler } from './session';

type User = Schemas['PublicUser'];

const MESSAGES: Record<string, string> = {
  OTP_INVALID: 'That code is wrong or has expired. Check the SMS and try again.',
  OTP_LOCKED: 'Too many wrong codes. Request a new code.',
  RATE_LIMITED: 'Too many attempts. Please wait a few minutes and try again.',
  ACCOUNT_SUSPENDED: 'This account is suspended. Please contact support.',
};

const describe = (err: unknown, fallback: string) =>
  isApiError(err) ? (MESSAGES[err.code] ?? fallback) : 'No connection. Check your internet and try again.';

export default function App() {
  const [brand, setBrand] = useState<string | null>(null);
  const [tenantName, setTenantName] = useState('');
  useEffect(() => {
    client.call(client.api.GET('/tenant')).then((t) => { setBrand(t.branding.primaryColor); setTenantName(t.name); }).catch(() => undefined);
  }, []);
  return (
    <SafeAreaProvider>
      <ThemeProvider brand={{ primary: brand }}>
        <Root tenantName={tenantName} />
      </ThemeProvider>
    </SafeAreaProvider>
  );
}

function Root({ tenantName }: { tenantName: string }) {
  const { colors, scheme } = useTheme();
  const [user, setUser] = useState<User | null>(null);
  const [booting, setBooting] = useState(true);

  useEffect(() => {
    setSessionExpiredHandler(() => setUser(null));
    (async () => {
      if (await client.auth.isSignedIn()) setUser(await client.call(client.api.GET('/me')).catch(() => null));
      setBooting(false);
    })();
  }, []);

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: colors.bg }}>
      <StatusBar style={scheme === 'dark' ? 'light' : 'dark'} />
      <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
        <ScrollView contentContainerStyle={{ flexGrow: 1 }} keyboardShouldPersistTaps="handled">
          <Screen>
            {tenantName ? <Body muted>{tenantName}</Body> : null}
            {booting ? (
              <ActivityIndicator accessibilityLabel="Loading" color={colors.primary} />
            ) : user ? (
              <Account user={user} onChange={setUser} onSignedOut={() => setUser(null)} />
            ) : (
              <SignIn onSignedIn={setUser} />
            )}
          </Screen>
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

function SignIn({ onSignedIn }: { onSignedIn: (u: User) => void }) {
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
      onSignedIn(r.user);
    } catch (err) {
      setError(describe(err, 'Sign-in failed. Try again.'));
      setBusy(false);
    }
  };

  return (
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
  );
}

function Account({ user, onChange, onSignedOut }: { user: User; onChange: (u: User) => void; onSignedOut: () => void }) {
  const [name, setName] = useState(user.displayName ?? '');
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<{ tone: 'success' | 'danger'; text: string } | null>(null);

  const save = useCallback(async () => {
    setSaving(true); setNotice(null);
    try {
      onChange(await client.call(client.api.PATCH('/me', { body: { displayName: name.trim() || null } })));
      setNotice({ tone: 'success', text: 'Saved.' });
    } catch (err) {
      setNotice({ tone: 'danger', text: describe(err, 'Could not save. Try again.') });
    } finally {
      setSaving(false);
    }
  }, [name, onChange]);

  return (
    <View style={{ gap: 16 }}>
      <Heading>Hello{user.displayName ? `, ${user.displayName}` : ''}</Heading>
      <Card title="Profile">
        <Body muted>Phone</Body>
        <Body>{user.phone ?? '—'}</Body>
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
          {user.roles.map((r) => <Badge key={r} tone="brand" label={r.replace(/_/g, ' ')} />)}
        </View>
        <TextField label="Display name" value={name} onChangeText={setName} maxLength={120} autoComplete="name" />
        <Button title="Save" onPress={save} loading={saving} />
        {notice ? <Alert tone={notice.tone} message={notice.text} /> : null}
      </Card>
      <Button title="Sign out" variant="secondary" onPress={async () => { await client.auth.logout().catch(() => undefined); onSignedOut(); }} />
    </View>
  );
}
