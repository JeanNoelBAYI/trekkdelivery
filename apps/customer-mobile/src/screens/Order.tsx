import { useFocusEffect, useNavigation } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import type { Schemas } from '@trekk/api-client';
import { haversineMeters, trackingStage, type DeliveryStatus, type OrderStatus } from '@trekk/domain';
import { TRACKING_STAGE_STYLE } from '@trekk/tokens';
import { Alert, Body, Button, Card, Heading, StatusBadge, TextField } from '@trekk/ui-native';
import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, View } from 'react-native';
import { describe, money, useLoad } from '../lib/util';
import type { RootStack, ScreenProps } from '../nav';
import { client } from '../session';
import { Chip, ChipRow, Line, Loading, Page, Row } from '../ui';
import { openPayment } from './Checkout';

type Order = Schemas['Order'];

const FINISHED: OrderStatus[] = ['DELIVERED', 'DELIVERY_FAILED', 'MERCHANT_REJECTED', 'CUSTOMER_CANCELLED', 'MERCHANT_CANCELLED', 'REFUNDED'];

/** One sentence under the status: what is happening and what the customer should do. */
function explain(o: Order): string {
  switch (o.status) {
    case 'PAYMENT_PENDING': return o.payment?.method === 'card' ? 'Finish paying on Paystack. The store gets your order as soon as the payment is confirmed.' : 'Placing your order…';
    case 'PAYMENT_FAILED': return `The payment did not go through${o.payment?.failureReason ? ` (${o.payment.failureReason})` : ''}. No money was taken. You can try again.`;
    case 'PAYMENT_CONFIRMED':
    case 'ORDER_PLACED': return 'Sent to the store. Waiting for them to accept.';
    case 'MERCHANT_ACCEPTED':
    case 'PREPARING': return 'The store is preparing your order.';
    case 'READY_FOR_PICKUP': return 'Ready. Waiting for the rider to pick it up.';
    case 'ORDER_PICKED_UP': return 'Your order is on the way.';
    case 'DELIVERED': return 'Delivered. Enjoy!';
    case 'MERCHANT_REJECTED': return `The store could not take this order${o.cancelReason ? `: ${o.cancelReason}` : ''}.${o.payment?.method === 'card' ? ' Your money is being refunded.' : ''}`;
    case 'MERCHANT_CANCELLED': return `The store cancelled this order${o.cancelReason ? `: ${o.cancelReason}` : ''}.${o.payment?.method === 'card' ? ' Your money is being refunded.' : ''}`;
    case 'CUSTOMER_CANCELLED': return 'You cancelled this order.';
    case 'REFUND_PENDING': return 'Your refund is on its way. Card refunds can take a few working days to show.';
    case 'REFUNDED': return 'Refunded in full.';
    case 'DELIVERY_FAILED': return 'The rider could not deliver this order. Support will contact you.';
    case 'DISPUTED': return 'Support is reviewing this order.';
  }
}

const REFUND_TEXT = { pending: 'Refund in progress', processed: 'Refunded', failed: 'Refund delayed: support is on it' } as const;

