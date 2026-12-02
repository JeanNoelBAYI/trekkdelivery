/**
 * Phase 6 store portal API: self-service application, bank account, CSV menu import, accept with prep time,
 * items unavailable (refund / substitute; partial card refunds; less cash to collect), per-store commission,
 * dashboard and ledger-based statements.
 */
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
import type { InitializeInput, PaystackGateway, Verified } from '../src/payments/paystack';
import type { RouteResult, RoutingProvider } from '../src/routing/routing';
import { CapturingSms, testEnv } from './fakes';
import { testDatabase, type TestDatabase } from './pg-harness';

const A = '00000000-0000-4000-8000-00000000000a';
const u = (n: number) => `73000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ADMIN = u(1); const ADA = u(3); const NEWBIE = u(4); const OWNER = u(5); const RIDER = u(6);
const CITY = u(10); const ZONE = u(11); const FOOD = u(20); const BR = u(30);
const JOLLOF = u(40); const J_REG = u(50); const J_BIG = u(51); const RICE = u(41); const R_REG = u(52); const PEPPER = u(42); const P_REG = u(53);
const HOME = u(80); const COURIER = u(90);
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
  results = new Map<string, Verified>();
  async initialize(i: InitializeInput) { return { authorizationUrl: `https://checkout.paystack.com/${i.reference}`, accessCode: 'ac', reference: i.reference }; }
  async verify(_k: string, reference: string): Promise<Verified> {
    return this.results.get(reference) ?? { status: 'ongoing', amountKobo: 0, currency: 'NGN', reference, channel: null, paidAt: null, id: null, gatewayResponse: null };
  }
  async refund(_k: string, reference: string, amountKobo: number) { this.refunds.push({ reference, amountKobo }); return { id: `rf_${this.refunds.length}`, status: 'pending' }; }
}
const paystack = new FakePaystack();

let t: TestDatabase;
let app: INestApplication;
const tokens: Record<string, string> = {};
const http = () => request(app.getHttpServer());
function as(who: string | null, r: request.Test) {
  r.set('X-Tenant', 'demo-lagos');
  if (who) r.set('Authorization', `Bearer ${tokens[who]}`);
  return r;
}
async function mint(name: string, userId: string, roles: string[], merchantIds: string[] = []) {
  tokens[name] = (await app.get(TokenService).issueAccess({ userId, tenantId: A, sessionId: `s-${name}`, roles, permissions: permissionsForRoles(roles), merchantIds })).token;
}
let key = 0;
async function order(method: 'cod' | 'card', lines: Array<[string, number]>) {
  const cart = (await as('ada', http().post('/v1/carts')).send({ branchId: BR }).expect(200)).body;
  for (const l of cart.lines) await as('ada', http().delete(`/v1/carts/${cart.id}/items/${l.id}`)).expect(200);
  for (const [variantId, quantity] of lines) await as('ada', http().post(`/v1/carts/${cart.id}/items`)).send({ variantId, quantity }).expect(200);
  const q = await as('ada', http().post(`/v1/carts/${cart.id}/quote`)).send({ addressId: HOME }).expect(201);
  const o = await as('ada', http().post('/v1/orders')).set('Idempotency-Key', `portal-${++key}`).send({ quoteId: q.body.id, paymentMethod: method }).expect(201);
  if (method === 'card') {
    paystack.results.set(o.body.payment.reference, { status: 'success', amountKobo: o.body.total.amount, currency: 'NGN', reference: o.body.payment.reference, channel: 'card', paidAt: START.toISOString(), id: '1', gatewayResponse: 'Approved' });
    await as('ada', http().post(`/v1/orders/${o.body.id}/payment/verify`)).expect(200);
  }
  const body = o.body as { id: string; number: number; total: { amount: number }; items: Array<{ id: string; name: string }> };
  // Lines come back sorted by id: pick them by name.
  const line = (name: string) => body.items.find((i) => i.name.startsWith(name))!;
  return { ...body, line };
}

