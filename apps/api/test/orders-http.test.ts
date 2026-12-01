/**
 * Orders, payments and webhooks end to end: quote → order → Paystack (fake gateway, real signatures)
 * → webhook / verify → ORDER_PLACED, plus cash on delivery, cancellations, refunds and the merchant flow.
 * Pricing as in cart-http: delivery 80000 for the fixed 3.2 km route, service 5%, VAT 7.5% on fees.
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
import { permissionsForRoles } from '../src/identity/permissions';
import { TokenService } from '../src/identity/token.service';
import { paymentProviderDown, type InitializeInput, type PaystackGateway, type Verified } from '../src/payments/paystack';
import type { RouteResult, RoutingProvider } from '../src/routing/routing';
import { CapturingSms, testEnv } from './fakes';
import { testDatabase, type TestDatabase } from './pg-harness';

const A = '00000000-0000-4000-8000-00000000000a';
const B = '00000000-0000-4000-8000-00000000000b';
const u = (n: number) => `70000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ADMIN = u(1); const OPS = u(2); const ADA = u(3); const BOLA = u(4); const OWNER = u(5); const OTHER_OWNER = u(6);
const CITY = u(10); const ZONE = u(11); const FOOD = u(20); const OTHER = u(21); const BR = u(30); const BR_OTHER = u(31);
const JOLLOF = u(40); const J_REG = u(50); const PROTEIN = u(60); const CHICKEN = u(70);
const HOME = u(80); const BOLA_HOME = u(81);
const SECRET = 'sk_test_' + 'a1b2c3d4e5'.repeat(4);
const PUBLIC = 'pk_test_' + 'f6e7d8c9b0'.repeat(4);

const pt = (lat: number, lng: number) => `ST_SetSRID(ST_MakePoint(${lng}, ${lat}), 4326)::geography`;
const LEKKI = `ST_Multi(ST_GeomFromText('POLYGON((3.44 6.425, 3.5 6.425, 3.5 6.46, 3.44 6.46, 3.44 6.425))', 4326))::geography`;

const START = new Date('2026-12-07T11:00:00Z'); // Monday 12:00 in Lagos
const clock: Clock & { set(d: Date): void; advance(ms: number): void } = (() => {
  let at = START;
  return { now: () => at, set: (d: Date) => { at = d; }, advance: (ms: number) => { at = new Date(at.getTime() + ms); } };
})();

const routing: RoutingProvider = { route: async (): Promise<RouteResult> => ({ distanceMeters: 3200, durationSeconds: 600, provider: 'fixed' }) };

class FakePaystack implements PaystackGateway {
  inits: InitializeInput[] = [];
  refunds: Array<{ reference: string; amountKobo: number }> = [];
  verifies: string[] = [];
  results = new Map<string, Verified>();
  down = false;
  async initialize(i: InitializeInput) {
    if (this.down) throw paymentProviderDown('connect ECONNREFUSED');
    this.inits.push(i);
    return { authorizationUrl: `https://checkout.paystack.com/${i.reference}`, accessCode: `ac_${i.reference}`, reference: i.reference };
  }
  async verify(_key: string, reference: string): Promise<Verified> {
    this.verifies.push(reference);
    return this.results.get(reference) ?? { status: 'ongoing', amountKobo: 0, currency: 'NGN', reference, channel: null, paidAt: null, id: null, gatewayResponse: null };
  }
  async refund(_key: string, reference: string, amountKobo: number) {
    this.refunds.push({ reference, amountKobo });
    return { id: `rf_${reference}`, status: 'pending' };
  }
  pay(reference: string, amountKobo: number, status = 'success') {
    this.results.set(reference, { status, amountKobo, currency: 'NGN', reference, channel: 'card', paidAt: '2026-12-07T11:01:00.000Z', id: '987654', gatewayResponse: status === 'success' ? 'Approved' : 'Declined' });
  }
}
const paystack = new FakePaystack();

let t: TestDatabase;
let app: INestApplication;
const tokens: Record<string, string> = {};
const http = () => request(app.getHttpServer());
function as(who: string | null, r: request.Test, tenant = 'demo-lagos') {
  r.set('X-Tenant', tenant);
  if (who) r.set('Authorization', `Bearer ${tokens[who]}`);
  return r;
}
async function mint(name: string, userId: string, tenantId: string, roles: string[], merchantIds: string[] = []) {
  tokens[name] = (await app.get(TokenService).issueAccess({
    userId, tenantId, sessionId: `s-${name}`, roles, permissions: permissionsForRoles(roles), merchantIds,
  })).token;
}

let keySeq = 0;
const place = (who: string, body: Record<string, unknown>, key = `order-key-${++keySeq}`) =>
  as(who, http().post('/v1/orders')).set('Idempotency-Key', key).send(body);

let eventSeq = 1000;
function webhook(payload: unknown, opts: { secret?: string; slug?: string } = {}) {
  const raw = JSON.stringify(payload);
  const sig = createHmac('sha512', opts.secret ?? SECRET).update(raw).digest('hex');
  return http().post(`/v1/webhooks/paystack/${opts.slug ?? 'demo-lagos'}`).set('Content-Type', 'application/json').set('x-paystack-signature', sig).send(raw);
}
const chargeSuccess = (reference: string, amount: number) => ({ event: 'charge.success', data: { id: ++eventSeq, reference, amount, currency: 'NGN', status: 'success' } });

/** Fresh cart at the food branch with `qty` jollof + chicken (300000 each), optional promo, quoted to an address. */
async function quote(who: string, qty = 2, opts: { code?: string; address?: string; tip?: number } = {}) {
  const cart = (await as(who, http().post('/v1/carts')).send({ branchId: BR }).expect(200)).body;
  for (const l of cart.lines) await as(who, http().delete(`/v1/carts/${cart.id}/items/${l.id}`)).expect(200);
  if (cart.promotion) await as(who, http().delete(`/v1/carts/${cart.id}/promo`)).expect(200);
  await as(who, http().post(`/v1/carts/${cart.id}/items`)).send({ variantId: J_REG, optionIds: [CHICKEN], quantity: qty }).expect(200);
  if (opts.code) await as(who, http().post(`/v1/carts/${cart.id}/promo`)).send({ code: opts.code }).expect(200);
  const q = await as(who, http().post(`/v1/carts/${cart.id}/quote`)).send({ addressId: opts.address ?? (who === 'bola' ? BOLA_HOME : HOME), tip: opts.tip ?? 0 }).expect(201);
  return { cartId: cart.id as string, quoteId: q.body.id as string, total: q.body.total.amount as number };
}

