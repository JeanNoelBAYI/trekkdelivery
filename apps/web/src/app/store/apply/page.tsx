'use client';

import type { Schemas } from '@trekk/api-client';
import { Alert, Button, Card, TextField } from '@trekk/ui-web';
import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { useSession } from '@/lib/session';
import { describe, useStore } from '../store-context';

type Category = Schemas['MerchantApplicationInput']['category'];
const CATEGORIES: Array<[Category, string]> = [['food', 'Restaurant / food'], ['grocery', 'Grocery'], ['pharmacy', 'Pharmacy (OTC)'], ['retail', 'Shop']];

/** Self-service store application. The location comes from a delivery area (map pin with the Maps key, Phase 8). */
export default function ApplyPage() {
  const { client } = useSession();
  const { reload, merchants } = useStore();
  const router = useRouter();
  const [areas, setAreas] = useState<Schemas['DeliveryAreaList']['data']>([]);
  const [f, setF] = useState({ brandName: '', legalName: '', category: 'food' as Category, cacNumber: '', branchName: '', address: '', phone: '', area: '' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<Schemas['MerchantApplication'] | null>(null);
  useEffect(() => { client.call(client.api.GET('/geo/areas')).then((r) => setAreas(r.data)).catch(() => undefined); }, [client]);
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF((x) => ({ ...x, [k]: e.target.value }));

  const submit = async () => {
    const area = areas.find((a) => a.id === f.area);
    if (!area) return;
    setBusy(true); setError(null);
    try {
      const r = await client.call(client.api.POST('/merchant/applications', {
        body: {
          brandName: f.brandName.trim(), legalName: f.legalName.trim(), category: f.category, cacNumber: f.cacNumber.trim(),
          branch: { name: f.branchName.trim() || area.name, address: f.address.trim(), location: area.center, phone: f.phone.trim(), prepTimeMin: 20, minOrder: 0, deliveryRadiusM: 5000 },
        },
      }));
      // The store settings page shows the review checklist (from the API), so it survives reloads.
      setDone(r);
      window.localStorage.setItem('trekk.store.merchant', r.merchantId);
      await reload();
      router.push('/store/settings');
    } catch (e) {
      setError(describe(e, 'Could not send your application.'));
    } finally {
      setBusy(false);
    }
  };

  if (done) {
    return (
      <div className="mx-auto flex max-w-2xl flex-col gap-4">
        <Alert tone="success" title="Application received">Your store is in review. While you wait:</Alert>
        <ol className="list-decimal pl-6 text-text">{done.nextSteps.map((s) => <li key={s}>{s}</li>)}</ol>
        <Button onClick={() => router.push('/store/settings')}>Set up my store</Button>
      </div>
    );
  }
  return (
    <div className="mx-auto flex max-w-2xl flex-col gap-4">
      <h2 className="text-2xl font-bold text-text">Sell with us</h2>
      {merchants.length ? <Alert tone="info">You already manage a store. You can still apply for another one.</Alert> : null}
      <Card title="Your business">
        <div className="flex flex-col gap-3">
          <TextField label="Store name (what customers see)" value={f.brandName} onChange={set('brandName')} />
          <TextField label="Registered business name" value={f.legalName} onChange={set('legalName')} />
          <TextField label="CAC registration number" value={f.cacNumber} onChange={set('cacNumber')} placeholder="RC1234567 or BN1234567" />
          <label className="flex flex-col gap-1 text-sm font-medium text-text">Type of store
            <select className="min-h-11 rounded-md border border-border-strong bg-surface px-3 text-base" value={f.category} onChange={set('category')}>
              {CATEGORIES.map(([c, l]) => <option key={c} value={c}>{l}</option>)}
            </select>
          </label>
        </div>
      </Card>
      <Card title="Your store location">
        <div className="flex flex-col gap-3">
          <label className="flex flex-col gap-1 text-sm font-medium text-text">Area
            <select className="min-h-11 rounded-md border border-border-strong bg-surface px-3 text-base" value={f.area} onChange={set('area')}>
              <option value="">Choose your area…</option>
              {areas.map((a) => <option key={a.id} value={a.id}>{a.name}, {a.city.name}</option>)}
            </select>
          </label>
          <TextField label="Branch name" value={f.branchName} onChange={set('branchName')} placeholder="e.g. Admiralty Way" />
          <TextField label="Street address" value={f.address} onChange={set('address')} />
          <TextField label="Store phone" type="tel" value={f.phone} onChange={set('phone')} placeholder="0803 123 4567" />
        </div>
      </Card>
      {error ? <Alert tone="danger">{error}</Alert> : null}
      <Button loading={busy} disabled={f.brandName.trim().length < 2 || f.legalName.trim().length < 2 || !f.cacNumber.trim() || !f.area || f.address.trim().length < 5 || f.phone.trim().length < 7} onClick={submit}>
        Send application
      </Button>
    </div>
  );
}
