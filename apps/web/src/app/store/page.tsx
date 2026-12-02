'use client';

import type { Schemas } from '@trekk/api-client';
import { Alert, Badge, Button, Card, EmptyState, StatusBadge, TextField } from '@trekk/ui-web';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSession } from '@/lib/session';
import { describe, money, useStore } from './store-context';

type Order = Schemas['Order'];
type Product = Schemas['ManagedProduct'];

const ACTIVE: Order['status'][] = ['ORDER_PLACED', 'MERCHANT_ACCEPTED', 'PREPARING', 'READY_FOR_PICKUP'];
const PREP_CHOICES = [10, 15, 20, 30, 45];
const COURIER_TEXT: Record<string, string> = {
  COURIER_ASSIGNMENT_PENDING: 'Finding a rider',
  COURIER_ASSIGNED: 'Rider on the way',
  COURIER_ARRIVED_AT_PICKUP: 'Rider is here',
  IN_TRANSIT: 'Picked up',
  DELIVERED: 'Delivered',
};

/** A loud, repeating two-tone alert (PRD J2). Browsers only allow sound after the user has interacted with the page. */
function useAlarm(active: boolean, enabled: boolean) {
  const ctx = useRef<AudioContext | null>(null);
  useEffect(() => {
    if (!active || !enabled) return;
    const beep = () => {
      ctx.current ??= new AudioContext();
      const c = ctx.current;
      for (const [i, f] of [880, 660, 880].entries()) {
        const o = c.createOscillator(); const g = c.createGain();
        o.frequency.value = f; o.type = 'square'; g.gain.value = 0.15;
        o.connect(g).connect(c.destination);
        o.start(c.currentTime + i * 0.25); o.stop(c.currentTime + i * 0.25 + 0.2);
      }
    };
    beep();
    const t = setInterval(beep, 3000);
    return () => clearInterval(t);
  }, [active, enabled]);
}

export default function OrdersPage() {
  const { client } = useSession();
  const { merchant, branch } = useStore();
  const [orders, setOrders] = useState<Order[]>([]);
  const [menu, setMenu] = useState<Product[]>([]);
  const [sound, setSound] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);

  const load = useCallback(async () => {
    if (!branch) return;
    try {
      const r = await client.call(client.api.GET('/merchant/orders', { params: { query: { branchId: branch.id, limit: 50 } } }));
      setOrders(r.data.filter((o) => ACTIVE.includes(o.status)));
      setError(null);
    } catch (e) {
      setError(describe(e, 'Could not load orders.'));
    } finally {
      setLoaded(true);
    }
  }, [client, branch]);

  useEffect(() => {
    void load();
    const t = setInterval(load, 5000);
    return () => clearInterval(t);
  }, [load]);

  useEffect(() => {
    if (merchant) client.call(client.api.GET('/merchant/merchants/{id}/catalog', { params: { path: { id: merchant.id } } })).then((c) => setMenu(c.products)).catch(() => undefined);
  }, [client, merchant]);

  const waiting = orders.filter((o) => o.status === 'ORDER_PLACED');
  useAlarm(waiting.length > 0, sound);
  useEffect(() => {
    const base = 'Orders';
    if (!waiting.length) { document.title = base; return; }
    let on = false;
    const t = setInterval(() => { on = !on; document.title = on ? `(${waiting.length}) New order!` : base; }, 1000);
    return () => { clearInterval(t); document.title = base; };
  }, [waiting.length]);

  const replace = (o: Order) => setOrders((all) => all.map((x) => (x.id === o.id ? o : x)).filter((x) => ACTIVE.includes(x.status)));
  const columns = useMemo(() => [
    { title: 'New', list: waiting },
    { title: 'Preparing', list: orders.filter((o) => o.status === 'MERCHANT_ACCEPTED' || o.status === 'PREPARING') },
    { title: 'Ready for pickup', list: orders.filter((o) => o.status === 'READY_FOR_PICKUP') },
  ], [orders, waiting]);

  if (!merchant || !branch) return null;
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-3">
        <h2 className="text-2xl font-bold text-text">Orders</h2>
        {waiting.length ? <Badge tone="danger">{waiting.length} waiting</Badge> : null}
        <div className="ml-auto">
          <Button variant={sound ? 'secondary' : 'primary'} onClick={() => setSound((s) => !s)} aria-pressed={sound}>
            {sound ? 'Sound on' : 'Turn on order sound'}
          </Button>
        </div>
      </div>
      {!sound ? <Alert tone="warning">Turn on the order sound so you hear new orders. Keep this page open on the store tablet.</Alert> : null}
      {error ? <Alert tone="danger">{error}</Alert> : null}
      {loaded && !orders.length ? <EmptyState title="No orders right now" description="New orders appear here within a few seconds, with a sound." /> : null}
      <div className="grid gap-4 lg:grid-cols-3">
        {columns.map((col) => (
          <section key={col.title} aria-label={col.title} className="flex flex-col gap-3">
            <h3 className="text-lg font-semibold text-text">{col.title} ({col.list.length})</h3>
            {col.list.map((o) => <OrderCard key={o.id} order={o} menu={menu} onChange={replace} onGone={load} defaultPrep={branch.prepTimeMin} />)}
          </section>
        ))}
      </div>
    </div>
  );
}

