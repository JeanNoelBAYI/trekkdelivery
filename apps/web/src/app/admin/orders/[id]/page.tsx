'use client';

import type { Schemas } from '@trekk/api-client';
import { parseMajor } from '@trekk/domain';
import { Alert, Badge, Button, Card, StatusBadge, TextField } from '@trekk/ui-web';
import { useParams } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';
import { describe, money } from '@/lib/console';
import { useSession } from '@/lib/session';

type Order = Schemas['Order'];

/** One order for ops: what happened, who has it, and the interventions (reassign, cancel, refund). */
export default function OrderPage() {
  const { id } = useParams<{ id: string }>();
  const { client } = useSession();
  const [o, setO] = useState<Order | null>(null);
  const [couriers, setCouriers] = useState<Schemas['OpsLive']['couriers']>([]);
  const [deliveryId, setDeliveryId] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  const [courier, setCourier] = useState('');
  const [amount, setAmount] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ tone: 'success' | 'danger'; text: string } | null>(null);

  const load = useCallback(async () => {
    const [order, live] = await Promise.all([
      client.call(client.api.GET('/admin/orders/{id}', { params: { path: { id } } })),
      client.call(client.api.GET('/admin/ops/live')).catch(() => null),
    ]);
    setO(order);
    setCouriers(live?.couriers ?? []);
    setDeliveryId(live?.orders.find((x) => x.id === id)?.delivery?.id ?? null);
  }, [client, id]);
  useEffect(() => { void load().catch((e) => setNotice({ tone: 'danger', text: describe(e) })); }, [load]);

  const run = async (key: string, fn: () => Promise<unknown>, ok: string) => {
    setBusy(key); setNotice(null);
    try { await fn(); await load(); setNotice({ tone: 'success', text: ok }); setReason(''); } catch (e) { setNotice({ tone: 'danger', text: describe(e) }); } finally { setBusy(null); }
  };
  if (!o) return <p className="text-text-muted">Loading…</p>;
  const job = o.courierJob;
  const beforePickup = job && ['COURIER_ASSIGNMENT_PENDING', 'COURIER_ASSIGNED', 'COURIER_ARRIVED_AT_PICKUP'].includes(job.status);
  const reasonOk = reason.trim().length >= 3;

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-3">
        <h1 className="text-2xl font-bold text-text">Order #{o.number}</h1>
        <StatusBadge kind="order" status={o.status} />
      </div>
      {notice ? <Alert tone={notice.tone}>{notice.text}</Alert> : null}
      <div className="grid gap-4 lg:grid-cols-2">
        <Card title={`${o.merchant.brandName} · ${o.branch.name}`}>
          <ul className="text-text">{o.items.map((i) => <li key={i.id}>{i.quantity} × {i.name} {i.status !== 'ok' ? <Badge>{i.status}</Badge> : null}</li>)}</ul>
          <p className="mt-2 text-text">{o.payment?.method === 'cod' ? 'Cash on delivery' : `Card (${o.payment?.status})`} · due {money(o.amountDue)}{o.refund ? ` · refund ${o.refund.status} ${money(o.refund.amount)}` : ''}</p>
          <p className="text-sm text-text-muted">Deliver to {o.delivery.address.formatted}{o.delivery.address.landmark ? ` (${o.delivery.address.landmark})` : ''}</p>
          {o.cancelReason ? <p className="text-sm text-text-muted">Reason: {o.cancelReason}</p> : null}
        </Card>
        <Card title="Rider">
          {job ? (
            <>
              <p className="text-text">{job.courier ? `${job.courier.firstName} · ${job.courier.vehicleType}` : 'No rider yet'} · <span className="font-semibold">{job.status.replace(/_/g, ' ').toLowerCase()}</span></p>
              {job.location ? <p className="text-sm text-text-muted">Last seen {new Date(job.location.at).toLocaleTimeString()}</p> : null}
              {job.pickupCode ? <p className="text-sm text-text-muted">Pickup code {job.pickupCode}</p> : null}
            </>
          ) : <p className="text-text-muted">No courier job (not accepted, or closed).</p>}
        </Card>
      </div>
      <Card title="Timeline">
        <ol className="text-text">{o.history.map((h, i) => <li key={i}>{new Date(h.at).toLocaleTimeString()} · {h.status.replace(/_/g, ' ').toLowerCase()} ({h.actor})</li>)}</ol>
      </Card>
      <Card title="Step in">
        <div className="flex flex-col gap-3">
          <TextField label="Reason (recorded in the audit log)" value={reason} onChange={(e) => setReason(e.target.value)} />
          {beforePickup && deliveryId ? (
            <div className="flex flex-wrap items-end gap-3">
              <label className="flex flex-col gap-1 text-sm font-medium text-text">Give the job to
                <select className="min-h-11 rounded-md border border-border-strong bg-surface px-3 text-base" value={courier} onChange={(e) => setCourier(e.target.value)}>
                  <option value="">Automatic dispatch (next best rider)</option>
                  {couriers.filter((c) => !c.activeJobs).map((c) => <option key={c.id} value={c.id}>{c.name}{c.location ? ` (seen ${c.location.ageSeconds}s ago)` : ''}</option>)}
                </select>
              </label>
              <Button disabled={!reasonOk} loading={busy === 'reassign'} onClick={() => run('reassign', () => client.call(client.api.POST('/admin/dispatch/deliveries/{id}/reassign', {
                params: { path: { id: deliveryId } }, body: { reason: reason.trim(), ...(courier ? { courierId: courier } : {}) },
              })), courier ? 'Reassigned.' : 'Sent back to dispatch.')}>Reassign</Button>
            </div>
          ) : null}
          {['ORDER_PLACED', 'MERCHANT_ACCEPTED', 'PREPARING', 'READY_FOR_PICKUP', 'PAYMENT_CONFIRMED'].includes(o.status) ? (
            <Button variant="danger" disabled={!reasonOk} loading={busy === 'cancel'} onClick={() => run('cancel', () => client.call(client.api.POST('/admin/orders/{id}/cancel', { params: { path: { id } }, body: { reason: reason.trim() } })), 'Order cancelled; the customer is refunded.')}>
              Cancel the order (full refund)
            </Button>
          ) : null}
          {o.payment?.method === 'card' && ['DELIVERY_FAILED', 'DELIVERED', 'DISPUTED'].includes(o.status) ? (
            <div className="flex flex-wrap items-end gap-3">
              {o.status !== 'DELIVERY_FAILED' ? <TextField label="Amount to refund (₦)" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} /> : null}
              <Button variant="secondary" disabled={!reasonOk || (o.status !== 'DELIVERY_FAILED' && !amount)} loading={busy === 'refund'} onClick={() => run('refund', () => client.call(client.api.POST('/admin/orders/{id}/refund', {
                params: { path: { id } }, body: { reason: reason.trim(), ...(amount ? { amount: parseMajor(amount, 'NGN').amount } : {}) },
              })), 'Refund sent to Paystack.')}>{o.status === 'DELIVERY_FAILED' ? 'Refund in full' : 'Refund this amount'}</Button>
            </div>
          ) : null}
        </div>
      </Card>
    </div>
  );
}
