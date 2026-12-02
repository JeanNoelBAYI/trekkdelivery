import { useFocusEffect } from '@react-navigation/native';
import { Alert, Body, Card, Heading } from '@trekk/ui-native';
import { useCallback } from 'react';
import { money, useLoad } from '../lib/util';
import { client } from '../session';
import { useApp } from '../state';
import { Chip, ChipRow, Line, Loading, Page, Row } from '../ui';

export function EarningsScreen() {
  const e = useLoad(() => client.call(client.api.GET('/courier/earnings')), []);
  useFocusEffect(useCallback(() => { void e.reload(); }, [])); // eslint-disable-line react-hooks/exhaustive-deps
  if (e.loading && !e.data) return <Loading label="Loading earnings" />;
  const d = e.data;
  if (!d) return <Page><Alert tone="danger" message={e.error ?? 'Could not load your earnings.'} /></Page>;
  return (
    <Page refreshing={e.loading} onRefresh={e.reload}>
      <Card title="Today">
        <Line label={`${d.today.jobs} deliver${d.today.jobs === 1 ? 'y' : 'ies'}`} value={money(d.today.earnings)} strong />
        <Line label="Tips" value={money(d.today.tips)} muted />
      </Card>
      <Card title="Last 7 days">
        <Line label={`${d.last7Days.jobs} deliver${d.last7Days.jobs === 1 ? 'y' : 'ies'}`} value={money(d.last7Days.earnings)} />
        <Line label="Tips" value={money(d.last7Days.tips)} muted />
      </Card>
      <Card title="Balance">
        <Line label="Owed to you (not paid out yet)" value={money(d.balance)} strong />
        <Line label="Cash you are holding" value={money(d.cashHeld)} />
        <Body muted>Cash you collect is subtracted from your payout, or hand it in at the office. Payouts to your bank come with the finance module.</Body>
      </Card>
      <Heading level={2}>Recent deliveries</Heading>
      {d.recent.length === 0 ? <Body muted>No deliveries yet.</Body> : null}
      {d.recent.map((r) => (
        <Row
          key={`${r.orderNumber}`} title={`Order #${r.orderNumber}`} right={<Body>{money(r.earning)}</Body>}
          subtitle={[new Date(r.deliveredAt).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }), r.tip.amount ? `tip ${money(r.tip)}` : null, r.cashCollected ? `cash ${money(r.cashCollected)}` : null].filter(Boolean).join(' · ')}
        />
      ))}
    </Page>
  );
}

export function AccountScreen() {
  const { profile, user, signOut, testLocation, setTestLocation } = useApp();
  const areas = useLoad(() => client.call(client.api.GET('/geo/areas')), []);
  if (!profile) return null;
  return (
    <Page>
      <Heading>{profile.fullName}</Heading>
      <Card title="Profile">
        <Line label="Phone" value={user?.phone ?? '—'} />
        <Line label="Vehicle" value={`${profile.vehicleType}${profile.plateNumber ? ` · ${profile.plateNumber}` : ''}`} />
        <Line label="City" value={profile.city.name} />
        <Line label="NIN" value={`•••••••${profile.ninLast4}`} />
        <Line label="Bank account" value={`•••• ${profile.bank.accountLast4}`} />
      </Card>
      <Card title="Cash">
        <Line label="Holding" value={money(profile.cashHeld)} />
        <Line label="Limit" value={money(profile.cashFloatCap)} />
        <Body muted>Above the limit you get no cash orders until you hand some in.</Body>
      </Card>
      {__DEV__ ? (
        <Card title="Test location (development only)">
          <Body muted>Pretend to be in a delivery area instead of using GPS. Go offline and online again to apply.</Body>
          <ChipRow label="Test location">
            <Chip label="Real GPS" selected={!testLocation} onPress={() => setTestLocation(null)} />
            {(areas.data?.data ?? []).map((a) => (
              <Chip key={a.id} label={a.name} selected={testLocation?.label === a.name} onPress={() => setTestLocation({ ...a.center, label: a.name })} />
            ))}
          </ChipRow>
        </Card>
      ) : null}
      <Row title="Sign out" onPress={signOut} />
    </Page>
  );
}