function OrderCard({ order: o, menu, onChange, onGone, defaultPrep }: { order: Order; menu: Product[]; onChange: (o: Order) => void; onGone: () => void; defaultPrep: number }) {
  const { client } = useSession();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [prep, setPrep] = useState(defaultPrep);
  const [rejecting, setRejecting] = useState<'merchant_reject' | 'merchant_cancel' | null>(null);
  const [reason, setReason] = useState('');
  const [editing, setEditing] = useState<string | null>(null);

  const act = async (key: string, fn: () => Promise<Order>) => {
    setBusy(key); setError(null);
    try {
      onChange(await fn());
    } catch (e) {
      setError(describe(e));
      onGone();
    } finally {
      setBusy(null);
    }
  };
  const transition = (event: Schemas['MerchantOrderTransition']['event'], extra: { reason?: string; prepTimeMin?: number } = {}) =>
    act(event, () => client.call(client.api.POST('/merchant/orders/{id}/transition', { params: { path: { id: o.id } }, body: { event, ...extra } })));
  const unavailable = (itemId: string, action: 'refund' | 'substitute', substituteVariantId?: string) =>
    act(`item-${itemId}`, () => client.call(client.api.POST('/merchant/orders/{id}/items/{itemId}/unavailable', {
      params: { path: { id: o.id, itemId } }, body: { action, ...(substituteVariantId ? { substituteVariantId } : {}) },
    }))).then(() => setEditing(null));

  const job = o.courierJob;
  const isNew = o.status === 'ORDER_PLACED';
  return (
    <Card as="article">
      <div className="flex flex-col gap-3" aria-label={`Order ${o.number}`}>
        <div className="flex items-center justify-between gap-2">
          <span className="text-xl font-bold text-text">#{o.number}</span>
          <StatusBadge kind="order" status={o.status} />
        </div>
        <ul className="flex flex-col gap-2">
          {o.items.map((i) => (
            <li key={i.id} className="flex flex-col gap-1">
              <div className="flex justify-between gap-2">
                <span className={`text-base ${i.status === 'removed' ? 'text-text-muted line-through' : 'text-text'}`}>
                  <strong>{i.quantity} ×</strong> {i.name}{i.options.length ? ` (${i.options.join(', ')})` : ''}
                </span>
                <span className="text-text-muted">{money(i.lineTotal)}</span>
              </div>
              {i.note ? <span className="text-sm text-text-muted">Note: {i.note}</span> : null}
              {i.status === 'substituted' ? <span className="text-sm text-text">Replaced with {i.substituteName}</span> : null}
              {i.status === 'removed' ? <span className="text-sm text-text-muted">Not available (refunded)</span> : null}
              {!isNew && i.status === 'ok' && o.status !== 'ORDER_PICKED_UP' ? (
                editing === i.id ? (
                  <ItemEditor
                    item={i} menu={menu} busy={busy === `item-${i.id}`}
                    onRefund={() => unavailable(i.id, 'refund')} onSubstitute={(v) => unavailable(i.id, 'substitute', v)} onCancel={() => setEditing(null)}
                  />
                ) : (
                  <button type="button" className="self-start text-sm font-semibold text-link underline" onClick={() => setEditing(i.id)}>
                    Item not available
                  </button>
                )
              ) : null}
            </li>
          ))}
        </ul>
        <div className="flex justify-between border-t border-border pt-2 text-text">
          <span>{o.payment?.method === 'cod' ? 'Cash on delivery' : 'Paid by card'}</span>
          <strong>{money(o.amountDue)}</strong>
        </div>
        {o.instructions ? <p className="text-sm text-text-muted">Customer note: {o.instructions}</p> : null}
        {job && !isNew ? (
          <div className="rounded-md bg-surface-sunken p-3 text-text">
            <p className="font-semibold">{job.courier ? `${job.courier.firstName} · ${job.courier.vehicleType}${job.courier.plateNumber ? ` ${job.courier.plateNumber}` : ''}` : 'Rider'}: {COURIER_TEXT[job.status] ?? job.status}</p>
            {job.pickupCode ? <p>Order code for the rider: <span className="text-xl font-bold tracking-widest" aria-label={`Order code ${job.pickupCode.split('').join(' ')}`}>{job.pickupCode}</span></p> : null}
          </div>
        ) : null}
        {error ? <Alert tone="danger">{error}</Alert> : null}

        {isNew && !rejecting ? (
          <>
            <label className="flex flex-col gap-1 text-sm font-medium text-text">
              Ready in
              <select className="min-h-11 rounded-md border border-border-strong bg-surface px-3 text-base" value={prep} onChange={(e) => setPrep(Number(e.target.value))}>
                {[...new Set([defaultPrep, ...PREP_CHOICES])].sort((a, b) => a - b).map((m) => <option key={m} value={m}>{m} minutes</option>)}
              </select>
            </label>
            <Button size="lg" fullWidth loading={busy === 'merchant_accept'} onClick={() => transition('merchant_accept', { prepTimeMin: prep })}>Accept order #{o.number}</Button>
            <Button variant="ghost" fullWidth onClick={() => setRejecting('merchant_reject')}>Reject</Button>
          </>
        ) : null}
        {rejecting ? (
          <div className="flex flex-col gap-2">
            <TextField label="Reason (the customer sees it)" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. Out of jollof rice" />
            <Button variant="danger" fullWidth disabled={reason.trim().length < 3} loading={busy === rejecting} onClick={() => transition(rejecting, { reason: reason.trim() })}>
              {rejecting === 'merchant_reject' ? 'Reject order' : 'Cancel order'} (full refund)
            </Button>
            <Button variant="ghost" fullWidth onClick={() => setRejecting(null)}>Back</Button>
          </div>
        ) : null}
        {o.status === 'MERCHANT_ACCEPTED' && !rejecting ? <Button fullWidth loading={busy === 'start_preparing'} onClick={() => transition('start_preparing')}>Start preparing</Button> : null}
        {o.status === 'PREPARING' && !rejecting ? <Button fullWidth loading={busy === 'mark_ready'} onClick={() => transition('mark_ready')}>Ready for pickup</Button> : null}
        {!isNew && !rejecting && o.status !== 'ORDER_PICKED_UP' ? <Button variant="ghost" fullWidth onClick={() => setRejecting('merchant_cancel')}>Cancel order</Button> : null}
      </div>
    </Card>
  );
}