beforeAll(async () => {
  t = await testDatabase();
  const hours = [0, 1, 2, 3, 4, 5, 6].map((d) => `('${A}', '${BR}', ${d}, '08:00', '22:00'), ('${A}', '${BR_OTHER}', ${d}, '08:00', '22:00')`).join(', ');
  await t.exec(`
    INSERT INTO tenants (id, slug, name, status) VALUES ('${A}', 'demo-lagos', 'Demo Lagos', 'active'), ('${B}', 'other-co', 'Other Co', 'active');
    INSERT INTO users (id, tenant_id, email, phone_e164) VALUES
      ('${ADMIN}', '${A}', 'admin@a.test', NULL), ('${OPS}', '${A}', 'ops@a.test', NULL),
      ('${ADA}', '${A}', NULL, '+2348030000001'), ('${BOLA}', '${A}', 'bola@example.com', '+2348030000002'),
      ('${OWNER}', '${A}', NULL, '+2348030000003'), ('${OTHER_OWNER}', '${A}', NULL, '+2348030000004');
    INSERT INTO cities (id, tenant_id, name, center) VALUES ('${CITY}', '${A}', 'Lagos', ${pt(6.5244, 3.3792)});
    INSERT INTO delivery_zones (id, tenant_id, city_id, name, area) VALUES ('${ZONE}', '${A}', '${CITY}', 'Lekki Phase 1', ${LEKKI});
    INSERT INTO merchants (id, tenant_id, brand_name, category, status) VALUES
      ('${FOOD}', '${A}', 'Mama Put', 'food', 'approved'), ('${OTHER}', '${A}', 'Suya Spot', 'food', 'approved');
    INSERT INTO merchant_branches (id, tenant_id, merchant_id, city_id, name, location, address, delivery_radius_m, min_order_kobo, prep_time_min) VALUES
      ('${BR}', '${A}', '${FOOD}', '${CITY}', 'Admiralty', ${pt(6.4445, 3.47)}, 'Admiralty Way', 3000, 0, 20),
      ('${BR_OTHER}', '${A}', '${OTHER}', '${CITY}', 'Lekki', ${pt(6.442, 3.473)}, 'Lekki', 3000, 0, 15);
    INSERT INTO opening_hours (tenant_id, branch_id, weekday, opens, closes) VALUES ${hours};
    INSERT INTO products (id, tenant_id, merchant_id, name) VALUES ('${JOLLOF}', '${A}', '${FOOD}', 'Jollof rice');
    INSERT INTO product_variants (id, tenant_id, product_id, name, price_kobo) VALUES ('${J_REG}', '${A}', '${JOLLOF}', 'Regular', 250000);
    INSERT INTO option_groups (id, tenant_id, merchant_id, name, min_select, max_select) VALUES ('${PROTEIN}', '${A}', '${FOOD}', 'Protein', 1, 1);
    INSERT INTO product_options (id, tenant_id, group_id, name, price_delta_kobo) VALUES ('${CHICKEN}', '${A}', '${PROTEIN}', 'Chicken', 50000);
    INSERT INTO product_option_groups (tenant_id, product_id, group_id) VALUES ('${A}', '${JOLLOF}', '${PROTEIN}');
    INSERT INTO addresses (id, tenant_id, user_id, label, location, formatted, landmark, is_default) VALUES
      ('${HOME}', '${A}', '${ADA}', 'Home', ${pt(6.44, 3.475)}, '1 Admiralty Rd', 'Blue gate', true),
      ('${BOLA_HOME}', '${A}', '${BOLA}', 'Home', ${pt(6.4405, 3.4745)}, '2 Admiralty Rd', NULL, true);
    INSERT INTO pricing_rules (tenant_id, base_fee_kobo, per_km_kobo, min_fee_kobo, max_fee_kobo, service_fee_bps, service_fee_min_kobo,
      service_fee_max_kobo, small_order_threshold_kobo, small_order_fee_kobo)
      VALUES ('${A}', 50000, 10000, 50000, 300000, 500, 10000, 100000, 300000, 20000);
    INSERT INTO promotions (tenant_id, code, name, type, percent_bps, max_discount_kobo, per_user_limit)
      VALUES ('${A}', 'WELCOME10', 'Welcome', 'percent', 1000, 50000, 1);
  `);
  const db = t.db();
  app = await createApp(testEnv(), {
    tenantDirectory: new PgTenantDirectory(db, 0), idempotencyStore: new PgIdempotencyStore(db), sessionStore: new PgSessionStore(db),
    otpStore: new PgOtpStore(db), smsSender: new CapturingSms(), rateLimiter: new MemoryRateLimiter(), userStore: new PgUserStore(db),
    auditWriter: new PgAuditWriter(db), db, clock, routing, paystack,
  }, process.env.DEBUG_API ? {} : { logger: false });
  await app.init();
  await mint('admin', ADMIN, A, ['tenant_super_admin']);
  await mint('ops', OPS, A, ['ops_agent']);
  await mint('ada', ADA, A, ['customer']);
  await mint('bola', BOLA, A, ['customer']);
  await mint('owner', OWNER, A, ['merchant_owner'], [FOOD]);
  await mint('otherOwner', OTHER_OWNER, A, ['merchant_owner'], [OTHER]);
}, 120_000);

