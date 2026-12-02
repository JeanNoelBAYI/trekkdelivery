import { useFocusEffect } from '@react-navigation/native';
import type { Schemas } from '@trekk/api-client';
import { Alert, Badge, Body, Button, Heading } from '@trekk/ui-native';
import { useCallback, useEffect, useState } from 'react';
import { View } from 'react-native';
import { money, openingText, useLoad } from '../lib/util';
import type { ScreenProps } from '../nav';
import { client } from '../session';
import { Loading, Page, Row } from '../ui';

type Cart = Schemas['Cart'];

/** The customer's active cart at this branch, if any. */
export async function cartFor(branchId: string): Promise<Cart | null> {
  const r = await client.call(client.api.GET('/carts'));
  return r.data.find((c) => c.branch.id === branchId && c.status === 'active') ?? null;
}

export function fromPrice(p: Schemas['CatalogProduct']): string {
  const prices = p.variants.filter((v) => v.available).map((v) => v.price.amount);
  if (!prices.length) return '';
  const lo = Math.min(...prices);
  const m = money({ amount: lo, currency: p.variants[0]!.price.currency });
  return (prices.some((x) => x !== lo) ? `From ${m}` : m) + (p.soldBy === 'weight' ? ' per kg' : '');
}

export function StoreScreen({ route, navigation }: ScreenProps<'Store'>) {
  const { branchId, name } = route.params;
  const catalog = useLoad(() => client.call(client.api.GET('/branches/{id}/catalog', { params: { path: { id: branchId } } })), [branchId]);
  const [cart, setCart] = useState<Cart | null>(null);

  useEffect(() => { navigation.setOptions({ title: name }); }, [navigation, name]);
  useFocusEffect(useCallback(() => { cartFor(branchId).then(setCart).catch(() => undefined); }, [branchId]));

  if (catalog.loading && !catalog.data) return <Loading label="Loading menu" />;
  if (!catalog.data) return <Page><Alert tone="danger" message={catalog.error ?? 'Could not load this store.'} /></Page>;
  const { branch, categories } = catalog.data;
  const status = openingText(branch.status);

  return (
    <Page
      refreshing={catalog.loading} onRefresh={catalog.reload}
      footer={cart && cart.itemCount > 0 ? (
        <Button title={`View cart · ${cart.itemCount} item${cart.itemCount === 1 ? '' : 's'} · ${money(cart.subtotal)}`} onPress={() => navigation.navigate('Cart', { cartId: cart.id })} />
      ) : undefined}
    >
      <View style={{ gap: 6 }}>
        <Heading>{catalog.data.merchant.brandName}</Heading>
        <Body muted>{branch.name} · {branch.address}</Body>
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
          <Badge tone={branch.status.orderable ? 'success' : 'warning'} label={status ?? ''} />
          {catalog.data.merchant.rating.count ? <Badge tone="brand" label={`★ ${catalog.data.merchant.rating.average!.toFixed(1)} · ${catalog.data.merchant.rating.count} rating${catalog.data.merchant.rating.count === 1 ? '' : 's'}`} /> : null}
          <Badge label={`${branch.prepTimeMin} min prep`} />
          {branch.minOrder.amount > 0 ? <Badge label={`Min order ${money(branch.minOrder)}`} /> : null}
        </View>
      </View>
      {!branch.status.orderable ? <Alert tone="warning" message="This store is closed right now. You can look at the menu, but you cannot order until it opens." /> : null}
      {categories.map((c) => (
        <View key={c.id ?? 'other'} style={{ gap: 8 }}>
          <Heading level={2}>{c.name}</Heading>
          {c.products.map((p) => (
            <Row
              key={p.id} title={p.name} subtitle={[p.description, fromPrice(p)].filter(Boolean).join('\n')}
              label={`${p.name}, ${fromPrice(p)}${p.available ? '' : ', sold out'}`}
              disabled={!p.available} onPress={() => navigation.navigate('Product', { branchId, productId: p.id })}
              right={p.available ? <Body muted>Add</Body> : <Badge label="Sold out" />}
            >
              {p.ageRestricted ? <Badge tone="warning" label="18+ · ID checked at delivery" /> : null}
            </Row>
          ))}
        </View>
      ))}
    </Page>
  );
}
