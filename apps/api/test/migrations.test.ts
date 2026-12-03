/**
 * Migration tests (Phase 9): migrations run in order on an empty database, every step leaves the security
 * invariants intact (forced RLS with a policy on every tenant table, no secrets readable by the API role), and
 * the newest migration upgrades a database that already holds live data without losing or changing it.
 * The schema-vs-migrations drift check runs against Docker Postgres: scripts/check-migration-drift.mjs.
 */
import { describe, expect, it } from 'vitest';
import { migrations, newPglite } from './pglite';

const all = migrations();

async function invariants(db: Awaited<ReturnType<typeof newPglite>>) {
  const unprotected = await db.query<{ t: string }>(`
    SELECT c.relname AS t FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN information_schema.columns col ON col.table_name = c.relname AND col.column_name = 'tenant_id' AND col.table_schema = 'public'
    WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relname <> 'tenant_domains' -- platform table: host lookup before the tenant is known; read-only for the API role
      AND (NOT c.relrowsecurity OR NOT c.relforcerowsecurity OR NOT EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = c.oid))`);
  const secretReadable = await db.query<{ ok: boolean | null }>(`SELECT CASE WHEN EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'trekk_app') AND to_regclass('tenant_secrets') IS NOT NULL
    THEN has_column_privilege('trekk_app', 'tenant_secrets', 'ciphertext', 'SELECT') END AS ok`);
  return { unprotected: unprotected.rows.map((r) => r.t).sort(), secretReadable: secretReadable.rows[0]?.ok ?? null };
}

describe('migrations', () => {
  // Migrations 1 and 2 shipped together (schema, then its RLS): the invariant holds from migration 2 on.
  it(`all ${all.length} apply in order, and after every release each tenant table has forced RLS with a policy`, async () => {
    const db = await newPglite();
    for (let i = 0; i < all.length; i++) {
      await db.exec(all[i]!);
      if (i === 0) continue;
      const inv = await invariants(db);
      expect(inv.unprotected, `after migration ${i + 1}`).toEqual([]);
      if (inv.secretReadable !== null) expect(inv.secretReadable, `after migration ${i + 1}`).toBe(false);
    }
    await db.close();
  }, 300_000);

  it('the newest migration upgrades a database with live data, keeping every row as it was', async () => {
    const db = await newPglite();
    for (const sql of all.slice(0, -1)) await db.exec(sql);
    const A = '00000000-0000-4000-8000-0000000000aa';
    await db.exec(`
      INSERT INTO tenants (id, slug, name, status) VALUES ('${A}', 'before-upgrade', 'Before Upgrade', 'active');
      INSERT INTO users (id, tenant_id, email, phone_e164, display_name, password_hash)
        VALUES ('00000000-0000-4000-8000-0000000000a1', '${A}', 'staff@before.test', '+2348031111111', 'Staff', 'argon2-hash'),
               ('00000000-0000-4000-8000-0000000000a2', '${A}', NULL, '+2348032222222', 'Customer', NULL);
      INSERT INTO staff_profiles (user_id, tenant_id, totp_enrolled_at) VALUES ('00000000-0000-4000-8000-0000000000a1', '${A}', now());
      INSERT INTO devices (tenant_id, user_id, platform, push_token) VALUES ('${A}', '00000000-0000-4000-8000-0000000000a2', 'android', 'ExponentPushToken[before]');
      INSERT INTO outbox_events (tenant_id, aggregate_type, aggregate_id, version, type, payload) VALUES ('${A}', 'order', gen_random_uuid(), 1, 'order.created', '{}');
    `);
    const snapshot = async () => (await db.query<{ j: string }>(`
      SELECT json_build_object(
        'tenants', (SELECT json_agg(t ORDER BY id) FROM (SELECT id, slug, name, status FROM tenants WHERE id = '${A}') t),
        'users', (SELECT json_agg(u ORDER BY id) FROM (SELECT id, email, phone_e164, display_name, password_hash FROM users WHERE tenant_id = '${A}') u),
        'staff', (SELECT count(*) FROM staff_profiles WHERE tenant_id = '${A}'),
        'devices', (SELECT json_agg(push_token) FROM devices WHERE tenant_id = '${A}'),
        'outbox', (SELECT count(*) FROM outbox_events WHERE tenant_id = '${A}' AND published_at IS NULL))::text AS j`)).rows[0]!.j;
    const before = await snapshot();
    await db.exec(all.at(-1)!);
    expect(await snapshot()).toBe(before);
    expect((await invariants(db)).unprotected).toEqual([]);
    await db.close();
  }, 300_000);
});
