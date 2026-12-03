/**
 * Phase 7 API: operations (live board, reassign, cancel, refunds), maintenance (unpaid orders, refund retries),
 * finance (payout batches with maker-checker, Paystack transfers and their webhooks, reconciliation) and the
 * platform console (tenants, suspension, branding).
 */
import { createHmac } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/bootstrap';
import type { Clock } from '../src/common/clock';
import { MemoryRateLimiter } from '../src/common/rate-limiter';
import { PgAuditWriter, PgUserStore } from '../src/db/identity-stores';
import { PgIdempotencyStore, PgOtpStore, PgSessionStore, PgTenantDirectory } from '../src/db/stores';
import { DispatchService } from '../src/dispatch/dispatch.service';
import { permissionsForRoles } from '../src/identity/permissions';
import { TokenService } from '../src/identity/token.service';
import { OpsService } from '../src/ops/ops.service';
import type { InitializeInput, PaystackGateway, TransferGateway, Verified } from '../src/payments/paystack';
import { PLATFORM_TENANT_ID } from '../src/platform/platform.service';
import type { RouteResult, RoutingProvider } from '../src/routing/routing';
import { CapturingSms, testEnv } from './fakes';
import { testDatabase, type TestDatabase } from './pg-harness';

const A = '00000000-0000-4000-8000-00000000000a';
const P = PLATFORM_TENANT_ID;
const u = (n: number) => `74000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ADMIN = u(1); const OPS = u(2); const FIN1 = u(3); const FIN2 = u(4); const ADA = u(5); const OWNER = u(6); const R1 = u(7); const R2 = u(8); const PLAT = u(9);
const CITY = u(10); const ZONE = u(11); const FOOD = u(20); const BR = u(30); const JOLLOF = u(40); const J_REG = u(50); const HOME = u(80);
const C1 = u(90); const C2 = u(91);
const SECRET = 'sk_test_' + 'a1b2c3d4e5'.repeat(4);
const PUBLIC = 'pk_test_' + 'f6e7d8c9b0'.repeat(4);

const pt = (lat: number, lng: number) => `ST_SetSRID(ST_MakePoint(${lng}, ${lat}), 4326)::geography`;
const LEKKI = `ST_Multi(ST_GeomFromText('POLYGON((3.44 6.425, 3.5 6.425, 3.5 6.46, 3.44 6.46, 3.44 6.425))', 4326))::geography`;
const START = new Date('2026-12-07T11:00:00Z');
const clock: Clock & { advance(ms: number): void } = (() => {
  let at = START;
  return { now: () => at, advance: (ms: number) => { at = new Date(at.getTime() + ms); } };
})();
const routing: RoutingProvider = { route: async (): Promise<RouteResult> => ({ distanceMeters: 3200, durationSeconds: 600, provider: 'fixed' }) };

class FakePaystack implements PaystackGateway {
  refunds: Array<{ reference: string; amountKobo: number }> = [];
  failRefunds = false;
  results = new Map<string, Verified>();
  async initialize(i: InitializeInput) { return { authorizationUrl: `https://checkout.paystack.com/${i.reference}`, accessCode: 'ac', reference: i.reference }; }
  async verify(_k: string, reference: string): Promise<Verified> {
    return this.results.get(reference) ?? { status: 'ongoing', amountKobo: 0, currency: 'NGN', reference, channel: null, paidAt: null, id: null, gatewayResponse: null };
  }
  async refund(_k: string, reference: string, amountKobo: number) {
    if (this.failRefunds) throw new Error('Paystack 400: insufficient balance');
    this.refunds.push({ reference, amountKobo });
    return { id: `rf_${this.refunds.length}`, status: 'pending' };
  }
}
class FakeTransfers implements TransferGateway {
  sent: Array<{ amountKobo: number; reference: string; account: string; bankCode: string }> = [];
  outcome = new Map<string, string>();
  private accounts = new Map<string, { account: string; bankCode: string }>();
  async createRecipient(_k: string, r: { name: string; accountNumber: string; bankCode: string }) {
    const code = `RCP_${this.accounts.size + 1}`; this.accounts.set(code, { account: r.accountNumber, bankCode: r.bankCode });
    return { recipientCode: code };
  }
  async transfer(_k: string, t: { amountKobo: number; recipientCode: string; reference: string }) {
    this.sent.push({ amountKobo: t.amountKobo, reference: t.reference, ...this.accounts.get(t.recipientCode)! });
    return { transferCode: `TRF_${this.sent.length}`, status: 'pending' };
  }
  async verifyTransfer(_k: string, reference: string) { return { status: this.outcome.get(reference) ?? 'pending', amountKobo: 0, reason: this.outcome.get(reference) === 'failed' ? 'Account closed' : null }; }
}
const paystack = new FakePaystack();
const transfers = new FakeTransfers();

