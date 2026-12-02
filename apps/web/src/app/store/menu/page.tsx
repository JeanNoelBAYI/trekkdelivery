'use client';

import type { Schemas } from '@trekk/api-client';
import { parseMajor } from '@trekk/domain';
import { Alert, Badge, Button, Card, TextField } from '@trekk/ui-web';
import { useCallback, useEffect, useState } from 'react';
import { useSession } from '@/lib/session';
import { describe, money, useStore } from '../store-context';

type Managed = Schemas['ManagedCatalog'];
type Product = Schemas['ManagedProduct'];
type ImportResult = Schemas['CatalogImportResult'];

const SAMPLE = 'category,name,variant,price,description,available\nRice,Jollof rice,Regular,2500,Party jollof,yes\nRice,Jollof rice,Large,4000,,yes\nDrinks,Zobo,,800,,yes\n';

export default function MenuPage() {
  const { client } = useSession();
  const { merchant, branch } = useStore();
  const [menu, setMenu] = useState<Managed | null>(null);
  const [soldOut, setSoldOut] = useState<Set<string>>(new Set());
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!merchant || !branch) return;
    try {
      const [m, live] = await Promise.all([
        client.call(client.api.GET('/merchant/merchants/{id}/catalog', { params: { path: { id: merchant.id } } })),
        client.call(client.api.GET('/branches/{id}/catalog', { params: { path: { id: branch.id } } })).catch(() => null),
      ]);
      setMenu(m);
      const out = new Set<string>();
      for (const c of live?.categories ?? []) for (const p of c.products) for (const v of p.variants) if (!v.available) out.add(v.id);
      setSoldOut(out);
    } catch (e) {
      setError(describe(e, 'Could not load the menu.'));
    }
  }, [client, merchant, branch]);
  useEffect(() => { void load(); }, [load]);

  if (!merchant || !branch) return null;
  const categories = new Map((menu?.categories ?? []).map((c) => [c.id, c.name]));
  const groups = new Map<string, Product[]>();
  for (const p of menu?.products ?? []) {
    const k = (p.categoryId && categories.get(p.categoryId)) || 'Other';
    groups.set(k, [...(groups.get(k) ?? []), p]);
  }

  return (
    <div className="grid gap-6 lg:grid-cols-[2fr_1fr]">
      <div className="flex flex-col gap-4">
        <h2 className="text-2xl font-bold text-text">Menu</h2>
        {error ? <Alert tone="danger">{error}</Alert> : null}
        {menu && !menu.products.length ? <Alert tone="info">Your menu is empty. Add products on the right, or import a CSV file.</Alert> : null}
        {[...groups].map(([name, products]) => (
          <Card key={name} title={name}>
            <ul className="flex flex-col divide-y divide-border">
              {products.map((p) => <ProductRow key={p.id} product={p} branchId={branch.id} soldOut={soldOut} onChanged={load} />)}
            </ul>
          </Card>
        ))}
      </div>
      <div className="flex flex-col gap-4">
        <AddProduct merchantId={merchant.id} categories={menu?.categories ?? []} onAdded={load} />
        <CsvImport merchantId={merchant.id} onImported={load} />
      </div>
    </div>
  );
}

function ProductRow({ product: p, branchId, soldOut, onChanged }: { product: Product; branchId: string; soldOut: Set<string>; onChanged: () => void }) {
  const { client } = useSession();
  const [prices, setPrices] = useState<Record<string, string>>(() => Object.fromEntries(p.variants.map((v) => [v.id, String(v.price.amount / 100)])));
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const changed = p.variants.some((v) => prices[v.id] !== String(v.price.amount / 100));

  const savePrices = async () => {
    setBusy('price'); setError(null);
    try {
      await client.call(client.api.PATCH('/merchant/products/{id}', {
        params: { path: { id: p.id } },
        body: { variants: p.variants.map((v) => ({ id: v.id, name: v.name, price: parseMajor(prices[v.id]!.replace(/,/g, ''), v.price.currency).amount, sku: v.sku, barcode: v.barcode, active: v.active })) },
      }));
      onChanged();
    } catch (e) {
      setError(e instanceof Error && !('code' in e) ? 'Enter prices as numbers, e.g. 2500 or 2500.50' : describe(e));
    } finally {
      setBusy(null);
    }
  };
  const toggle = async (variantId: string, available: boolean) => {
    setBusy(variantId); setError(null);
    try {
      await client.call(client.api.PUT('/merchant/branches/{id}/inventory/{variantId}', { params: { path: { id: branchId, variantId } }, body: { available } }));
      onChanged();
    } catch (e) {
      setError(describe(e));
    } finally {
      setBusy(null);
    }
  };

  return (
    <li className="flex flex-col gap-2 py-3">
      <div className="flex items-center gap-2">
        <span className="font-semibold text-text">{p.name}</span>
        {!p.active ? <Badge>Hidden</Badge> : null}
      </div>
      {p.variants.filter((v) => v.active).map((v) => {
        const out = soldOut.has(v.id);
        return (
          <div key={v.id} className="flex flex-wrap items-end gap-3">
            <TextField
              label={`${v.name} price (₦)`} inputMode="decimal" className="w-36" value={prices[v.id] ?? ''}
              onChange={(e) => setPrices((x) => ({ ...x, [v.id]: e.target.value }))}
            />
            <Button variant={out ? 'primary' : 'secondary'} loading={busy === v.id} onClick={() => toggle(v.id, out)} aria-pressed={out}>
              {out ? `${p.name} ${v.name === 'Regular' ? '' : `(${v.name}) `}is sold out: make available` : `Mark ${p.name}${v.name === 'Regular' ? '' : ` (${v.name})`} sold out`}
            </Button>
          </div>
        );
      })}
      {changed ? <Button className="self-start" loading={busy === 'price'} onClick={savePrices}>Save prices for {p.name}</Button> : null}
      {error ? <Alert tone="danger">{error}</Alert> : null}
    </li>
  );
}