afterAll(async () => {
  await app?.close();
  await t?.close();
});

const status = async (id: string) => (await t.query<{ status: string }>('SELECT status::text FROM orders WHERE id = $1', [id])).rows[0]!.status;

describe('payment setup', () => {
  it('card orders are refused until the tenant has Paystack keys', async () => {
    const q = await quote('ada');
    const r = await place('ada', { quoteId: q.quoteId, paymentMethod: 'card' }).expect(503);
    expect(r.body.code).toBe('PAYMENTS_NOT_CONFIGURED');
  });

  it('keys are write-only, test-mode only for now, encrypted, and kept out of the audit log', async () => {
    await as('ops', http().put('/v1/admin/integrations/paystack')).send({ secretKey: SECRET, publicKey: PUBLIC }).expect(403);
    const live = await as('admin', http().put('/v1/admin/integrations/paystack'))
      .send({ secretKey: SECRET.replace('test', 'live'), publicKey: PUBLIC.replace('test', 'live') }).expect(400);
    expect(live.body.errors[0].message).toMatch(/Live keys/);
    const mixed = await as('admin', http().put('/v1/admin/integrations/paystack')).send({ secretKey: SECRET, publicKey: PUBLIC.replace('test', 'live') }).expect(400);
    expect(mixed.body.errors[0].path).toBe('publicKey');
    const r = await as('admin', http().put('/v1/admin/integrations/paystack')).send({ secretKey: SECRET, publicKey: PUBLIC }).expect(200);
    expect(r.body).toMatchObject({ codEnabled: true, codMaxOrder: { amount: 2000000 }, paystack: { configured: true, mode: 'test', publicKey: PUBLIC, webhookPath: '/v1/webhooks/paystack/demo-lagos' } });
    expect(JSON.stringify(r.body)).not.toContain(SECRET);
    const stored = await t.query<{ ciphertext: Uint8Array }>(`SELECT ciphertext FROM tenant_secrets WHERE provider = 'paystack'`);
    expect(Buffer.from(stored.rows[0]!.ciphertext).toString('latin1')).not.toContain('sk_test');
    const audit = await t.query<{ after: unknown }>(`SELECT after FROM audit_logs WHERE action = 'integration.paystack.updated'`);
    expect(JSON.stringify(audit.rows)).not.toContain(SECRET);
  });
});

