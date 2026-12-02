import { Alert, Body, Button, Card, TextField, useTheme } from '@trekk/ui-native';
import { useState } from 'react';
import { Share, Switch, View } from 'react-native';
import { describe, useLoad } from '../lib/util';
import { client } from '../session';
import { useApp } from '../state';
import { Line, Loading, Page } from '../ui';

/** NDPA rights in one place: consent, a copy of the data, deletion. */
export function PrivacyScreen() {
  const { colors } = useTheme();
  const { signOut, setUser } = useApp();
  const privacy = useLoad(() => client.call(client.api.GET('/me/privacy')), []);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirm, setConfirm] = useState('');

  if (privacy.loading && !privacy.data) return <Loading />;
  const p = privacy.data;

  const setMarketing = async (on: boolean) => {
    setBusy('consent'); setError(null);
    try { privacy.setData(await client.call(client.api.PUT('/me/privacy', { body: { marketingOptIn: on } }))); } catch (e) { setError(describe(e)); } finally { setBusy(null); }
  };

  const exportData = async () => {
    setBusy('export'); setError(null); setNotice(null);
    try {
      const data = await client.call(client.api.GET('/me/export'));
      await Share.share({ title: 'My data', message: JSON.stringify(data, null, 2) });
      setNotice('Your data is ready. Save it somewhere safe: it contains your addresses and orders.');
    } catch (e) {
      setError(describe(e, 'Could not prepare your data.'));
    } finally {
      setBusy(null);
    }
  };

  const remove = async () => {
    setBusy('delete'); setError(null);
    try {
      await client.call(client.api.POST('/me/delete', { body: { confirm: 'DELETE' } }));
      setUser(null);
      await signOut();
    } catch (e) {
      setError(describe(e, 'Could not delete your account.'));
      setBusy(null);
    }
  };

  return (
    <Page>
      {error ? <Alert tone="danger" message={error} /> : null}
      {notice ? <Alert tone="success" message={notice} /> : null}
      <Card title="Offers and news">
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
          <Body style={{ flex: 1 }}>Send me offers and news by SMS, email and notifications</Body>
          <Switch
            accessibilityLabel="Offers and news" value={!!p?.marketingOptIn} disabled={busy === 'consent' || !p}
            onValueChange={setMarketing} trackColor={{ true: colors.primary, false: colors.borderStrong }}
          />
        </View>
        <Body muted>Order updates are always sent. You can change this at any time.</Body>
      </Card>
      <Card title="What we keep">
        {(p?.retention ?? []).map((r) => (
          <View key={r.data} style={{ gap: 2 }}>
            <Line label={r.data} value="" />
            <Body muted>{r.kept}</Body>
          </View>
        ))}
      </Card>
      <Card title="Get a copy of your data">
        <Body muted>Your profile, addresses, orders, reviews and support messages, as a file you can save or send.</Body>
        <Button title="Download my data" variant="secondary" onPress={exportData} loading={busy === 'export'} />
      </Card>
      <Card title="Delete my account">
        <Body muted>
          You will be signed out on every device. Your name, phone number, email and addresses are removed, including from past orders.
          Order and payment records stay for 7 years without your details, as tax law requires. This cannot be undone.
        </Body>
        <TextField label="Type DELETE to confirm" value={confirm} onChangeText={setConfirm} autoCapitalize="characters" autoCorrect={false} />
        <Button title="Delete my account" variant="danger" onPress={remove} loading={busy === 'delete'} disabled={confirm.trim() !== 'DELETE'} />
      </Card>
    </Page>
  );
}
