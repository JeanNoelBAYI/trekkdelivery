import type { Schemas } from '@trekk/api-client';
import { isApiError } from '@trekk/api-client';
import { Alert, Badge, Body, Button, Card, Heading, TextField } from '@trekk/ui-native';
import { useMemo, useState } from 'react';
import { describe, useLoad } from '../lib/util';
import { client } from '../session';
import { useApp } from '../state';
import { Chip, ChipRow, Page } from '../ui';

type Vehicle = Schemas['CourierApplicationInput']['vehicleType'];
const VEHICLES: Array<[Vehicle, string]> = [['motorbike', 'Motorbike'], ['bicycle', 'Bicycle'], ['car', 'Car'], ['van', 'Van']];
/** Common Nigerian banks (CBN codes). A full list with name verification comes with payouts. */
const BANKS: Array<[string, string]> = [
  ['058', 'GTBank'], ['044', 'Access'], ['057', 'Zenith'], ['011', 'First Bank'], ['033', 'UBA'], ['232', 'Sterling'], ['035', 'Wema'],
  ['50515', 'Moniepoint'], ['999992', 'OPay'], ['999991', 'PalmPay'], ['50211', 'Kuda'],
];

export function ApplyScreen() {
  const { setProfile, signOut } = useApp();
  const areas = useLoad(() => client.call(client.api.GET('/geo/areas')), []);
  const cities = useMemo(() => [...new Map((areas.data?.data ?? []).map((a) => [a.city.id, a.city])).values()], [areas.data]);
  const [cityId, setCityId] = useState<string | null>(null);
  const [fullName, setFullName] = useState('');
  const [vehicle, setVehicle] = useState<Vehicle>('motorbike');
  const [plate, setPlate] = useState('');
  const [nin, setNin] = useState('');
  const [bankCode, setBankCode] = useState('058');
  const [account, setAccount] = useState('');
  const [accountName, setAccountName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fields, setFields] = useState<Record<string, string>>({});
  const city = cityId ?? cities[0]?.id ?? null;

  const submit = async () => {
    if (!city) return;
    setBusy(true); setError(null); setFields({});
    try {
      setProfile(await client.call(client.api.POST('/courier/application', {
        body: {
          fullName: fullName.trim(), cityId: city, vehicleType: vehicle, ...(plate.trim() ? { plateNumber: plate.trim() } : {}),
          nin: nin.trim(), bankCode, accountNumber: account.trim(), accountName: accountName.trim(),
        },
      })));
    } catch (e) {
      if (isApiError(e, 'VALIDATION_FAILED')) {
        const errs = (e.problem as { errors?: Array<{ path: string; message: string }> }).errors ?? [];
        setFields(Object.fromEntries(errs.map((x) => [x.path, x.message])));
        setError('Check the highlighted fields.');
      } else setError(describe(e, 'Could not send your application.'));
      setBusy(false);
    }
  };

  const ready = fullName.trim().length > 1 && /^\d{11}$/.test(nin) && /^\d{10}$/.test(account) && accountName.trim().length > 1 && (vehicle === 'bicycle' || plate.trim().length >= 4);

  return (
    <Page footer={
      <>
        {error ? <Alert tone="danger" message={error} /> : null}
        <Button title="Send application" onPress={submit} loading={busy} disabled={!ready || !city} />
      </>
    }>
      <Heading>Become a rider</Heading>
      <Body muted>We check your identity with your NIN. Only the last 4 digits are kept.</Body>
      <Card title="About you">
        <TextField label="Full name (as on your ID)" value={fullName} onChangeText={setFullName} autoComplete="name" error={fields.fullName} />
        <TextField label="NIN (11 digits)" value={nin} onChangeText={(t) => setNin(t.replace(/\D/g, '').slice(0, 11))} keyboardType="number-pad" error={fields.nin} />
        {cities.length > 1 ? (
          <ChipRow label="City">{cities.map((c) => <Chip key={c.id} label={c.name} selected={city === c.id} onPress={() => setCityId(c.id)} />)}</ChipRow>
        ) : city ? <Badge label={`City: ${cities[0]!.name}`} /> : null}
      </Card>
      <Card title="Your vehicle">
        <ChipRow label="Vehicle">{VEHICLES.map(([v, label]) => <Chip key={v} label={label} selected={vehicle === v} onPress={() => setVehicle(v)} />)}</ChipRow>
        {vehicle !== 'bicycle' ? (
          <TextField label="Plate number" value={plate} onChangeText={(t) => setPlate(t.toUpperCase())} autoCapitalize="characters" autoCorrect={false} error={fields.plateNumber} />
        ) : null}
      </Card>
      <Card title="Where we pay you">
        <ChipRow label="Bank">{BANKS.map(([code, name]) => <Chip key={code} label={name} selected={bankCode === code} onPress={() => setBankCode(code)} />)}</ChipRow>
        <TextField label="Account number (10 digits)" value={account} onChangeText={(t) => setAccount(t.replace(/\D/g, '').slice(0, 10))} keyboardType="number-pad" error={fields.accountNumber} />
        <TextField label="Account name" value={accountName} onChangeText={setAccountName} error={fields.accountName} />
      </Card>
      <Button title="Sign out" variant="ghost" onPress={signOut} />
    </Page>
  );
}

const STATUS_TEXT: Record<string, { title: string; body: string; tone: 'info' | 'danger' | 'warning' }> = {
  applied: { title: 'Application received', body: 'We are reviewing it. You can start taking jobs as soon as it is approved.', tone: 'info' },
  rejected: { title: 'Application not approved', body: 'Contact support if you think this is a mistake.', tone: 'danger' },
  suspended: { title: 'Account suspended', body: 'You cannot take jobs for now. Contact support.', tone: 'warning' },
};

export function PendingScreen() {
  const { profile, reloadProfile, signOut } = useApp();
  const [busy, setBusy] = useState(false);
  if (!profile) return null;
  const t = STATUS_TEXT[profile.status] ?? STATUS_TEXT.applied!;
  return (
    <Page>
      <Heading>{t.title}</Heading>
      <Alert tone={t.tone} message={t.body} />
      {profile.decisionReason ? <Body>Reason: {profile.decisionReason}</Body> : null}
      <Card title={profile.fullName}>
        <Body muted>Identity check: {profile.kycStatus === 'verified' ? 'passed' : profile.kycStatus === 'failed' ? 'did not pass' : 'in progress'}</Body>
        <Body muted>{profile.vehicleType}{profile.plateNumber ? ` · ${profile.plateNumber}` : ''} · {profile.city.name}</Body>
      </Card>
      <Button title="Check again" variant="secondary" loading={busy} onPress={async () => { setBusy(true); await reloadProfile().catch(() => undefined); setBusy(false); }} />
      <Button title="Sign out" variant="ghost" onPress={signOut} />
    </Page>
  );
}
