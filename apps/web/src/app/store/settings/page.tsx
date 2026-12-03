'use client';

import type { Schemas } from '@trekk/api-client';
import { parseMajor } from '@trekk/domain';
import { Alert, Badge, Button, Card, TextField } from '@trekk/ui-web';
import { useEffect, useState } from 'react';
import { useSession } from '@/lib/session';
import { describe, money, useStore } from '../store-context';

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const BANKS: Array<[string, string]> = [['058', 'GTBank'], ['044', 'Access'], ['057', 'Zenith'], ['011', 'First Bank'], ['033', 'UBA'], ['232', 'Sterling'], ['035', 'Wema'], ['50515', 'Moniepoint'], ['999992', 'OPay']];

export default function SettingsPage() {
  const { client } = useSession();
  const { merchant, branch, reload } = useStore();
  const [notice, setNotice] = useState<{ tone: 'success' | 'danger'; text: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [prep, setPrep] = useState('');
  const [minOrder, setMinOrder] = useState('');
  const [radius, setRadius] = useState('');
  const [cod, setCod] = useState(true);
  const [hours, setHours] = useState<Array<{ open: boolean; opens: string; closes: string }>>([]);
  const [bank, setBank] = useState<Schemas['MerchantBank'] | null>(null);
  const [bankCode, setBankCode] = useState('058');
  const [banks, setBanks] = useState<Array<[string, string]>>(BANKS);
  const [account, setAccount] = useState('');
  const [accountName, setAccountName] = useState('');
  const [review, setReview] = useState<string[] | null>(null);

  useEffect(() => {
    if (!branch) return;
    setPrep(String(branch.prepTimeMin)); setMinOrder(String(branch.minOrder.amount / 100)); setRadius(String(branch.deliveryRadiusM / 1000)); setCod(branch.acceptsCod);
    setHours(DAYS.map((_, d) => {
      const slot = branch.hours.find((h) => h.weekday === d);
      return slot ? { open: true, opens: slot.opens, closes: slot.closes } : { open: false, opens: '08:00', closes: '22:00' };
    }));
  }, [branch]);
  // While the store is in review: what is still needed (recomputed by the API after every change).
  useEffect(() => {
    if (!merchant || merchant.status === 'approved') { setReview(null); return; }
    client.call(client.api.GET('/merchant/merchants/{id}/application', { params: { path: { id: merchant.id } } })).then((r) => setReview(r.nextSteps)).catch(() => undefined);
  }, [client, merchant, notice]);
  useEffect(() => {
    if (merchant) client.call(client.api.GET('/merchant/merchants/{id}/bank', { params: { path: { id: merchant.id } } })).then(setBank).catch(() => undefined);
    // Full bank list from Paystack when the service has its keys; the short list otherwise.
    client.call(client.api.GET('/banks')).then((b) => { if (b.data.length) setBanks(b.data.map((x) => [x.code, x.name])); }).catch(() => undefined);
  }, [client, merchant]);

  if (!merchant || !branch) return null;
  const run = async (key: string, fn: () => Promise<unknown>, ok: string) => {
    setBusy(key); setNotice(null);
    try { await fn(); await reload(); setNotice({ tone: 'success', text: ok }); } catch (e) { setNotice({ tone: 'danger', text: describe(e, 'Could not save.') }); } finally { setBusy(null); }
  };
  const patch = (body: Schemas['UpdateBranchBody'], ok: string, key = 'branch') => run(key, () => client.call(client.api.PATCH('/merchant/branches/{id}', { params: { path: { id: branch.id } }, body })), ok);
  const paused = !!branch.status.pausedUntil && new Date(branch.status.pausedUntil) > new Date();

  return (
    <div className="flex flex-col gap-4">
      <h2 className="text-2xl font-bold text-text">Store settings · {branch.name}</h2>
      {review ? (
        <Alert tone="info" title="Your store is in review">
          <ol className="list-decimal pl-5">{review.map((s) => <li key={s}>{s}</li>)}</ol>
        </Alert>
      ) : null}
      {notice ? <Alert tone={notice.tone}>{notice.text}</Alert> : null}
      <Card title="Open for orders">
        <div className="flex flex-wrap items-center gap-3">
          <Badge tone={branch.status.orderable ? 'success' : 'warning'}>{branch.status.orderable ? 'Taking orders' : paused ? 'Paused' : branch.isOpen ? 'Closed (outside hours)' : 'Closed'}</Badge>
          {paused ? (
            <Button loading={busy === 'pause'} onClick={() => patch({ pausedUntil: null }, 'Taking orders again.', 'pause')}>Resume orders</Button>
          ) : (
            <Button variant="secondary" loading={busy === 'pause'} onClick={() => patch({ pausedUntil: new Date(Date.now() + 30 * 60_000).toISOString() }, 'Paused for 30 minutes.', 'pause')}>Pause for 30 minutes (busy)</Button>
          )}
          <Button variant={branch.isOpen ? 'ghost' : 'primary'} loading={busy === 'open'} onClick={() => patch({ isOpen: !branch.isOpen }, branch.isOpen ? 'Store closed until you open it again.' : 'Store open (within your hours).', 'open')}>
            {branch.isOpen ? 'Close the store' : 'Open the store'}
          </Button>
        </div>
      </Card>
      <Card title="Delivery and orders">
        <div className="grid gap-3 sm:grid-cols-2">
          <TextField label="Usual preparation time (minutes)" inputMode="numeric" value={prep} onChange={(e) => setPrep(e.target.value)} />
          <TextField label="Minimum order (₦)" inputMode="decimal" value={minOrder} onChange={(e) => setMinOrder(e.target.value)} />
          <TextField label="Delivery radius (km)" inputMode="decimal" value={radius} onChange={(e) => setRadius(e.target.value)} />
          <label className="flex min-h-11 items-center gap-3 text-base text-text">
            <input type="checkbox" className="h-5 w-5" checked={cod} onChange={(e) => setCod(e.target.checked)} /> Accept cash on delivery
          </label>
        </div>
        <Button className="mt-3" loading={busy === 'branch'} onClick={() => {
          try {
            void patch({ prepTimeMin: Number(prep), minOrder: parseMajor(minOrder || '0', branch.minOrder.currency).amount, deliveryRadiusM: Math.round(Number(radius) * 1000), acceptsCod: cod }, 'Saved.');
          } catch { setNotice({ tone: 'danger', text: 'Enter amounts as numbers.' }); }
        }}>Save</Button>
        <p className="mt-2 text-sm text-text-muted">Current: {branch.prepTimeMin} min · minimum {money(branch.minOrder)} · {branch.deliveryRadiusM / 1000} km</p>
      </Card>
      <Card title="Opening hours">
        <div className="flex flex-col gap-2">
          {hours.map((h, d) => (
            <div key={DAYS[d]} className="flex flex-wrap items-center gap-3">
              <label className="flex w-36 items-center gap-2 text-base text-text">
                <input type="checkbox" className="h-5 w-5" checked={h.open} onChange={(e) => setHours((x) => x.map((y, i) => (i === d ? { ...y, open: e.target.checked } : y)))} /> {DAYS[d]}
              </label>
              <label className="flex items-center gap-2 text-sm text-text">Opens
                <input type="time" aria-label={`${DAYS[d]} opens`} disabled={!h.open} value={h.opens} onChange={(e) => setHours((x) => x.map((y, i) => (i === d ? { ...y, opens: e.target.value } : y)))} className="min-h-11 rounded-md border border-border-strong bg-surface px-2 text-base" />
              </label>
              <label className="flex items-center gap-2 text-sm text-text">Closes
                <input type="time" aria-label={`${DAYS[d]} closes`} disabled={!h.open} value={h.closes} onChange={(e) => setHours((x) => x.map((y, i) => (i === d ? { ...y, closes: e.target.value } : y)))} className="min-h-11 rounded-md border border-border-strong bg-surface px-2 text-base" />
              </label>
            </div>
          ))}
        </div>
        <Button className="mt-3" loading={busy === 'hours'} onClick={() => run('hours', () => client.call(client.api.PUT('/merchant/branches/{id}/hours', {
          params: { path: { id: branch.id } }, body: { slots: hours.flatMap((h, weekday) => (h.open ? [{ weekday, opens: h.opens, closes: h.closes }] : [])) },
        })), 'Opening hours saved.')}>Save opening hours</Button>
      </Card>
      <Card title="Bank account for payouts">
        {bank?.accountLast4 ? <p className="mb-3 text-text">Current: {banks.find(([c]) => c === bank.bankCode)?.[1] ?? bank.bankCode} •••• {bank.accountLast4} ({bank.accountName})</p> : <Alert tone="warning">Add the account we pay you into. It is needed for approval.</Alert>}
        <div className="grid gap-3 sm:grid-cols-3">
          <label className="flex flex-col gap-1 text-sm font-medium text-text">Bank
            <select className="min-h-11 rounded-md border border-border-strong bg-surface px-3 text-base" value={bankCode} onChange={(e) => setBankCode(e.target.value)}>
              {banks.map(([c, n]) => <option key={c} value={c}>{n}</option>)}
            </select>
          </label>
          <TextField label="Account number" inputMode="numeric" maxLength={10} value={account} onChange={(e) => setAccount(e.target.value.replace(/\D/g, ''))} />
          <TextField label="Account name" value={accountName} onChange={(e) => setAccountName(e.target.value)} hint="Filled in by your bank when you check the number" />
        </div>
        <Button className="mt-3" variant="secondary" disabled={account.length !== 10} loading={busy === 'resolve'} onClick={() => run('resolve', async () => {
          const r = await client.call(client.api.POST('/banks/resolve', { body: { bankCode, accountNumber: account } }));
          setAccountName(r.accountName);
        }, 'The bank confirmed the name on this account.')}>Check name with the bank</Button>
        <Button className="mt-3" disabled={account.length !== 10 || accountName.trim().length < 2} loading={busy === 'bank'} onClick={() => run('bank', async () => {
          setBank(await client.call(client.api.PUT('/merchant/merchants/{id}/bank', { params: { path: { id: merchant.id } }, body: { bankCode, accountNumber: account, accountName: accountName.trim() } })));
          setAccount('');
        }, 'Bank account saved.')}>Save bank account</Button>
      </Card>
    </div>
  );
}