function AddProduct({ merchantId, categories, onAdded }: { merchantId: string; categories: Managed['categories']; onAdded: () => void }) {
  const { client } = useSession();
  const [name, setName] = useState('');
  const [price, setPrice] = useState('');
  const [category, setCategory] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ tone: 'success' | 'danger'; text: string } | null>(null);
  const add = async () => {
    setBusy(true); setMsg(null);
    try {
      let categoryId: string | null = categories.find((c) => c.name.toLowerCase() === category.trim().toLowerCase())?.id ?? null;
      if (!categoryId && category.trim()) categoryId = (await client.call(client.api.POST('/merchant/merchants/{id}/categories', { params: { path: { id: merchantId } }, body: { name: category.trim(), sort: 0 } }))).id;
      await client.call(client.api.POST('/merchant/merchants/{id}/products', {
        params: { path: { id: merchantId } },
        body: { name: name.trim(), categoryId, variants: [{ name: 'Regular', price: parseMajor(price.replace(/,/g, ''), 'NGN').amount, active: true }] },
      }));
      setMsg({ tone: 'success', text: `${name.trim()} added.` });
      setName(''); setPrice('');
      onAdded();
    } catch (e) {
      setMsg({ tone: 'danger', text: describe(e, 'Could not add the product.') });
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card title="Add a product">
      <div className="flex flex-col gap-3">
        <TextField label="Name" value={name} onChange={(e) => setName(e.target.value)} />
        <TextField label="Price (₦)" inputMode="decimal" value={price} onChange={(e) => setPrice(e.target.value)} />
        <TextField label="Category" value={category} onChange={(e) => setCategory(e.target.value)} list="categories" hint="Pick one or type a new one" />
        <datalist id="categories">{categories.map((c) => <option key={c.id} value={c.name} />)}</datalist>
        {msg ? <Alert tone={msg.tone}>{msg.text}</Alert> : null}
        <Button loading={busy} disabled={name.trim().length < 2 || !/^\d[\d,]*(\.\d{1,2})?$/.test(price.trim())} onClick={add}>Add product</Button>
      </div>
    </Card>
  );
}

function CsvImport({ merchantId, onImported }: { merchantId: string; onImported: () => void }) {
  const { client } = useSession();
  const [csv, setCsv] = useState('');
  const [result, setResult] = useState<ImportResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (dryRun: boolean) => {
    setBusy(true); setError(null);
    try {
      const r = await client.call(client.api.POST('/merchant/merchants/{id}/catalog/import', { params: { path: { id: merchantId } }, body: { csv, dryRun } }));
      setResult(r);
      if (!dryRun && !r.errors.length) { onImported(); setCsv(''); }
    } catch (e) {
      setError(describe(e, 'Could not read the file.'));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card title="Import from a spreadsheet (CSV)">
      <div className="flex flex-col gap-3">
        <p className="text-sm text-text-muted">Columns: category, name, variant, price, description, available. Rows with the same name become sizes of one product. Existing products are updated, nothing is deleted.</p>
        <label className="flex flex-col gap-1 text-sm font-medium text-text">
          CSV file
          <input type="file" accept=".csv,text/csv" className="text-base" onChange={async (e) => { const f = e.target.files?.[0]; if (f) { setCsv(await f.text()); setResult(null); } }} />
        </label>
        <label className="flex flex-col gap-1 text-sm font-medium text-text">
          Or paste it here
          <textarea className="min-h-32 rounded-md border border-border-strong bg-surface p-2 font-mono text-sm text-text" value={csv} onChange={(e) => { setCsv(e.target.value); setResult(null); }} placeholder={SAMPLE} />
        </label>
        {error ? <Alert tone="danger">{error}</Alert> : null}
        {result ? (
          result.errors.length ? (
            <Alert tone="danger" title={`${result.errors.length} problem${result.errors.length === 1 ? '' : 's'}: nothing was saved`}>
              <ul>{result.errors.slice(0, 10).map((e) => <li key={`${e.row}-${e.message}`}>Row {e.row}: {e.message}</li>)}</ul>
            </Alert>
          ) : (
            <Alert tone={result.dryRun ? 'info' : 'success'}>
              {result.dryRun ? 'Ready to import: ' : 'Imported: '}{result.productsCreated} new, {result.productsUpdated} updated, {result.categoriesCreated} new categor{result.categoriesCreated === 1 ? 'y' : 'ies'}.
            </Alert>
          )
        ) : null}
        <Button variant="secondary" loading={busy} disabled={!csv.trim()} onClick={() => run(true)}>Check the file</Button>
        <Button loading={busy} disabled={!result || !result.dryRun || result.errors.length > 0} onClick={() => run(false)}>Import</Button>
      </div>
    </Card>
  );
}