export function OrderScreen({ route, navigation }: ScreenProps<'Order'>) {
  const { orderId, justPlaced } = route.params;
  const order = useLoad(() => client.call(client.api.GET('/orders/{id}', { params: { path: { id: orderId } } })), [orderId]);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const o = order.data;
  const live = !!o && !FINISHED.includes(o.status);
  const verifying = useRef(false);

  useEffect(() => { if (o) navigation.setOptions({ title: `Order #${o.number}` }); }, [navigation, o?.number]); // eslint-disable-line react-hooks/exhaustive-deps

  /** Asks the API to check with Paystack (same path as the webhook). Quiet unless the customer pressed the button. */
  const verify = useCallback(async (loud: boolean) => {
    if (verifying.current) return;
    verifying.current = true;
    if (loud) { setBusy('verify'); setError(null); }
    try {
      order.setData(await client.call(client.api.POST('/orders/{id}/payment/verify', { params: { path: { id: orderId } } })));
    } catch (e) {
      if (loud) setError(describe(e, 'Could not check the payment.'));
    } finally {
      verifying.current = false;
      if (loud) setBusy(null);
    }
  }, [orderId]); // eslint-disable-line react-hooks/exhaustive-deps

  const awaitingCard = o?.status === 'PAYMENT_PENDING' && o.actions.includes('verify_payment');

  // Coming back from the Paystack page: check the payment straight away.
  useEffect(() => {
    if (!awaitingCard) return;
    const sub = AppState.addEventListener('change', (s) => { if (s === 'active') void verify(false); });
    return () => sub.remove();
  }, [awaitingCard, verify]);

  // Keep the status fresh while the order is moving (push notifications come with Phase 5).
  useFocusEffect(useCallback(() => {
    if (!live) return;
    const t = setInterval(() => { if (awaitingCard) void verify(false); else void order.reload(); }, awaitingCard ? 5000 : 15000);
    return () => clearInterval(t);
  }, [live, awaitingCard, verify])); // eslint-disable-line react-hooks/exhaustive-deps

  const act = async (key: string, fn: () => Promise<Order>) => {
    setBusy(key); setError(null);
    try {
      const r = await fn();
      order.setData(r);
      return r;
    } catch (e) {
      setError(describe(e));
      return null;
    } finally {
      setBusy(null);
    }
  };

  if (order.loading && !o) return <Loading label="Loading order" />;
  if (!o) return <Page><Alert tone="danger" message={order.error ?? 'Could not load this order.'} /></Page>;
  const stage = trackingStage(o.status, (o.courierJob?.status ?? null) as DeliveryStatus | null);

  return (
    <Page refreshing={order.loading} onRefresh={order.reload}>
      {justPlaced && o.status !== 'PAYMENT_PENDING' && o.status !== 'PAYMENT_FAILED' ? <Alert tone="success" message="Order placed. Thank you!" /> : null}
      <View style={{ gap: 8 }}>
        <Heading>{TRACKING_STAGE_STYLE[stage].label}</Heading>
        <StatusBadge kind="tracking" status={stage} />
        <Body>{explain(o)}</Body>
        {live && o.status !== 'PAYMENT_PENDING' && o.status !== 'PAYMENT_FAILED' ? <Body muted>Estimated delivery about {o.delivery.etaMinutes} min after the store accepts.</Body> : null}
      </View>
      {error ? <Alert tone="danger" message={error} /> : null}
      {o.courierJob ? <RiderCard order={o} /> : null}

      {awaitingCard && o.payment?.authorizationUrl ? (
        <Card>
          <Button title={`Pay ${money(o.total)} on Paystack`} onPress={() => openPayment(o.payment!.authorizationUrl!)} />
          <Button title="I have paid: check now" variant="secondary" loading={busy === 'verify'} onPress={() => verify(true)} />
        </Card>
      ) : null}
      {o.actions.includes('retry_payment') ? (
        <Button
          title="Try paying again" loading={busy === 'retry'}
          onPress={async () => {
            const r = await act('retry', () => client.call(client.api.POST('/orders/{id}/payment/retry', { params: { path: { id: orderId } } })));
            if (r?.payment?.authorizationUrl) await openPayment(r.payment.authorizationUrl);
          }}
        />
      ) : null}
      {o.refund ? <Alert tone={o.refund.status === 'failed' ? 'warning' : 'info'} message={`${REFUND_TEXT[o.refund.status]}: ${money(o.refund.amount)}`} /> : null}

      <Card title={o.merchant.brandName}>
        <Body muted>{o.branch.name}</Body>
        {o.items.map((i, n) => (
          <View key={n} style={{ gap: 2 }}>
            <Line label={`${i.quantity} × ${i.name}${i.options.length ? ` (${i.options.join(', ')})` : ''}`} value={money(i.lineTotal)} muted={i.status !== 'ok'} />
            {i.status === 'removed' ? <Body muted>Not available: refunded {money(i.refund)}</Body> : null}
            {i.status === 'substituted' ? <Body muted>Replaced with {i.substituteName}{i.refund.amount ? `: ${money(i.refund)} refunded` : ''}</Body> : null}
          </View>
        ))}
        <Line label="Items" value={money(o.subtotal)} muted />
        <Line label="Delivery" value={money(o.deliveryFee)} muted />
        <Line label="Service fee" value={money(o.serviceFee)} muted />
        {o.smallOrderFee.amount ? <Line label="Small order fee" value={money(o.smallOrderFee)} muted /> : null}
        <Line label="VAT on fees" value={money(o.feeVat)} muted />
        {o.tip.amount ? <Line label="Rider tip" value={money(o.tip)} muted /> : null}
        {o.discount.amount ? <Line label="Discount" value={`−${money(o.discount)}`} /> : null}
        <Line label="Total" value={money(o.total)} strong={!o.itemRefund.amount} muted={!!o.itemRefund.amount} />
        {o.itemRefund.amount ? <Line label="Refunded items" value={`−${money(o.itemRefund)}`} /> : null}
        {o.itemRefund.amount ? <Line label={o.payment?.method === 'cod' ? 'Pay the rider' : 'Final total'} value={money(o.amountDue)} strong /> : null}
        <Body muted>{o.payment?.method === 'cod' ? 'Cash on delivery' : `Card · ${o.payment?.status === 'succeeded' ? 'paid' : (o.payment?.status ?? 'not paid')}`}</Body>
      </Card>

      <Card title="Delivery">
        <Body>{o.delivery.address.label}: {o.delivery.address.formatted}</Body>
        {o.delivery.address.landmark ? <Body muted>Landmark: {o.delivery.address.landmark}</Body> : null}
        {o.instructions ? <Body muted>Note: {o.instructions}</Body> : null}
      </Card>

      <Card title="Progress">
        {o.history.map((h, n) => (
          <Line key={n} label={TRACKING_STAGE_STYLE[trackingStage(h.status)].label} value={new Date(h.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} muted />
        ))}
      </Card>

      {o.actions.includes('review') ? <ReviewCard orderId={orderId} storeName={o.merchant.brandName} onDone={(r) => order.setData({ ...o, review: r, actions: o.actions.filter((a) => a !== 'review') })} /> : null}
      {o.review ? (
        <Card title="Your rating">
          <Body>{'★'.repeat(o.review.rating)}{'☆'.repeat(5 - o.review.rating)} ({o.review.rating}/5)</Body>
          {o.review.comment ? <Body muted>“{o.review.comment}”</Body> : null}
        </Card>
      ) : null}

      <Button title="Get help with this order" variant="secondary" onPress={() => navigation.navigate('SupportNew', { orderId: o.id, orderNumber: o.number })} />
      {o.actions.includes('cancel') ? (
        <Button
          title="Cancel order" variant="danger" loading={busy === 'cancel'}
          onPress={() => act('cancel', () => client.call(client.api.POST('/orders/{id}/cancel', { params: { path: { id: orderId } }, body: { reason: 'Cancelled by customer in the app' } })))}
        />
      ) : null}
    </Page>
  );
}

const ago = (iso: string) => {
  const s = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
  return s < 60 ? `${s} s ago` : `${Math.round(s / 60)} min ago`;
};

/** Who is bringing the order, how far they are, and the code to give them. A live map comes with the Maps mobile key. */
function RiderCard({ order }: { order: Order }) {
  const j = order.courierJob!;
  const [, tick] = useState(0);
  useEffect(() => { const t = setInterval(() => tick((n) => n + 1), 5000); return () => clearInterval(t); }, []);
  if (j.status === 'CANCELLED') return null;
  const away = j.location ? haversineMeters(j.location, order.delivery.address) : null;
  const handedOver = j.status === 'DELIVERED';
  return (
    <Card title={j.courier ? `Your rider: ${j.courier.firstName}` : 'Finding a rider'}>
      {j.courier ? <Body muted>{j.courier.vehicleType}{j.courier.plateNumber ? ` · ${j.courier.plateNumber}` : ''}</Body> : <Body muted>We are offering your order to riders near the store.</Body>}
      {j.location && away !== null ? (
        <Body>{away < 150 ? 'Your rider is here' : `About ${(away / 1000).toFixed(1)} km away`} · updated {ago(j.location.at)}</Body>
      ) : null}
      {j.dropoffCode && !handedOver ? (
        <View style={{ gap: 4 }}>
          <Body>Give this code to your rider when you get your order:</Body>
          <Heading>{j.dropoffCode.split('').join(' ')}</Heading>
        </View>
      ) : null}
    </Card>
  );
}

const RATING_WORDS = ['', 'Very bad', 'Bad', 'Okay', 'Good', 'Excellent'];

function ReviewCard({ orderId, storeName, onDone }: { orderId: string; storeName: string; onDone: (r: NonNullable<Order['review']>) => void }) {
  const [rating, setRating] = useState(0);
  const [comment, setComment] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const send = async () => {
    setBusy(true); setError(null);
    try {
      onDone(await client.call(client.api.POST('/orders/{id}/review', { params: { path: { id: orderId } }, body: { rating, ...(comment.trim() ? { comment: comment.trim() } : {}) } })));
    } catch (e) {
      setError(describe(e, 'Could not send your rating.'));
      setBusy(false);
    }
  };
  return (
    <Card title={`How was ${storeName}?`}>
      <ChipRow label="Rating">
        {[1, 2, 3, 4, 5].map((n) => <Chip key={n} label={`${n} ★ ${RATING_WORDS[n]}`} selected={rating === n} onPress={() => setRating(n)} />)}
      </ChipRow>
      <TextField label="Comment (optional)" value={comment} onChangeText={setComment} maxLength={1000} placeholder="What went well, what could be better" />
      {error ? <Alert tone="danger" message={error} /> : null}
      <Button title="Send rating" onPress={send} loading={busy} disabled={!rating} />
    </Card>
  );
}

export function OrdersScreen() {
  const nav = useNavigation<NativeStackNavigationProp<RootStack>>();
  const orders = useLoad(() => client.call(client.api.GET('/orders')), []);
  useFocusEffect(useCallback(() => { void orders.reload(); }, [])); // eslint-disable-line react-hooks/exhaustive-deps

  if (orders.loading && !orders.data) return <Loading label="Loading orders" />;
  const list = orders.data?.data ?? [];
  return (
    <Page refreshing={orders.loading} onRefresh={orders.reload}>
      {orders.error ? <Alert tone="danger" message={orders.error} /> : null}
      {list.length === 0 && !orders.error ? <Body muted>No orders yet. Your orders will show here.</Body> : null}
      {list.map((o) => {
        const stage = trackingStage(o.status, (o.courierJob?.status ?? null) as DeliveryStatus | null);
        return (
          <Row
            key={o.id} title={`${o.merchant.brandName} · #${o.number}`}
            subtitle={`${new Date(o.createdAt).toLocaleDateString([], { day: 'numeric', month: 'short' })} · ${money(o.total)}`}
            label={`Order ${o.number} from ${o.merchant.brandName}, ${TRACKING_STAGE_STYLE[stage].label}`}
            onPress={() => nav.navigate('Order', { orderId: o.id })}
          >
            <View style={{ marginTop: 4 }}><StatusBadge kind="tracking" status={stage} /></View>
          </Row>
        );
      })}
    </Page>
  );
}