describe('card checkout', () => {
  let order: { id: string; number: number; payment: { reference: string } };
  let total: number;

  it('needs an Idempotency-Key, then creates the order, the Paystack transaction and closes the cart', async () => {
    const q = await quote('ada', 2, { tip: 20000 });
    total = q.total;
    await as('ada', http().post('/v1/orders')).send({ quoteId: q.quoteId, paymentMethod: 'card' }).expect(400);
    const r = await place('ada', { quoteId: q.quoteId, paymentMethod: 'card', instructions: 'Call at the gate' }, 'first-order-key').expect(201);
    // 600000 + 80000 + 30000 + 8250 VAT + 20000 tip.
    expect(total).toBe(738250);
    expect(r.body).toMatchObject({
      number: 100001, status: 'PAYMENT_PENDING', version: 1, merchant: { id: FOOD, brandName: 'Mama Put' },
      items: [{ name: 'Jollof rice (Regular)', quantity: 2, options: ['Chicken'], unitPrice: { amount: 300000 }, lineTotal: { amount: 600000 } }],
      total: { amount: 738250 }, tip: { amount: 20000 }, instructions: 'Call at the gate',
      payment: { method: 'card', provider: 'paystack', status: 'pending', amount: { amount: 738250 } },
      delivery: { address: { label: 'Home', landmark: 'Blue gate' }, distanceM: 3200, etaMinutes: 30 },
      actions: ['cancel', 'verify_payment'], refund: null,
    });
    expect(r.body.payment.authorizationUrl).toBe(`https://checkout.paystack.com/${r.body.payment.reference}`);
    order = r.body;
    const init = paystack.inits.at(-1)!;
    expect(init).toMatchObject({ amountKobo: 738250, currency: 'NGN', secretKey: SECRET, email: `c-${ADA}@customers.trekk.delivery`, metadata: { orderNumber: 100001 } });
    expect((await as('ada', http().get(`/v1/carts/${q.cartId}`)).expect(200)).body.status).toBe('converted');
  });

  it('retrying with the same key replays the answer; the same quote cannot make a second order', async () => {
    const again = await place('ada', { quoteId: (await t.query<{ quote_id: string }>('SELECT quote_id::text FROM orders WHERE id = $1', [order.id])).rows[0]!.quote_id, paymentMethod: 'card', instructions: 'Call at the gate' }, 'first-order-key').expect(201);
    expect(again.headers['idempotent-replayed']).toBe('true');
    expect(again.body.id).toBe(order.id);
    const quoteId = (await t.query<{ quote_id: string }>('SELECT quote_id::text FROM orders WHERE id = $1', [order.id])).rows[0]!.quote_id;
    expect((await place('ada', { quoteId, paymentMethod: 'card' }).expect(409)).body.code).toBe('QUOTE_USED');
  });

  it('the store does not see an unpaid order', async () => {
    expect((await as('owner', http().get('/v1/merchant/orders')).expect(200)).body.data).toEqual([]);
    await as('owner', http().get(`/v1/merchant/orders/${order.id}`)).expect(404);
  });

  it('webhooks with a bad signature, an unknown tenant, or from a tenant without keys are refused', async () => {
    const body = chargeSuccess(order.payment.reference, total);
    expect((await webhook(body, { secret: 'sk_test_wrong' }).expect(401)).body.code).toBe('WEBHOOK_SIGNATURE_INVALID');
    await webhook(body, { slug: 'nobody' }).expect(404);
    await webhook(body, { slug: 'other-co' }).expect(401);
    await http().post('/v1/webhooks/paystack/demo-lagos').set('Content-Type', 'application/json').send(JSON.stringify(body)).expect(401);
    expect(await status(order.id)).toBe('PAYMENT_PENDING');
  });

  it('charge.success is confirmed with the verify API, then the order goes to the store (once)', async () => {
    paystack.pay(order.payment.reference, total);
    const evt = chargeSuccess(order.payment.reference, total);
    expect((await webhook(evt).expect(200)).body).toEqual({ received: true, duplicate: false });
    expect(paystack.verifies).toContain(order.payment.reference);
    const o = (await as('ada', http().get(`/v1/orders/${order.id}`)).expect(200)).body;
    expect(o).toMatchObject({ status: 'ORDER_PLACED', version: 3, payment: { status: 'succeeded', paidAt: '2026-12-07T11:01:00.000Z' }, actions: ['cancel'] });
    expect(o.history.map((h: { status: string }) => h.status)).toEqual(['PAYMENT_PENDING', 'PAYMENT_CONFIRMED', 'ORDER_PLACED']);
    expect((await webhook(evt).expect(200)).body).toEqual({ received: true, duplicate: true });
    const outbox = await t.query<{ type: string; version: number }>(`SELECT type, version FROM outbox_events WHERE aggregate_id = $1 ORDER BY version`, [order.id]);
    expect(outbox.rows).toEqual([
      { type: 'order.created', version: 1 }, { type: 'order.status_changed', version: 2 }, { type: 'order.status_changed', version: 3 },
    ]);
    const ev = await t.query<{ outcome: string }>(`SELECT outcome FROM webhook_events WHERE event_key = $1`, [`charge.success:${evt.data.id}`]);
    expect(ev.rows[0]!.outcome).toBe('order_placed');
  });

  it('a different amount than charged is never accepted', async () => {
    const q = await quote('ada', 1);
    const o = (await place('ada', { quoteId: q.quoteId, paymentMethod: 'card' }).expect(201)).body;
    paystack.pay(o.payment.reference, q.total - 100);
    await webhook(chargeSuccess(o.payment.reference, q.total)).expect(200);
    const after = (await as('ada', http().get(`/v1/orders/${o.id}`))).body;
    expect(after).toMatchObject({ status: 'PAYMENT_FAILED', payment: { status: 'failed' }, actions: ['cancel', 'retry_payment'] });
    expect(after.payment.failureReason).toMatch(/amount mismatch/);
  });

  it('"I have paid" asks Paystack directly; a later webhook changes nothing', async () => {
    const q = await quote('ada', 1);
    const o = (await place('ada', { quoteId: q.quoteId, paymentMethod: 'card' }).expect(201)).body;
    const pending = await as('ada', http().post(`/v1/orders/${o.id}/payment/verify`)).expect(200);
    expect(pending.body.status).toBe('PAYMENT_PENDING'); // Paystack says "ongoing"
    paystack.pay(o.payment.reference, q.total);
    const r = await as('ada', http().post(`/v1/orders/${o.id}/payment/verify`)).expect(200);
    expect(r.body.status).toBe('ORDER_PLACED');
    await webhook(chargeSuccess(o.payment.reference, q.total)).expect(200);
    expect((await as('ada', http().get(`/v1/orders/${o.id}`))).body.history).toHaveLength(3);
  });

  it('a declined card fails the order; the customer retries within 30 minutes with a new reference', async () => {
    const q = await quote('ada', 1);
    const o = (await place('ada', { quoteId: q.quoteId, paymentMethod: 'card' }).expect(201)).body;
    paystack.pay(o.payment.reference, q.total, 'failed');
    const failed = (await as('ada', http().post(`/v1/orders/${o.id}/payment/verify`)).expect(200)).body;
    expect(failed).toMatchObject({ status: 'PAYMENT_FAILED', payment: { status: 'failed', failureReason: 'Declined' } });
    const retried = (await as('ada', http().post(`/v1/orders/${o.id}/payment/retry`)).expect(200)).body;
    expect(retried).toMatchObject({ status: 'PAYMENT_PENDING', payment: { status: 'pending' } });
    expect(retried.payment.reference).not.toBe(o.payment.reference);
    paystack.pay(retried.payment.reference, q.total);
    await webhook(chargeSuccess(retried.payment.reference, q.total)).expect(200);
    expect(await status(o.id)).toBe('ORDER_PLACED');
  });

  it('if Paystack is down the order fails visibly and can be retried, but not after 30 minutes', async () => {
    const q = await quote('ada', 1);
    paystack.down = true;
    const o = (await place('ada', { quoteId: q.quoteId, paymentMethod: 'card' }).expect(201)).body;
    expect(o).toMatchObject({ status: 'PAYMENT_FAILED', payment: { status: 'failed', failureReason: 'Payment provider unavailable', authorizationUrl: null } });
    paystack.down = false;
    clock.advance(31 * 60_000);
    expect((await as('ada', http().post(`/v1/orders/${o.id}/payment/retry`)).expect(409)).body.code).toBe('PAYMENT_WINDOW_CLOSED');
    clock.set(START);
    const r = (await as('ada', http().post(`/v1/orders/${o.id}/payment/retry`)).expect(200)).body;
    expect(r.payment.authorizationUrl).toContain('checkout.paystack.com');
  });

  it('customers see only their own orders', async () => {
    await as('bola', http().get(`/v1/orders/${order.id}`)).expect(404);
    await as('bola', http().post(`/v1/orders/${order.id}/cancel`)).send({}).expect(404);
    expect((await as('bola', http().get('/v1/orders')).expect(200)).body.data).toEqual([]);
    const mine = (await as('ada', http().get('/v1/orders')).expect(200)).body.data;
    expect(mine.length).toBeGreaterThanOrEqual(5);
    expect(mine[0].number).toBeGreaterThan(mine.at(-1).number); // newest first
  });
});

