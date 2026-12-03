import { Alert, Badge, Body, Button, Card, Heading, TextField } from '@trekk/ui-native';
import * as Location from 'expo-location';
import { useEffect, useMemo, useState } from 'react';
import { Pressable, View } from 'react-native';
import { describe, useLoad } from '../lib/util';
import type { ScreenProps } from '../nav';
import { client } from '../session';
import { useApp } from '../state';
import { Chip, ChipRow, Page, Row } from '../ui';

export function AddressesScreen({ route, navigation }: ScreenProps<'Addresses'>) {
  const picking = route.params?.picking ?? false;
  const { addresses, address, chooseAddress, reloadAddresses } = useApp();
  const [error, setError] = useState<string | null>(null);

  const remove = async (id: string) => {
    setError(null);
    try {
      await client.call(client.api.DELETE('/me/addresses/{id}', { params: { path: { id } } }));
      await reloadAddresses();
    } catch (e) { setError(describe(e, 'Could not delete the address.')); }
  };

  return (
    <Page footer={<Button title="Add a new address" onPress={() => navigation.navigate('AddressForm')} />}>
      {error ? <Alert tone="danger" message={error} /> : null}
      {addresses.length === 0 ? <Body muted>No saved addresses yet.</Body> : null}
      {addresses.map((a) => (
        <Row
          key={a.id} title={a.label} subtitle={[a.formatted, a.landmark].filter(Boolean).join(' · ')}
          label={`${a.label}, ${a.formatted}${a.id === address?.id ? ', selected' : ''}`}
          onPress={() => { chooseAddress(a.id); if (picking) navigation.goBack(); }}
          right={a.id === address?.id ? <Badge tone="brand" label="Selected" /> : undefined}
        >
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 4 }}>
            {a.serviceable ? <Badge tone="success" label={a.zone?.name ?? 'We deliver here'} /> : <Badge tone="warning" label="Outside our delivery areas" />}
            {a.isDefault ? <Badge label="Default" /> : null}
          </View>
          {!picking ? <Button title="Delete" variant="ghost" accessibilityLabel={`Delete ${a.label}`} onPress={() => remove(a.id)} /> : null}
        </Row>
      ))}
    </Page>
  );
}

const LABELS = ['Home', 'Work', 'Other'];

/**
 * New address. The pin comes from the phone's location, or from one of the tenant's delivery areas
 * (when GPS is off or the customer is ordering for somewhere else). Landmark and instructions matter
 * more than the street line in Lagos. A draggable map pin comes with the Google Maps mobile key.
 */