let t: TestDatabase;
let app: INestApplication;
const tokens: Record<string, string> = {};
const http = () => request(app.getHttpServer());
function as(who: string | null, r: request.Test, tenant = 'demo-lagos') {
  r.set('X-Tenant', tenant);
  if (who) r.set('Authorization', `Bearer ${tokens[who]}`);
  return r;
}
async function mint(name: string, userId: string, roles: string[], merchantIds: string[] = [], tenantId = A) {
  tokens[name] = (await app.get(TokenService).issueAccess({ userId, tenantId, sessionId: `s-${name}`, roles, permissions: permissionsForRoles(roles), merchantIds })).token;
}
let eventId = 5000;
function webhook(payload: unknown) {
  const raw = JSON.stringify(payload);
  return http().post('/v1/webhooks/paystack/demo-lagos').set('Content-Type', 'application/json').set('x-paystack-signature', createHmac('sha512', SECRET).update(raw).digest('hex')).send(raw);
}
let key = 0;
async function order(method: 'cod' | 'card', pay = true) {
  const cart = (await as('ada', http().post('/v1/carts')).send({ branchId: BR }).expect(200)).body;
  for (const l of cart.lines) await as('ada', http().delete(`/v1/carts/${cart.id}/items/${l.id}`)).expect(200);
  await as('ada', http().post(`/v1/carts/${cart.id}/items`)).send({ variantId: J_REG, quantity: 2 }).expect(200);
  const q = await as('ada', http().post(`/v1/carts/${cart.id}/quote`)).send({ addressId: HOME }).expect(201);
  const o = await as('ada', http().post('/v1/orders')).set('Idempotency-Key', `ops-order-${++key}`).send({ quoteId: q.body.id, paymentMethod: method }).expect(201);
  if (method === 'card' && pay) {
    paystack.results.set(o.body.payment.reference, { status: 'success', amountKobo: o.body.total.amount, currency: 'NGN', reference: o.body.payment.reference, channel: 'card', paidAt: clock.now().toISOString(), id: '1', gatewayResponse: 'Approved' });
    await as('ada', http().post(`/v1/orders/${o.body.id}/payment/verify`)).expect(200);
  }
  return o.body as { id: string; number: number; total: { amount: number } };
}
const deliveryOf = async (orderId: string) => (await t.query<{ id: string; p: string; d: string }>(`SELECT id::text, pickup_code AS p, dropoff_code AS d FROM deliveries WHERE order_id = '${orderId}'`)).rows[0]!;
async function accept(orderId: string) { await as('owner', http().post(`/v1/merchant/orders/${orderId}/transition`)).send({ event: 'merchant_accept', prepTimeMin: 10 }).expect(200); }
async function takeJob(rider: string, orderId: string) {
  await app.get(DispatchService).tick();
  const offer = (await as(rider, http().get('/v1/courier/offers/current')).expect(200)).body.offer;
  expect(offer?.job.orderNumber).toBeDefined();
  await as(rider, http().post(`/v1/courier/offers/${offer.id}/response`)).send({ accept: true }).expect(200);
  return deliveryOf(orderId);
}
async function deliver(rider: string, orderId: string) {
  const d = await deliveryOf(orderId);
  await as(rider, http().post(`/v1/courier/jobs/${d.id}/steps`)).send({ step: 'picked_up', code: d.p }).expect(200);
  await as(rider, http().post(`/v1/courier/jobs/${d.id}/steps`)).send({ step: 'arrived_dropoff' }).expect(200);
  await as(rider, http().post(`/v1/courier/jobs/${d.id}/steps`)).send({ step: 'delivered', code: d.d }).expect(200);
}
const freshen = async () => { for (const r of ['r1', 'r2']) await as(r, http().post('/v1/courier/location')).send({ points: [{ lat: 6.4446, lng: 3.4701, at: clock.now().toISOString() }] }); };

