'use client';

import type { Schemas } from '@trekk/api-client';
import { Alert, Badge, Button, Card, TextField } from '@trekk/ui-web';
import { useCallback, useEffect, useState } from 'react';
import { describe } from '@/lib/console';
import { useSession } from '@/lib/session';

type Staff = Schemas['StaffMember'];
type Role = Schemas['InviteStaffRequest']['role'];
const ROLES: Array<{ value: Role; label: string }> = [
  { value: 'ops_agent', label: 'Operations' },
  { value: 'support_agent', label: 'Support' },
  { value: 'finance_agent', label: 'Finance' },
  { value: 'marketing_agent', label: 'Marketing' },
  { value: 'tenant_super_admin', label: 'Super admin (everything)' },
];
const roleLabel = (k: string) => ROLES.find((r) => r.value === k)?.label ?? k;

/** Staff: invite by email, resend an invite, reset a lost authenticator. */
export default function StaffPage() {
  const { client } = useSession();
  const [staff, setStaff] = useState<Staff[]>([]);
  const [f, setF] = useState<{ name: string; email: string; role: Role }>({ name: '', email: '', role: 'ops_agent' });
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ tone: 'success' | 'danger' | 'info'; text: string; link?: string } | null>(null);
  const load = useCallback(async () => {
    try { setStaff((await client.call(client.api.GET('/admin/staff'))).data); } catch (e) { setNotice({ tone: 'danger', text: describe(e) }); }
  }, [client]);
  useEffect(() => { void load(); }, [load]);

  const invite = async () => {
    setBusy(true); setNotice(null);
    try {
      const r = await client.call(client.api.POST('/admin/staff', { body: { name: f.name.trim(), email: f.email.trim(), role: f.role } }));
      setNotice(r.emailed
        ? { tone: 'success', text: `Invitation emailed to ${r.staff.email}. The link works once, for 3 days.` }
        : { tone: 'info', text: 'The email could not be sent. Share this link with them another way (it works once, for 3 days):', link: r.inviteUrl });
      setF({ name: '', email: '', role: 'ops_agent' });
      await load();
    } catch (e) { setNotice({ tone: 'danger', text: describe(e, 'Could not invite.') }); } finally { setBusy(false); }
  };
  const resend = async (s: Staff) => {
    try {
      const r = await client.call(client.api.POST('/admin/staff/{id}/invite', { params: { path: { id: s.id } } }));
      setNotice(r.emailed ? { tone: 'success', text: `New invitation emailed to ${s.email}. The old link no longer works.` } : { tone: 'info', text: 'The email could not be sent. Share this link:', link: r.inviteUrl });
    } catch (e) { setNotice({ tone: 'danger', text: describe(e) }); }
  };
  const setAccess = async (s: Staff, active: boolean) => {
    const reason = window.prompt(active ? `Why restore ${s.name ?? s.email}'s access?` : `Why remove ${s.name ?? s.email}'s access? (for example: left the company)`) ?? '';
    if (reason.trim().length < 3) return;
    try {
      await client.call(client.api.POST('/admin/staff/{id}/access', { params: { path: { id: s.id } }, body: { active, reason } }));
      setNotice({ tone: 'success', text: active ? `${s.name ?? s.email} can sign in again.` : `${s.name ?? s.email} was signed out everywhere and can no longer sign in.` });
      await load();
    } catch (e) { setNotice({ tone: 'danger', text: describe(e) }); }
  };
  const resetAuth = async (s: Staff) => {
    const reason = window.prompt(`Why reset ${s.name ?? s.email}'s authenticator? (for example: lost phone)`) ?? '';
    if (reason.trim().length < 3) return;
    try {
      await client.call(client.api.POST('/admin/staff/{id}/authenticator/reset', { params: { path: { id: s.id } }, body: { reason } }));
      setNotice({ tone: 'success', text: `${s.name ?? s.email} was signed out and will set up a new authenticator at their next sign-in.` });
      await load();
    } catch (e) { setNotice({ tone: 'danger', text: describe(e) }); }
  };

  return (
    <div className="flex flex-col gap-4">
      <h1 className="text-2xl font-bold text-text">Staff</h1>
      {notice ? (
        <Alert tone={notice.tone}>
          {notice.text}
          {notice.link ? <><br /><code className="break-all" aria-label="Invitation link">{notice.link}</code></> : null}
        </Alert>
      ) : null}
      <Card title="Invite someone">
        <div className="grid gap-3 sm:grid-cols-3">
          <TextField label="Full name" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />
          <TextField label="Work email" type="email" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} />
          <label className="flex flex-col gap-1 text-sm font-medium text-text">Role
            <select className="min-h-11 rounded-md border border-border-strong bg-surface px-3 text-base" value={f.role} onChange={(e) => setF({ ...f, role: e.target.value as Role })}>
              {ROLES.map((r) => <option key={r.value} value={r.value}>{r.label}</option>)}
            </select>
          </label>
        </div>
        <Button className="mt-3" loading={busy} disabled={f.name.trim().length < 2 || !f.email.includes('@')} onClick={invite}>Send invitation</Button>
      </Card>
      <Card title={`Team (${staff.length})`}>
        <table className="w-full text-left text-sm text-text">
          <caption className="sr-only">Staff</caption>
          <thead><tr className="border-b border-border">{['Name', 'Email', 'Role', 'Status', ''].map((h) => <th key={h} scope="col" className="py-2 pr-3">{h}</th>)}</tr></thead>
          <tbody>
            {staff.map((s) => (
              <tr key={s.id} className="border-b border-border">
                <td className="py-2 pr-3 font-semibold">{s.name ?? '—'}</td>
                <td className="pr-3">{s.email}</td>
                <td className="pr-3">{s.roles.map(roleLabel).join(', ')}</td>
                <td className="pr-3">
                  {s.status === 'suspended' ? <Badge tone="danger">Access removed</Badge> : s.invitePending ? <Badge tone="info">Invited</Badge> : s.authenticator ? <Badge tone="success">Active</Badge> : <Badge tone="warning">No authenticator yet</Badge>}
                </td>
                <td className="flex gap-2 py-2">
                  {s.invitePending ? <Button size="sm" variant="secondary" onClick={() => resend(s)}>Resend invitation</Button> : null}
                  {s.authenticator && s.status !== 'suspended' ? <Button size="sm" variant="ghost" onClick={() => resetAuth(s)}>Reset authenticator</Button> : null}
                  {s.status === 'suspended'
                    ? <Button size="sm" variant="secondary" onClick={() => setAccess(s, true)}>Restore access</Button>
                    : <Button size="sm" variant="ghost" onClick={() => setAccess(s, false)}>Remove access</Button>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
    </div>
  );
}