beforeAll(async () => {
  t = await testDatabase();
  const hours = [0, 1, 2, 3, 4, 5, 6].map((d) => `('${A}', '${BR}', ${d}, '08:00', '22:00')`).join(', ');
  await t.exec(`
    INSERT INTO tenants (id, slug, name, status) VALUES ('${A}', 'demo-lagos', 'Demo Lagos', 'active');
    INSERT INTO users (id, tenant_id, email, phone_e164) VALUES ('${ADMIN}', '${A}', 'admin@a.test', NULL), ('${ADA}', '${A}', NULL, '+2348030000001'),
      ('${NEWBIE}', '${A}', NULL, '+2348030000004'), ('${OWNER}', '${A}', NULL, '+2348030000005'), ('${RIDER}', '${A}', NULL, '+2348030000006');
    INSERT INTO cities (id, tenant_id, name, center) VALUES ('${CITY}', '${A}', 'Lagos', ${pt(6.5244, 3.3792)});
    INSERT INTO delivery_zones (id, tenant_id, city_id, name, area) VALUES ('${ZONE}', '${A}', '${CITY}', 'Lekki Phase 1', ${LEKKI});
    INSERT INTO merchants (id, tenant_id, brand_name, category, status, cac_number) VALUES ('${FOOD}', '${A}', 'Mama Put', 'food', 'approved', 'RC123456');
    INSERT INTO merchant_branches (id, tenant_id, merchant_id, city_id, name, location, address, delivery_radius_m, min_order_kobo, prep_time_min) VALUES
      ('${BR}', '${A}', '${FOOD}', '${CITY}', 'Admiralty', ${pt(6.4445, 3.47)}, 'Admiralty Way', 3000, 0, 20);
    INSERT INTO opening_hours (tenant_id, branch_id, weekday, opens, closes) VALUES ${hours};
    INSERT INTO products (id, tenant_id, merchant_id, name) VALUES ('${JOLLOF}', '${A}', '${FOOD}', 'Jollof rice'), ('${RICE}', '${A}', '${FOOD}', 'Fried rice'), ('${PEPPER}', '${A}', '${FOOD}', 'Pepper soup');
    INSERT INTO product_variants (id, tenant_id, product_id, name, price_kobo) VALUES
      ('${J_REG}', '${A}', '${JOLLOF}', 'Regular', 250000), ('${J_BIG}', '${A}', '${JOLLOF}', 'Large', 400000),
      ('${R_REG}', '${A}', '${RICE}', 'Regular', 230000), ('${P_REG}', '${A}', '${PEPPER}', 'Regular', 300000);
    INSERT INTO addresses (id, tenant_id, user_id, label, location, formatted, is_default) VALUES ('${HOME}', '${A}', '${ADA}', 'Home', ${pt(6.44, 3.475)}, '1 Admiralty Rd', true);
    INSERT INTO pricing_rules (tenant_id, base_fee_kobo, per_km_kobo, min_fee_kobo, max_fee_kobo, service_fee_bps, service_fee_min_kobo, service_fee_max_kobo, small_order_threshold_kobo, small_order_fee_kobo)
      VALUES ('${A}', 50000, 10000, 50000, 300000, 500, 10000, 100000, 300000, 20000);
    INSERT INTO couriers (id, tenant_id, user_id, city_id, status, full_name, vehicle_type, nin_last4, nin_hash, kyc_status, bank_code, bank_account_sealed, bank_account_last4, bank_account_name, online, online_since, last_location, last_location_at)
      VALUES ('${COURIER}', '${A}', '${RIDER}', '${CITY}', 'approved', 'Femi Rider', 'motorbike', '1234', 'h', 'verified', '058', '\\x00', '0000', 'Femi', true, '${START.toISOString()}', ${pt(6.445, 3.471)}, '${START.toISOString()}');
  `);
  const db = t.db();
  app = await createApp(testEnv(), {
    tenantDirectory: new PgTenantDirectory(db, 0), idempotencyStore: new PgIdempotencyStore(db), sessionStore: new PgSessionStore(db),
    otpStore: new PgOtpStore(db), smsSender: new CapturingSms(), rateLimiter: new MemoryRateLimiter(), userStore: new PgUserStore(db),
    auditWriter: new PgAuditWriter(db), db, clock, routing, paystack,
  }, process.env.DEBUG_API ? {} : { logger: false });
  await app.init();
  await mint('admin', ADMIN, ['tenant_super_admin']);
  await mint('ada', ADA, ['customer']);
  await mint('newbie', NEWBIE, ['customer']);
  await mint('owner', OWNER, ['merchant_owner'], [FOOD]);
  await mint('rider', RIDER, ['courier']);
  await as('admin', http().put('/v1/admin/integrations/paystack')).send({ secretKey: SECRET, publicKey: PUBLIC }).expect(200);
}, 120_000);

