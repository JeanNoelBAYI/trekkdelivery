import { useFocusEffect, useNavigation } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import type { Schemas } from '@trekk/api-client';
import { Alert, Badge, Body, Button, Card, Heading } from '@trekk/ui-native';
import { useCallback, useEffect, useRef, useState } from 'react';
import { View } from 'react-native';
import { describe, km, money } from '../lib/util';
import type { RootStack } from '../nav';
import { client } from '../session';
import { useApp } from '../state';
import { Line, Page, Row } from '../ui';
import { hasPush, onJobPush } from '../lib/push';

type Offer = NonNullable<Schemas['CurrentOffer']['offer']>;
type Job = Schemas['CourierJob'];

export const JOB_STATUS_TEXT: Record<string, string> = {
  COURIER_ASSIGNED: 'Go to the store',
  COURIER_ARRIVED_AT_PICKUP: 'At the store: collect the order',
  ORDER_PICKED_UP: 'Picked up',
  IN_TRANSIT: 'Deliver to the customer',
  COURIER_ARRIVED_AT_DESTINATION: 'At the customer: hand over',
  DELIVERED: 'Delivered',
  DELIVERY_FAILED: 'Could not deliver',
};

export function WorkScreen() {
  const nav = useNavigation<NativeStackNavigationProp<RootStack>>();
  const { profile, setProfile, locate, locationError, position, setOnJob } = useApp();
  const [offer, setOffer] = useState<Offer | null>(null);
  const [secondsLeft, setSecondsLeft] = useState(0);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const online = !!profile?.online;
  const offerRef = useRef<Offer | null>(null);
  offerRef.current = offer;

  const loadJobs = useCallback(async () => {
    const r = await client.call(client.api.GET('/courier/jobs')).catch(() => null);
    if (r) { setJobs(r.data); setOnJob(r.data.length > 0); }
  }, [setOnJob]);

  useFocusEffect(useCallback(() => { void loadJobs(); }, [loadJobs]));

  // Offers: polled while online and free, every 3 s, or every 10 s when push notifications are on (a job push
  // triggers an immediate check).
  useEffect(() => {
    if (!online || jobs.length) { setOffer(null); return; }
    let stop = false;
    const poll = async () => {
      const r = await client.call(client.api.GET('/courier/offers/current')).catch(() => null);
      if (stop || !r) return;
      if (offerRef.current && !r.offer) setNotice('The offer has passed to another rider.');
      if (r.offer && r.offer.id !== offerRef.current?.id) setNotice(null);
      setOffer(r.offer);
      if (r.offer) setSecondsLeft(r.offer.secondsLeft);
    };
    void poll();
    const t = setInterval(poll, hasPush() ? 10_000 : 3000);
    const unsubscribe = onJobPush(() => void poll());
    return () => { stop = true; clearInterval(t); unsubscribe(); };
  }, [online, jobs.length]);

  // Countdown between polls.
  useEffect(() => {
    if (!offer) return;
    const t = setInterval(() => setSecondsLeft((s) => Math.max(0, s - 1)), 1000);
    return () => clearInterval(t);
  }, [offer?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const toggle = async () => {
    setBusy('online'); setError(null); setNotice(null);
    try {
      if (online) {
        setProfile(await client.call(client.api.PUT('/courier/availability', { body: { online: false } })));
      } else {
        const fix = await locate();
        if (!fix) return;
        setProfile(await client.call(client.api.PUT('/courier/availability', { body: { online: true, location: { lat: fix.lat, lng: fix.lng } } })));
      }
    } catch (e) {
      setError(describe(e));
    } finally {
      setBusy(null);
    }
  };

  const respond = async (accept: boolean) => {
    if (!offer) return;
    setBusy(accept ? 'accept' : 'decline'); setError(null);
    try {
      const r = await client.call(client.api.POST('/courier/offers/{id}/response', { params: { path: { id: offer.id } }, body: { accept } }));
      setOffer(null);
      if ('id' in r) {
        await loadJobs();
        nav.navigate('Job', { jobId: r.id });
      }
    } catch (e) {
      setOffer(null);
      setError(describe(e));
    } finally {
      setBusy(null);
    }
  };

  if (!profile) return null;
  return (
    <Page onRefresh={loadJobs}>
      <Card>
        <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
          <Heading level={2}>{online ? 'You are online' : 'You are offline'}</Heading>
          <Badge tone={online ? 'success' : 'neutral'} label={online ? 'Receiving jobs' : 'Not receiving jobs'} />
        </View>
        <Body muted>{online ? (position ? `Location shared · ${new Date(position.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}` : 'Getting your location…') : 'Go online to receive delivery offers near you.'}</Body>
        <Button size="courier" title={online ? 'Go offline' : 'Go online'} variant={online ? 'secondary' : 'primary'} onPress={toggle} loading={busy === 'online'} />
        {locationError ? <Alert tone="warning" message={locationError} /> : null}
      </Card>
      {error ? <Alert tone="danger" message={error} /> : null}
      {notice ? <Alert tone="info" message={notice} /> : null}

      {offer ? (
        <Card title={`New job · ${secondsLeft}s`}>
          <Body muted>Order #{offer.job.orderNumber}</Body>
          <View style={{ gap: 6 }}>
            <Line label="You earn" value={money(offer.job.earning)} strong />
            {offer.job.tip.amount ? <Line label="Tip" value={money(offer.job.tip)} /> : null}
            {offer.job.collectCash ? <Line label="Collect cash" value={money(offer.job.collectCash)} /> : null}
          </View>
          <Body>Pick up: {offer.job.pickup.name}</Body>
          <Body muted>{offer.job.pickup.address} · {km(offer.distanceToPickupM)} away (~{offer.etaToPickupMin} min)</Body>
          <Body>Deliver to: {offer.job.dropoff.area ?? 'nearby'} · {km(offer.job.distanceM)} trip</Body>
          <Button size="courier" title="Accept" onPress={() => respond(true)} loading={busy === 'accept'} disabled={!!busy || secondsLeft === 0} />
          <Button title="Decline" variant="ghost" onPress={() => respond(false)} loading={busy === 'decline'} disabled={!!busy} />
        </Card>
      ) : online && !jobs.length ? (
        <Body muted>Waiting for jobs. Offers appear here with a 30-second timer.</Body>
      ) : null}

      {jobs.map((j) => (
        <Row
          key={j.id} title={`Order #${j.orderNumber} · ${JOB_STATUS_TEXT[j.status] ?? j.status}`} label={`Order ${j.orderNumber}, ${JOB_STATUS_TEXT[j.status] ?? ''}. Open`}
          subtitle={`${j.pickup.name} → ${j.dropoff.address ?? j.dropoff.area ?? ''}`} onPress={() => nav.navigate('Job', { jobId: j.id })}
        />
      ))}
    </Page>
  );
}
