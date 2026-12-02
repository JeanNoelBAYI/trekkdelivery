import { Alert, Badge, Body, Button, Heading, TextField } from '@trekk/ui-native';
import { useEffect, useMemo, useState } from 'react';
import { View } from 'react-native';
import { describe, money, useLoad } from '../lib/util';
import type { ScreenProps } from '../nav';
import { client } from '../session';
import { Chip, ChipRow, Loading, Page, Stepper } from '../ui';

const WEIGHTS = [250, 500, 1000, 2000];
const grams = (g: number) => (g >= 1000 ? `${g / 1000} kg` : `${g} g`);

/** Same rule as the API: weight items are priced per kg, options add per unit. */
export function linePrice(variantPrice: number, deltas: number[], quantity: number, weightG: number | null): number {
  const base = weightG ? Math.round((variantPrice * weightG) / 1000) : variantPrice;
  return (base + deltas.reduce((s, d) => s + d, 0)) * quantity;
}

export function ProductScreen({ route, navigation }: ScreenProps<'Product'>) {
  const { branchId, productId } = route.params;
  const catalog = useLoad(() => client.call(client.api.GET('/branches/{id}/catalog', { params: { path: { id: branchId } } })), [branchId]);
  const product = useMemo(() => catalog.data?.categories.flatMap((c) => c.products).find((p) => p.id === productId) ?? null, [catalog.data, productId]);

  const [variantId, setVariantId] = useState<string | null>(null);
  const [picked, setPicked] = useState<Record<string, string[]>>({});
  const [quantity, setQuantity] = useState(1);
  const [weightG, setWeightG] = useState(500);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (product && !variantId) setVariantId(product.variants.find((v) => v.available)?.id ?? null);
    if (product) navigation.setOptions({ title: product.name });
  }, [product, variantId, navigation]);

  if (catalog.loading && !catalog.data) return <Loading />;
  if (!product) return <Page><Alert tone="danger" message={catalog.error ?? 'This product is no longer available.'} /></Page>;

  const variant = product.variants.find((v) => v.id === variantId) ?? null;
  const byWeight = product.soldBy === 'weight';
  const optionIds = Object.values(picked).flat();
  const deltas = product.optionGroups.flatMap((g) => g.options).filter((o) => optionIds.includes(o.id)).map((o) => o.priceDelta.amount);
  const missing = product.optionGroups.filter((g) => (picked[g.id]?.length ?? 0) < g.minSelect);
  const total = variant ? linePrice(variant.price.amount, deltas, quantity, byWeight ? weightG : null) : 0;
  const currency = variant?.price.currency ?? 'NGN';

  const toggle = (groupId: string, optionId: string, max: number) => setPicked((prev) => {
    const cur = prev[groupId] ?? [];
    if (cur.includes(optionId)) return { ...prev, [groupId]: cur.filter((x) => x !== optionId) };
    if (max === 1) return { ...prev, [groupId]: [optionId] };
    if (cur.length >= max) return prev;
    return { ...prev, [groupId]: [...cur, optionId] };
  });

  const add = async () => {
    if (!variant) return;
    setBusy(true); setError(null);
    try {
      const cart = await client.call(client.api.POST('/carts', { body: { branchId } }));
      await client.call(client.api.POST('/carts/{id}/items', {
        params: { path: { id: cart.id } },
        body: { variantId: variant.id, quantity, optionIds, ...(byWeight ? { weightG } : {}), ...(note.trim() ? { note: note.trim() } : {}) },
      }));
      navigation.goBack();
    } catch (e) {
      setError(describe(e, 'Could not add this to your cart.'));
      setBusy(false);
    }
  };

  return (
    <Page footer={
      <>
        {error ? <Alert tone="danger" message={error} /> : null}
        <Button
          title={missing.length ? `Choose ${missing[0]!.name.toLowerCase()}` : `Add to cart · ${money({ amount: total, currency })}`}
          onPress={add} loading={busy} disabled={!variant || missing.length > 0}
        />
      </>
    }>
      <Heading>{product.name}</Heading>
      {product.description ? <Body muted>{product.description}</Body> : null}
      {product.ageRestricted ? <Alert tone="warning" message="18+ only. The rider will check your ID at delivery." /> : null}
      {product.dietaryTags.length ? (
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>{product.dietaryTags.map((t) => <Badge key={t} label={t} />)}</View>
      ) : null}

      {product.variants.length > 1 ? (
        <View style={{ gap: 8 }}>
          <Heading level={2}>Size</Heading>
          <ChipRow label="Size">
            {product.variants.map((v) => (
              <Chip key={v.id} label={`${v.name} · ${money(v.price)}${v.available ? '' : ' (sold out)'}`} selected={v.id === variantId} onPress={() => v.available && setVariantId(v.id)} />
            ))}
          </ChipRow>
        </View>
      ) : null}

      {product.optionGroups.map((g) => (
        <View key={g.id} style={{ gap: 8 }}>
          <Heading level={2}>{g.name}</Heading>
          <Body muted>{g.minSelect > 0 ? (g.maxSelect === 1 ? 'Required · choose 1' : `Required · choose ${g.minSelect} to ${g.maxSelect}`) : `Optional · up to ${g.maxSelect}`}</Body>
          <ChipRow label={g.name}>
            {g.options.map((o) => (
              <Chip
                key={o.id} label={o.priceDelta.amount ? `${o.name} +${money(o.priceDelta)}` : o.name}
                selected={(picked[g.id] ?? []).includes(o.id)} onPress={() => toggle(g.id, o.id, g.maxSelect)}
              />
            ))}
          </ChipRow>
        </View>
      ))}

      {byWeight ? (
        <View style={{ gap: 8 }}>
          <Heading level={2}>Weight</Heading>
          <Body muted>Priced per kg. The store weighs it; you pay for what you chose.</Body>
          <ChipRow label="Weight">
            {WEIGHTS.map((w) => <Chip key={w} label={grams(w)} selected={weightG === w} onPress={() => setWeightG(w)} />)}
          </ChipRow>
        </View>
      ) : null}

      <View style={{ gap: 8 }}>
        <Heading level={2}>Quantity</Heading>
        <Stepper label="Quantity" value={quantity} onChange={setQuantity} />
      </View>
      <TextField label="Note for the store (optional)" value={note} onChangeText={setNote} maxLength={200} placeholder="e.g. no onions" />
    </Page>
  );
}
