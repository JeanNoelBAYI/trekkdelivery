'use client';

import { isApiError, type Schemas } from '@trekk/api-client';
import { Alert, Badge, Button, Card, Skeleton, TextField } from '@trekk/ui-web';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { useSession } from '@/lib/session';

type User = Schemas['PublicUser'];
type Session = Schemas['SessionList']['data'][number];

const LEVEL: Record<Session['authLevel'], string> = { otp: 'SMS code', password: 'Password', mfa: 'Password + authenticator' };

export default function AccountPage() {
  const { client, restore, signOut } = useSession();
  const router = useRouter();
  const [user, setUser] = useState<User | null>(null);
  const [sessions, setSessions] = useState<Session[]>([]);
  const [name, setName] = useState('');
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<{ tone: 'success' | 'danger'; text: string } | null>(null);

  const load = useCallback(async () => {
    const [me, list] = await Promise.all([client.call(client.api.GET('/me')), client.call(client.api.GET('/auth/sessions'))]);
    setUser(me);
    setName(me.displayName ?? '');
    setSessions(list.data);
  }, [client]);

  useEffect(() => {
    (async () => {
      if (!(await restore())) return router.replace('/sign-in');
      await load().catch(() => router.replace('/sign-in'));
    })();
  }, [restore, load, router]);

  async function saveName(e: FormEvent) {
    e.preventDefault();
    setSaving(true); setNotice(null);
    try {
      const u = await client.call(client.api.PATCH('/me', { body: { displayName: name.trim() || null } }));
      setUser(u);
      setNotice({ tone: 'success', text: 'Saved.' });
    } catch (err) {
      setNotice({ tone: 'danger', text: isApiError(err) ? (err.problem.errors?.[0]?.message ?? err.problem.title) : 'Could not save. Try again.' });
    } finally {
      setSaving(false);
    }
  }

  async function revoke(id: string) {
    await client.call(client.api.DELETE('/auth/sessions/{id}', { params: { path: { id } } }));
    setSessions((s) => s.filter((x) => x.id !== id));
  }

  if (!user) {
    return (
      <div aria-busy="true" aria-label="Loading your account" className="mx-auto flex max-w-3xl flex-col gap-4">
        <Skeleton className="h-8 w-48" /><Skeleton className="h-40 w-full" /><Skeleton className="h-32 w-full" />
      </div>
    );
  }

  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-6">
      <div className="flex items-center justify-between gap-4">
        <h1 className="text-2xl font-bold text-text">Hello{user.displayName ? `, ${user.displayName}` : ''}</h1>
        <Button variant="secondary" onClick={async () => { await signOut(); router.replace('/sign-in'); }}>Sign out</Button>
      </div>

      <Card title="Profile">
        <dl className="mb-4 grid grid-cols-[8rem_1fr] gap-y-2 text-sm">
          <dt className="text-text-muted">Phone</dt><dd className="text-text">{user.phone ?? '—'}</dd>
          <dt className="text-text-muted">Roles</dt>
          <dd className="flex flex-wrap gap-1">{user.roles.map((r) => <Badge key={r} tone="brand">{r.replace(/_/g, ' ')}</Badge>)}</dd>
        </dl>
        <form onSubmit={saveName} className="flex flex-col gap-3 sm:flex-row sm:items-end">
          <TextField className="flex-1" label="Display name" name="displayName" value={name} maxLength={120} onChange={(e) => setName(e.target.value)} />
          <Button type="submit" loading={saving}>Save</Button>
        </form>
        {notice && <div className="mt-3"><Alert tone={notice.tone}>{notice.text}</Alert></div>}
      </Card>

      <Card title="Signed-in devices">
        <ul className="divide-y divide-border">
          {sessions.map((s) => (
            <li key={s.id} className="flex items-center justify-between gap-4 py-3">
              <div>
                <p className="font-medium text-text">{s.deviceId ?? 'Unknown device'} {s.current && <Badge tone="success">This device</Badge>}</p>
                <p className="text-sm text-text-muted">{LEVEL[s.authLevel]} · last active {new Date(s.lastRefreshedAt).toLocaleString('en-NG')}</p>
              </div>
              {!s.current && <Button size="sm" variant="ghost" onClick={() => revoke(s.id)}>Sign out</Button>}
            </li>
          ))}
        </ul>
      </Card>
    </div>
  );
}
