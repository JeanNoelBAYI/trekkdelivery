'use client';

import type { Schemas } from '@trekk/api-client';
import { parseMajor } from '@trekk/domain';
import { Alert, Badge, Button, Card, TextField } from '@trekk/ui-web';
import { useCallback, useEffect, useState } from 'react';
import { circleZone, describe, money } from '@/lib/console';
import { useSession } from '@/lib/session';

type Notice = { tone: 'success' | 'danger'; text: string } | null;
const kobo = (naira: string) => parseMajor(naira.replace(/,/g, '') || '0', 'NGN').amount;

/**
 * Everything a new tenant configures before going live, without code (Phase 7 exit criterion):
 * branding, a city and its delivery zones, pricing, Paystack, cash on delivery, dispatch and courier pay.
 */
export default function SetupPage() {
  const { client } = useSession();
  const [notice, setNotice] = useState<Notice>(null);
  const [cities, setCities] = useState<Schemas['CityList']['data']>([]);
  const [zones, setZones] = useState<Schemas['ZoneList']['data']>([]);
  const [rules, setRules] = useState<Schemas['PricingRuleList']['data']>([]);
  const [payments, setPayments] = useState<Schemas['PaymentSettings'] | null>(null);
  const [dispatch, setDispatch] = useState<Schemas['DispatchSettings'] | null>(null);

  const load = useCallback(async () => {
    const safe = <T,>(p: Promise<T>) => p.catch(() => null);
    const [c, z, r, p, d] = await Promise.all([
      safe(client.call(client.api.GET('/admin/cities'))), safe(client.call(client.api.GET('/admin/zones', { params: { query: {} } }))),
      safe(client.call(client.api.GET('/admin/pricing-rules'))), safe(client.call(client.api.GET('/admin/payments/settings'))),
      safe(client.call(client.api.GET('/admin/dispatch/settings'))),
    ]);
    setCities(c?.data ?? []); setZones(z?.data ?? []); setRules(r?.data ?? []); setPayments(p); setDispatch(d);
  }, [client]);
  useEffect(() => { void load(); }, [load]);
  const run = async (fn: () => Promise<unknown>, ok: string) => {
    setNotice(null);
    try { await fn(); await load(); setNotice({ tone: 'success', text: ok }); } catch (e) { setNotice({ tone: 'danger', text: describe(e, 'Could not save.') }); }
  };

  const steps = [
    ['City', cities.length > 0], ['Delivery zone', zones.some((z) => z.active)], ['Pricing', rules.some((r) => !r.cityId && !r.zoneId)],
    ['Paystack', !!payments?.paystack.configured],
  ] as const;

  return (
    <div className="flex flex-col gap-4">
      <h1 className="text-2xl font-bold text-text">Setup</h1>
      <div className="flex flex-wrap gap-2" aria-label="Go-live checklist">
        {steps.map(([name, done]) => <Badge key={name} tone={done ? 'success' : 'warning'}>{done ? '✓' : '○'} {name}</Badge>)}
      </div>
      {notice ? <Alert tone={notice.tone}>{notice.text}</Alert> : null}
      <Branding run={run} />
      <CitiesAndZones cities={cities} zones={zones} run={run} />
      <Pricing rules={rules} run={run} />
      <Payments payments={payments} run={run} />
      {dispatch ? <Dispatch d={dispatch} run={run} /> : null}
      <Integrations run={run} />
    </div>
  );
}

type Run = (fn: () => Promise<unknown>, ok: string) => Promise<void>;

const ACCOUNT: Record<string, string> = {
  tenant: 'your own account', platform: 'the platform account', none: 'not set up', development: 'development stand-in (nothing is really sent)',
};