function ItemEditor({ item, menu, busy, onRefund, onSubstitute, onCancel }: {
  item: Order['items'][number]; menu: Product[]; busy: boolean; onRefund: () => void; onSubstitute: (variantId: string) => void; onCancel: () => void;
}) {
  // Same-or-cheaper items from the menu (the API checks again).
  const unit = item.lineTotal.amount / item.quantity;
  const options = menu.flatMap((p) => p.active ? p.variants.filter((v) => v.active && v.price.amount <= unit).map((v) => ({
    id: v.id, label: `${p.name}${v.name !== 'Regular' ? ` (${v.name})` : ''} · ${money(v.price)}`,
  })) : []).filter((o) => !item.name.startsWith(o.label.split(' · ')[0]!));
  const [choice, setChoice] = useState('');
  return (
    <div className="flex flex-col gap-2 rounded-md border border-border p-3">
      <Button variant="secondary" loading={busy} onClick={onRefund}>Remove it and refund the customer</Button>
      <label className="flex flex-col gap-1 text-sm font-medium text-text">
        Or send instead (same price or cheaper)
        <select className="min-h-11 rounded-md border border-border-strong bg-surface px-3 text-base" value={choice} onChange={(e) => setChoice(e.target.value)}>
          <option value="">Choose an item…</option>
          {options.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
        </select>
      </label>
      <Button disabled={!choice} loading={busy} onClick={() => onSubstitute(choice)}>Send the replacement</Button>
      <Button variant="ghost" onClick={onCancel}>Keep the item</Button>
    </div>
  );
}
