/**
 * Phase 3 exit test (docs/06-roadmap.md): the whole journey through the public API, from an empty
 * tenant to a paid order the store has accepted, with a balanced ledger.
 *
 *   admin sets up Lagos, a zone, pricing, Paystack keys and a promo → onboards a store and its owner
 *   → the owner signs in by SMS and builds the menu → admin approves → a customer signs up by SMS,
 *   saves an address, discovers the store, fills a cart, applies the code, gets a quote → places a
 *   card order → Paystack (signed webhook, verify API) → ORDER_PLACED → ledger balanced → store accepts.
 *
 * Only the database rows for the tenant and its first admin are seeded. Staff tokens are minted
 * (staff password + authenticator login is covered in auth-http). Paystack is a fake gateway that
 * behaves like the test-mode API; webhook signatures are real HMAC-SHA512.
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
import type { InitializeInput, PaystackGateway, Verified } from '../src/payments/paystack';
import { EstimateRouting } from '../src/routing/routing';
import { CapturingSms, testEnv } from './fakes';
import { testDatabase, type TestDatabase } from './pg-harness';

const TENANT = '00000000-0000-4000-8000-0000000000aa';
const ADMIN = '80000000-0000-4000-8000-000000000001';
const SECRET = 'sk_test_' + '0123456789abcdef'.repeat(3);
const PUBLIC = 'pk_test_' + 'fedcba9876543210'.repeat(3);

// Tuesday 2026-12-08, 13:00 in Lagos (lunch).
const clock: Clock = { now: () => new Date('2026-12-08T12:00:00Z') };

class SandboxPaystack implements PaystackGateway {
  readonly charges = new Map<string, InitializeInput>();
  readonly paid = new Set<string>();
  async initialize(i: InitializeInput) {
    this.charges.set(i.reference, i);
    return { authorizationUrl: `https://checkout.paystack.com/${i.reference.toLowerCase()}`, accessCode: `ac_${i.reference}`, reference: i.reference };
  }
  async verify(_key: string, reference: string): Promise<Verified> {
    const c = this.charges.get(reference);
    const ok = !!c && this.paid.has(reference);
    return {
      status: ok ? 'success' : 'ongoing', amountKobo: c?.amountKobo ?? 0, currency: c?.currency ?? 'NGN', reference,
      channel: ok ? 'card' : null, paidAt: ok ? '2026-12-08T12:02:00.000Z' : null, id: ok ? '4099260516' : null, gatewayResponse: ok ? 'Successful' : null,
    };
  }
  async refund() { return { id: 'rf_1', status: 'pending' }; }
  /** What happens on Paystack's side when the customer pays with test card 4084 0840 8408 4081. */
  customerPays(reference: string) { this.paid.add(reference); }
}

const sms = new CapturingSms();
const paystack = new SandboxPaystack();
let t: TestDatabase;
let app: INestApplication;
let admin: string;
const http = () => request(app.getHttpServer());
const api = (token: string | null | undefined, r: request.Test) => {
  r.set('X-Tenant', 'pilot-lagos');
  if (token) r.set('Authorization', `Bearer ${token}`);
  return r;
};

async function signInBySms(phone: string): Promise<string> {
  await api(null, http().post('/v1/auth/otp/request')).send({ phone }).expect(202);
  const r = await api(null, http().post('/v1/auth/otp/verify')).send({ phone, code: sms.lastCode() }).expect(200);
  return r.body.accessToken;
}

