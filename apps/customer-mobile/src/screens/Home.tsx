import { useNavigation } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import type { Schemas } from '@trekk/api-client';
import { Alert, Badge, Body, Button, Card, Heading, TextField } from '@trekk/ui-native';
import { useEffect, useState } from 'react';
import { View } from 'react-native';
import { CATEGORY_LABEL, km, money, openingText, useLoad } from '../lib/util';
import type { RootStack } from '../nav';
import { client } from '../session';
import { useApp } from '../state';
import { Chip, ChipRow, Loading, Page, Row } from '../ui';

type Category = Schemas['MerchantCard']['category'];
const CATEGORIES: Category[] = ['food', 'grocery', 'pharmacy', 'retail'];

export function HomeScreen() {
  const nav = useNavigation<NativeStackNavigationProp<RootStack>>();
  const { address, user } = useApp();
  const [category, setCategory] = useState<Category | null>(null);
  const [search, setSearch] = useState('');
  const [q, setQ] = useState('');

  // Search as the customer types, without a request per keystroke.
  useEffect(() => {
    const t = setTimeout(() => setQ(search.trim().length >= 2 ? search.trim() : ''), 350);
    return () => clearTimeout(t);
  }, [search]);

  const stores = useLoad(async () => {
    if (!address) return null;
    return client.call(client.api.GET('/merchants', {
      params: { query: { lat: address.location.lat, lng: address.location.lng, ...(category ? { category } : {}), ...(q ? { q } : {}) } },
    }));
  }, [address?.id, category, q]);

  if (!address) {
    return (
      <Page>
        <Heading>Hello{user?.displayName ? `, ${user.displayName}` : ''}</Heading>
        <Card title="Where should we deliver?">
          <Body muted>Add a delivery address to see the stores that deliver to you.</Body>
          <Button title="Add a delivery address" onPress={() => nav.navigate('AddressForm')} />
        </Card>
      </Page>
    );
  }

  const list = stores.data?.data ?? [];
  return (
    <Page refreshing={stores.loading} onRefresh={stores.reload}>
      <Row
        title={`Deliver to ${address.label}`} subtitle={address.formatted} label={`Delivery address: ${address.label}. Change`}
        onPress={() => nav.navigate('Addresses', { picking: true })} right={<Body muted>Change</Body>}
      />
      <TextField label="Search stores and dishes" value={search} onChangeText={setSearch} placeholder="Jollof, paracetamol, tomatoes…" returnKeyType="search" />
      <ChipRow label="Category">
        <Chip label="All" selected={!category} onPress={() => setCategory(null)} />
        {CATEGORIES.map((c) => <Chip key={c} label={CATEGORY_LABEL[c]!} selected={category === c} onPress={() => setCategory(c)} />)}
      </ChipRow>
      {stores.error ? <Alert tone="danger" message={stores.error} /> : null}
      {stores.data && !stores.data.serviceable ? (
        <Alert tone="warning" message="We do not deliver to this address yet. Try another address." />
      ) : null}
      {stores.loading && !stores.data ? <Loading label="Loading stores" /> : null}
      {stores.data?.serviceable && list.length === 0 ? (
        <Body muted>{q ? `No stores match “${q}”.` : 'No stores deliver here yet.'}</Body>
      ) : null}
      {list.map((m) => {
        const b = m.branch;
        const status = openingText(b.status);
        return (
          <Row
            key={b.id} title={m.brandName} label={`${m.brandName}, ${CATEGORY_LABEL[m.category]}, ${status ?? ''}`}
            subtitle={[CATEGORY_LABEL[m.category], b.distanceM !== null ? km(b.distanceM) : null, `${b.prepTimeMin} min prep`].filter(Boolean).join(' · ')}
            onPress={() => nav.navigate('Store', { branchId: b.id, name: m.brandName })}
          >
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 4 }}>
              <Badge tone={b.status.orderable ? 'success' : 'neutral'} label={status ?? ''} />
              {b.minOrder.amount > 0 ? <Badge label={`Min ${money(b.minOrder)}`} /> : null}
              {m.rating.count ? <Badge tone="brand" label={`★ ${m.rating.average!.toFixed(1)} (${m.rating.count})`} /> : null}
              {b.acceptsCod ? <Badge label="Cash on delivery" /> : null}
            </View>
          </Row>
        );
      })}
    </Page>
  );
}
