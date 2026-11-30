/**
 * Demo data: the "Trekk Delivery Demo — Lagos" tenant with one user per built-in role.
 * Development and staging demos only; refuses to run in production. Safe to run repeatedly.
 *
 *   pnpm --filter @trekk/api seed:demo
 *
 * Writes go through set_config('app.tenant_id') like the API, so the script also works on a
 * database where it does not connect as a superuser.
 */
import { hash } from '@node-rs/argon2';
import pg from 'pg';
import { passwordProblem } from '../src/identity/crypto';

if (process.env.NODE_ENV === 'production') {
  console.error('Refusing to seed demo data in production.');
  process.exit(1);
}

const TENANT_ID = '0d3e0000-0000-4000-8000-00000000d3e0';
const MERCHANT_ID = '0d3e0000-0000-4000-8000-0000000000a1'; // scope for merchant roles until merchants exist (Phase 3)
const PASSWORD = process.env.DEMO_PASSWORD ?? 'lagos-demo-2026!';

interface DemoUser { id: string; role: string; name: string; phone?: string; email?: string; scope?: string }

const USERS: DemoUser[] = [
  { id: '0d3e0000-0000-4000-8000-000000000001', role: 'customer', name: 'Ada Customer', phone: '+2348000000001' },
  { id: '0d3e0000-0000-4000-8000-000000000002', role: 'courier', name: 'Tunde Courier', phone: '+2348000000002' },
  { id: '0d3e0000-0000-4000-8000-000000000003', role: 'merchant_owner', name: 'Chioma Merchant', phone: '+2348000000003', scope: MERCHANT_ID },
  { id: '0d3e0000-0000-4000-8000-000000000004', role: 'merchant_staff', name: 'Emeka Kitchen', phone: '+2348000000004', scope: MERCHANT_ID },
  { id: '0d3e0000-0000-4000-8000-000000000005', role: 'ops_agent', name: 'Ops Agent', email: 'ops@demo.trekk.test' },
  { id: '0d3e0000-0000-4000-8000-000000000006', role: 'support_agent', name: 'Support Agent', email: 'support@demo.trekk.test' },
  { id: '0d3e0000-0000-4000-8000-000000000007', role: 'finance_agent', name: 'Finance Agent', email: 'finance@demo.trekk.test' },
  { id: '0d3e0000-0000-4000-8000-000000000008', role: 'marketing_agent', name: 'Marketing Agent', email: 'marketing@demo.trekk.test' },
  { id: '0d3e0000-0000-4000-8000-000000000009', role: 'tenant_super_admin', name: 'Super Admin', email: 'admin@demo.trekk.test' },
];

async function main() {
  const weak = passwordProblem(PASSWORD);
  if (weak) throw new Error(`DEMO_PASSWORD ${weak}`);
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is not set');
  const db = new pg.Client({ connectionString: url });
  await db.connect();
  const passwordHash = await hash(PASSWORD, { algorithm: 2, memoryCost: 19_456, timeCost: 2, parallelism: 1 });

  try {
    await db.query('BEGIN');
    // Tenants are platform-level (no RLS).
    await db.query(
      `INSERT INTO tenants (id, slug, name, status, branding)
       VALUES ($1, 'demo-lagos', 'Trekk Delivery Demo — Lagos', 'active', $2)
       ON CONFLICT (slug) DO UPDATE SET name = EXCLUDED.name, status = 'active', branding = EXCLUDED.branding`,
      [TENANT_ID, JSON.stringify({ primaryColor: '#0F7B5F' })],
    );
    const { rows } = await db.query<{ id: string }>(`SELECT id FROM tenants WHERE slug = 'demo-lagos'`);
    const tenantId = rows[0]!.id;
    await db.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantId]);

    for (const u of USERS) {
      const staff = !!u.email;
      await db.query(
        `INSERT INTO users (id, tenant_id, phone_e164, email, password_hash, display_name, phone_verified_at, status)
         VALUES ($1, $2, $3::varchar, $4, $5, $6, CASE WHEN $3::varchar IS NULL THEN NULL ELSE now() END, 'active')
         ON CONFLICT (id) DO UPDATE SET display_name = EXCLUDED.display_name, password_hash = EXCLUDED.password_hash, status = 'active'`,
        [u.id, tenantId, u.phone ?? null, u.email ?? null, staff ? passwordHash : null, u.name],
      );
      await db.query(
        `INSERT INTO role_assignments (tenant_id, user_id, role_id, scope_id)
         SELECT $1, $2, r.id, $4 FROM roles r WHERE r.tenant_id IS NULL AND r.key = $3
         ON CONFLICT DO NOTHING`,
        [tenantId, u.id, u.role, u.scope ?? null],
      );
    }
    await db.query('COMMIT');
  } catch (e) {
    await db.query('ROLLBACK');
    throw e;
  } finally {
    await db.end();
  }

  console.log('\nDemo tenant ready: demo-lagos ("Trekk Delivery Demo — Lagos")\n');
  console.table(USERS.map((u) => ({
    role: u.role,
    'sign in with': u.phone ? `${u.phone} + SMS code (printed in the API log)` : `${u.email} + password`,
  })));
  console.log(`Staff password: ${PASSWORD} (override with DEMO_PASSWORD). Staff get their staff powers after setting up an authenticator app.\n`);
}

main().catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
