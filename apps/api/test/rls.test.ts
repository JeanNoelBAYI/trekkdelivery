/**
 * Cross-tenant isolation suite. Runs the real migrations on a real Postgres engine:
 * PGlite by default (no Docker), or the server in TEST_DATABASE_URL. Every check runs as
 * `trekk_app`, the role the API uses, because superusers bypass RLS.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testDatabase, type Query, type TestDatabase } from './pg-harness';

const A = '00000000-0000-4000-8000-00000000000a';
const B = '00000000-0000-4000-8000-00000000000b';
const UA = '10000000-0000-4000-8000-00000000000a';
const UB = '10000000-0000-4000-8000-00000000000b';

let db: TestDatabase;

/** Runs statements as the API role with a tenant set, in one transaction (like the API does). */
async function asApp<T>(tenant: string | null, fn: (q: Query) => Promise<T>): Promise<T> {
  return db.transaction(async (q) => {
    await q('SET LOCAL ROLE trekk_app');
    if (tenant) await q(`SELECT set_config('app.tenant_id', $1, true)`, [tenant]);
    return fn(q);
  });
}

const rejects = async (p: Promise<unknown>, pattern: RegExp) => {
  await expect(p).rejects.toThrow(pattern);
};

beforeAll(async () => {
  db = await testDatabase();
  // Seed as the migration owner (superuser): two tenants, one user each, built-in roles come from the seed migration; one custom role in B.
  await db.exec(`
    INSERT INTO tenants (id, slug, name, status, updated_at) VALUES
      ('${A}', 'demo-lagos', 'Demo Lagos', 'active', now()), ('${B}', 'other-co', 'Other Co', 'active', now());
    INSERT INTO users (id, tenant_id, phone_e164, updated_at) VALUES
      ('${UA}', '${A}', '+2348031234567', now()), ('${UB}', '${B}', '+2348031234567', now());
    INSERT INTO roles (id, tenant_id, key, name, scope_type, is_system) VALUES
      ('20000000-0000-4000-8000-0000000000b1', '${B}', 'night_ops', 'Night ops', 'tenant', false);
    INSERT INTO tenant_secrets (tenant_id, provider, ciphertext, key_version, updated_at)
      VALUES ('${A}', 'paystack', '\\xdeadbeef', 1, now());
  `);
}, 60_000);

afterAll(() => db?.close());

describe('migrations', () => {
  it('apply cleanly and create the API roles', async () => {
    const r = await db.query<{ rolname: string; rolbypassrls: boolean }>(
      `SELECT rolname, rolbypassrls FROM pg_roles WHERE rolname LIKE 'trekk_%' ORDER BY 1`);
    expect(r.rows).toEqual([{ rolname: 'trekk_app', rolbypassrls: false }, { rolname: 'trekk_platform', rolbypassrls: true }]);
  });
});

