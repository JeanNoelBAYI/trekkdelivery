/**
 * Loads PAYSTACK_TEST_SECRET_KEY / PAYSTACK_TEST_PUBLIC_KEY from .env into one tenant's encrypted
 * secrets, exactly as `PUT /admin/integrations/paystack` would. For local sandbox runs, where the
 * admin endpoint needs a staff account with an authenticator app. Test keys only.
 *
 *   pnpm --filter @trekk/api paystack:test-keys [tenant-slug]   (default: demo-lagos)
 */
import pg from 'pg';
import { CryptoBox } from '../src/common/crypto-box';

const slug = process.argv[2] ?? 'demo-lagos';
const secretKey = process.env.PAYSTACK_TEST_SECRET_KEY ?? '';
const publicKey = process.env.PAYSTACK_TEST_PUBLIC_KEY ?? '';

if (process.env.NODE_ENV === 'production') throw new Error('Refusing to run in production.');
if (!/^sk_test_\w+$/.test(secretKey) || !/^pk_test_\w+$/.test(publicKey)) {
  throw new Error('Set PAYSTACK_TEST_SECRET_KEY (sk_test_...) and PAYSTACK_TEST_PUBLIC_KEY (pk_test_...) in .env. Live keys are refused.');
}

async function main() {
const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
await db.connect();
try {
  const { rows } = await db.query<{ id: string }>('SELECT id FROM tenants WHERE slug = $1', [slug]);
  const tenantId = rows[0]?.id;
  if (!tenantId) throw new Error(`No tenant "${slug}". Run seed:demo first.`);
  const sealed = new CryptoBox(process.env.DATA_ENCRYPTION_KEY ?? '').seal(
    JSON.stringify({ secretKey, publicKey }), `tenant-secret:${tenantId}:paystack`);
  await db.query('BEGIN');
  await db.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantId]);
  const u = await db.query(
    `UPDATE tenant_secrets SET ciphertext = $2, key_version = 1, updated_at = now(), last_verified_at = NULL
     WHERE tenant_id = $1 AND provider = 'paystack'`, [tenantId, sealed]);
  if (u.rowCount === 0) {
    await db.query(`INSERT INTO tenant_secrets (tenant_id, provider, ciphertext, key_version, updated_at) VALUES ($1, 'paystack', $2, 1, now())`, [tenantId, sealed]);
  }
  await db.query('COMMIT');
  console.log(`Paystack test keys stored for tenant "${slug}" (public key ${publicKey.slice(0, 12)}…).`);
} finally {
  await db.end();
}
}

main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
