/**
 * Simulated fleet for the demo tenant (Phase 5 exit test). Development only.
 *
 *   pnpm --filter @trekk/api simulate:fleet [minutes=3] [couriers=8] [speedup=10]
 *
 * Needs the API running with the dispatch engine on (DISPATCH_TICK_MS, e.g. 1000) and the demo seed.
 * Creates simulated couriers and customers (phones +23480990xxxxx), then for the given minutes:
 *  - customers place cash orders at CarePoint Pharmacy (24 h) and Mama Put (when open); the store accepts;
 *  - couriers move around Lekki/VI sending GPS through the API, accept ~70% of offers, decline ~15% and
 *    let ~15% time out, then ride to the store, pick up with the order code and deliver with the customer's code.
 * Every state change goes through the HTTP API exactly like the apps; only tokens (minted with the API's own
 * TokenService) and the hand-over codes (read from the database, as a person would read them on a screen)
 * bypass the UI. Prints a summary from the database at the end.
 */
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { CryptoBox } from '../src/common/crypto-box';
import { parseEnv } from '../src/config/env';
import { keyedHash } from '../src/identity/crypto';
import { permissionsForRoles } from '../src/identity/permissions';
import { TokenService } from '../src/identity/token.service';

if (process.env.NODE_ENV === 'production') throw new Error('Refusing to run in production.');

const [minutes = 3, courierCount = 8, speedup = 10] = process.argv.slice(2).map(Number);
const API = process.env.SIM_API_URL ?? `http://localhost:${process.env.PORT ?? 3000}`;
const TENANT_SLUG = 'demo-lagos';
const PHARMACY = { branch: '0d3e0000-0000-4000-8000-000000000203', owner: '0d3e0000-0000-4000-8000-00000000000a', merchant: '0d3e0000-0000-4000-8000-0000000000a3' };
const MAMA_PUT = { branch: '0d3e0000-0000-4000-8000-000000000201', owner: '0d3e0000-0000-4000-8000-000000000003', merchant: '0d3e0000-0000-4000-8000-0000000000a1' };
const CITY_ID = '0d3e0000-0000-4000-8000-000000000100';
const AREA = { minLat: 6.42, maxLat: 6.455, minLng: 3.41, maxLng: 3.465 }; // Victoria Island and Ikoyi: within 5 km of the demo stores
const SPEED_MS = (30 / 3.6) * speedup; // 30 km/h in Lagos traffic, sped up

const env = parseEnv(process.env);
const tokens = new TokenService(env);
const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
const rnd = (a: number, b: number) => a + Math.random() * (b - a);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a);

let tenantId = '';
async function token(userId: string, roles: string[], merchantIds: string[] = []) {
  return (await tokens.issueAccess({ userId, tenantId, sessionId: randomUUID(), roles, permissions: permissionsForRoles(roles), merchantIds })).token;
}