/** Text messages (Termii) and rider identity checks (Dojah): the platform's account unless the company brings its own. */
function Integrations({ run }: { run: Run }) {
  const { client } = useSession();
  const [s, setS] = useState<Schemas['IntegrationStatus'] | null>(null);
  const [termii, setTermii] = useState({ apiKey: '', senderId: '', baseUrl: '' });
  const [dojah, setDojah] = useState({ appId: '', secretKey: '', sandbox: true });
  const [phone, setPhone] = useState('');
  const load = useCallback(() => client.call(client.api.GET('/admin/integrations')).then(setS).catch(() => undefined), [client]);
  useEffect(() => { void load(); }, [load]);
  const go = (fn: () => Promise<unknown>, ok: string) => run(async () => { await fn(); await load(); }, ok);
  return (
    <Card title="Text messages and identity checks">
      {s ? (
        <ul className="mb-3 flex flex-col gap-1 text-sm text-text">
          <li>Text messages: <strong>{ACCOUNT[s.sms.account]}</strong>{s.sms.senderId ? ` · sender "${s.sms.senderId}"` : ''}</li>
          <li>Rider identity checks: <strong>{ACCOUNT[s.identity.account]}</strong></li>
          <li>Address search: <strong>{s.maps.places ? 'Google' : 'development list'}</strong></li>
        </ul>
      ) : null}
      <div className="grid gap-3 sm:grid-cols-3">
        <TextField label="Termii API key" type="password" autoComplete="off" value={termii.apiKey} onChange={(e) => setTermii({ ...termii, apiKey: e.target.value })} />
        <TextField label="Sender ID" value={termii.senderId} onChange={(e) => setTermii({ ...termii, senderId: e.target.value })} hint="As registered with Termii (3 to 11 characters)" />
        <TextField label="Termii base URL (optional)" value={termii.baseUrl} onChange={(e) => setTermii({ ...termii, baseUrl: e.target.value })} hint="From your Termii dashboard" />
      </div>
      <div className="mt-3 flex flex-wrap gap-2">
        <Button disabled={termii.apiKey.length < 10 || termii.senderId.length < 3} onClick={() => go(async () => {
          await client.call(client.api.PUT('/admin/integrations/termii', { body: { apiKey: termii.apiKey.trim(), senderId: termii.senderId.trim(), ...(termii.baseUrl.trim() ? { baseUrl: termii.baseUrl.trim() } : {}) } }));
          setTermii({ apiKey: '', senderId: '', baseUrl: '' });
        }, 'Termii account checked and saved (stored encrypted).')}>Save Termii account</Button>
        {s?.sms.account === 'tenant' ? <Button variant="ghost" onClick={() => go(() => client.call(client.api.DELETE('/admin/integrations/{provider}', { params: { path: { provider: 'termii' } } })), 'Back to the platform SMS account.')}>Use the platform account</Button> : null}
      </div>
      <div className="mt-3 flex flex-wrap items-end gap-2">
        <TextField label="Send a test text to" inputMode="tel" value={phone} onChange={(e) => setPhone(e.target.value)} />
        <Button variant="secondary" disabled={phone.replace(/D/g, '').length < 10} onClick={() => run(() => client.call(client.api.POST('/admin/integrations/sms/test', { body: { phone } })), 'Test message sent.')}>Send test</Button>
      </div>
      <div className="mt-4 grid gap-3 sm:grid-cols-3">
        <TextField label="Dojah app ID" value={dojah.appId} onChange={(e) => setDojah({ ...dojah, appId: e.target.value })} />
        <TextField label="Dojah secret key" type="password" autoComplete="off" value={dojah.secretKey} onChange={(e) => setDojah({ ...dojah, secretKey: e.target.value })} />
        <label className="flex items-center gap-2 text-base text-text">
          <input type="checkbox" className="h-5 w-5" checked={dojah.sandbox} onChange={(e) => setDojah({ ...dojah, sandbox: e.target.checked })} /> Sandbox keys
        </label>
      </div>
      <Button className="mt-3" disabled={dojah.appId.length < 6 || dojah.secretKey.length < 10} onClick={() => go(async () => {
        await client.call(client.api.PUT('/admin/integrations/dojah', { body: { appId: dojah.appId.trim(), secretKey: dojah.secretKey.trim(), sandbox: dojah.sandbox } }));
        setDojah({ appId: '', secretKey: '', sandbox: true });
      }, 'Dojah account checked and saved (stored encrypted).')}>Save Dojah account</Button>
    </Card>
  );
}

function Branding({ run }: { run: Run }) {
  const { client } = useSession();
  const [name, setName] = useState('');
  const [color, setColor] = useState('#0F766E');
  // Editable only once the current values are in: a late answer must never overwrite what the admin typed.
  const [loaded, setLoaded] = useState(false);
  useEffect(() => {
    client.call(client.api.GET('/tenant'))
      .then((t) => { setName(t.name); if (t.branding.primaryColor) setColor(t.branding.primaryColor); })
      .catch(() => undefined)
      .finally(() => setLoaded(true));
  }, [client]);
  return (
    <Card title="Branding">
      <div className="flex flex-wrap items-end gap-3">
        <TextField label="Brand name" value={name} disabled={!loaded} onChange={(e) => setName(e.target.value)} />
        <label className="flex flex-col gap-1 text-sm font-medium text-text">Brand colour
          <input type="color" aria-label="Brand colour" className="h-11 w-20 rounded-md border border-border-strong" value={color} disabled={!loaded} onChange={(e) => setColor(e.target.value)} />
        </label>
        <Button disabled={!loaded || name.trim().length < 2} onClick={() => run(() => client.call(client.api.PUT('/admin/branding', { body: { name: name.trim(), primaryColor: color } })), 'Branding saved. Apps pick it up within a minute.')}>Save branding</Button>
      </div>
    </Card>
  );
}