afterAll(async () => {
  await app?.close();
  await t?.close();
});

describe('store application and setup', () => {
  let merchantId = '';
  const application = (lat: number, lng: number) => ({
    brandName: 'Bukka Hut', legalName: 'Bukka Hut Ltd', category: 'food', cacNumber: 'rc 1234567', description: 'Local dishes',
    branch: { name: 'Lekki', address: '3 Admiralty Way', location: { lat, lng }, phone: '0803 111 2222' },
  });

  it('anyone signed in can apply; the store is in review with a checklist; one application at a time', async () => {
    const out = await as('newbie', http().post('/v1/merchant/applications')).send(application(6.6, 3.35)).expect(422);
    expect(out.body.code).toBe('BRANCH_OUTSIDE_CITY');
    const r = await as('newbie', http().post('/v1/merchant/applications')).send(application(6.443, 3.471)).expect(201);
    merchantId = r.body.merchantId;
    expect(r.body).toMatchObject({ status: 'pending', nextSteps: ['Set your opening hours', 'Add your menu or products (or import a CSV file)', 'Add the bank account we pay you into', 'Wait for approval by our team'] });
    expect((await as('newbie', http().post('/v1/merchant/applications')).send(application(6.443, 3.471)).expect(409)).body.code).toBe('ALREADY_APPLIED');
    const owner = await t.query(`SELECT 1 FROM role_assignments ra JOIN roles r ON r.id = ra.role_id WHERE ra.user_id = '${NEWBIE}' AND r.key = 'merchant_owner' AND ra.scope_id = '${merchantId}'`);
    expect(owner.rows).toHaveLength(1);
    expect((await t.query<{ cac: string }>(`SELECT cac_number AS cac FROM merchants WHERE id = '${merchantId}'`)).rows[0]!.cac).toBe('RC1234567');
    await mint('newbie', NEWBIE, ['customer', 'merchant_owner'], [merchantId]); // the next token refresh carries the scope
  });

  it('bank account is stored sealed and shown masked', async () => {
    const r = await as('newbie', http().put(`/v1/merchant/merchants/${merchantId}/bank`)).send({ bankCode: '058', accountNumber: '0123456789', accountName: 'Bukka Hut Ltd' }).expect(200);
    expect(r.body).toEqual({ bankCode: '058', accountLast4: '6789', accountName: 'Bukka Hut Ltd' });
    const raw = await t.query<{ sealed: Buffer }>(`SELECT bank_account_sealed AS sealed FROM merchants WHERE id = '${merchantId}'`);
    expect(Buffer.from(raw.rows[0]!.sealed).toString('latin1')).not.toContain('0123456789');
    await as('owner', http().put(`/v1/merchant/merchants/${merchantId}/bank`)).send({ bankCode: '058', accountNumber: '0123456789', accountName: 'x y' }).expect(404);
  });

  it('CSV import: dry run, errors block saving, then products with sizes and categories; a second file updates prices', async () => {
    const bad = 'category,name,variant,price\nRice,Ofada rice,,abc\n,,Regular,100\nRice,Ofada rice,,1500\n';
    const errors = await as('newbie', http().post(`/v1/merchant/merchants/${merchantId}/catalog/import`)).send({ csv: bad, dryRun: false }).expect(200);
    expect(errors.body.errors.map((e: { row: number }) => e.row)).toEqual([2, 3]);
    expect((await t.query(`SELECT 1 FROM products WHERE merchant_id = '${merchantId}'`)).rows).toHaveLength(0);

    const csv = '﻿category,name,variant,price,description,available\r\nRice,Ofada rice,Regular,"1,500",Local rice with ayamase,yes\nRice,Ofada rice,Large,2500,,yes\nSoups,"Egusi soup, with fufu",,3000,,no\n';
    const dry = await as('newbie', http().post(`/v1/merchant/merchants/${merchantId}/catalog/import`)).send({ csv }).expect(200);
    expect(dry.body).toMatchObject({ dryRun: true, rows: 3, productsCreated: 2, productsUpdated: 0, categoriesCreated: 2, errors: [] });
    expect((await t.query(`SELECT 1 FROM products WHERE merchant_id = '${merchantId}'`)).rows).toHaveLength(0);
    await as('newbie', http().post(`/v1/merchant/merchants/${merchantId}/catalog/import`)).send({ csv, dryRun: false }).expect(200);
    const menu = (await as('newbie', http().get(`/v1/merchant/merchants/${merchantId}/catalog`)).expect(200)).body;
    const ofada = menu.products.find((x: { name: string }) => x.name === 'Ofada rice');
    expect(ofada.variants.map((v: { name: string; price: { amount: number } }) => [v.name, v.price.amount])).toEqual([['Regular', 150000], ['Large', 250000]]);
    expect(menu.products.find((x: { name: string }) => x.name === 'Egusi soup, with fufu').variants[0].active).toBe(false);
    expect(menu.categories.map((c: { name: string }) => c.name).sort()).toEqual(['Rice', 'Soups']);

    const update = 'name,variant,price\nofada rice,Large,2700\nOfada rice,Family,4000\n';
    const r = await as('newbie', http().post(`/v1/merchant/merchants/${merchantId}/catalog/import`)).send({ csv: update, dryRun: false }).expect(200);
    expect(r.body).toMatchObject({ productsCreated: 0, productsUpdated: 1 });
    const after = (await as('newbie', http().get(`/v1/merchant/merchants/${merchantId}/catalog`))).body.products.find((x: { name: string }) => x.name === 'Ofada rice');
    expect(after.variants.map((v: { name: string; price: { amount: number } }) => [v.name, v.price.amount])).toEqual([['Regular', 150000], ['Large', 270000], ['Family', 400000]]);

    const status = await as('newbie', http().get(`/v1/merchant/merchants/${merchantId}/application`)).expect(200);
    expect(status.body.nextSteps).toEqual(['Set your opening hours', 'Wait for approval by our team']);
  });
});

