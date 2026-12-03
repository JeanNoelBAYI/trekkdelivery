'use client';

import type { Schemas } from '@trekk/api-client';
import { Alert, Badge, Button, Card, TextField } from '@trekk/ui-web';
import { useCallback, useEffect, useState } from 'react';
import { describe } from '@/lib/console';
import { useSession } from '@/lib/session';

type Tenant = Schemas['PlatformTenant'];

/** Tenants of the SaaS: create one with its first admin, take it live, suspend it. */
export default function PlatformPage() {
  const { client } = useSession();
  const [tenants, setTenants] = useState<Tenant[]>([]);
  const [f, setF] = useState({ name: '', slug: '', color: '#E4572E', email: '', admin: '' });
  const [created, setCreated] = useState<Schemas['CreatedTenant'] | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ tone: 'success' | 'danger'; text: string } | null>(null);
  const load = useCallback(async () => {
    try { setTenants((await client.call(client.api.GET('/platform/tenants'))).data); } catch (e) { setNotice({ tone: 'danger', text: describe(e) }); }
  }, [client]);
  useEffect(() => { void load(); }, [load]);

  const create = async () => {
    setBusy(true); setNotice(null); setCreated(null);
    try {
      setCreated(await client.call(client.api.POST('/platform/tenants', {
        body: { name: f.name.trim(), slug: f.slug.trim(), primaryColor: f.color, currency: 'NGN', admin: { email: f.email.trim(), name: f.admin.trim() } },
      })));
      setF({ name: '', slug: '', color: '#E4572E', email: '', admin: '' });
      await load();
    } catch (e) { setNotice({ tone: 'danger', text: describe(e, 'Could not create the tenant.') }); } finally { setBusy(false); }
  };
  const setStatus = async (t: Tenant, status: 'active' | 'suspended') => {
    const reason = status === 'active' ? 'Setup complete: going live' : window.prompt(`Why suspend ${t.name}?`) ?? '';
    if (reason.trim().length < 3) return;
    try { await client.call(client.api.POST('/platform/tenants/{id}/status', { params: { path: { id: t.id } }, body: { status, reason } })); setNotice({ tone: 'success', text: `${t.name}: ${status}.` }); await load(); } catch (e) { setNotice({ tone: 'danger', text: describe(e) }); }
  };

  return (
    <div className="flex flex-col gap-4">
      <h1 className="text-2xl font-bold text-text">Tenants</h1>
      {notice ? <Alert tone={notice.tone}>{notice.text}</Alert> : null}
      {created ? (
        <Alert tone="success" title={`${created.tenant.name} created`}>
          <p>{created.admin.emailed
            ? <>An invitation was emailed to <strong>{created.admin.email}</strong>. The link works once, for 3 days.</>
            : <>The invitation email could not be sent to <strong>{created.admin.email}</strong>. Share this link with them another way (shown once, works for 3 days).</>}</p>
          <p>Organisation: <strong>{created.tenant.slug}</strong> · Invitation link: <code className="break-all" aria-label="Invitation link">{created.admin.inviteUrl}</code></p>
        </Alert>
      ) : null}
      <Card title="New tenant">
        <div className="grid gap-3 sm:grid-cols-2">
          <TextField label="Company name" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value, slug: f.slug || '' })} />
          <TextField label="Address (slug)" value={f.slug} onChange={(e) => setF({ ...f, slug: e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, '') })} hint="Lowercase letters, digits and dashes, e.g. jino-express" />
          <TextField label="Admin name" value={f.admin} onChange={(e) => setF({ ...f, admin: e.target.value })} />
          <TextField label="Admin email" type="email" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} />
          <label className="flex flex-col gap-1 text-sm font-medium text-text">Brand colour
            <input type="color" aria-label="Brand colour" className="h-11 w-20 rounded-md border border-border-strong" value={f.color} onChange={(e) => setF({ ...f, color: e.target.value })} />
          </label>
        </div>
        <Button className="mt-3" loading={busy} disabled={f.name.trim().length < 2 || f.slug.length < 4 || !f.email.includes('@') || f.admin.trim().length < 2} onClick={create}>Create tenant</Button>
      </Card>
      <ProviderHealth />
      <Card title={`All tenants (${tenants.length})`}>
        <table className="w-full text-left text-sm text-text">
          <caption className="sr-only">Tenants</caption>
          <thead><tr className="border-b border-border">{['Name', 'Address', 'Status', 'Stores', 'Riders', 'Orders (30 days)', ''].map((h) => <th key={h} scope="col" className="py-2 pr-3">{h}</th>)}</tr></thead>
          <tbody>
            {tenants.map((t) => (
              <tr key={t.id} className="border-b border-border">
                <td className="py-2 pr-3 font-semibold">{t.name}</td><td className="pr-3">{t.slug}</td>
                <td className="pr-3"><Badge tone={t.status === 'active' ? 'success' : t.status === 'onboarding' ? 'info' : 'danger'}>{t.status}</Badge></td>
                <td className="pr-3">{t.approvedStores}</td><td className="pr-3">{t.approvedCouriers}</td><td className="pr-3">{t.orders30d}</td>
                <td className="flex gap-2 py-2">
                  {t.status !== 'active' ? <Button size="sm" onClick={() => setStatus(t, 'active')}>Go live {t.name}</Button> : null}
                  {t.status !== 'suspended' ? <Button size="sm" variant="ghost" onClick={() => setStatus(t, 'suspended')}>Suspend</Button> : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
    </div>
  );
}

/** Outside providers as this API server sees them (since it started). */
function ProviderHealth() {
  const { client } = useSession();
  const [h, setH] = useState<Schemas['ProviderHealth'] | null>(null);
  useEffect(() => {
    const load = () => client.call(client.api.GET('/platform/health/providers')).then(setH).catch(() => undefined);
    void load();
    const t = setInterval(load, 30_000);
    return () => clearInterval(t);
  }, [client]);
  if (!h) return null;
  return (
    <Card title="Providers">
      {h.providers.length === 0 ? <p className="text-sm text-text-muted">No calls to outside providers since the server started.</p> : (
        <table className="w-full text-left text-sm text-text">
          <caption className="sr-only">Provider health</caption>
          <thead><tr className="border-b border-border">{['Provider', 'State', 'Calls', 'Failures', 'Average', 'Last error'].map((x) => <th key={x} scope="col" className="py-2 pr-3">{x}</th>)}</tr></thead>
          <tbody>
            {h.providers.map((p) => (
              <tr key={p.name} className="border-b border-border">
                <td className="py-2 pr-3 font-semibold">{p.name}</td>
                <td className="pr-3"><Badge tone={p.circuit === 'closed' ? 'success' : p.circuit === 'open' ? 'danger' : 'warning'}>{p.circuit === 'closed' ? 'working' : p.circuit === 'open' ? 'paused after failures' : 'testing again'}</Badge></td>
                <td className="pr-3">{p.calls}</td><td className="pr-3">{p.failures}</td>
                <td className="pr-3">{p.averageMs === null ? '—' : `${p.averageMs} ms`}</td>
                <td className="pr-3">{p.lastError ?? '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Card>
  );
}