function CitiesAndZones({ cities, zones, run }: { cities: Schemas['CityList']['data']; zones: Schemas['ZoneList']['data']; run: Run }) {
  const { client } = useSession();
  const [city, setCity] = useState({ name: 'Lagos', lat: '6.5244', lng: '3.3792' });
  const [zone, setZone] = useState({ name: '', lat: '', lng: '', km: '3' });
  const cityId = cities[0]?.id;
  return (
    <Card title="Cities and delivery zones">
      <ul className="mb-3 text-text">
        {cities.map((c) => <li key={c.id}>{c.name} ({c.center.lat.toFixed(3)}, {c.center.lng.toFixed(3)})</li>)}
        {zones.map((z) => <li key={z.id} className="text-sm text-text-muted">Zone {z.name}: {z.areaKm2.toFixed(1)} km² {z.active ? '' : '(off)'}</li>)}
      </ul>
      {!cities.length ? (
        <div className="flex flex-wrap items-end gap-3">
          <TextField label="City" value={city.name} onChange={(e) => setCity({ ...city, name: e.target.value })} />
          <TextField label="Centre latitude" inputMode="decimal" value={city.lat} onChange={(e) => setCity({ ...city, lat: e.target.value })} />
          <TextField label="Centre longitude" inputMode="decimal" value={city.lng} onChange={(e) => setCity({ ...city, lng: e.target.value })} />
          <Button onClick={() => run(() => client.call(client.api.POST('/admin/cities', { body: { name: city.name.trim(), center: { lat: Number(city.lat), lng: Number(city.lng) } } })), `${city.name} added.`)}>Add city</Button>
        </div>
      ) : (
        <div className="flex flex-wrap items-end gap-3">
          <TextField label="Zone name" value={zone.name} onChange={(e) => setZone({ ...zone, name: e.target.value })} placeholder="e.g. Ikeja GRA" />
          <TextField label="Zone centre latitude" inputMode="decimal" value={zone.lat} onChange={(e) => setZone({ ...zone, lat: e.target.value })} />
          <TextField label="Zone centre longitude" inputMode="decimal" value={zone.lng} onChange={(e) => setZone({ ...zone, lng: e.target.value })} />
          <TextField label="Radius (km)" inputMode="decimal" value={zone.km} onChange={(e) => setZone({ ...zone, km: e.target.value })} />
          <Button disabled={!zone.name.trim() || !zone.lat || !zone.lng} onClick={() => run(() => client.call(client.api.POST('/admin/zones', {
            body: { cityId: cityId!, name: zone.name.trim(), area: circleZone({ lat: Number(zone.lat), lng: Number(zone.lng) }, Number(zone.km)) as never, active: true },
          })), `Zone ${zone.name} added.`)}>Add zone</Button>
          <p className="w-full text-sm text-text-muted">Zones are circles for now; drawing them on a map comes with the Google Maps key.</p>
        </div>
      )}
    </Card>
  );
}