describe('order handling in the portal', () => {
  it('accepting with a prep time times the couriers; an item is substituted, another removed; the courier collects less', async () => {
    const o = await order('cod', [[J_BIG, 1], [P_REG, 1], [R_REG, 1]]); // 4000 + 3000 + 2300
    await as('owner', http().post(`/v1/merchant/orders/${o.id}/items/${o.line('Jollof rice (Large)').id}/unavailable`)).send({ action: 'refund' }).expect(409); // not accepted yet
    await as('owner', http().post(`/v1/merchant/orders/${o.id}/transition`)).send({ event: 'merchant_accept', prepTimeMin: 35 }).expect(200);
    const d = (await t.query<{ after_s: number; cod: string }>(`SELECT extract(epoch FROM dispatch_after - created_at)::int AS after_s, cod_amount_kobo::text AS cod FROM deliveries WHERE order_id = '${o.id}'`)).rows[0]!;
    expect(d.after_s).toBe(25 * 60); // 35 min prep − 10 min courier lead
    expect(Number(d.cod)).toBe(o.total.amount);

    const sub = await as('owner', http().post(`/v1/merchant/orders/${o.id}/items/${o.line('Jollof rice (Large)').id}/unavailable`)).send({ action: 'substitute', substituteVariantId: J_REG }).expect(200);
    expect(sub.body.items.find((i: { name: string }) => i.name === 'Jollof rice (Large)')).toMatchObject({ status: 'substituted', substituteName: 'Jollof rice', refund: { amount: 150000 } });
    expect((await as('owner', http().post(`/v1/merchant/orders/${o.id}/items/${o.line('Pepper soup').id}/unavailable`)).send({ action: 'substitute', substituteVariantId: J_BIG }).expect(422)).body.code).toBe('SUBSTITUTE_TOO_EXPENSIVE');
    expect((await as('owner', http().post(`/v1/merchant/orders/${o.id}/items/${o.line('Jollof rice (Large)').id}/unavailable`)).send({ action: 'refund' }).expect(409)).body.code).toBe('ITEM_ALREADY_CHANGED');
    const removed = await as('owner', http().post(`/v1/merchant/orders/${o.id}/items/${o.line('Pepper soup').id}/unavailable`)).send({ action: 'refund' }).expect(200);
    expect(removed.body).toMatchObject({ itemRefund: { amount: 450000 }, amountDue: { amount: o.total.amount - 450000 } });
    expect((await as('owner', http().post(`/v1/merchant/orders/${o.id}/items/${o.line('Fried rice').id}/unavailable`)).send({ action: 'refund' }).expect(200)).body.items.find((i: { name: string }) => i.name.startsWith('Fried rice')).status).toBe('removed');
    // Only the substituted line is left: it cannot be removed (cancel instead).
    expect((await as('owner', http().post(`/v1/merchant/orders/${o.id}/items/${o.line('Jollof rice (Large)').id}/unavailable`)).send({ action: 'refund' }).expect(409)).body.code).toBe('ITEM_ALREADY_CHANGED');
    const customer = (await as('ada', http().get(`/v1/orders/${o.id}`))).body;
    expect(Object.fromEntries(customer.items.map((i: { name: string; status: string }) => [i.name.split(' (')[0], i.status]))).toEqual({ 'Jollof rice': 'substituted', 'Pepper soup': 'removed', 'Fried rice': 'removed' });
    expect(customer.amountDue.amount).toBe(o.total.amount - 680000);
    expect(Number((await t.query<{ cod: string }>(`SELECT cod_amount_kobo::text AS cod FROM deliveries WHERE order_id = '${o.id}'`)).rows[0]!.cod)).toBe(o.total.amount - 680000);
    await as('ada', http().post(`/v1/merchant/orders/${o.id}/items/${o.line('Jollof rice (Large)').id}/unavailable`)).send({ action: 'refund' }).expect(403);
  });

  it('card orders get a partial Paystack refund for the item; a later cancel refunds only the rest', async () => {
    const o = await order('card', [[J_REG, 1], [P_REG, 1]]);
    await as('owner', http().post(`/v1/merchant/orders/${o.id}/transition`)).send({ event: 'merchant_accept' }).expect(200);
    paystack.refunds.length = 0;
    await as('owner', http().post(`/v1/merchant/orders/${o.id}/items/${o.line('Pepper soup').id}/unavailable`)).send({ action: 'refund' }).expect(200);
    expect(paystack.refunds).toEqual([{ reference: expect.any(String), amountKobo: 300000 }]);
    await as('owner', http().post(`/v1/merchant/orders/${o.id}/transition`)).send({ event: 'merchant_cancel', reason: 'Gas finished' }).expect(200);
    expect(paystack.refunds[1]!.amountKobo).toBe(o.total.amount - 300000);
    const refunds = await t.query<{ amount: string }>(`SELECT amount_kobo::text AS amount FROM refunds WHERE order_id = '${o.id}' ORDER BY created_at`);
    expect(refunds.rows.map((r) => Number(r.amount)).reduce((a, b) => a + b, 0)).toBe(o.total.amount);
  });
});