describe('quote checks at checkout', () => {
  it('refuses expired quotes, other people\'s quotes, carts changed after quoting, and closed stores', async () => {
    const q = await quote('bola', 1);
    clock.advance(10 * 60_000);
    expect((await place('bola', { quoteId: q.quoteId, paymentMethod: 'cod' }).expect(409)).body.code).toBe('QUOTE_EXPIRED');
    clock.set(START);
    await place('ada', { quoteId: q.quoteId, paymentMethod: 'cod' }).expect(404);
    await as('bola', http().post(`/v1/carts/${q.cartId}/items`)).send({ variantId: J_REG, optionIds: [CHICKEN] }).expect(200);
    expect((await place('bola', { quoteId: q.quoteId, paymentMethod: 'cod' }).expect(409)).body.code).toBe('QUOTE_STALE');
    const fresh = await quote('bola', 1);
    await t.exec(`UPDATE merchant_branches SET is_open = false WHERE id = '${BR}'`);
    expect((await place('bola', { quoteId: fresh.quoteId, paymentMethod: 'cod' }).expect(409)).body.code).toBe('BRANCH_CLOSED');
    await t.exec(`UPDATE merchant_branches SET is_open = true WHERE id = '${BR}'`);
  });
});

describe('cash on delivery', () => {
  it('goes to the store at once, with nothing to pay online', async () => {
    const q = await quote('bola', 1);
    const o = (await place('bola', { quoteId: q.quoteId, paymentMethod: 'cod' }).expect(201)).body;
    expect(o).toMatchObject({ status: 'ORDER_PLACED', payment: { method: 'cod', provider: 'cod', status: 'pending', authorizationUrl: null } });
    expect(o.history.map((h: { status: string; actor: string }) => `${h.status}:${h.actor}`)).toEqual(['PAYMENT_PENDING:customer', 'PAYMENT_CONFIRMED:system', 'ORDER_PLACED:system']);
  });

  it('respects the tenant cap, the tenant switch and the store setting', async () => {
    await as('admin', http().put('/v1/admin/payments/settings')).send({ codEnabled: true, codMaxOrder: 100000 }).expect(200);
    let q = await quote('bola', 1);
    const cap = await place('bola', { quoteId: q.quoteId, paymentMethod: 'cod' }).expect(422);
    expect(cap.body).toMatchObject({ code: 'COD_NOT_AVAILABLE', detail: 'Cash orders are limited to NGN 1000.00' });
    await as('admin', http().put('/v1/admin/payments/settings')).send({ codEnabled: false, codMaxOrder: 2000000 }).expect(200);
    expect((await place('bola', { quoteId: q.quoteId, paymentMethod: 'cod' }).expect(422)).body.detail).toBe('Cash on delivery is switched off');
    await as('admin', http().put('/v1/admin/payments/settings')).send({ codEnabled: true, codMaxOrder: 2000000 }).expect(200);
    await t.exec(`UPDATE merchant_branches SET accepts_cod = false WHERE id = '${BR}'`);
    q = await quote('bola', 1);
    expect((await place('bola', { quoteId: q.quoteId, paymentMethod: 'cod' }).expect(422)).body.detail).toBe('This store does not take cash');
    await t.exec(`UPDATE merchant_branches SET accepts_cod = true WHERE id = '${BR}'`);
  });
});