describe('row-level security', () => {
  it('covers every table with a tenant_id column (a new table cannot silently skip isolation)', async () => {
    // Platform-level by design: read during tenant resolution, before any tenant is known.
    const PLATFORM = ['tenant_domains'];
    const r = await db.query<{ table: string; rls: boolean; forced: boolean; policies: number }>(`
      SELECT c.relname AS table, c.relrowsecurity AS rls, c.relforcerowsecurity AS forced,
             (SELECT count(*)::int FROM pg_policies p WHERE p.tablename = c.relname) AS policies
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind = 'r'
        AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped)
      ORDER BY 1`);
    const unprotected = r.rows.filter((t) => !PLATFORM.includes(t.table) && !(t.rls && t.forced && t.policies > 0)).map((t) => t.table);
    expect(unprotected).toEqual([]);
    expect(r.rows.length).toBeGreaterThan(20);
  });

  it('fails closed: no tenant set means no rows', async () => {
    const r = await asApp(null, (q) => q('SELECT id FROM users'));
    expect(r.rows).toHaveLength(0);
  });

  it('a tenant sees only its own users', async () => {
    const r = await asApp(A, (q) => q<{ id: string }>('SELECT id FROM users'));
    expect(r.rows.map((x) => x.id)).toEqual([UA]);
  });

  it('cannot insert a row for another tenant', async () => {
    await rejects(asApp(A, (q) => q(`INSERT INTO users (tenant_id, phone_e164, updated_at) VALUES ($1, '+2348030000000', now())`, [B])),
      /row-level security/);
  });

  it('cannot update or delete another tenant\'s rows (they are invisible)', async () => {
    const r = await asApp(A, (q) => q(`UPDATE users SET display_name = 'pwned' WHERE id = $1`, [UB]));
    expect(r.affectedRows).toBe(0);
    const d = await asApp(A, (q) => q('DELETE FROM users WHERE id = $1', [UB]));
    expect(d.affectedRows).toBe(0);
  });

  it('cannot move its own row into another tenant', async () => {
    await rejects(asApp(A, (q) => q('UPDATE users SET tenant_id = $1 WHERE id = $2', [B, UA])), /row-level security/);
  });

  it('child rows cannot point at a user in another tenant (composite FK)', async () => {
    await db.exec(`INSERT INTO sessions (id, tenant_id, user_id, family_id, refresh_hash, expires_at, family_expires_at)
      VALUES (gen_random_uuid(), '${A}', '${UA}', gen_random_uuid(), 'h', now() + interval '1 day', now() + interval '90 days')`);
    await rejects(db.exec(`INSERT INTO sessions (id, tenant_id, user_id, family_id, refresh_hash, expires_at, family_expires_at)
      VALUES (gen_random_uuid(), '${A}', '${UB}', gen_random_uuid(), 'h', now() + interval '1 day', now() + interval '90 days')`), /foreign key/);
  });

  it('cannot create tenants or domains from the API role', async () => {
    await rejects(asApp(A, (q) => q(`INSERT INTO tenants (slug, name, updated_at) VALUES ('evil', 'Evil', now())`)), /permission denied/);
  });

  it('can read secret metadata but never the ciphertext', async () => {
    const ok = await asApp(A, (q) => q<{ provider: string }>('SELECT provider, key_version FROM tenant_secrets'));
    expect(ok.rows).toEqual([{ provider: 'paystack', key_version: 1 }]);
    await rejects(asApp(A, (q) => q('SELECT ciphertext FROM tenant_secrets')), /permission denied/);
  });
});

describe('roles', () => {
  it('sees built-in roles and its own, not other tenants\' custom roles', async () => {
    const r = await asApp(A, (q) => q<{ key: string }>('SELECT key FROM roles ORDER BY key'));
    const keys = r.rows.map((x) => x.key);
    expect(keys).toContain('customer');
    expect(keys).toContain('tenant_super_admin');
    expect(keys).not.toContain('night_ops'); // tenant B's custom role
  });
  it('cannot create or edit system roles', async () => {
    await rejects(asApp(A, (q) => q(`INSERT INTO roles (id, tenant_id, key, name, scope_type) VALUES (gen_random_uuid(), NULL, 'god', 'God', 'tenant')`)),
      /row-level security/);
    const r = await asApp(A, (q) => q(`UPDATE roles SET name = 'x' WHERE key = 'customer'`));
    expect(r.affectedRows).toBe(0);
  });
  it('cannot assign another tenant\'s custom role', async () => {
    await rejects(asApp(A, (q) => q(`INSERT INTO role_assignments (tenant_id, user_id, role_id) VALUES ($1, $2, '20000000-0000-4000-8000-0000000000b1')`, [A, UA])),
      /does not belong to tenant/);
    await asApp(A, (q) => q(`INSERT INTO role_assignments (tenant_id, user_id, role_id) VALUES ($1, $2, (SELECT id FROM roles WHERE tenant_id IS NULL AND key = 'customer'))`, [A, UA]));
  });
  it('a role cannot be assigned twice to the same user and scope', async () => {
    await rejects(asApp(A, (q) => q(`INSERT INTO role_assignments (tenant_id, user_id, role_id) VALUES ($1, $2, (SELECT id FROM roles WHERE tenant_id IS NULL AND key = 'customer'))`, [A, UA])),
      /duplicate key/);
  });
});

