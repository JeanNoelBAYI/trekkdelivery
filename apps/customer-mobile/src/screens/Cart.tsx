import type { Schemas } from '@trekk/api-client';
import { Alert, Badge, Body, Button, Card, Heading, TextField } from '@trekk/ui-native';
import { useState } from 'react';
import { View } from 'react-native';
import { describe, money, useLoad } from '../lib/util';
import type { ScreenProps } from '../nav';
import { client } from '../session';
import { Line, Loading, Page, Row, Stepper } from '../ui';

const ISSUE: Record<Schemas['CartLine']['issues'][number], string> = {
  unavailable: 'No longer available',
  out_of_stock: 'Sold out',
  insufficient_stock: 'Not enough left',
  options_invalid: 'Choices changed',
  weight_invalid: 'Choose a weight',
};

export function CartScreen({ route, navigation }: ScreenProps<'Cart'>) {
  const { cartId } = route.params;
  const cart = useLoad(() => client.call(client.api.GET('/carts/{id}', { params: { path: { id: cartId } } })), [cartId]);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const run = async (key: string, fn: () => Promise<Schemas['Cart']>) => {
    setBusy(key); setError(null);
    try { cart.setData(await fn()); } catch (e) { setError(describe(e)); } finally { setBusy(null); }
  };

  if (cart.loading && !cart.data) return <Loading label="Loading cart" />;
  const c = cart.data;
  if (!c) return <Page><Alert tone="danger" message={cart.error ?? 'Could not load your cart.'} /></Page>;
  if (c.status !== 'active') return <Page><Alert tone="info" message="This cart was already used for an order." /></Page>;

  const short = c.branch.minOrder.amount - c.subtotal.amount;
  const blocked = c.lines.some((l) => l.issues.length > 0);

  return (
    <Page
      refreshing={cart.loading} onRefresh={cart.reload}
      footer={c.lines.length ? (
        <>
          {short > 0 ? <Body muted>Add {money({ amount: short, currency: c.subtotal.currency })} more to reach the store minimum.</Body> : null}
          <Button
            title={`Checkout · ${money(c.subtotal)}`} disabled={!c.canCheckout || blocked || short > 0}
            onPress={() => navigation.navigate('Checkout', { cartId: c.id })}
          />
        </>
      ) : undefined}
    >
      <Heading>{c.merchant.brandName}</Heading>
      <Body muted>{c.branch.name}</Body>
      {!c.branch.status.orderable ? <Alert tone="warning" message="This store is closed right now. You can keep your cart and order when it opens." /> : null}
      {blocked ? <Alert tone="warning" message="Some items changed since you added them. Remove or edit them to continue." /> : null}
      {error ? <Alert tone="danger" message={error} /> : null}
      {c.lines.length === 0 ? (
        <Card><Body muted>Your cart is empty.</Body><Button title="Back to the store" variant="secondary" onPress={() => navigation.goBack()} /></Card>
      ) : null}
      {c.lines.map((l) => (
        <Row
          key={l.id} title={`${l.productName}${l.variantName && l.variantName !== 'Regular' ? ` (${l.variantName})` : ''}`}
          subtitle={[l.weightG ? `${l.weightG >= 1000 ? `${l.weightG / 1000} kg` : `${l.weightG} g`}` : null, l.options.map((o) => o.name).join(', ') || null, l.note ? `“${l.note}”` : null].filter(Boolean).join(' · ') || null}
          right={<Body>{money(l.lineTotal)}</Body>}
        >
          {l.issues.length ? (
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>{l.issues.map((i) => <Badge key={i} tone="warning" label={ISSUE[i]} />)}</View>
          ) : null}
          <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginTop: 8 }}>
            <Stepper
              label={`quantity of ${l.productName}`} value={l.quantity}
              onChange={(q) => run(l.id, () => client.call(client.api.PATCH('/carts/{id}/items/{itemId}', { params: { path: { id: c.id, itemId: l.id } }, body: { quantity: q } })))}
            />
            <Button
              title="Remove" variant="ghost" loading={busy === `rm-${l.id}`} accessibilityLabel={`Remove ${l.productName}`}
              onPress={() => run(`rm-${l.id}`, () => client.call(client.api.DELETE('/carts/{id}/items/{itemId}', { params: { path: { id: c.id, itemId: l.id } } })))}
            />
          </View>
        </Row>
      ))}
      {c.lines.length ? (
        <Card title="Promo code">
          {c.promotion ? (
            <>
              <Body>{c.promotion.code}: {c.promotion.name}</Body>
              <Body muted>The discount shows at checkout.</Body>
              <Button title="Remove code" variant="secondary" loading={busy === 'promo'} onPress={() => run('promo', () => client.call(client.api.DELETE('/carts/{id}/promo', { params: { path: { id: c.id } } })))} />
            </>
          ) : (
            <>
              <TextField label="Code" value={code} onChangeText={(t) => setCode(t.toUpperCase())} autoCapitalize="characters" autoCorrect={false} maxLength={32} />
              <Button
                title="Apply" variant="secondary" disabled={code.trim().length < 3} loading={busy === 'promo'}
                onPress={() => run('promo', async () => { const r = await client.call(client.api.POST('/carts/{id}/promo', { params: { path: { id: c.id } }, body: { code: code.trim() } })); setCode(''); return r; })}
              />
            </>
          )}
        </Card>
      ) : null}
      {c.lines.length ? <Line label="Items" value={money(c.subtotal)} strong /> : null}
      {c.lines.length ? <Body muted>Delivery and service fees are calculated at checkout.</Body> : null}
    </Page>
  );
}
