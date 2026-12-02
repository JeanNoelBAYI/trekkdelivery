'use client';

import type { Schemas } from '@trekk/api-client';
import { Alert, Button, Card, TextField } from '@trekk/ui-web';
import { useCallback, useEffect, useState } from 'react';
import { useSession } from '@/lib/session';
import { describe, money, useStore } from '../store-context';

type Statement = Schemas['MerchantStatement'];
const lagosToday = () => new Date(Date.now() + 3_600_000).toISOString().slice(0, 10);
const daysAgo = (n: number) => new Date(Date.now() + 3_600_000 - n * 86_400_000).toISOString().slice(0, 10);
const naira = (kobo: number) => (kobo / 100).toFixed(2);

function toCsv(s: Statement): string {
  const rows = [['date', 'order', 'payment', 'items', 'store_discount', 'commission_incl_vat', 'net'],
    ...s.lines.map((l) => [l.date.slice(0, 10), String(l.orderNumber), l.paymentMethod, naira(l.items.amount), naira(l.storeDiscount.amount), naira(l.commission.amount), naira(l.net.amount)]),
    ['total', String(s.totals.orders), '', naira(s.totals.items.amount), naira(s.totals.storeDiscount.amount), naira(s.totals.commission.amount), naira(s.totals.net.amount)]];
  return rows.map((r) => r.map((c) => (/[",\n]/.test(c) ? `"${c.replace(/"/g, '""')}"` : c)).join(',')).join('\n') + '\n';
}

export default function ReportsPage() {
  const { client } = useSession();
  const { merchant } = useStore();
  const [days, setDays] = useState(7);
  const [dash, setDash] = useState<Schemas['MerchantDashboard'] | null>(null);
  const [from, setFrom] = useState(daysAgo(30));
  const [to, setTo] = useState(lagosToday());
  const [statement, setStatement] = useState<Statement | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!merchant) return;
    client.call(client.api.GET('/merchant/merchants/{id}/dashboard', { params: { path: { id: merchant.id }, query: { days } } })).then(setDash).catch((e) => setError(describe(e)));
  }, [client, merchant, days]);
  const loadStatement = useCallback(async () => {
    if (!merchant) return;
    setError(null);
    try { setStatement(await client.call(client.api.GET('/merchant/merchants/{id}/statement', { params: { path: { id: merchant.id }, query: { from, to } } }))); } catch (e) { setError(describe(e)); }
  }, [client, merchant, from, to]);
  useEffect(() => { void loadStatement(); }, [merchant]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!merchant) return null;
  const download = () => {
    if (!statement) return;
    const url = URL.createObjectURL(new Blob([toCsv(statement)], { type: 'text/csv' }));
    const a = Object.assign(document.createElement('a'), { href: url, download: `statement-${merchant.brandName.replace(/\W+/g, '-')}-${from}-to-${to}.csv` });
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-3">
        <h2 className="text-2xl font-bold text-text">Reports</h2>
        <label className="ml-auto flex items-center gap-2 text-sm text-text">Period
          <select className="min-h-11 rounded-md border border-border-strong bg-surface px-3 text-base" value={days} onChange={(e) => setDays(Number(e.target.value))}>
            <option value={1}>Today and yesterday</option><option value={7}>Last 7 days</option><option value={30}>Last 30 days</option>
          </select>
        </label>
      </div>
      {error ? <Alert tone="danger">{error}</Alert> : null}
      {dash ? (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {[
            ['Sales (delivered)', money(dash.gross)], ['Orders', `${dash.orders} (${dash.delivered} delivered)`],
            ['Cancelled', `${dash.cancelled} · ${Math.round(dash.cancellationRate * 100)}%`],
            ['Average prep time', dash.avgPrepMinutes == null ? '—' : `${dash.avgPrepMinutes} min`],
            ['Waiting now', String(dash.pendingNow)], ['In progress', String(dash.inProgressNow)],
            ['Rating', dash.rating.count ? `★ ${dash.rating.average?.toFixed(1)} (${dash.rating.count})` : 'No ratings yet'],
          ].map(([label, value]) => (
            <Card key={label}><p className="text-sm text-text-muted">{label}</p><p className="text-2xl font-bold text-text">{value}</p></Card>
          ))}
          <Card title="Top items">
            {dash.topItems.length ? <ol className="list-decimal pl-5 text-text">{dash.topItems.map((t) => <li key={t.name}>{t.name}: {t.quantity}</li>)}</ol> : <p className="text-text-muted">No sales yet</p>}
          </Card>
        </div>
      ) : null}

      <Card title="Statement">
        <div className="flex flex-wrap items-end gap-3">
          <TextField label="From" type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
          <TextField label="To" type="date" value={to} onChange={(e) => setTo(e.target.value)} />
          <Button variant="secondary" onClick={loadStatement}>Show</Button>
          <Button onClick={download} disabled={!statement}>Download CSV</Button>
        </div>
        {statement ? (
          <div className="mt-4 overflow-x-auto">
            <table className="w-full text-left text-sm text-text">
              <caption className="sr-only">Delivered orders from {statement.from} to {statement.to}</caption>
              <thead><tr className="border-b border-border">{['Date', 'Order', 'Payment', 'Items', 'Store discount', 'Commission (incl. VAT)', 'Net to you'].map((h) => <th key={h} scope="col" className="py-2 pr-3">{h}</th>)}</tr></thead>
              <tbody>
                {statement.lines.map((l) => (
                  <tr key={l.orderNumber} className="border-b border-border">
                    <td className="py-2 pr-3">{new Date(l.date).toLocaleDateString()}</td><td className="pr-3">#{l.orderNumber}</td><td className="pr-3">{l.paymentMethod === 'cod' ? 'Cash' : 'Card'}</td>
                    <td className="pr-3">{money(l.items)}</td><td className="pr-3">{money(l.storeDiscount)}</td><td className="pr-3">{money(l.commission)}</td><td className="pr-3 font-semibold">{money(l.net)}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot><tr className="font-bold"><td className="py-2" colSpan={3}>Total ({statement.totals.orders} orders)</td><td>{money(statement.totals.items)}</td><td>{money(statement.totals.storeDiscount)}</td><td>{money(statement.totals.commission)}</td><td>{money(statement.totals.net)}</td></tr></tfoot>
            </table>
            <p className="mt-3 text-text">Not yet paid to you (all time): <strong>{money(statement.balance)}</strong></p>
          </div>
        ) : null}
      </Card>
    </div>
  );
}
