'use client';

import type { Schemas } from '@trekk/api-client';
import { parseMajor } from '@trekk/domain';
import { Alert, Badge, Button, Card, TextField } from '@trekk/ui-web';
import { useCallback, useEffect, useState } from 'react';
import { describe, money } from '@/lib/console';
import { useSession } from '@/lib/session';

type Courier = Schemas['CourierProfile'];

export default function CouriersPage() {
  const { client } = useSession();
  const [list, setList] = useState<Courier[]>([]);
  const [notice, setNotice] = useState<{ tone: 'success' | 'danger'; text: string } | null>(null);
  const load = useCallback(async () => {
    try { setList((await client.call(client.api.GET('/admin/couriers', { params: { query: {} } }))).data); } catch (e) { setNotice({ tone: 'danger', text: describe(e) }); }
  }, [client]);
  useEffect(() => { void load(); }, [load]);
  const order = { applied: 0, approved: 1, suspended: 2, rejected: 3 } as const;
  const sorted = [...list].sort((a, b) => order[a.status] - order[b.status]);
  return (
    <div className="flex flex-col gap-4">
      <h1 className="text-2xl font-bold text-text">Riders</h1>
      {notice ? <Alert tone={notice.tone}>{notice.text}</Alert> : null}
      {sorted.map((c) => <CourierRow key={c.id} c={c} onDone={(text, tone = 'success') => { setNotice({ tone, text }); void load(); }} />)}
    </div>
  );
}

function CourierRow({ c, onDone }: { c: Courier; onDone: (text: string, tone?: 'success' | 'danger') => void }) {
  const { client } = useSession();
  const [reason, setReason] = useState('');
  const [cash, setCash] = useState('');
  const [busy, setBusy] = useState(false);
  const decide = async (status: 'approved' | 'rejected' | 'suspended') => {
    setBusy(true);
    try {
      await client.call(client.api.POST('/admin/couriers/{id}/status', { params: { path: { id: c.id } }, body: { status, ...(reason.trim() ? { reason: reason.trim() } : {}) } }));
      onDone(`${c.fullName}: ${status}.`);
    } catch (e) { onDone(describe(e), 'danger'); } finally { setBusy(false); }
  };
  const remit = async () => {
    setBusy(true);
    try {
      await client.call(client.api.POST('/admin/couriers/{id}/cash-remittances', { params: { path: { id: c.id } }, body: { amount: parseMajor(cash, 'NGN').amount, method: 'bank_transfer' } }));
      setCash('');
      onDone(`Cash hand-in recorded for ${c.fullName}.`);
    } catch (e) { onDone(describe(e), 'danger'); } finally { setBusy(false); }
  };
  return (
    <Card as="article">
      <div className="flex flex-col gap-2" aria-label={`Rider ${c.fullName}`}>
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-lg font-semibold text-text">{c.fullName}</span>
          <Badge tone={c.status === 'approved' ? 'success' : c.status === 'applied' ? 'info' : 'warning'}>{c.status}</Badge>
          <Badge tone={c.kycStatus === 'verified' ? 'success' : 'danger'}>ID check: {c.kycStatus}</Badge>
          {c.online ? <Badge tone="brand">online</Badge> : null}
        </div>
        <p className="text-sm text-text-muted">{c.vehicleType}{c.plateNumber ? ` ${c.plateNumber}` : ''} · {c.city.name} · NIN •••{c.ninLast4} · bank {c.bank.code} •••{c.bank.accountLast4} · cash held {money(c.cashHeld)} of {money(c.cashFloatCap)}</p>
        {c.decisionReason ? <p className="text-sm text-text-muted">Reason: {c.decisionReason}</p> : null}
        <div className="flex flex-wrap items-end gap-2">
          {c.status !== 'approved' ? <Button loading={busy} onClick={() => decide('approved')}>Approve</Button> : null}
          <TextField label="Reason (to reject or suspend)" value={reason} onChange={(e) => setReason(e.target.value)} />
          {c.status === 'applied' ? <Button variant="secondary" disabled={reason.trim().length < 3} loading={busy} onClick={() => decide('rejected')}>Reject</Button> : null}
          {c.status === 'approved' ? <Button variant="danger" disabled={reason.trim().length < 3} loading={busy} onClick={() => decide('suspended')}>Suspend</Button> : null}
        </div>
        {c.cashHeld.amount > 0 ? (
          <div className="flex flex-wrap items-end gap-2">
            <TextField label="Cash handed in (₦)" inputMode="decimal" value={cash} onChange={(e) => setCash(e.target.value)} />
            <Button variant="secondary" disabled={!cash} loading={busy} onClick={remit}>Record cash hand-in</Button>
          </div>
        ) : null}
      </div>
    </Card>
  );
}