describe('promotions at checkout', () => {
  it('a code switched off after quoting is refused; placing writes a redemption; cancelling gives the use back', async () => {
    const q = await quote('bola', 2, { code: 'WELCOME10' });
    const promoId = (await t.query<{ id: string }>(`SELECT id::text FROM promotions WHERE code = 'WELCOME10'`)).rows[0]!.id;
    await as('admin', http().patch(`/v1/admin/promotions/${promoId}`)).send({ active: false }).expect(200);
    const off = await place('bola', { quoteId: q.quoteId, paymentMethod: 'cod' }).expect(409);
    expect(off.body).toMatchObject({ code: 'PROMO_NO_LONGER_VALID', detail: 'This code has been switched off' });
    await as('admin', http().patch(`/v1/admin/promotions/${promoId}`)).send({ active: true }).expect(200);
    const o = (await place('bola', { quoteId: q.quoteId, paymentMethod: 'cod' }).expect(201)).body;
    expect(o.discount.amount).toBe(50000);
    const used = await t.query<{ amount_kobo: string }>(`SELECT amount_kobo::text FROM promo_redemptions WHERE order_id = $1`, [o.id]);
    expect(used.rows).toEqual([{ amount_kobo: '50000' }]);
    // Per-customer limit 1: the code is used up for Bola.
    const cart = (await as('bola', http().post('/v1/carts')).send({ branchId: BR }).expect(200)).body;
    expect((await as('bola', http().post(`/v1/carts/${cart.id}/promo`)).send({ code: 'WELCOME10' }).expect(422)).body.code).toBe('PROMO_INVALID');
    await as('bola', http().post(`/v1/orders/${o.id}/cancel`)).send({ reason: 'Ordered by mistake' }).expect(200);
    expect((await t.query(`SELECT 1 FROM promo_redemptions WHERE order_id = $1`, [o.id])).rows).toHaveLength(0);
    await as('bola', http().post(`/v1/carts/${cart.id}/promo`)).send({ code: 'WELCOME10' }).expect(200);
  });
});

