'use client';

import type { Schemas } from '@trekk/api-client';
import { Alert, Badge, Button, Card, TextField } from '@trekk/ui-web';
import { useCallback, useEffect, useState } from 'react';
import { describe } from '@/lib/console';
import { useSession } from '@/lib/session';

type Store = Schemas['AdminMerchant'];

export default function StoresPage() {
  const { client } = useSession();
  const [list, setList] = useState<Store[]>([]);
  const [notice, setNotice] = useState<{ tone: 'success' | 'danger'; text: string } | null>(null);
  const load = useCallback(async () => {
    try { setList((await client.call(client.api.GET('/admin/merchants', { params: { query: {} } }))).data); } catch (e) { setNotice({ tone: 'danger', text: describe(e) }); }
  }, [client]);
  useEffect(() => { void load(); }, [load]);
  const rank = { pending: 0, draft: 1, approved: 2, suspended: 3 } as const;
  return (
    <div className="flex flex-col gap-4">
      <h1 className="text-2xl font-bold text-text">Stores</h1>
      {notice ? <Alert tone={notice.tone}>{notice.text}</Alert> : null}
      {[...list].sort((a, b) => rank[a.status] - rank[b.status]).map((m) => <StoreRow key={m.id} m={m} onDone={(text, tone = 'success') => { setNotice({ tone, text }); void load(); }} />)}
    </div>
  );
}

function StoreRow({ m, onDone }: { m: Store; onDone: (text: string, tone?: 'success' | 'danger') => void }) {
  const { client } = useSession();
  const [reason, setReason] = useState('');
  const [commission, setCommission] = useState('');
  const [busy, setBusy] = useState(false);
  const setStatus = async (status: 'approved' | 'suspended') => {
    setBusy(true);
    try {
      await client.call(client.api.POST('/admin/merchants/{id}/status', { params: { path: { id: m.id } }, body: { status, reason: reason.trim() || (status === 'approved' ? 'Checks passed' : '') } }));
      onDone(`${m.brandName}: ${status}.`);
    } catch (e) { onDone(describe(e), 'danger'); } finally { setBusy(false); }
  };
  const saveCommission = async () => {
    setBusy(true);
    try {
      await client.call(client.api.PUT('/admin/merchants/{id}/commission', { params: { path: { id: m.id } }, body: { commissionBps: commission.trim() === '' ? null : Math.round(Number(commission) * 100) } }));
      onDone(`Commission saved for ${m.brandName}.`);
    } catch (e) { onDone(describe(e), 'danger'); } finally { setBusy(false); }
  };
  return (
    <Card as="article">
      <div className="flex flex-col gap-2" aria-label={`Store ${m.brandName}`}>
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-lg font-semibold text-text">{m.brandName}</span>
          <Badge tone={m.status === 'approved' ? 'success' : m.status === 'pending' ? 'info' : 'warning'}>{m.status === 'pending' ? 'waiting for approval' : m.status}</Badge>
          <Badge>{m.category}</Badge>
        </div>
        <p className="text-sm text-text-muted">{m.legalName ?? '—'} · CAC {m.cacNumber ?? 'missing'} · {m.branchCount} branch{m.branchCount === 1 ? '' : 'es'}</p>
        <div className="flex flex-wrap items-end gap-2">
          {m.status !== 'approved' ? <Button loading={busy} onClick={() => setStatus('approved')}>Approve {m.brandName}</Button> : null}
          {m.status === 'approved' ? (
            <>
              <TextField label="Reason to suspend" value={reason} onChange={(e) => setReason(e.target.value)} />
              <Button variant="danger" disabled={reason.trim().length < 3} loading={busy} onClick={() => setStatus('suspended')}>Suspend</Button>
            </>
          ) : null}
          <TextField label="Commission % (empty: default)" inputMode="decimal" value={commission} onChange={(e) => setCommission(e.target.value)} />
          <Button variant="secondary" loading={busy} onClick={saveCommission}>Save commission</Button>
        </div>
      </div>
    </Card>
  );
}