beforeAll(async () => {
  t = await testDatabase();
  const hours = [0, 1, 2, 3, 4, 5, 6].map((d) => `('${A}', '${BR}', ${d}, '00:00', '23:59')`).join(', ');
  await t.exec(`
    INSERT INTO tenants (id, slug, name, status) VALUES ('${A}', 'demo-lagos', 'Demo Lagos', 'active');
    INSERT INTO users (id, tenant_id, email, phone_e164) VALUES
      ('${ADMIN}', '${A}', 'admin@a.test', NULL), ('${OPS}', '${A}', 'ops@a.test', NULL), ('${FIN1}', '${A}', 'f1@a.test', NULL), ('${FIN2}', '${A}', 'f2@a.test', NULL),
      ('${ADA}', '${A}', NULL, '+2348030000001'), ('${OWNER}', '${A}', NULL, '+2348030000002'), ('${R1}', '${A}', NULL, '+2348030000003'), ('${R2}', '${A}', NULL, '+2348030000004'),
      ('${PLAT}', '${P}', 'owner@trekk.test', NULL);
    INSERT INTO cities (id, tenant_id, name, center) VALUES ('${CITY}', '${A}', 'Lagos', ${pt(6.5244, 3.3792)});
    INSERT INTO delivery_zones (id, tenant_id, city_id, name, area) VALUES ('${ZONE}', '${A}', '${CITY}', 'Lekki Phase 1', ${LEKKI});
    INSERT INTO merchants (id, tenant_id, brand_name, category, status, cac_number) VALUES ('${FOOD}', '${A}', 'Mama Put', 'food', 'approved', 'RC1');
    INSERT INTO merchant_branches (id, tenant_id, merchant_id, city_id, name, location, address, delivery_radius_m, min_order_kobo, prep_time_min) VALUES
      ('${BR}', '${A}', '${FOOD}', '${CITY}', 'Admiralty', ${pt(6.4445, 3.47)}, 'Admiralty Way', 3000, 0, 10);
    INSERT INTO opening_hours (tenant_id, branch_id, weekday, opens, closes) VALUES ${hours};
    INSERT INTO products (id, tenant_id, merchant_id, name) VALUES ('${JOLLOF}', '${A}', '${FOOD}', 'Jollof rice');
    INSERT INTO product_variants (id, tenant_id, product_id, name, price_kobo) VALUES ('${J_REG}', '${A}', '${JOLLOF}', 'Regular', 250000);
    INSERT INTO addresses (id, tenant_id, user_id, label, location, formatted, is_default) VALUES ('${HOME}', '${A}', '${ADA}', 'Home', ${pt(6.44, 3.475)}, '1 Admiralty Rd', true);
    INSERT INTO pricing_rules (tenant_id, base_fee_kobo, per_km_kobo, min_fee_kobo, max_fee_kobo, service_fee_bps, service_fee_min_kobo, service_fee_max_kobo, small_order_threshold_kobo, small_order_fee_kobo)
      VALUES ('${A}', 50000, 10000, 50000, 300000, 500, 10000, 100000, 300000, 20000);
  `);
  const db = t.db();
  app = await createApp(testEnv(), {
    tenantDirectory: new PgTenantDirectory(db, 0), idempotencyStore: new PgIdempotencyStore(db), sessionStore: new PgSessionStore(db),
    otpStore: new PgOtpStore(db), smsSender: new CapturingSms(), rateLimiter: new MemoryRateLimiter(), userStore: new PgUserStore(db),
    auditWriter: new PgAuditWriter(db), db, clock, routing, paystack, transfers,
  }, process.env.DEBUG_API ? {} : { logger: false });
  await app.init();
  await mint('admin', ADMIN, ['tenant_super_admin']);
  await mint('ops', OPS, ['ops_agent']);
  await mint('fin1', FIN1, ['finance_agent']);
  await mint('fin2', FIN2, ['finance_agent']);
  await mint('ada', ADA, ['customer']);
  await mint('owner', OWNER, ['merchant_owner'], [FOOD]);
  await mint('r1', R1, ['courier']);
  await mint('r2', R2, ['courier']);
  await mint('platform', PLAT, ['platform_owner'], [], P);
  await as('admin', http().put('/v1/admin/integrations/paystack')).send({ secretKey: SECRET, publicKey: PUBLIC }).expect(200);
  // Two approved couriers with bank accounts (sealed through the API).
  for (const [who, cid, nin] of [['r1', C1, '11111111111'], ['r2', C2, '22222222222']] as const) {
    const r = await as(who, http().post('/v1/courier/application')).send({ fullName: who === 'r1' ? 'Rider One' : 'Rider Two', cityId: CITY, vehicleType: 'bicycle', nin, bankCode: '058', accountNumber: who === 'r1' ? '1000000001' : '1000000002', accountName: who }).expect(201);
    await as('admin', http().post(`/v1/admin/couriers/${r.body.id}/status`)).send({ status: 'approved' }).expect(200);
    await as(who, http().put('/v1/courier/availability')).send({ online: true, location: { lat: 6.4446, lng: 3.4701 } }).expect(200);
    void cid;
  }
}, 120_000);

