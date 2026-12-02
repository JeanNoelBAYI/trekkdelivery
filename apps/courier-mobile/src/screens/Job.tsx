import type { Schemas } from '@trekk/api-client';
import { Alert, Body, Button, Card, Heading, TextField } from '@trekk/ui-native';
import { useEffect, useState } from 'react';
import { Linking, View } from 'react-native';
import { describe, money, useLoad } from '../lib/util';
import type { ScreenProps } from '../nav';
import { client } from '../session';
import { useApp } from '../state';
import { Line, Loading, Page } from '../ui';
import { JOB_STATUS_TEXT } from './Work';

type Step = Schemas['JobStepInput']['step'];
const directions = (lat: number, lng: number) => Linking.openURL(`https://www.google.com/maps/dir/?api=1&destination=${lat},${lng}&travelmode=driving`);

export function JobScreen({ route, navigation }: ScreenProps<'Job'>) {
  const { jobId } = route.params;
  const { setOnJob, reloadProfile } = useApp();
  const job = useLoad(() => client.call(client.api.GET('/courier/jobs/{id}', { params: { path: { id: jobId } } })), [jobId]);
  const [code, setCode] = useState('');
  const [reason, setReason] = useState('');
  const [showProblem, setShowProblem] = useState(false);
  const [busy, setBusy] = useState<Step | null>(null);
  const [error, setError] = useState<string | null>(null);
  const j = job.data;

  useEffect(() => { if (j) navigation.setOptions({ title: `Order #${j.orderNumber}` }); }, [navigation, j?.orderNumber]); // eslint-disable-line react-hooks/exhaustive-deps

  const step = async (s: Step, extra: { code?: string; reason?: string } = {}) => {
    setBusy(s); setError(null);
    try {
      const r = await client.call(client.api.POST('/courier/jobs/{id}/steps', { params: { path: { id: jobId } }, body: { step: s, ...extra } }));
      setCode('');
      if ('released' in r || r.status === 'DELIVERED' || r.status === 'DELIVERY_FAILED') {
        setOnJob(false);
        void reloadProfile().catch(() => undefined); // cash held changes after a cash delivery
        if ('released' in r) { navigation.goBack(); return; }
      }
      if (!('released' in r)) job.setData(r);
    } catch (e) {
      setError(describe(e));
    } finally {
      setBusy(null);
    }
  };

  if (job.loading && !j) return <Loading label="Loading job" />;
  if (!j) return <Page><Alert tone="danger" message={job.error ?? 'Could not load this job.'} /></Page>;
  const atStore = j.status === 'COURIER_ASSIGNED' || j.status === 'COURIER_ARRIVED_AT_PICKUP';
  const toCustomer = j.status === 'IN_TRANSIT' || j.status === 'COURIER_ARRIVED_AT_DESTINATION';
  const finished = j.status === 'DELIVERED' || j.status === 'DELIVERY_FAILED';

  return (
    <Page refreshing={job.loading} onRefresh={job.reload}>
      <Heading>{JOB_STATUS_TEXT[j.status] ?? j.status}</Heading>
      {error ? <Alert tone="danger" message={error} /> : null}
      {j.collectCash && !finished ? <Alert tone="warning" message={`Cash on delivery: collect ${money(j.collectCash)} from the customer.`} /> : null}

      {atStore ? (
        <Card title={`Pick up at ${j.pickup.name}`}>
          <Body>{j.pickup.address}</Body>
          <View style={{ gap: 4 }}>{j.items.map((i) => <Body key={i} muted>{i}</Body>)}</View>
          <Button title="Directions to the store" variant="secondary" onPress={() => directions(j.pickup.lat, j.pickup.lng)} />
          {j.pickup.phone ? <Button title="Call the store" variant="ghost" onPress={() => Linking.openURL(`tel:${j.pickup.phone}`)} /> : null}
          {j.status === 'COURIER_ASSIGNED' ? (
            <Button size="courier" title="I have arrived at the store" onPress={() => step('arrived_pickup')} loading={busy === 'arrived_pickup'} />
          ) : null}
          <TextField label="Order code from the store" value={code} onChangeText={(t) => setCode(t.replace(/\D/g, '').slice(0, 4))} keyboardType="number-pad" maxLength={4} hint="The store sees a 4-digit code on the order." />
          <Button size="courier" title="Picked up" onPress={() => step('picked_up', { code })} loading={busy === 'picked_up'} disabled={code.length !== 4} />
        </Card>
      ) : null}

      {toCustomer ? (
        <Card title="Customer address">
          <Body>{j.dropoff.address}</Body>
          {j.dropoff.landmark ? <Body>Landmark: {j.dropoff.landmark}</Body> : null}
          {j.dropoff.instructions ? <Body muted>Note: {j.dropoff.instructions}</Body> : null}
          <Button title="Directions to the customer" variant="secondary" onPress={() => directions(j.dropoff.lat, j.dropoff.lng)} />
          {j.status === 'IN_TRANSIT' ? (
            <Button size="courier" title="I have arrived" onPress={() => step('arrived_dropoff')} loading={busy === 'arrived_dropoff'} />
          ) : (
            <>
              <TextField label="Customer's code" value={code} onChangeText={(t) => setCode(t.replace(/\D/g, '').slice(0, 4))} keyboardType="number-pad" maxLength={4} hint="The customer sees a 4-digit code in their app." />
              <Button size="courier" title={j.collectCash ? `Cash collected · delivered` : 'Delivered'} onPress={() => step('delivered', { code })} loading={busy === 'delivered'} disabled={code.length !== 4} />
            </>
          )}
        </Card>
      ) : null}

      {finished ? (
        <Card title={j.status === 'DELIVERED' ? 'Well done!' : 'Job closed'}>
          <Line label="You earned" value={money(j.earning)} strong />
          {j.tip.amount ? <Line label="Tip" value={money(j.tip)} /> : null}
          <Button title="Back to work" onPress={() => navigation.goBack()} />
        </Card>
      ) : null}

      {!finished ? (
        <Card>
          <Line label="You earn" value={money(j.earning)} />
          {j.tip.amount ? <Line label="Tip" value={money(j.tip)} /> : null}
          {!showProblem ? <Button title="Report a problem" variant="ghost" onPress={() => setShowProblem(true)} /> : (
            <>
              <TextField label="What happened?" value={reason} onChangeText={setReason} maxLength={300} placeholder={atStore ? 'Store closed, order not ready after 30 min…' : 'Customer not reachable, wrong address…'} />
              {atStore ? (
                <Button title="I cannot do this job" variant="danger" onPress={() => step('release', { reason: reason.trim() })} loading={busy === 'release'} disabled={reason.trim().length < 3} />
              ) : (
                <Button title="Could not deliver" variant="danger" onPress={() => step('failed', { reason: reason.trim() })} loading={busy === 'failed'} disabled={reason.trim().length < 3} />
              )}
            </>
          )}
        </Card>
      ) : null}
    </Page>
  );
}