describe('integrity constraints', () => {
  it('the same phone may exist in two tenants but not twice in one', async () => {
    await rejects(asApp(A, (q) => q(`INSERT INTO users (tenant_id, phone_e164, updated_at) VALUES ($1, '+2348031234567', now())`, [A])),
      /duplicate key/);
  });
  it('emails are unique case-insensitively', async () => {
    await asApp(A, (q) => q(`INSERT INTO users (tenant_id, email, updated_at) VALUES ($1, 'Ada@Example.com', now())`, [A]));
    await rejects(asApp(A, (q) => q(`INSERT INTO users (tenant_id, email, updated_at) VALUES ($1, 'ada@example.COM', now())`, [A])),
      /duplicate key/);
  });
  it('rejects malformed phones and users with no identifier', async () => {
    await rejects(asApp(A, (q) => q(`INSERT INTO users (tenant_id, phone_e164, updated_at) VALUES ($1, '08031234567', now())`, [A])), /users_phone_e164/);
    await rejects(asApp(A, (q) => q(`INSERT INTO users (tenant_id, updated_at) VALUES ($1, now())`, [A])), /users_has_identifier/);
  });
  it('outbox versions are unique per aggregate (duplicate events impossible)', async () => {
    const ins = `INSERT INTO outbox_events (tenant_id, aggregate_type, aggregate_id, version, type, payload)
      VALUES ($1, 'order', '30000000-0000-4000-8000-000000000001', 1, 'order.placed', '{}')`;
    await asApp(A, (q) => q(ins, [A]));
    await rejects(asApp(A, (q) => q(ins, [A])), /duplicate key/);
  });
});

describe('audit log', () => {
  const insert = (tenant: string, action: string) => asApp(tenant, (q) => q(
    `INSERT INTO audit_logs (tenant_id, actor_type, action, entity_type, entity_id, after) VALUES ($1, 'ops', $2, 'order', 'o1', '{"s":1}')`,
    [tenant, action]));

  it('hash-chains rows per tenant', async () => {
    await insert(A, 'order.refund');
    await insert(A, 'order.cancel');
    await insert(B, 'merchant.approve');
    const rows = (await db.query<{ tenant_id: string; prev_hash: Uint8Array | null; hash: Uint8Array }>(
      'SELECT tenant_id, prev_hash, hash FROM audit_logs ORDER BY id')).rows;
    const a = rows.filter((r) => r.tenant_id === A);
    expect(a[0]!.prev_hash).toBeNull();
    expect(Buffer.from(a[1]!.prev_hash!).equals(Buffer.from(a[0]!.hash))).toBe(true);
    expect(rows.find((r) => r.tenant_id === B)!.prev_hash).toBeNull(); // separate chain
    expect(a[0]!.hash).toHaveLength(32);
  });
  it('cannot be edited or deleted, even by the owner', async () => {
    await rejects(asApp(A, (q) => q(`UPDATE audit_logs SET action = 'nothing'`)), /permission denied/);
    await rejects(asApp(A, (q) => q('DELETE FROM audit_logs')), /permission denied/);
    await rejects(db.query(`UPDATE audit_logs SET action = 'nothing'`), /append-only/);
    await rejects(db.query('DELETE FROM audit_logs'), /append-only/);
  });
  it('a tenant reads only its own audit trail', async () => {
    const r = await asApp(B, (q) => q<{ action: string }>('SELECT action FROM audit_logs'));
    expect(r.rows.map((x) => x.action)).toEqual(['merchant.approve']);
  });
});