export function AddressFormScreen({ navigation }: ScreenProps<'AddressForm'>) {
  const { reloadAddresses, chooseAddress } = useApp();
  const areas = useLoad(() => client.call(client.api.GET('/geo/areas')), []);
  const [pin, setPin] = useState<{ lat: number; lng: number; source: string } | null>(null);
  const [label, setLabel] = useState('Home');
  const [formatted, setFormatted] = useState('');
  const [landmark, setLandmark] = useState('');
  const [instructions, setInstructions] = useState('');
  const [locating, setLocating] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [inZone, setInZone] = useState<string | null | undefined>(undefined);
  // Address search: one session token per form, so Google bills the whole search as one session.
  const sessionToken = useMemo(() => `s${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`, []);
  const [query, setQuery] = useState('');
  const [suggestions, setSuggestions] = useState<Array<{ placeId: string; primary: string; secondary: string | null }>>([]);
  const [searchDown, setSearchDown] = useState(false);
  useEffect(() => {
    const q = query.trim();
    if (q.length < 3) { setSuggestions([]); return; }
    const t = setTimeout(() => {
      client.call(client.api.GET('/geo/places/autocomplete', { params: { query: { q, sessionToken, ...(pin ? { lat: pin.lat, lng: pin.lng } : {}) } } }))
        .then((r) => { setSuggestions(r.data); setSearchDown(false); })
        .catch(() => { setSuggestions([]); setSearchDown(true); });
    }, 350);
    return () => clearTimeout(t);
  }, [query, sessionToken, pin]);

  const choosePlace = async (placeId: string, primary: string) => {
    setError(null);
    try {
      const p = await client.call(client.api.GET('/geo/places/{placeId}', { params: { path: { placeId }, query: { sessionToken } } }));
      setPin({ ...p.location, source: primary });
      if (p.formatted) setFormatted(p.formatted);
      setInZone(p.delivery.serviceable ? p.delivery.zone?.name ?? null : null);
      setSuggestions([]); setQuery('');
    } catch (e) {
      setError(describe(e, 'Could not open that place. Try your location or an area.'));
    }
  };

  const check = async (p: { lat: number; lng: number }) => {
    const s = await client.call(client.api.GET('/geo/serviceability', { params: { query: p } })).catch(() => null);
    setInZone(s ? (s.zone?.name ?? null) : undefined);
  };

  const useMyLocation = async () => {
    setLocating(true); setError(null);
    try {
      const perm = await Location.requestForegroundPermissionsAsync();
      if (perm.status !== 'granted') { setError('Location permission was not given. Choose an area below instead.'); return; }
      const pos = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.High });
      const p = { lat: pos.coords.latitude, lng: pos.coords.longitude };
      setPin({ ...p, source: `Your location (±${Math.round(pos.coords.accuracy ?? 0)} m)` });
      // Street name for the pin when Google knows one; the customer can still edit it.
      const r = await client.call(client.api.GET('/geo/reverse', { params: { query: p } })).catch(() => null);
      if (r) {
        if (r.formatted && !formatted.trim()) setFormatted(r.formatted);
        setInZone(r.delivery.serviceable ? r.delivery.zone?.name ?? null : null);
      } else {
        await check(p);
      }
    } catch {
      setError('Could not get your location. Choose an area below instead.');
    } finally {
      setLocating(false);
    }
  };

  const save = async () => {
    if (!pin) return;
    setSaving(true); setError(null);
    try {
      const a = await client.call(client.api.POST('/me/addresses', {
        body: {
          label, formatted: formatted.trim(), location: { lat: pin.lat, lng: pin.lng },
          landmark: landmark.trim() || null, instructions: instructions.trim() || null,
        },
      }));
      await reloadAddresses();
      chooseAddress(a.id);
      navigation.goBack();
    } catch (e) {
      setError(describe(e, 'Could not save the address.'));
      setSaving(false);
    }
  };

  return (
    <Page footer={<Button title="Save address" onPress={save} loading={saving} disabled={!pin || formatted.trim().length < 3} />}>
      <Card title="1. Where is it?">
        <TextField label="Search for your street or building" value={query} onChangeText={setQuery} placeholder="e.g. Admiralty Way" autoComplete="off" maxLength={120} />
        {suggestions.length ? (
          <View accessibilityRole="list" style={{ gap: 4 }}>
            {suggestions.map((s) => (
              <Pressable key={s.placeId} accessibilityRole="button" accessibilityLabel={`${s.primary}${s.secondary ? `, ${s.secondary}` : ''}`}
                onPress={() => void choosePlace(s.placeId, s.primary)} style={{ minHeight: 48, paddingVertical: 8, justifyContent: 'center' }}>
                <Body>{s.primary}</Body>
                {s.secondary ? <Body muted>{s.secondary}</Body> : null}
              </Pressable>
            ))}
          </View>
        ) : null}
        {searchDown ? <Body muted>Search is not available right now. Use your location or an area.</Body> : null}
        <Button title="Use my current location" variant="secondary" onPress={useMyLocation} loading={locating} />
        <Body muted>Or choose the area:</Body>
        <ChipRow label="Delivery area">
          {(areas.data?.data ?? []).map((a) => (
            <Chip
              key={a.id} label={a.name} selected={pin?.source === a.name}
              onPress={() => { setPin({ ...a.center, source: a.name }); setInZone(a.name); }}
            />
          ))}
        </ChipRow>
        {pin ? <Body>Pin: {pin.source}</Body> : null}
        {inZone === null ? <Alert tone="warning" message="We do not deliver to this location yet. You can still save it." /> : null}
        {inZone ? <Alert tone="success" message={`We deliver here (${inZone}).`} /> : null}
      </Card>
      <Card title="2. Details for the rider">
        <TextField label="Street and number" value={formatted} onChangeText={setFormatted} placeholder="12 Admiralty Way, Lekki Phase 1" autoComplete="street-address" maxLength={300} />
        <TextField label="Landmark (helps a lot)" value={landmark} onChangeText={setLandmark} placeholder="Opposite the Total filling station" maxLength={200} />
        <TextField label="Instructions" value={instructions} onChangeText={setInstructions} placeholder="Blue gate, call when you arrive" maxLength={300} />
        <Heading level={2}>Save as</Heading>
        <ChipRow label="Save as">{LABELS.map((l) => <Chip key={l} label={l} selected={label === l} onPress={() => setLabel(l)} />)}</ChipRow>
      </Card>
      {error ? <Alert tone="danger" message={error} /> : null}
    </Page>
  );
}