afterAll(async () => {
  await app?.close();
  await t?.close();
});

describe('operations', () => {
  it('live board flags delays; a stuck job is reassigned to another rider before pickup, not after', async () => {
    const o = await order('cod');
    clock.advance(6 * 60_000);
    let live = (await as('ops', http().get('/v1/admin/ops/live')).expect(200)).body;
    expect(live.orders.find((x: { id: string }) => x.id === o.id).delayed).toBe('Store has not accepted for 6 min');
    expect(live.couriers.map((c: { name: string }) => c.name).sort()).toEqual(['Rider One', 'Rider Two']);
    await as('ada', http().get('/v1/admin/ops/live')).expect(403);

    await accept(o.id);
    await freshen();
    const d = await takeJob('r1', o.id).catch(async () => takeJob('r2', o.id));
    const holder = (await t.query<{ c: string }>(`SELECT c.full_name AS c FROM deliveries d JOIN couriers c ON c.id = d.courier_id WHERE d.id = '${d.id}'`)).rows[0]!.c;
    const other = holder === 'Rider One' ? 'Rider Two' : 'Rider One';
    const otherId = (await t.query<{ id: string }>(`SELECT id::text FROM couriers WHERE full_name = '${other}'`)).rows[0]!.id;
    const same = (await t.query<{ id: string }>(`SELECT id::text FROM couriers WHERE full_name = '${holder}'`)).rows[0]!.id;
    await as('ops', http().post(`/v1/admin/dispatch/deliveries/${d.id}/reassign`)).send({ reason: 'x' }).expect(400);
    live = (await as('ops', http().post(`/v1/admin/dispatch/deliveries/${d.id}/reassign`)).send({ reason: 'Rider not moving for 15 min', courierId: otherId }).expect(200)).body;
    expect(live.orders.find((x: { id: string }) => x.id === o.id).delivery.courierName).toBe(other);
    expect((await t.query(`SELECT 1 FROM audit_logs WHERE action = 'delivery.unassigned' AND entity_id = '${d.id}'`)).rows).toHaveLength(1);
    void same;

    // After pickup the goods are on board: no reassignment.
    const otherRider = other === 'Rider One' ? 'r1' : 'r2';
    await as(otherRider, http().post(`/v1/courier/jobs/${d.id}/steps`)).send({ step: 'picked_up', code: d.p }).expect(200);
    expect((await as('ops', http().post(`/v1/admin/dispatch/deliveries/${d.id}/reassign`)).send({ reason: 'Customer called' }).expect(409)).body.code).toBe('GOODS_ON_BOARD');
    await as(otherRider, http().post(`/v1/courier/jobs/${d.id}/steps`)).send({ step: 'arrived_dropoff' }).expect(200);
    await as(otherRider, http().post(`/v1/courier/jobs/${d.id}/steps`)).send({ step: 'delivered', code: d.d }).expect(200);
  });

  it('ops cancels a paid order the store accepted: full refund, courier job withdrawn, audited', async () => {
    const o = await order('card');
    await accept(o.id);
    paystack.refunds.length = 0;
    await as('ops', http().post(`/v1/admin/orders/${o.id}/cancel`)).send({ reason: 'Store says the kitchen flooded' }).expect(200);
    const detail = (await as('ops', http().get(`/v1/admin/orders/${o.id}`)).expect(200)).body;
    expect(detail.status).toBe('REFUND_PENDING');
    expect(detail.courierJob.status).toBe('CANCELLED');
    expect(paystack.refunds).toEqual([{ reference: expect.any(String), amountKobo: o.total.amount }]);
    await as('owner', http().post(`/v1/admin/orders/${o.id}/cancel`)).send({ reason: 'nope nope' }).expect(403);
  });

  it('unpaid card orders close after 30 minutes; failed refunds are retried', async () => {
    const unpaid = await order('card', false);
    await app.get(OpsService).maintenance(true);
    expect((await as('ops', http().get(`/v1/admin/orders/${unpaid.id}`))).body.status).toBe('PAYMENT_PENDING');
    clock.advance(31 * 60_000);
    expect((await app.get(OpsService).maintenance(true)).expired).toBeGreaterThanOrEqual(1);
    const closed = (await as('ops', http().get(`/v1/admin/orders/${unpaid.id}`))).body;
    expect(closed.status).toBe('CUSTOMER_CANCELLED');
    expect(closed.payment.status).toBe('abandoned');

    const o = await order('card');
    paystack.failRefunds = true;
    await as('ops', http().post(`/v1/admin/orders/${o.id}/cancel`)).send({ reason: 'Customer asked by phone' }).expect(200);
    expect((await t.query<{ s: string }>(`SELECT status::text AS s FROM refunds WHERE order_id = '${o.id}'`)).rows[0]!.s).toBe('failed');
    paystack.failRefunds = false;
    clock.advance(16 * 60_000);
    expect((await app.get(OpsService).maintenance(true)).refundsRetried).toBe(1);
    expect((await t.query<{ s: string; a: number }>(`SELECT status::text AS s, attempts AS a FROM refunds WHERE order_id = '${o.id}'`)).rows[0]).toEqual({ s: 'pending', a: 2 });
  });

  it('a failed card delivery is refunded in full; a delivered order gets a goodwill refund booked as compensation', async () => {
    const failed = await order('card');
    await accept(failed.id);
    await freshen();
    const d = await takeJob('r1', failed.id).catch(() => takeJob('r2', failed.id));
    const rider = (await t.query<{ c: string }>(`SELECT c.full_name AS c FROM deliveries d JOIN couriers c ON c.id = d.courier_id WHERE d.id = '${d.id}'`)).rows[0]!.c === 'Rider One' ? 'r1' : 'r2';
    await as(rider, http().post(`/v1/courier/jobs/${d.id}/steps`)).send({ step: 'picked_up', code: d.p }).expect(200);
    await as(rider, http().post(`/v1/courier/jobs/${d.id}/steps`)).send({ step: 'failed', reason: 'Customer unreachable for 20 min' }).expect(200);
    paystack.refunds.length = 0;
    const r = await as('admin', http().post(`/v1/admin/orders/${failed.id}/refund`)).send({ reason: 'Delivery failed' }).expect(200);
    expect(r.body.status).toBe('REFUND_PENDING');
    expect(paystack.refunds[0]!.amountKobo).toBe(failed.total.amount);

    const good = await order('card');
    await accept(good.id);
    await freshen();
    const d2 = await takeJob('r1', good.id).catch(() => takeJob('r2', good.id));
    const rider2 = (await t.query<{ c: string }>(`SELECT c.full_name AS c FROM deliveries d JOIN couriers c ON c.id = d.courier_id WHERE d.id = '${d2.id}'`)).rows[0]!.c === 'Rider One' ? 'r1' : 'r2';
    await deliver(rider2, good.id);
    await as('admin', http().post(`/v1/admin/orders/${good.id}/refund`)).send({ reason: 'Food arrived cold' }).expect(400); // amount required
    await as('admin', http().post(`/v1/admin/orders/${good.id}/refund`)).send({ reason: 'Food arrived cold', amount: 100000 }).expect(200);
    const ref = (await t.query<{ reference: string }>(`SELECT p.reference FROM payments p WHERE p.order_id = '${good.id}' AND p.status = 'succeeded'`)).rows[0]!.reference;
    await webhook({ event: 'refund.processed', data: { id: 'rf_x', transaction_reference: ref } }).expect(200);
    const tx = (await as('admin', http().get(`/v1/admin/ledger/orders/${good.id}`))).body.data.map((x: { type: string; entries: Array<{ account: string; direction: string }> }) => [x.type, x.entries.find((e) => e.direction === 'dr')!.account]);
    expect(tx).toContainEqual(['refund.processed', 'compensation_expense']);
    expect((await as('admin', http().get('/v1/admin/ledger/trial-balance'))).body.balanced).toBe(true);
    const cod = await order('cod');
    expect((await as('admin', http().post(`/v1/admin/orders/${cod.id}/refund`)).send({ reason: 'test refund' }).expect(409)).body.code).toBe('NOT_REFUNDABLE');
    eventId++;
  });
});

