'use client';

import type { Schemas } from '@trekk/api-client';
import { Alert, Badge, Card, EmptyState } from '@trekk/ui-web';
import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { describe, money } from '@/lib/console';
import { useSession } from '@/lib/session';

type Live = Schemas['OpsLive'];

/** Ops live board: late orders first, everything active, and the riders online. Refreshes every 10 s. */
export default function LivePage() {
  const { client } = useSession();
  const [live, setLive] = useState<Live | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    try { setLive(await client.call(client.api.GET('/admin/ops/live'))); setError(null); } catch (e) { setError(describe(e, 'Could not load the live board.')); }
  }, [client]);
  useEffect(() => { void load(); const t = setInterval(load, 10_000); return () => clearInterval(t); }, [load]);

  const orders = [...(live?.orders ?? [])].sort((a, b) => Number(!!b.delayed) - Number(!!a.delayed) || b.ageMinutes - a.ageMinutes);
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-3">
        <h1 className="text-2xl font-bold text-text">Live operations</h1>
        {live ? <Badge tone={live.delayedCount ? 'danger' : 'success'}>{live.delayedCount ? `${live.delayedCount} delayed` : 'Nothing delayed'}</Badge> : null}
      </div>
      {error ? <Alert tone="danger">{error}</Alert> : null}
      <div className="grid gap-4 lg:grid-cols-[2fr_1fr]">
        <Card title={`Active orders (${orders.length})`}>
          {live && !orders.length ? <EmptyState title="No active orders" /> : null}
          <ul className="flex flex-col divide-y divide-border">
            {orders.map((o) => (
              <li key={o.id} className="flex flex-col gap-1 py-3">
                <div className="flex flex-wrap items-center gap-2">
                  <Link href={`/admin/orders/${o.id}`} className="text-lg font-bold text-link underline">#{o.number}</Link>
                  <span className="text-text">{o.merchant} · {o.branch}</span>
                  <Badge>{o.stage.replace(/_/g, ' ')}</Badge>
                  {o.delayed ? <Badge tone="danger">{o.delayed}</Badge> : null}
                </div>
                <p className="text-sm text-text-muted">
                  {o.ageMinutes} min · {o.paymentMethod === 'cod' ? 'Cash' : 'Card'} {money(o.total)}
                  {o.delivery ? ` · ${o.delivery.courierName ? `Rider ${o.delivery.courierName}` : `No rider (${o.delivery.failedOffers} refused)`}` : ''}
                </p>
              </li>
            ))}
          </ul>
        </Card>
        <Card title={`Riders online (${live?.couriers.length ?? 0})`}>
          <ul className="flex flex-col divide-y divide-border">
            {(live?.couriers ?? []).map((c) => (
              <li key={c.id} className="flex flex-col py-2">
                <span className="font-semibold text-text">{c.name}</span>
                <span className="text-sm text-text-muted">
                  {c.vehicleType} · {c.activeJobs ? `${c.activeJobs} job` : 'free'} · {c.location ? `seen ${c.location.ageSeconds}s ago` : 'no position'}
                </span>
              </li>
            ))}
          </ul>
          <p className="mt-2 text-sm text-text-muted">A live map comes with the Google Maps key.</p>
        </Card>
      </div>
    </div>
  );
}
