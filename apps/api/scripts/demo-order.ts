/**
 * Places one cash order at CarePoint Pharmacy for a simulated customer and has the pharmacy accept it,
 * so a courier who is online nearby gets an offer. Development only (demos and device tests).
 *
 *   pnpm --filter @trekk/api demo:order
 *
 * Prints the order number, the store's pickup code and the customer's drop-off code.
 */
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { parseEnv } from '../src/config/env';
import { permissionsForRoles } from '../src/identity/permissions';
import { TokenService } from '../src/identity/token.service';

if (process.env.NODE_ENV === 'production') throw new Error('Refusing to run in production.');
const API = `http://localhost:${process.env.PORT ?? 3000}`;
const BRANCH = '0d3e0000-0000-4000-8000-000000000203';
const FEMI = { id: '0d3e0000-0000-4000-8000-00000000000a', merchant: '0d3e0000-0000-4000-8000-0000000000a3' };

async function main() {
  const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  const tenantId = (await db.query<{ id: string }>(`SELECT id::text FROM tenants WHERE slug = 'demo-lagos'`)).rows[0]!.id;
  const customer = (await db.query<{ id: string }>(`SELECT id::text FROM users WHERE tenant_id = $1 AND phone_e164 = '+2348099100100'`, [tenantId])).rows[0]?.id;
  if (!customer) throw new Error('Run simulate:fleet once first (it creates the simulated customers).');
  await db.end();
  const tokens = new TokenService(parseEnv(process.env));
  const tok = async (userId: string, roles: string[], merchantIds: string[] = []) =>
    (await tokens.issueAccess({ userId, tenantId, sessionId: randomUUID(), roles, permissions: permissionsForRoles(roles), merchantIds })).token;
  const call = async <T = any>(t: string, method: string, path: string, body?: unknown): Promise<T> => { // eslint-disable-line @typescript-eslint/no-explicit-any
    const r = await fetch(`${API}/v1${path}`, { method, headers: { 'Content-Type': 'application/json', 'X-Tenant': 'demo-lagos', Authorization: `Bearer ${t}`, ...(method === 'GET' ? {} : { 'Idempotency-Key': randomUUID() }) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    if (!r.ok) throw new Error(`${method} ${path} → ${r.status} ${text}`);
    return JSON.parse(text) as T;
  };
  const c = await tok(customer, ['customer']);
  const address = (await call<{ data: Array<{ id: string }> }>(c, 'GET', '/me/addresses')).data[0]!.id;
  const menu = await call<{ categories: Array<{ products: Array<{ name: string; variants: Array<{ id: string }> }> }> }>(c, 'GET', `/branches/${BRANCH}/catalog`);
  const vitc = menu.categories.flatMap((x) => x.products).find((p) => p.name.startsWith('Vitamin C'))!;
  const cart = await call<{ id: string; lines: Array<{ id: string }> }>(c, 'POST', '/carts', { branchId: BRANCH });
  for (const l of cart.lines) await call(c, 'DELETE', `/carts/${cart.id}/items/${l.id}`);
  await call(c, 'POST', `/carts/${cart.id}/items`, { variantId: vitc.variants[0]!.id, quantity: 1 });
  const q = await call<{ id: string }>(c, 'POST', `/carts/${cart.id}/quote`, { addressId: address, tip: 20000 });
  const o = await call<{ id: string; number: number; total: { amount: number } }>(c, 'POST', '/orders', { quoteId: q.id, paymentMethod: 'cod' });
  const accepted = await call<{ courierJob: { pickupCode: string } }>(await tok(FEMI.id, ['merchant_owner'], [FEMI.merchant]), 'POST', `/merchant/orders/${o.id}/transition`, { event: 'merchant_accept' });
  const mine = await call<{ courierJob: { dropoffCode: string } }>(c, 'GET', `/orders/${o.id}`);
  console.log(JSON.stringify({ orderId: o.id, number: o.number, total: o.total.amount, pickupCode: accepted.courierJob.pickupCode, dropoffCode: mine.courierJob.dropoffCode }));
}

main().catch((e: unknown) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