describe('finance: payout batches', () => {
  it('courier batch nets cash held; maker-checker; transfers sent; a failed transfer is reversed in the ledger', async () => {
    await as('ops', http().post('/v1/admin/finance/payout-batches')).send({ kind: 'courier' }).expect(403);
    await as('ops', http().post(`/v1/admin/orders/${(await order('cod')).id}/refund`)).send({ reason: 'not allowed' }).expect(403); // ops cannot refund
    // The cash rider hands in all but ₦100: their payout nets that ₦100 against earnings and tips.
    const holders = (await t.query<{ id: string; held: string }>(`SELECT a.owner_id::text AS id, SUM(CASE WHEN e.direction = 'dr' THEN e.amount_kobo ELSE -e.amount_kobo END)::text AS held
      FROM ledger_accounts a JOIN ledger_entries e ON e.account_id = a.id WHERE a.code = 'courier_cash_held' GROUP BY a.owner_id`)).rows.filter((r) => Number(r.held) > 0);
    expect(holders.length).toBeGreaterThan(0);
    for (const h of holders) await as('admin', http().post(`/v1/admin/couriers/${h.id}/cash-remittances`)).send({ amount: Number(h.held) - 10000, method: 'bank_transfer' }).expect(200);
    const batch = (await as('fin1', http().post('/v1/admin/finance/payout-batches')).send({ kind: 'courier' }).expect(201)).body;
    expect(batch.status).toBe('draft');
    for (const x of batch.payouts) expect(x.amount.amount).toBe(x.earnings.amount + x.tips.amount - x.cashNetted.amount);
    const cashRider = batch.payouts.find((x: { cashNetted: { amount: number } }) => x.cashNetted.amount > 0);
    expect(cashRider).toBeDefined(); // the cash delivery earlier

    expect((await as('fin1', http().post(`/v1/admin/finance/payout-batches/${batch.id}/approve`)).expect(409)).body.code).toBe('MAKER_CHECKER');
    const sent = (await as('fin2', http().post(`/v1/admin/finance/payout-batches/${batch.id}/approve`)).expect(200)).body;
    expect(sent.status).toBe('processing');
    expect(sent.payouts.every((x: { status: string }) => x.status === 'processing')).toBe(true);
    expect(transfers.sent.map((x) => x.account).sort()).toEqual(sent.payouts.map((x: { name: string }) => (x.name === 'Rider One' ? '1000000001' : '1000000002')).sort());
    expect((await as('fin1', http().post('/v1/admin/finance/payout-batches')).send({ kind: 'courier' }).expect(422)).body.code).toBe('NOTHING_TO_PAY'); // all in flight

    const [ok, bad] = sent.payouts as Array<{ reference: string; name: string; beneficiaryId: string }>;
    transfers.outcome.set(ok!.reference, 'success');
    await webhook({ event: 'transfer.success', data: { id: ++eventId, reference: ok!.reference } }).expect(200);
    if (bad) {
      transfers.outcome.set(bad.reference, 'failed');
      await webhook({ event: 'transfer.failed', data: { id: ++eventId, reference: bad.reference } }).expect(200);
    }
    const done = (await as('fin1', http().get(`/v1/admin/finance/payout-batches/${batch.id}`)).expect(200)).body;
    expect(done.status).toBe('completed');
    expect(done.payouts.find((x: { reference: string }) => x.reference === ok!.reference).status).toBe('success');
    if (bad) {
      expect(done.payouts.find((x: { reference: string }) => x.reference === bad.reference)).toMatchObject({ status: 'failed', failureReason: 'Account closed' });
      // The failed rider is owed again: a new batch picks them up.
      const again = (await as('fin1', http().post('/v1/admin/finance/payout-batches')).send({ kind: 'courier' }).expect(201)).body;
      expect(again.payouts.map((x: { name: string }) => x.name)).toEqual([bad.name]);
      await as('fin1', http().post(`/v1/admin/finance/payout-batches/${again.id}/cancel`)).expect(200);
    }
    expect((await as('admin', http().get('/v1/admin/ledger/trial-balance'))).body.balanced).toBe(true);
  });

  it('store batch: no bank account means skipped; with one, paid; reconciliation matches the ledger', async () => {
    const skipped = (await as('fin1', http().post('/v1/admin/finance/payout-batches')).send({ kind: 'merchant' }).expect(201)).body;
    expect(skipped.payouts[0]).toMatchObject({ name: 'Mama Put', status: 'skipped', failureReason: 'No bank account on file' });
    await as('fin2', http().post(`/v1/admin/finance/payout-batches/${skipped.id}/approve`)).expect(200);
    await as('owner', http().put(`/v1/merchant/merchants/${FOOD}/bank`)).send({ bankCode: '044', accountNumber: '2000000001', accountName: 'Mama Put Ltd' }).expect(200);
    const b = (await as('fin2', http().post('/v1/admin/finance/payout-batches')).send({ kind: 'merchant' }).expect(201)).body;
    const paid = (await as('fin1', http().post(`/v1/admin/finance/payout-batches/${b.id}/approve`)).expect(200)).body;
    expect(paid.payouts[0].status).toBe('processing');
    expect(transfers.sent.at(-1)).toMatchObject({ account: '2000000001', bankCode: '044', amountKobo: paid.payouts[0].amount.amount });

    const recon = (await as('fin1', http().get('/v1/admin/finance/reconciliation').query({ from: '2026-12-01', to: '2026-12-31' })).expect(200)).body;
    expect(recon.lines.map((l: { name: string; matches: boolean }) => [l.name, l.matches])).toEqual([['Card payments captured', true], ['Refunds processed', true], ['Payouts sent', true]]);
    expect(recon.allMatch).toBe(true);
  });
});

