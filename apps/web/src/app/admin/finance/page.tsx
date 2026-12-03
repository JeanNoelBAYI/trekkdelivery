'use client';

import type { Schemas } from '@trekk/api-client';
import { Alert, Badge, Button, Card, TextField } from '@trekk/ui-web';
import { useCallback, useEffect, useState } from 'react';
import { describe, money } from '@/lib/console';
import { useSession } from '@/lib/session';

type Batch = Schemas['PayoutBatch'];
const today = () => new Date(Date.now() + 3_600_000).toISOString().slice(0, 10);
const monthStart = () => `${today().slice(0, 8)}01`;

/** Finance: payout batches (maker-checker), the trial balance and reconciliation. */
export default function FinancePage() {
  const { client } = useSession();
  const [batches, setBatches] = useState<Schemas['PayoutBatchList']['data']>([]);
  const [open, setOpen] = useState<Batch | null>(null);
  const [trial, setTrial] = useState<{ balanced: boolean; totalDebit: { amount: number; currency: string } } | null>(null);
  const [recon, setRecon] = useState<Schemas['Reconciliation'] | null>(null);
  const [from, setFrom] = useState(monthStart());
  const [to, setTo] = useState(today());
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ tone: 'success' | 'danger' | 'info'; text: string } | null>(null);

  const load = useCallback(async () => {
    try {
      setBatches((await client.call(client.api.GET('/admin/finance/payout-batches'))).data);
      const tb = await client.call(client.api.GET('/admin/ledger/trial-balance'));
      setTrial({ balanced: tb.balanced, totalDebit: tb.totalDebit });
    } catch (e) { setNotice({ tone: 'danger', text: describe(e) }); }
  }, [client]);
  useEffect(() => { void load(); }, [load]);

  const run = async (key: string, fn: () => Promise<Batch | void>, ok: string) => {
    setBusy(key); setNotice(null);
    try { const b = await fn(); if (b) setOpen(b); await load(); setNotice({ tone: 'success', text: ok }); } catch (e) { setNotice({ tone: 'danger', text: describe(e) }); } finally { setBusy(null); }
  };

  return (
    <div className="flex flex-col gap-4">
      <h1 className="text-2xl font-bold text-text">Finance</h1>
      {notice ? <Alert tone={notice.tone}>{notice.text}</Alert> : null}
      <Card title="Payouts">
        <p className="text-text-muted">A batch freezes what each store or rider is owed (riders: earnings + tips − cash they hold). Another finance user approves it; then Paystack sends the transfers.</p>
        <div className="mt-3 flex flex-wrap gap-2">
          <Button loading={busy === 'merchant'} onClick={() => run('merchant', () => client.call(client.api.POST('/admin/finance/payout-batches', { body: { kind: 'merchant' } })), 'Store payout batch created: waiting for approval.')}>New store payout batch</Button>
          <Button loading={busy === 'courier'} onClick={() => run('courier', () => client.call(client.api.POST('/admin/finance/payout-batches', { body: { kind: 'courier' } })), 'Rider payout batch created: waiting for approval.')}>New rider payout batch</Button>
        </div>
        <table className="mt-4 w-full text-left text-sm text-text">
          <caption className="sr-only">Payout batches</caption>
          <thead><tr className="border-b border-border">{['Created', 'For', 'Payouts', 'Total', 'Status', ''].map((h) => <th key={h} scope="col" className="py-2 pr-3">{h}</th>)}</tr></thead>
          <tbody>
            {batches.map((b) => (
              <tr key={b.id} className="border-b border-border">
                <td className="py-2 pr-3">{new Date(b.createdAt).toLocaleString()}</td><td className="pr-3">{b.kind === 'merchant' ? 'Stores' : 'Riders'}</td>
                <td className="pr-3">{b.payouts}</td><td className="pr-3">{money(b.total)}</td><td className="pr-3"><Badge tone={b.status === 'completed' ? 'success' : b.status === 'draft' ? 'info' : 'neutral'}>{b.status}</Badge></td>
                <td><Button variant="ghost" size="sm" onClick={async () => setOpen(await client.call(client.api.GET('/admin/finance/payout-batches/{id}', { params: { path: { id: b.id } } })))}>Open</Button></td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
      {open ? (
        <Card title={`${open.kind === 'merchant' ? 'Store' : 'Rider'} batch · ${money(open.total)} · ${open.status}`}>
          <table className="w-full text-left text-sm text-text">
            <caption className="sr-only">Payouts in this batch</caption>
            <thead><tr className="border-b border-border">{['Name', 'Earnings', 'Tips', 'Cash netted', 'Pay', 'Bank', 'Status'].map((h) => <th key={h} scope="col" className="py-2 pr-3">{h}</th>)}</tr></thead>
            <tbody>
              {open.payouts.map((x) => (
                <tr key={x.id} className="border-b border-border">
                  <td className="py-2 pr-3">{x.name}</td><td className="pr-3">{money(x.earnings)}</td><td className="pr-3">{money(x.tips)}</td><td className="pr-3">{money(x.cashNetted)}</td>
                  <td className="pr-3 font-semibold">{money(x.amount)}</td><td className="pr-3">{x.bank ? `${x.bank.code} •••${x.bank.accountLast4}` : '—'}</td>
                  <td className="pr-3">{x.status}{x.failureReason ? ` (${x.failureReason})` : ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {open.status === 'draft' ? (
            <div className="mt-3 flex gap-2">
              <Button loading={busy === 'approve'} onClick={() => run('approve', () => client.call(client.api.POST('/admin/finance/payout-batches/{id}/approve', { params: { path: { id: open.id } } })), 'Approved: transfers sent to Paystack.')}>Approve and send</Button>
              <Button variant="ghost" loading={busy === 'cancel'} onClick={() => run('cancel', () => client.call(client.api.POST('/admin/finance/payout-batches/{id}/cancel', { params: { path: { id: open.id } } })), 'Batch cancelled.')}>Cancel batch</Button>
            </div>
          ) : null}
        </Card>
      ) : null}
      <Card title="Books">
        {trial ? <p className="text-text">Trial balance: {trial.balanced ? <Badge tone="success">balanced</Badge> : <Badge tone="danger">NOT balanced</Badge>} · total debits {money(trial.totalDebit)}</p> : null}
        <div className="mt-3 flex flex-wrap items-end gap-3">
          <TextField label="From" type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
          <TextField label="To" type="date" value={to} onChange={(e) => setTo(e.target.value)} />
          <Button variant="secondary" onClick={async () => { try { setRecon(await client.call(client.api.GET('/admin/finance/reconciliation', { params: { query: { from, to } } }))); } catch (e) { setNotice({ tone: 'danger', text: describe(e) }); } }}>Reconcile</Button>
        </div>
        {recon ? (
          <div className="mt-3">
            <p className="text-text">{recon.allMatch ? 'Records and ledger match.' : 'Differences found:'} Paystack balance per the ledger: {money(recon.pspClearingBalance)}</p>
            <ul className="text-text">{recon.lines.map((l) => <li key={l.name}>{l.name}: records {money(l.records)} · ledger {money(l.ledger)} {l.matches ? '✓' : `· difference ${money(l.difference)}`}</li>)}</ul>
          </div>
        ) : null}
      </Card>
    </div>
  );
}