beforeAll(async () => {
  t = await testDatabase();
  await t.exec(`
    INSERT INTO tenants (id, slug, name, status) VALUES ('${TENANT}', 'pilot-lagos', 'Pilot Lagos', 'active');
    INSERT INTO users (id, tenant_id, email) VALUES ('${ADMIN}', '${TENANT}', 'founder@pilot.test');
  `);
  const db = t.db();
  app = await createApp(testEnv(), {
    tenantDirectory: new PgTenantDirectory(db, 0), idempotencyStore: new PgIdempotencyStore(db), sessionStore: new PgSessionStore(db),
    otpStore: new PgOtpStore(db), smsSender: sms, rateLimiter: new MemoryRateLimiter(), userStore: new PgUserStore(db),
    auditWriter: new PgAuditWriter(db), db, clock, routing: new EstimateRouting(), paystack,
  }, { logger: false });
  await app.init();
  admin = (await app.get(TokenService).issueAccess({
    userId: ADMIN, tenantId: TENANT, sessionId: 's-admin', roles: ['tenant_super_admin'],
    permissions: permissionsForRoles(['tenant_super_admin']), merchantIds: [],
  })).token;
}, 120_000);

afterAll(async () => {
  await app?.close();
  await t?.close();
});

describe('Phase 3 journey: cart → quote → order → Paystack → webhook → ORDER_PLACED → balanced ledger', () => {
  const s: Record<string, string> = {};
  let order: { id: string; number: number; total: { amount: number }; payment: { reference: string; authorizationUrl: string } };

  it('1. the tenant admin sets up the city, a zone, pricing, Paystack and a welcome code', async () => {
    s.city = (await api(admin, http().post('/v1/admin/cities')).send({ name: 'Lagos', center: { lat: 6.5244, lng: 3.3792 } }).expect(201)).body.id;
    s.zone = (await api(admin, http().post('/v1/admin/zones')).send({
      cityId: s.city, name: 'Lekki Phase 1',
      area: { type: 'Polygon', coordinates: [[[3.455, 6.420], [3.500, 6.420], [3.500, 6.458], [3.455, 6.458], [3.455, 6.420]]] },
    }).expect(201)).body.id;
    await api(admin, http().put('/v1/admin/pricing-rules')).send({
      baseFee: 50000, perKm: 10000, minFee: 50000, maxFee: 300000, roundTo: 5000,
      serviceFeeBps: 500, serviceFeeMin: 10000, serviceFeeMax: 100000, smallOrderThreshold: 300000, smallOrderFee: 20000, feeVatBps: 750,
      surge: [{ weekdays: [1, 2, 3, 4, 5], from: '12:00', to: '14:00', bps: 12000 }],
    }).expect(200);
    const pay = await api(admin, http().put('/v1/admin/integrations/paystack')).send({ secretKey: SECRET, publicKey: PUBLIC }).expect(200);
    expect(pay.body.paystack).toMatchObject({ configured: true, mode: 'test', webhookPath: '/v1/webhooks/paystack/pilot-lagos' });
    await api(admin, http().post('/v1/admin/promotions')).send({ code: 'LAUNCH10', name: 'Launch: 10% off', type: 'percent', percentBps: 1000, maxDiscount: 100000, perUserLimit: 1 }).expect(201);
  });

  it('2. the admin onboards a restaurant and its owner; the owner signs in by SMS and builds the menu', async () => {
    const m = await api(admin, http().post('/v1/admin/merchants')).send({
      brandName: 'Mama Put Kitchen', category: 'food', cacNumber: 'RC 1234567', owner: { phone: '0803 111 2222', displayName: 'Chioma' },
    }).expect(201);
    s.merchant = m.body.id;
    s.branch = (await api(admin, http().post(`/v1/admin/merchants/${s.merchant}/branches`)).send({
      cityId: s.city, name: 'Admiralty Way', location: { lat: 6.4445, lng: 3.47 }, address: 'Admiralty Way, Lekki Phase 1',
      deliveryRadiusM: 4000, minOrder: 150000, prepTimeMin: 20,
      hours: [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, opens: '08:00', closes: '22:00' })),
    }).expect(201)).body.id;

    s.owner = await signInBySms('08031112222');
    const mine = (await api(s.owner, http().get('/v1/merchant/merchants')).expect(200)).body.data;
    expect(mine.map((x: { id: string }) => x.id)).toEqual([s.merchant]);
    const protein = await api(s.owner, http().post(`/v1/merchant/merchants/${s.merchant}/option-groups`)).send({
      name: 'Choose your protein', minSelect: 1, maxSelect: 1, options: [{ name: 'Chicken', priceDelta: 50000 }, { name: 'Beef', priceDelta: 30000 }],
    }).expect(201);
    s.chicken = protein.body.options[0].id;
    const jollof = await api(s.owner, http().post(`/v1/merchant/merchants/${s.merchant}/products`)).send({
      name: 'Party Jollof Rice', optionGroupIds: [protein.body.id], variants: [{ name: 'Regular', price: 250000 }, { name: 'Large', price: 350000 }],
    }).expect(201);
    s.jollofRegular = jollof.body.variants[0].id;
  });

  it('3. the admin approves the store', async () => {
    const r = await api(admin, http().post(`/v1/admin/merchants/${s.merchant}/status`)).send({ status: 'approved', reason: 'CAC and menu checked' }).expect(200);
    expect(r.body.status).toBe('approved');
  });

  it('4. a customer signs up by SMS, saves an address and finds the store', async () => {
    s.customer = await signInBySms('0802 555 0101');
    s.address = (await api(s.customer, http().post('/v1/me/addresses')).send({
      label: 'Home', formatted: '12 Admiralty Road, Lekki Phase 1', landmark: 'Blue gate opposite the pharmacy',
      location: { lat: 6.4400, lng: 3.4750 }, isDefault: true,
    }).expect(201)).body.id;
    const found = await api(null, http().get('/v1/merchants').query({ lat: 6.44, lng: 3.475 })).expect(200);
    expect(found.body.data.map((x: { brandName: string }) => x.brandName)).toEqual(['Mama Put Kitchen']);
    expect(found.body.data[0].branch.status.orderable).toBe(true);
    const menu = await api(null, http().get(`/v1/branches/${s.branch}/catalog`)).expect(200);
    expect(menu.body.categories[0].products[0].name).toBe('Party Jollof Rice');
  });

  it('5. cart → promo → quote (road distance, lunch surge, fees, VAT, tip, discount)', async () => {
    s.cart = (await api(s.customer, http().post('/v1/carts')).send({ branchId: s.branch }).expect(200)).body.id;
    const c = await api(s.customer, http().post(`/v1/carts/${s.cart}/items`)).send({ variantId: s.jollofRegular, optionIds: [s.chicken], quantity: 2 }).expect(200);
    expect(c.body).toMatchObject({ subtotal: { amount: 600000 }, canCheckout: true });
    await api(s.customer, http().post(`/v1/carts/${s.cart}/promo`)).send({ code: 'launch10' }).expect(200);
    const q = await api(s.customer, http().post(`/v1/carts/${s.cart}/quote`)).send({ addressId: s.address, tip: 20000 }).expect(201);
    const b = q.body;
    expect(b.surgeBps).toBe(12000);
    expect(b.promotion).toEqual({ code: 'LAUNCH10', applied: true });
    expect(b.discount.amount).toBe(60000);
    // Every part adds up to the total the customer will pay.
    expect(b.total.amount).toBe(b.subtotal.amount + b.deliveryFee.amount + b.serviceFee.amount + b.smallOrderFee.amount + b.feeVat.amount + b.tip.amount - b.discount.amount);
    expect(b.delivery).toMatchObject({ routeProvider: 'estimate', zone: { name: 'Lekki Phase 1' } });
    s.quote = b.id;
    s.total = String(b.total.amount);
  });

  it('6. the customer places a card order: Paystack checkout is ready, the store sees nothing yet', async () => {
    const r = await api(s.customer, http().post('/v1/orders')).set('Idempotency-Key', 'journey-order-0001')
      .send({ quoteId: s.quote, paymentMethod: 'card', instructions: 'Call when you reach the gate' }).expect(201);
    order = r.body;
    expect(r.body).toMatchObject({ number: 100001, status: 'PAYMENT_PENDING', total: { amount: Number(s.total) }, payment: { status: 'pending', method: 'card' } });
    expect(order.payment.authorizationUrl).toMatch(/^https:\/\/checkout\.paystack\.com\//);
    expect(paystack.charges.get(order.payment.reference)).toMatchObject({ amountKobo: Number(s.total), currency: 'NGN', secretKey: SECRET });
    expect((await api(s.owner, http().get('/v1/merchant/orders')).expect(200)).body.data).toEqual([]);
  });

  it('7. the customer pays on Paystack; the signed webhook confirms it and the order is placed', async () => {
    paystack.customerPays(order.payment.reference);
    const raw = JSON.stringify({ event: 'charge.success', data: { id: 4099260516, reference: order.payment.reference, amount: Number(s.total), currency: 'NGN', status: 'success' } });
    const sig = createHmac('sha512', SECRET).update(raw).digest('hex');
    const ack = await http().post('/v1/webhooks/paystack/pilot-lagos').set('Content-Type', 'application/json').set('x-paystack-signature', sig).send(raw).expect(200);
    expect(ack.body).toEqual({ received: true, duplicate: false });
    const o = (await api(s.customer, http().get(`/v1/orders/${order.id}`)).expect(200)).body;
    expect(o).toMatchObject({ status: 'ORDER_PLACED', payment: { status: 'succeeded', paidAt: '2026-12-08T12:02:00.000Z' }, placedAt: '2026-12-08T12:00:00.000Z' });
    expect(o.history.map((h: { status: string }) => h.status)).toEqual(['PAYMENT_PENDING', 'PAYMENT_CONFIRMED', 'ORDER_PLACED']);
  });

  it('8. the ledger is balanced: the payment sits in Paystack clearing, owed to the customer until delivery', async () => {
    const l = (await api(admin, http().get(`/v1/admin/ledger/orders/${order.id}`)).expect(200)).body.data;
    expect(l).toHaveLength(1);
    expect(l[0].type).toBe('payment.captured');
    const total = Number(s.total);
    expect(l[0].entries).toEqual(expect.arrayContaining([
      { account: 'psp_clearing', ownerType: 'platform', ownerId: null, direction: 'dr', amount: { amount: total, currency: 'NGN' } },
      { account: 'customer_prepayment', ownerType: 'customer', ownerId: null, direction: 'cr', amount: { amount: total, currency: 'NGN' } },
    ]));
    const tb = (await api(admin, http().get('/v1/admin/ledger/trial-balance')).expect(200)).body;
    expect(tb).toMatchObject({ balanced: true, totalDebit: { amount: total }, totalCredit: { amount: total } });
    const unbalanced = await t.query(`
      SELECT transaction_id FROM ledger_entries GROUP BY transaction_id
      HAVING SUM(CASE WHEN direction = 'dr' THEN amount_kobo ELSE -amount_kobo END) <> 0`);
    expect(unbalanced.rows).toEqual([]);
  });

  it('9. the store accepts; every step left an outbox event and an audit trail', async () => {
    const list = (await api(s.owner, http().get('/v1/merchant/orders')).expect(200)).body.data;
    expect(list.map((o: { number: number }) => o.number)).toEqual([100001]);
    const r = await api(s.owner, http().post(`/v1/merchant/orders/${order.id}/transition`)).send({ event: 'merchant_accept' }).expect(200);
    expect(r.body.status).toBe('MERCHANT_ACCEPTED');
    const events = await t.query<{ version: number; type: string }>(`SELECT version, type FROM outbox_events WHERE aggregate_id = $1 ORDER BY version`, [order.id]);
    expect(events.rows.map((e) => e.version)).toEqual([1, 2, 3, 4]);
    const audit = await t.query<{ action: string }>(`SELECT DISTINCT action FROM audit_logs WHERE tenant_id = $1`, [TENANT]);
    expect(audit.rows.map((a) => a.action)).toEqual(expect.arrayContaining([
      'city.created', 'zone.created', 'pricing_rule.created', 'integration.paystack.updated', 'promotion.created', 'merchant.created',
    ]));
  });
});