async function api<T = any>(tok: string, method: string, path: string, body?: unknown): Promise<T> { // eslint-disable-line @typescript-eslint/no-explicit-any
  const r = await fetch(`${API}/v1${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-Tenant': TENANT_SLUG, Authorization: `Bearer ${tok}`, ...(method === 'GET' ? {} : { 'Idempotency-Key': randomUUID() }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`${method} ${path} → ${r.status} ${text.slice(0, 200)}`);
  return (text ? JSON.parse(text) : null) as T;
}

// ───────────── Setup ─────────────

async function ensureUser(phone: string, name: string, role: string): Promise<string> {
  const id = (await db.query<{ id: string }>(
    `INSERT INTO users (tenant_id, phone_e164, display_name, phone_verified_at) VALUES ($1, $2, $3, now())
     ON CONFLICT (tenant_id, phone_e164) DO UPDATE SET display_name = EXCLUDED.display_name RETURNING id::text`, [tenantId, phone, name])).rows[0]!.id;
  await db.query(`INSERT INTO role_assignments (tenant_id, user_id, role_id) SELECT $1, $2, r.id FROM roles r WHERE r.tenant_id IS NULL AND r.key = $3 ON CONFLICT DO NOTHING`, [tenantId, id, role]);
  return id;
}

interface SimCourier { name: string; userId: string; tok: string; lat: number; lng: number; target: { lat: number; lng: number } | null; jobId: string | null; ignoring: string | null }

async function setupCouriers(): Promise<SimCourier[]> {
  const box = new CryptoBox(env.DATA_ENCRYPTION_KEY);
  const out: SimCourier[] = [];
  for (let i = 1; i <= courierCount; i++) {
    const n = String(i).padStart(3, '0');
    const name = `Sim Rider ${n}`;
    const userId = await ensureUser(`+23480990${n}00`, name, 'courier');
    const nin = `9900000${n}0`.padEnd(11, '0');
    const id = randomUUID();
    await db.query(
      `INSERT INTO couriers (id, tenant_id, user_id, city_id, status, full_name, vehicle_type, plate_number, nin_last4, nin_hash, kyc_status, kyc_provider,
         bank_code, bank_account_sealed, bank_account_last4, bank_account_name, approved_at)
       VALUES ($1, $2, $3, $4, 'approved', $5, 'motorbike', $6, $7, $8, 'verified', 'sandbox', '058', $9, '0000', $5, now())
       ON CONFLICT (tenant_id, user_id) DO UPDATE SET status = 'approved'`,
      [id, tenantId, userId, CITY_ID, name, `SIM-${n}`, nin.slice(-4), keyedHash(env.HASH_PEPPER, 'nin', tenantId, nin), box.seal('0000000000', `courier-bank:${id}`)]);
    out.push({ name, userId, tok: await token(userId, ['courier']), lat: rnd(AREA.minLat, AREA.maxLat), lng: rnd(AREA.minLng, AREA.maxLng), target: null, jobId: null, ignoring: null });
  }
  return out;
}

async function setupCustomers(n: number) {
  const areas = await api<{ data: Array<{ name: string; center: { lat: number; lng: number } }> }>(await token(randomUUID(), []), 'GET', '/geo/areas').catch(() => null);
  const out: Array<{ userId: string; tok: string; addressId: string }> = [];
  for (let i = 1; i <= n; i++) {
    const userId = await ensureUser(`+23480991${String(i).padStart(3, '0')}00`, `Sim Customer ${i}`, 'customer');
    const tok = await token(userId, ['customer']);
    const existing = await api<{ data: Array<{ id: string }> }>(tok, 'GET', '/me/addresses');
    let addressId = existing.data[0]?.id;
    if (!addressId) {
      // Near Victoria Island / Lekki, inside the pharmacy's 7 km radius.
      const base = areas?.data.find((a) => a.name === (i % 2 ? 'Victoria Island' : 'Lekki Phase 1'))?.center ?? { lat: 6.43, lng: 3.43 };
      addressId = (await api<{ id: string }>(tok, 'POST', '/me/addresses', {
        label: 'Home', formatted: `${i} Simulation Street`, landmark: 'Simulated', location: { lat: base.lat + rnd(-0.004, 0.004), lng: base.lng + rnd(-0.004, 0.004) },
      })).id;
    }
    out.push({ userId, tok, addressId });
  }
  return out;
}

// ───────────── Behaviour ─────────────

function moveTowards(c: SimCourier, seconds: number) {
  if (!c.target) {
    // Idle riders drift around.
    c.lat = Math.min(AREA.maxLat, Math.max(AREA.minLat, c.lat + rnd(-0.0005, 0.0005)));
    c.lng = Math.min(AREA.maxLng, Math.max(AREA.minLng, c.lng + rnd(-0.0005, 0.0005)));
    return false;
  }
  const dLat = c.target.lat - c.lat; const dLng = c.target.lng - c.lng;
  const distM = Math.hypot(dLat * 111_000, dLng * 109_000);
  const step = SPEED_MS * seconds;
  if (distM <= step) { c.lat = c.target.lat; c.lng = c.target.lng; return true; }
  c.lat += (dLat * step) / distM; c.lng += (dLng * step) / distM;
  return false;
}

async function codes(jobId: string) {
  return (await db.query<{ pickup: string; dropoff: string }>(`SELECT pickup_code AS pickup, dropoff_code AS dropoff FROM deliveries WHERE id = $1`, [jobId])).rows[0]!;
}

async function courierTick(c: SimCourier, dt: number) {
  const arrived = moveTowards(c, dt);
  await api(c.tok, 'POST', '/courier/location', { points: [{ lat: c.lat, lng: c.lng, at: new Date().toISOString(), speedKmh: c.target ? 30 : 0 }] });
  if (c.jobId) {
    const job = await api<{ status: string; pickup: { lat: number; lng: number }; dropoff: { lat: number; lng: number } }>(c.tok, 'GET', `/courier/jobs/${c.jobId}`);
    if (job.status === 'COURIER_ASSIGNED') {
      c.target = job.pickup;
      if (arrived) await api(c.tok, 'POST', `/courier/jobs/${c.jobId}/steps`, { step: 'arrived_pickup' });
    } else if (job.status === 'COURIER_ARRIVED_AT_PICKUP') {
      await api(c.tok, 'POST', `/courier/jobs/${c.jobId}/steps`, { step: 'picked_up', code: (await codes(c.jobId)).pickup });
      c.target = job.dropoff;
      log(`${c.name} picked up`);
    } else if (job.status === 'IN_TRANSIT') {
      c.target = job.dropoff;
      if (arrived) await api(c.tok, 'POST', `/courier/jobs/${c.jobId}/steps`, { step: 'arrived_dropoff' });
    } else if (job.status === 'COURIER_ARRIVED_AT_DESTINATION') {
      await api(c.tok, 'POST', `/courier/jobs/${c.jobId}/steps`, { step: 'delivered', code: (await codes(c.jobId)).dropoff });
      log(`${c.name} delivered`);
      c.jobId = null; c.target = null;
    } else { c.jobId = null; c.target = null; }
    return;
  }
  const { offer } = await api<{ offer: { id: string; job: { orderNumber: number } } | null }>(c.tok, 'GET', '/courier/offers/current');
  if (!offer || offer.id === c.ignoring) return;
  const roll = Math.random();
  if (roll < 0.15) { c.ignoring = offer.id; log(`${c.name} ignores #${offer.job.orderNumber}`); return; }
  try {
    const r = await api<{ id?: string }>(c.tok, 'POST', `/courier/offers/${offer.id}/response`, { accept: roll >= 0.3 });
    if (r.id) { c.jobId = r.id; log(`${c.name} accepted #${offer.job.orderNumber}`); } else log(`${c.name} declined #${offer.job.orderNumber}`);
  } catch (e) {
    log(`${c.name}: ${(e as Error).message.slice(0, 80)}`);
  }
}

async function placeOrder(customers: Awaited<ReturnType<typeof setupCustomers>>, owners: Record<string, string>) {
  const cust = customers[Math.floor(Math.random() * customers.length)]!;
  const store = Math.random() < 0.7 ? PHARMACY : MAMA_PUT;
  const menu = await api<{ branch: { status: { orderable: boolean } }; categories: Array<{ products: Array<{ available: boolean; optionGroups: Array<{ minSelect: number; options: Array<{ id: string }> }>; variants: Array<{ id: string; available: boolean }> }> }> }>(cust.tok, 'GET', `/branches/${store.branch}/catalog`);
  if (!menu.branch.status.orderable) return null;
  const products = menu.categories.flatMap((c) => c.products).filter((p) => p.available && p.variants.some((v) => v.available));
  const p = products[Math.floor(Math.random() * products.length)]!;
  const cart = await api<{ id: string; lines: Array<{ id: string }> }>(cust.tok, 'POST', '/carts', { branchId: store.branch });
  for (const l of cart.lines) await api(cust.tok, 'DELETE', `/carts/${cart.id}/items/${l.id}`);
  const optionIds = p.optionGroups.filter((g) => g.minSelect > 0).map((g) => g.options[0]!.id);
  await api(cust.tok, 'POST', `/carts/${cart.id}/items`, { variantId: p.variants.find((v) => v.available)!.id, quantity: 1 + Math.floor(Math.random() * 3), optionIds });
  const q = await api<{ id: string }>(cust.tok, 'POST', `/carts/${cart.id}/quote`, { addressId: cust.addressId });
  const o = await api<{ id: string; number: number }>(cust.tok, 'POST', '/orders', { quoteId: q.id, paymentMethod: 'cod' });
  await sleep(2000);
  await api(owners[store.branch]!, 'POST', `/merchant/orders/${o.id}/transition`, { event: 'merchant_accept' });
  log(`order #${o.number} placed and accepted (${store === PHARMACY ? 'pharmacy' : 'Mama Put'})`);
  return o.id;
}

async function main() {
  await db.connect();
  const health = await fetch(`${API}/v1/health`).catch(() => null);
  if (!health?.ok) throw new Error(`API not reachable at ${API}. Start it with DISPATCH_TICK_MS=1000.`);
  tenantId = (await db.query<{ id: string }>(`SELECT id::text FROM tenants WHERE slug = $1`, [TENANT_SLUG])).rows[0]!.id;
  await db.query(`SELECT set_config('app.tenant_id', $1, false)`, [tenantId]);
  const started = new Date();
  const couriers = await setupCouriers();
  const customers = await setupCustomers(6);
  const owners = { [PHARMACY.branch]: await token(PHARMACY.owner, ['merchant_owner'], [PHARMACY.merchant]), [MAMA_PUT.branch]: await token(MAMA_PUT.owner, ['merchant_owner'], [MAMA_PUT.merchant]) };
  for (const c of couriers) await api(c.tok, 'PUT', '/courier/availability', { online: true, location: { lat: c.lat, lng: c.lng } });
  log(`${couriers.length} couriers online; running ${minutes} min at ${speedup}x riding speed`);

  const end = Date.now() + minutes * 60_000;
  let nextOrder = Date.now();
  let last = Date.now();
  let refresh = Date.now() + 8 * 60_000;
  while (Date.now() < end) {
    const dt = (Date.now() - last) / 1000; last = Date.now();
    if (Date.now() >= nextOrder && Date.now() < end - 45_000) {
      placeOrder(customers, owners).catch((e) => log('order failed:', (e as Error).message.slice(0, 120)));
      nextOrder = Date.now() + rnd(8_000, 20_000);
    }
    if (Date.now() >= refresh) { for (const c of couriers) c.tok = await token(c.userId, ['courier']); refresh = Date.now() + 8 * 60_000; }
    await Promise.all(couriers.map((c) => courierTick(c, dt).catch((e) => log(`${c.name}:`, (e as Error).message.slice(0, 120)))));
    await sleep(2000);
  }
  // No new orders: let riders take what is still waiting and finish what they carry (up to 2 minutes), then go offline.
  const waiting = async () => (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM deliveries WHERE tenant_id = $1 AND created_at >= $2 AND status = 'COURIER_ASSIGNMENT_PENDING'`, [tenantId, started])).rows[0]!.n;
  for (let i = 0; i < 60 && (couriers.some((c) => c.jobId) || (await waiting()) > 0); i++) {
    const dt = (Date.now() - last) / 1000; last = Date.now();
    await Promise.all(couriers.map((c) => courierTick(c, dt).catch(() => undefined)));
    await sleep(2000);
  }
  for (const c of couriers) await api(c.tok, 'PUT', '/courier/availability', { online: false }).catch(() => undefined);

  const q = async <T extends pg.QueryResultRow>(sql: string) => (await db.query<T>(sql, [tenantId, started])).rows;
  const deliveries = await q<{ status: string; n: number }>(`SELECT d.status::text AS status, count(*)::int AS n FROM deliveries d WHERE d.tenant_id = $1 AND d.created_at >= $2 GROUP BY 1 ORDER BY 1`);
  const offers = await q<{ status: string; n: number }>(`SELECT o.status::text AS status, count(*)::int AS n FROM delivery_offers o WHERE o.tenant_id = $1 AND o.created_at >= $2 GROUP BY 1 ORDER BY 1`);
  const timing = await q<{ assign_s: number | null; deliver_s: number | null }>(`
    SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM assigned_at - dispatch_after)) AS assign_s,
           percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM delivered_at - assigned_at)) AS deliver_s
    FROM deliveries WHERE tenant_id = $1 AND created_at >= $2 AND assigned_at IS NOT NULL`);
  const balanced = await q<{ ok: boolean }>(`
    SELECT COALESCE(bool_and(dr = cr), true) AS ok FROM (
      SELECT t.id, SUM(e.amount_kobo) FILTER (WHERE e.direction = 'dr') AS dr, SUM(e.amount_kobo) FILTER (WHERE e.direction = 'cr') AS cr
      FROM ledger_transactions t JOIN ledger_entries e ON e.transaction_id = t.id WHERE t.tenant_id = $1 AND t.posted_at >= $2 GROUP BY t.id) x`);
  console.log('\nDeliveries by status:'); console.table(deliveries);
  console.log('Offers by outcome:'); console.table(offers);
  console.log(`Median wait for a courier after dispatch: ${Math.round(timing[0]?.assign_s ?? 0)} s; median accept → delivered: ${Math.round(timing[0]?.deliver_s ?? 0)} s (at ${speedup}x riding speed)`);
  console.log(`Every ledger transaction balanced: ${balanced[0]?.ok}`);
  await db.end();
}

main().catch(async (e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  await db.end().catch(() => undefined);
  process.exit(1);
});