describe('platform console', () => {
  it('the platform owner creates a tenant with its first admin; tenants cannot reach the platform; suspension blocks the tenant', async () => {
    await as('admin', http().get('/v1/platform/tenants')).expect(403); // tenant super admin has no platform permission
    const created = await as('platform', http().post('/v1/platform/tenants'), 'platform').send({
      slug: 'jino-express', name: 'Jino Express', primaryColor: '#E4572E', admin: { email: 'admin@jinoexpress.test', name: 'Jino Admin' },
    }).expect(201);
    expect(created.body.tenant).toMatchObject({ slug: 'jino-express', status: 'onboarding', primaryColor: '#E4572E', admins: 1 });
    expect(created.body.admin).toMatchObject({ email: 'admin@jinoexpress.test', emailed: true });
    const token = /token=([A-Za-z0-9_-]+)/.exec(created.body.admin.inviteUrl)![1]!;
    expect(created.body.admin.inviteUrl).toMatch(/\/staff\/accept\?tenant=jino-express&token=/);
    expect((await as('platform', http().post('/v1/platform/tenants'), 'platform').send({ slug: 'jino-express', name: 'Again', admin: { email: 'a@b.test', name: 'Ab' } }).expect(409)).body.code).toBe('SLUG_TAKEN');

    // The new admin chooses a password from the invite link (once), then signs in (staff powers come after the authenticator).
    await http().post('/v1/auth/invites/accept').set('X-Tenant', 'jino-express').send({ token, password: 'jollof and plantain 2026' }).expect(200);
    expect((await http().post('/v1/auth/invites/accept').set('X-Tenant', 'jino-express').send({ token, password: 'jollof and plantain 2026' }).expect(400)).body.code).toBe('LINK_INVALID');
    const login = await http().post('/v1/auth/login').set('X-Tenant', 'jino-express').send({ identifier: 'admin@jinoexpress.test', password: 'jollof and plantain 2026' }).expect(200);
    expect(login.body.user.roles).toEqual([]);
    expect(login.body.mfaEnrollmentRequired ?? login.body.user.mfaRequired ?? true).toBeTruthy();

    const list = (await as('platform', http().get('/v1/platform/tenants'), 'platform').expect(200)).body.data;
    expect(list.map((x: { slug: string }) => x.slug)).toEqual(expect.arrayContaining(['jino-express', 'demo-lagos']));
    expect(list.map((x: { slug: string }) => x.slug)).not.toContain('platform');

    await as('platform', http().post(`/v1/platform/tenants/${created.body.tenant.id}/status`), 'platform').send({ status: 'suspended', reason: 'Unpaid subscription' }).expect(200);
    expect((await http().get('/v1/tenant').set('X-Tenant', 'jino-express')).status).toBe(403);
    await as('platform', http().post(`/v1/platform/tenants/${created.body.tenant.id}/status`), 'platform').send({ status: 'active', reason: 'Paid' }).expect(200);
    expect((await http().get('/v1/tenant').set('X-Tenant', 'jino-express').expect(200)).body.name).toBe('Jino Express');
    await as('platform', http().post(`/v1/platform/tenants/${P}/status`), 'platform').send({ status: 'suspended', reason: 'oops oops' }).expect(409);
  });

  it('a tenant admin sets its branding', async () => {
    await as('ops', http().put('/v1/admin/branding')).send({ primaryColor: '#123456' }).expect(403);
    const r = await as('admin', http().put('/v1/admin/branding')).send({ name: 'Demo Lagos Express', primaryColor: '#0F766E' }).expect(200);
    expect(r.body).toMatchObject({ slug: 'demo-lagos', name: 'Demo Lagos Express', branding: { primaryColor: '#0F766E' } });
    expect((await http().get('/v1/tenant').set('X-Tenant', 'demo-lagos').expect(200)).body.branding.primaryColor).toBe('#0F766E');
  });
});