function Pricing({ rules, run }: { rules: Schemas['PricingRuleList']['data']; run: Run }) {
  const { client } = useSession();
  const def = rules.find((r) => !r.cityId && !r.zoneId);
  const [f, setF] = useState({ base: '500', perKm: '100', min: '500', max: '3000', service: '5', smallBelow: '3000', smallFee: '200' });
  useEffect(() => {
    if (def) setF({ base: String(def.baseFee.amount / 100), perKm: String(def.perKm.amount / 100), min: String(def.minFee.amount / 100), max: def.maxFee ? String(def.maxFee.amount / 100) : '', service: String(def.serviceFeeBps / 100), smallBelow: String(def.smallOrderThreshold.amount / 100), smallFee: String(def.smallOrderFee.amount / 100) });
  }, [def?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  return (
    <Card title="Delivery pricing (default)">
      {def ? <p className="mb-2 text-sm text-text-muted">Current: {money(def.baseFee)} + {money(def.perKm)}/km, {def.serviceFeeBps / 100}% service fee</p> : <Alert tone="warning">No pricing yet: customers cannot order.</Alert>}
      <div className="grid gap-3 sm:grid-cols-4">
        <TextField label="Base fee (₦)" value={f.base} onChange={set('base')} /><TextField label="Per km (₦)" value={f.perKm} onChange={set('perKm')} />
        <TextField label="Minimum fee (₦)" value={f.min} onChange={set('min')} /><TextField label="Maximum fee (₦)" value={f.max} onChange={set('max')} />
        <TextField label="Service fee (%)" value={f.service} onChange={set('service')} /><TextField label="Small order below (₦)" value={f.smallBelow} onChange={set('smallBelow')} />
        <TextField label="Small order fee (₦)" value={f.smallFee} onChange={set('smallFee')} />
      </div>
      <Button className="mt-3" onClick={() => run(() => client.call(client.api.PUT('/admin/pricing-rules', {
        body: { baseFee: kobo(f.base), perKm: kobo(f.perKm), minFee: kobo(f.min), maxFee: f.max ? kobo(f.max) : null, serviceFeeBps: Math.round(Number(f.service) * 100), smallOrderThreshold: kobo(f.smallBelow), smallOrderFee: kobo(f.smallFee) },
      })), 'Pricing saved.')}>Save pricing</Button>
    </Card>
  );
}

function Payments({ payments, run }: { payments: Schemas['PaymentSettings'] | null; run: Run }) {
  const { client } = useSession();
  const [sk, setSk] = useState('');
  const [pk, setPk] = useState('');
  const [codMax, setCodMax] = useState('20000');
  const [cod, setCod] = useState(true);
  useEffect(() => { if (payments) { setCod(payments.codEnabled); setCodMax(String(payments.codMaxOrder.amount / 100)); } }, [payments]);
  return (
    <Card title="Payments">
      <p className="mb-2 text-text">Paystack: {payments?.paystack.configured ? <Badge tone="success">connected ({payments.paystack.mode} mode)</Badge> : <Badge tone="warning">not connected</Badge>}</p>
      {payments?.paystack.webhookPath ? <p className="mb-2 text-sm text-text-muted">Set the webhook URL in your Paystack dashboard (Test mode) to https://your-api-domain{payments.paystack.webhookPath}</p> : null}
      <div className="flex flex-wrap items-end gap-3">
        <TextField label="Test secret key" type="password" autoComplete="off" value={sk} onChange={(e) => setSk(e.target.value.trim())} placeholder="sk_test_…" />
        <TextField label="Test public key" autoComplete="off" value={pk} onChange={(e) => setPk(e.target.value.trim())} placeholder="pk_test_…" />
        <Button disabled={!/^sk_(test|live)_/.test(sk) || !/^pk_(test|live)_/.test(pk)} onClick={() => run(async () => { await client.call(client.api.PUT('/admin/integrations/paystack', { body: { secretKey: sk, publicKey: pk } })); setSk(''); }, 'Paystack accepted the keys; saved (stored encrypted).')}>Save keys</Button>
      </div>
      <div className="mt-3 flex flex-wrap items-end gap-3">
        <label className="flex min-h-11 items-center gap-2 text-base text-text"><input type="checkbox" className="h-5 w-5" checked={cod} onChange={(e) => setCod(e.target.checked)} /> Cash on delivery</label>
        <TextField label="Largest cash order (₦)" value={codMax} onChange={(e) => setCodMax(e.target.value)} />
        <Button variant="secondary" onClick={() => run(() => client.call(client.api.PUT('/admin/payments/settings', { body: { codEnabled: cod, codMaxOrder: kobo(codMax) } })), 'Cash on delivery saved.')}>Save</Button>
      </div>
    </Card>
  );
}

function Dispatch({ d, run }: { d: Schemas['DispatchSettings']; run: Run }) {
  const { client } = useSession();
  const [f, setF] = useState({ timeout: String(d.offerTimeoutS), radius: String(d.baseRadiusM / 1000), float: String(d.cashFloatCap.amount / 100), base: String(d.courierBase.amount / 100), perKm: String(d.courierPerKm.amount / 100), min: String(d.courierMinimum.amount / 100), commission: String(d.commissionBps / 100) });
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  return (
    <Card title="Dispatch and rider pay">
      <div className="grid gap-3 sm:grid-cols-4">
        <TextField label="Offer timeout (s)" value={f.timeout} onChange={set('timeout')} /><TextField label="Search radius (km)" value={f.radius} onChange={set('radius')} />
        <TextField label="Rider cash limit (₦)" value={f.float} onChange={set('float')} /><TextField label="Commission (%)" value={f.commission} onChange={set('commission')} />
        <TextField label="Rider pay: base (₦)" value={f.base} onChange={set('base')} /><TextField label="Rider pay: per km (₦)" value={f.perKm} onChange={set('perKm')} />
        <TextField label="Rider pay: minimum (₦)" value={f.min} onChange={set('min')} />
      </div>
      <Button className="mt-3" onClick={() => run(() => client.call(client.api.PUT('/admin/dispatch/settings', {
        body: {
          offerTimeoutS: Number(f.timeout), baseRadiusM: Math.round(Number(f.radius) * 1000), maxActiveJobs: d.maxActiveJobs, locationFreshS: d.locationFreshS, alertAfterOffers: d.alertAfterOffers,
          cashFloatCap: kobo(f.float), courierBase: kobo(f.base), courierPerKm: kobo(f.perKm), courierPerMinute: d.courierPerMinute.amount, courierMinimum: kobo(f.min),
          commissionBps: Math.round(Number(f.commission) * 100), commissionVatBps: d.commissionVatBps,
        },
      })), 'Dispatch settings saved.')}>Save dispatch settings</Button>
    </Card>
  );
}