describe('cancellation and refunds', () => {
  it('a cash order cancelled before the store accepts needs no refund', async () => {
    const q = await quote('bola', 1);
    const o = (await place('bola', { quoteId: q.quoteId, paymentMethod: 'cod' }).expect(201)).body;
    const c = (await as('bola', http().post(`/v1/orders/${o.id}/cancel`)).send({}).expect(200)).body;
    expect(c).toMatchObject({ status: 'CUSTOMER_CANCELLED', cancelReason: 'Cancelled by the customer', refund: null, actions: [] });
  });

  it('a paid card order cancelled before acceptance is refunded in full through Paystack', async () => {
    const q = await quote('ada', 1);
    const o = (await place('ada', { quoteId: q.quoteId, paymentMethod: 'card' }).expect(201)).body;
    paystack.pay(o.payment.reference, q.total);
    await webhook(chargeSuccess(o.payment.reference, q.total)).expect(200);
    const c = (await as('ada', http().post(`/v1/orders/${o.id}/cancel`)).send({ reason: 'Changed my mind' }).expect(200)).body;
    expect(c).toMatchObject({ status: 'REFUND_PENDING', cancelReason: 'Changed my mind', refund: { status: 'pending', amount: { amount: q.total } } });
    expect(paystack.refunds.at(-1)).toEqual({ reference: o.payment.reference, amountKobo: q.total });
    await webhook({ event: 'refund.processed', data: { id: ++eventSeq, transaction_reference: o.payment.reference, amount: q.total } }).expect(200);
    const done = (await as('ada', http().get(`/v1/orders/${o.id}`))).body;
    expect(done).toMatchObject({ status: 'REFUNDED', refund: { status: 'processed' } });
    expect(done.history.map((h: { status: string }) => h.status)).toEqual(
      ['PAYMENT_PENDING', 'PAYMENT_CONFIRMED', 'ORDER_PLACED', 'CUSTOMER_CANCELLED', 'REFUND_PENDING', 'REFUNDED']);
    // Ledger: captured into clearing, then returned; nothing left for this order.
    const l = (await as('admin', http().get(`/v1/admin/ledger/orders/${o.id}`)).expect(200)).body.data;
    expect(l.map((x: { type: string }) => x.type)).toEqual(['payment.captured', 'refund.processed']);
    const net = (account: string) => l.flatMap((x: { entries: Array<{ account: string; direction: string; amount: { amount: number } }> }) => x.entries)
      .filter((e: { account: string }) => e.account === account)
      .reduce((s: number, e: { direction: string; amount: { amount: number } }) => s + (e.direction === 'dr' ? e.amount.amount : -e.amount.amount), 0);
    expect(net('psp_clearing')).toBe(0);
    expect(net('customer_prepayment')).toBe(0);
    await as('ada', http().get(`/v1/admin/ledger/orders/${o.id}`)).expect(403);
  });

  it('money arriving after the customer cancelled an unpaid order is sent back', async () => {
    const q = await quote('ada', 1);
    const o = (await place('ada', { quoteId: q.quoteId, paymentMethod: 'card' }).expect(201)).body;
    await as('ada', http().post(`/v1/orders/${o.id}/cancel`)).send({}).expect(200);
    expect((await t.query<{ status: string }>('SELECT status::text FROM payments WHERE order_id = $1', [o.id])).rows[0]!.status).toBe('abandoned');
    paystack.pay(o.payment.reference, q.total);
    await webhook(chargeSuccess(o.payment.reference, q.total)).expect(200);
    expect(await status(o.id)).toBe('REFUND_PENDING');
    expect(paystack.refunds.at(-1)!.reference).toBe(o.payment.reference);
  });
});