describe('money: commission, dashboard and statement', () => {
  it('a delivered order uses the store commission and the adjusted items; dashboard and statement match the ledger', async () => {
    await as('owner', http().put(`/v1/admin/merchants/${FOOD}/commission`)).send({ commissionBps: 1000 }).expect(403);
    await as('admin', http().put(`/v1/admin/merchants/${FOOD}/commission`)).send({ commissionBps: 1000 }).expect(200);
    const o = await order('cod', [[J_REG, 2], [P_REG, 1]]); // 5000 + 3000
    await as('owner', http().post(`/v1/merchant/orders/${o.id}/transition`)).send({ event: 'merchant_accept', prepTimeMin: 10 }).expect(200);
    await as('owner', http().post(`/v1/merchant/orders/${o.id}/items/${o.line('Pepper soup').id}/unavailable`)).send({ action: 'refund' }).expect(200);
    // Courier: offered at once (10 min prep = lead time), picks up and delivers.
    const pending = await t.query<{ id: string }>(`SELECT id::text FROM deliveries WHERE status = 'COURIER_ASSIGNMENT_PENDING'`);
    for (const p of pending.rows) if (p.id) await t.exec(`UPDATE deliveries SET dispatch_after = '2099-01-01' WHERE id = '${p.id}' AND order_id <> '${o.id}'`);
    await app.get(DispatchService).tick();
    const offer = (await as('rider', http().get('/v1/courier/offers/current')).expect(200)).body.offer;
    expect(offer.job.collectCash.amount).toBe(o.total.amount - 300000);
    const codes = (await t.query<{ p: string; d: string; id: string }>(`SELECT id::text, pickup_code AS p, dropoff_code AS d FROM deliveries WHERE order_id = '${o.id}'`)).rows[0]!;
    await as('rider', http().post(`/v1/courier/offers/${offer.id}/response`)).send({ accept: true }).expect(200);
    clock.advance(12 * 60_000);
    await as('rider', http().post(`/v1/courier/jobs/${codes.id}/steps`)).send({ step: 'picked_up', code: codes.p }).expect(200);
    await as('rider', http().post(`/v1/courier/jobs/${codes.id}/steps`)).send({ step: 'arrived_dropoff' }).expect(200);
    await as('rider', http().post(`/v1/courier/jobs/${codes.id}/steps`)).send({ step: 'delivered', code: codes.d }).expect(200);

    const entries = (await as('admin', http().get(`/v1/admin/ledger/orders/${o.id}`))).body.data[0].entries as Array<{ account: string; direction: string; amount: { amount: number } }>;
    expect(entries.find((e) => e.account === 'commission_revenue')!.amount.amount).toBe(50000); // 10% of ₦5,000 (the removed soup is not commissioned)
    expect(entries.find((e) => e.account === 'merchant_payable')!.amount.amount).toBe(500000 - 50000 - 3750); // items − commission − 7.5% VAT on it
    expect(entries.find((e) => e.account === 'courier_cash_held')!.amount.amount).toBe(o.total.amount - 300000);
    expect((await as('admin', http().get('/v1/admin/ledger/trial-balance'))).body.balanced).toBe(true);

    const dash = await as('owner', http().get(`/v1/merchant/merchants/${FOOD}/dashboard`).query({ days: 7 })).expect(200);
    expect(dash.body).toMatchObject({ delivered: 1, gross: { amount: 500000 }, avgPrepMinutes: 12, topItems: [{ name: 'Jollof rice (Regular)', quantity: 2, sales: { amount: 500000 } }] });
    expect(dash.body.cancelled).toBeGreaterThanOrEqual(1);

    const st = await as('owner', http().get(`/v1/merchant/merchants/${FOOD}/statement`).query({ from: '2026-12-01', to: '2026-12-31' })).expect(200);
    expect(st.body.lines).toEqual([{ date: expect.any(String), orderNumber: o.number, paymentMethod: 'cod', items: { amount: 500000, currency: 'NGN' }, storeDiscount: { amount: 0, currency: 'NGN' }, commission: { amount: 53750, currency: 'NGN' }, net: { amount: 446250, currency: 'NGN' } }]);
    expect(st.body.totals).toMatchObject({ orders: 1, net: { amount: 446250 } });
    expect(st.body.balance.amount).toBe(446250);
    const empty = await as('owner', http().get(`/v1/merchant/merchants/${FOOD}/statement`).query({ from: '2026-11-01', to: '2026-11-30' })).expect(200);
    expect(empty.body.lines).toEqual([]);
    await as('newbie', http().get(`/v1/merchant/merchants/${FOOD}/statement`).query({ from: '2026-12-01', to: '2026-12-31' })).expect(404);
  });
});
