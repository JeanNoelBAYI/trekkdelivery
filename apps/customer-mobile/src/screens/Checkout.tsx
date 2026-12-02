import type { Schemas } from '@trekk/api-client';
import { isApiError } from '@trekk/api-client';
import { Alert, Body, Button, Card, TextField } from '@trekk/ui-native';
import * as WebBrowser from 'expo-web-browser';
import { useCallback, useEffect, useState } from 'react';
import { View } from 'react-native';
import { describe, money, useLoad } from '../lib/util';
import type { ScreenProps } from '../nav';
import { client } from '../session';
import { useApp } from '../state';
import { Chip, ChipRow, Line, Loading, Page, Row } from '../ui';

type Quote = Schemas['Quote'];
const TIPS = [0, 20000, 50000, 100000]; // kobo: ₦0, ₦200, ₦500, ₦1,000

/** Opens Paystack's checkout page. The order screen confirms the payment with the API when the customer comes back. */
export async function openPayment(url: string) {
  // createTask: false keeps Paystack's tab in the app's own task on Android, so closing it returns to the order.
  await WebBrowser.openBrowserAsync(url, { dismissButtonStyle: 'done', showTitle: true, createTask: false }).catch(() => undefined);
}

export function CheckoutScreen({ route, navigation }: ScreenProps<'Checkout'>) {
  const { cartId } = route.params;
  const { address } = useApp();
  const cart = useLoad(() => client.call(client.api.GET('/carts/{id}', { params: { path: { id: cartId } } })), [cartId]);
  const [tip, setTip] = useState(0);
  const [method, setMethod] = useState<'card' | 'cod'>('card');
  const [instructions, setInstructions] = useState('');
  const [quote, setQuote] = useState<Quote | null>(null);
  const [quoting, setQuoting] = useState(false);
  const [placing, setPlacing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const requote = useCallback(async () => {
    if (!address) return;
    setQuoting(true); setError(null);
    try {
      setQuote(await client.call(client.api.POST('/carts/{id}/quote', { params: { path: { id: cartId } }, body: { addressId: address.id, tip } })));
    } catch (e) {
      setQuote(null);
      setError(describe(e, 'Could not price this order.'));
    } finally {
      setQuoting(false);
    }
  }, [address, cartId, tip]);

  useEffect(() => { void requote(); }, [requote]);

  const place = async () => {
    if (!quote) return;
    if (new Date(quote.expiresAt).getTime() < Date.now() + 15_000) { await requote(); return; }
    setPlacing(true); setError(null);
    try {
      // One key per quote: a retry after a lost response gets the same order back.
      const order = await client.call(client.api.POST('/orders', {
        params: { header: { 'Idempotency-Key': `order-${quote.id}-${method}` } },
        body: { quoteId: quote.id, paymentMethod: method, ...(instructions.trim() ? { instructions: instructions.trim() } : {}) },
      }));
      navigation.popToTop();
      navigation.navigate('Order', { orderId: order.id, justPlaced: true });
      if (order.payment?.method === 'card' && order.payment.authorizationUrl) await openPayment(order.payment.authorizationUrl);
    } catch (e) {
      setError(describe(e, 'Could not place the order.'));
      if (isApiError(e, 'QUOTE_EXPIRED') || isApiError(e, 'QUOTE_STALE')) void requote();
      setPlacing(false);
    }
  };

  if (cart.loading && !cart.data) return <Loading />;
  const c = cart.data;
  const codAllowed = !!c?.branch.acceptsCod;
  const promo = quote?.promotion;

  return (
    <Page footer={
      <>
        {error ? <Alert tone="danger" message={error} /> : null}
        <Button
          title={quote ? `${method === 'card' ? 'Pay' : 'Place order'} · ${money(quote.total)}` : 'Place order'}
          onPress={place} loading={placing} disabled={!quote || quoting || !address}
        />
      </>
    }>
      <Row
        title={address ? `Deliver to ${address.label}` : 'Add a delivery address'} subtitle={address?.formatted ?? null}
        label="Delivery address. Change" onPress={() => (address ? navigation.navigate('Addresses', { picking: true }) : navigation.navigate('AddressForm'))}
        right={<Body muted>Change</Body>}
      />
      {quote ? <Body muted>Arrives in about {quote.delivery.etaMinutes} min · {(quote.delivery.distanceM / 1000).toFixed(1)} km</Body> : null}

      <Card title="Payment">
        <ChipRow label="Payment method">
          <Chip label="Card, transfer or USSD" selected={method === 'card'} onPress={() => setMethod('card')} />
          {codAllowed ? <Chip label="Cash on delivery" selected={method === 'cod'} onPress={() => setMethod('cod')} /> : null}
        </ChipRow>
        <Body muted>{method === 'card' ? 'You pay securely on Paystack. The store only sees your order once it is paid.' : 'Pay the rider in cash when your order arrives. Please have the exact amount.'}</Body>
      </Card>

      <Card title="Tip your rider">
        <ChipRow label="Tip">
          {TIPS.map((t) => <Chip key={t} label={t ? money({ amount: t, currency: 'NGN' }) : 'No tip'} selected={tip === t} onPress={() => setTip(t)} />)}
        </ChipRow>
        <Body muted>100% of the tip goes to the rider.</Body>
      </Card>

      <TextField label="Note for the rider (optional)" value={instructions} onChangeText={setInstructions} maxLength={500} placeholder="Call when you reach the gate" />

      <Card title="Summary">
        {quoting && !quote ? <Loading label="Calculating total" /> : null}
        {quote ? (
          <View style={{ gap: 6 }}>
            {quote.lines.map((l, i) => (
              <Line key={i} label={`${l.quantity} × ${l.name}${l.options.length ? ` (${l.options.join(', ')})` : ''}`} value={money(l.lineTotal)} />
            ))}
            <Line label="Items" value={money(quote.subtotal)} muted />
            <Line label={`Delivery${quote.surgeBps > 10000 ? ' (busy time)' : ''}`} value={money(quote.deliveryFee)} muted />
            <Line label="Service fee" value={money(quote.serviceFee)} muted />
            {quote.smallOrderFee.amount ? <Line label="Small order fee" value={money(quote.smallOrderFee)} muted /> : null}
            <Line label="VAT on fees" value={money(quote.feeVat)} muted />
            {quote.tip.amount ? <Line label="Rider tip" value={money(quote.tip)} muted /> : null}
            {quote.discount.amount ? <Line label={`Discount${promo?.code ? ` (${promo.code})` : ''}`} value={`−${money(quote.discount)}`} /> : null}
            <Line label="Total" value={money(quote.total)} strong />
          </View>
        ) : null}
        {promo && !promo.applied ? <Alert tone="warning" message={promo.message ?? `${promo.code} does not apply to this order.`} /> : null}
      </Card>
    </Page>
  );
}