describe('the store', () => {
  let orderId: string;
  it('sees placed orders and moves them through accept, preparing and ready', async () => {
    const q = await quote('bola', 1);
    orderId = (await place('bola', { quoteId: q.quoteId, paymentMethod: 'cod' }).expect(201)).body.id;
    const list = (await as('owner', http().get('/v1/merchant/orders?status=ORDER_PLACED')).expect(200)).body.data;
    expect(list.map((o: { id: string }) => o.id)).toContain(orderId);
    const one = (await as('owner', http().get(`/v1/merchant/orders/${orderId}`)).expect(200)).body;
    expect(one.actions).toEqual(['merchant_accept', 'merchant_reject']);
    await as('owner', http().post(`/v1/merchant/orders/${orderId}/transition`)).send({ event: 'merchant_accept' }).expect(200);
    const cant = await as('bola', http().post(`/v1/orders/${orderId}/cancel`)).send({}).expect(409);
    expect(cant.body.code).toBe('ORDER_CANCEL_NOT_ALLOWED');
    await as('owner', http().post(`/v1/merchant/orders/${orderId}/transition`)).send({ event: 'start_preparing' }).expect(200);
    const ready = (await as('owner', http().post(`/v1/merchant/orders/${orderId}/transition`)).send({ event: 'mark_ready' }).expect(200)).body;
    expect(ready).toMatchObject({ status: 'READY_FOR_PICKUP', actions: ['merchant_cancel'] });
    const again = await as('owner', http().post(`/v1/merchant/orders/${orderId}/transition`)).send({ event: 'merchant_accept' }).expect(409);
    expect(again.body.code).toBe('ORDER_INVALID_TRANSITION');
  });

  it('other merchants and customers cannot act on it', async () => {
    await as('otherOwner', http().get(`/v1/merchant/orders/${orderId}`)).expect(404);
    await as('otherOwner', http().post(`/v1/merchant/orders/${orderId}/transition`)).send({ event: 'merchant_cancel', reason: 'nope' }).expect(404);
    await as('bola', http().get('/v1/merchant/orders')).expect(403);
    expect((await as('otherOwner', http().get('/v1/merchant/orders')).expect(200)).body.data).toEqual([]);
  });

  it('rejecting needs a reason, refunds a paid order in full and is audited', async () => {
    const q = await quote('ada', 1);
    const o = (await place('ada', { quoteId: q.quoteId, paymentMethod: 'card' }).expect(201)).body;
    paystack.pay(o.payment.reference, q.total);
    await webhook(chargeSuccess(o.payment.reference, q.total)).expect(200);
    await as('owner', http().post(`/v1/merchant/orders/${o.id}/transition`)).send({ event: 'merchant_reject' }).expect(400);
    const r = (await as('owner', http().post(`/v1/merchant/orders/${o.id}/transition`)).send({ event: 'merchant_reject', reason: 'Out of rice' }).expect(200)).body;
    expect(r).toMatchObject({ status: 'REFUND_PENDING', cancelReason: 'Out of rice', refund: { status: 'pending' } });
    const audit = await t.query<{ action: string }>(`SELECT action FROM audit_logs WHERE entity_type = 'order' AND entity_id = $1`, [o.id]);
    expect(audit.rows.map((x) => x.action)).toEqual(['order.merchant_reject']);
  });

  it('ops can list every order; customers and merchants cannot', async () => {
    const all = (await as('ops', http().get('/v1/admin/orders?limit=100')).expect(200)).body.data;
    expect(all.length).toBeGreaterThan(8);
    await as('ada', http().get('/v1/admin/orders')).expect(403);
    await as('owner', http().get('/v1/admin/orders')).expect(403);
  });
});

describe('database guarantees', () => {
  it('order numbers are sequential per tenant', async () => {
    const r = await t.query<{ number: number }>('SELECT number FROM orders WHERE tenant_id = $1 ORDER BY number', [A]);
    const n = r.rows.map((x) => x.number);
    expect(n[0]).toBe(100001);
    expect(n).toEqual(n.map((_, i) => 100001 + i));
  });

  it('a stored total must equal the sum of its parts', async () => {
    await expect(t.exec(`UPDATE orders SET total_kobo = total_kobo + 1 WHERE number = 100001`)).rejects.toThrow(/order_total_adds_up/);
  });

  it('status history is append-only, and the API role cannot delete orders or payments', async () => {
    await expect(t.exec(`UPDATE order_status_history SET reason = 'x'`)).rejects.toThrow(/append-only/);
    const asApp = (sql: string) => t.transaction(async (q) => {
      await q('SET LOCAL ROLE trekk_app');
      await q(`SELECT set_config('app.tenant_id', '${A}', true)`);
      return q(sql);
    });
    await expect(asApp('DELETE FROM order_status_history')).rejects.toThrow(/permission denied/);
    await expect(asApp('DELETE FROM orders')).rejects.toThrow(/permission denied/);
    await expect(asApp('DELETE FROM payments')).rejects.toThrow(/permission denied/);
  });

  it('only one payment attempt can be in flight per order', async () => {
    const r = await t.query<{ id: string }>(`SELECT order_id::text AS id FROM payments WHERE status = 'pending' AND method = 'card' LIMIT 1`);
    if (!r.rows[0]) return; // every card attempt in this run has resolved
    await expect(t.exec(`INSERT INTO payments (tenant_id, order_id, provider, method, reference, amount_kobo, currency)
      VALUES ('${A}', '${r.rows[0].id}', 'paystack', 'card', 'DUP-REF-1', 100, 'NGN')`)).rejects.toThrow(/duplicate key/);
  });
});
