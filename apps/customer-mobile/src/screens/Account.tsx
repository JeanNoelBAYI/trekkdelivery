import { useNavigation } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { Alert, Body, Button, Card, Heading, TextField } from '@trekk/ui-native';
import { useState } from 'react';
import { describe } from '../lib/util';
import type { RootStack } from '../nav';
import { client } from '../session';
import { useApp } from '../state';
import { Page, Row } from '../ui';

export function AccountScreen() {
  const nav = useNavigation<NativeStackNavigationProp<RootStack>>();
  const { user, setUser, addresses, signOut } = useApp();
  const [name, setName] = useState(user?.displayName ?? '');
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<{ tone: 'success' | 'danger'; text: string } | null>(null);
  if (!user) return null;

  const save = async () => {
    setSaving(true); setNotice(null);
    try {
      setUser(await client.call(client.api.PATCH('/me', { body: { displayName: name.trim() || null } })));
      setNotice({ tone: 'success', text: 'Saved.' });
    } catch (err) {
      setNotice({ tone: 'danger', text: describe(err, 'Could not save. Try again.') });
    } finally {
      setSaving(false);
    }
  };

  return (
    <Page>
      <Heading>Hello{user.displayName ? `, ${user.displayName}` : ''}</Heading>
      <Card title="Profile">
        <Body muted>Phone</Body>
        <Body>{user.phone ?? '—'}</Body>
        <TextField label="Display name" value={name} onChangeText={setName} maxLength={120} autoComplete="name" />
        <Button title="Save" onPress={save} loading={saving} />
        {notice ? <Alert tone={notice.tone} message={notice.text} /> : null}
      </Card>
      <Row title="Delivery addresses" subtitle={`${addresses.length} saved`} onPress={() => nav.navigate('Addresses')} />
      <Row title="Help and support" subtitle="Your requests and how to reach us" onPress={() => nav.navigate('Support')} />
      <Row title="Privacy and data" subtitle="Offers, a copy of your data, delete your account" onPress={() => nav.navigate('Privacy')} />
      <Button title="Sign out" variant="secondary" onPress={signOut} />
    </Page>
  );
}
