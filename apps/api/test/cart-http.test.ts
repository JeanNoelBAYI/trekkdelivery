/**
 * Cart, pricing rules, promotions and quotes end to end: HTTP → guards → services → SQL → RLS.
 * Catalogue rows are seeded with SQL (the catalogue API has its own suite). Routing is a fixed
 * fake so every fee below can be checked by hand:
 *
 *   Pricing default: ₦500 base + ₦100/km, min ₦500, max ₦3,000, rounded to ₦50; service 5% (₦100..₦1,000);
 *   small-order fee ₦200 under ₦3,000; VAT 7.5% on fees. Route: 3.2 km, 10 minutes.
 *   Delivery = 50000 + 10000 × 3.2 = 82000 → rounded to 80000 kobo.
 */
import { createHash } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/bootstrap';
import { canonicalJson } from '../src/cart/cart.service';
import type { Clock } from '../src/common/clock';
import { MemoryRateLimiter } from '../src/common/rate-limiter';
import { PgAuditWriter, PgUserStore } from '../src/db/identity-stores';
import { PgIdempotencyStore, PgOtpStore, PgSessionStore, PgTenantDirectory } from '../src/db/stores';
import { permissionsForRoles } from '../src/identity/permissions';
import { TokenService } from '../src/identity/token.service';
import type { LatLng, RouteResult, RoutingProvider } from '../src/routing/routing';
import { CapturingSms, testEnv } from './fakes';
import { testDatabase, type TestDatabase } from './pg-harness';

const A = '00000000-0000-4000-8000-00000000000a';
const B = '00000000-0000-4000-8000-00000000000b';
const u = (n: number) => `60000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ADMIN = u(1); const MKT = u(2); const OPS = u(3); const ADA = u(4); const BOLA = u(5); const CAROL = u(6); const ADMIN_B = u(7);
const CITY = u(10); const ZONE = u(11);
const FOOD = u(20); const GROC = u(21); const OTHER = u(22);
const BR = u(30); const BR_GROC = u(31); const BR_OTHER = u(32);
const JOLLOF = u(40); const DRINK = u(41); const TOMATO = u(42); const OTHER_P = u(43);
const J_REG = u(50); const J_LARGE = u(51); const CAN = u(52); const TOM_KG = u(53); const OTHER_V = u(54);
const PROTEIN = u(60); const EXTRAS = u(61);
const CHICKEN = u(70); const BEEF = u(71); const PLANTAIN = u(72); const EGG = u(73); const COLESLAW = u(74);
const HOME = u(80); const FAR_ADDR = u(81); const IKEJA_ADDR = u(82); const BOLA_HOME = u(83);

const pt = (lat: number, lng: number) => `ST_SetSRID(ST_MakePoint(${lng}, ${lat}), 4326)::geography`;
const LEKKI = `ST_Multi(ST_GeomFromText('POLYGON((3.44 6.425, 3.5 6.425, 3.5 6.46, 3.44 6.46, 3.44 6.425))', 4326))::geography`;

// Monday 2026-12-07 12:00 in Lagos.
const clock: Clock & { set(iso: string): void } = (() => {
  let at = new Date('2026-12-07T11:00:00Z');
  return { now: () => at, set: (iso: string) => { at = new Date(iso); } };
})();

class FixedRouting implements RoutingProvider {
  calls = 0;
  result: RouteResult = { distanceMeters: 3200, durationSeconds: 600, provider: 'fixed' };
  async route(_from: LatLng, _to: LatLng) { this.calls++; return this.result; }
}
const routing = new FixedRouting();

let t: TestDatabase;
let app: INestApplication;
const tokens: Record<string, string> = {};
const http = () => request(app.getHttpServer());
function as(who: string | null, r: request.Test, tenant = 'demo-lagos') {
  r.set('X-Tenant', tenant);
  if (who) r.set('Authorization', `Bearer ${tokens[who]}`);
  return r;
}
async function mint(name: string, userId: string, tenantId: string, roles: string[]) {
  tokens[name] = (await app.get(TokenService).issueAccess({
    userId, tenantId, sessionId: `s-${name}`, roles, permissions: permissionsForRoles(roles), merchantIds: [],
  })).token;
}

const DEFAULT_RULE = {
  baseFee: 50000, perKm: 10000, minFee: 50000, maxFee: 300000, roundTo: 5000,
  serviceFeeBps: 500, serviceFeeMin: 10000, serviceFeeMax: 100000,
  smallOrderThreshold: 300000, smallOrderFee: 20000, feeVatBps: 750,
};

beforeAll(async () => {
  t = await testDatabase();
  const hours = (branch: string) => [0, 1, 2, 3, 4, 5, 6].map((d) => `('${A}', '${branch}', ${d}, '08:00', '22:00')`).join(', ');
  await t.exec(`
    INSERT INTO tenants (id, slug, name, status) VALUES ('${A}', 'demo-lagos', 'Demo Lagos', 'active'), ('${B}', 'other-co', 'Other Co', 'active');
    INSERT INTO users (id, tenant_id, email, phone_e164) VALUES
      ('${ADMIN}', '${A}', 'admin@a.test', NULL), ('${MKT}', '${A}', 'mkt@a.test', NULL), ('${OPS}', '${A}', 'ops@a.test', NULL),
      ('${ADA}', '${A}', NULL, '+2348030000001'), ('${BOLA}', '${A}', NULL, '+2348030000002'), ('${CAROL}', '${A}', NULL, '+2348030000003'),
      ('${ADMIN_B}', '${B}', 'admin@b.test', NULL);
    INSERT INTO cities (id, tenant_id, name, center) VALUES ('${CITY}', '${A}', 'Lagos', ${pt(6.5244, 3.3792)});
    INSERT INTO delivery_zones (id, tenant_id, city_id, name, area) VALUES ('${ZONE}', '${A}', '${CITY}', 'Lekki Phase 1', ${LEKKI});
    INSERT INTO merchants (id, tenant_id, brand_name, category, status) VALUES
      ('${FOOD}', '${A}', 'Mama Put', 'food', 'approved'), ('${GROC}', '${A}', 'FreshMart', 'grocery', 'approved'),
      ('${OTHER}', '${A}', 'Suya Spot', 'food', 'approved');
    INSERT INTO merchant_branches (id, tenant_id, merchant_id, city_id, name, location, address, delivery_radius_m, min_order_kobo, prep_time_min) VALUES
      ('${BR}', '${A}', '${FOOD}', '${CITY}', 'Admiralty', ${pt(6.4445, 3.47)}, 'Admiralty Way', 2000, 100000, 20),
      ('${BR_GROC}', '${A}', '${GROC}', '${CITY}', 'Lekki', ${pt(6.441, 3.474)}, 'Lekki', 3000, 0, 10),
      ('${BR_OTHER}', '${A}', '${OTHER}', '${CITY}', 'Lekki', ${pt(6.442, 3.473)}, 'Lekki', 3000, 0, 15);
    INSERT INTO opening_hours (tenant_id, branch_id, weekday, opens, closes) VALUES ${hours(BR)}, ${hours(BR_GROC)}, ${hours(BR_OTHER)};
    INSERT INTO products (id, tenant_id, merchant_id, name, sold_by) VALUES
      ('${JOLLOF}', '${A}', '${FOOD}', 'Jollof rice', 'unit'), ('${DRINK}', '${A}', '${FOOD}', 'Malt', 'unit'),
      ('${TOMATO}', '${A}', '${GROC}', 'Tomatoes', 'weight'), ('${OTHER_P}', '${A}', '${OTHER}', 'Suya', 'unit');
    INSERT INTO product_variants (id, tenant_id, product_id, name, price_kobo) VALUES
      ('${J_REG}', '${A}', '${JOLLOF}', 'Regular', 250000), ('${J_LARGE}', '${A}', '${JOLLOF}', 'Large', 350000),
      ('${CAN}', '${A}', '${DRINK}', 'Can', 50000), ('${TOM_KG}', '${A}', '${TOMATO}', 'Per kg', 200000),
      ('${OTHER_V}', '${A}', '${OTHER_P}', 'Stick', 150000);
    INSERT INTO option_groups (id, tenant_id, merchant_id, name, min_select, max_select) VALUES
      ('${PROTEIN}', '${A}', '${FOOD}', 'Choose your protein', 1, 1), ('${EXTRAS}', '${A}', '${FOOD}', 'Extras', 0, 2);
    INSERT INTO product_options (id, tenant_id, group_id, name, price_delta_kobo, active) VALUES
      ('${CHICKEN}', '${A}', '${PROTEIN}', 'Chicken', 50000, true), ('${BEEF}', '${A}', '${PROTEIN}', 'Beef', 30000, true),
      ('${PLANTAIN}', '${A}', '${EXTRAS}', 'Plantain', 20000, true), ('${EGG}', '${A}', '${EXTRAS}', 'Egg', 10000, true),
      ('${COLESLAW}', '${A}', '${EXTRAS}', 'Coleslaw', 10000, false);
    INSERT INTO product_option_groups (tenant_id, product_id, group_id, sort) VALUES
      ('${A}', '${JOLLOF}', '${PROTEIN}', 0), ('${A}', '${JOLLOF}', '${EXTRAS}', 1);
    INSERT INTO inventory (tenant_id, branch_id, variant_id, available, qty) VALUES ('${A}', '${BR}', '${CAN}', true, 3);
    INSERT INTO addresses (id, tenant_id, user_id, label, location, formatted, is_default) VALUES
      ('${HOME}', '${A}', '${ADA}', 'Home', ${pt(6.44, 3.475)}, '1 Admiralty Rd', true),
      ('${FAR_ADDR}', '${A}', '${ADA}', 'Office', ${pt(6.452, 3.452)}, 'Far end of Lekki', false),
      ('${IKEJA_ADDR}', '${A}', '${ADA}', 'Mum', ${pt(6.6018, 3.3515)}, 'Ikeja', false),
      ('${BOLA_HOME}', '${A}', '${BOLA}', 'Home', ${pt(6.4405, 3.4745)}, '2 Admiralty Rd', true);
  `);
  const db = t.db();
  app = await createApp(testEnv(), {
    tenantDirectory: new PgTenantDirectory(db, 0),
    idempotencyStore: new PgIdempotencyStore(db),
    sessionStore: new PgSessionStore(db),
    otpStore: new PgOtpStore(db),
    smsSender: new CapturingSms(),
    rateLimiter: new MemoryRateLimiter(),
    userStore: new PgUserStore(db),
    auditWriter: new PgAuditWriter(db),
    db,
    clock,
    routing,
  }, { logger: false });
  await app.init();
  await mint('admin', ADMIN, A, ['tenant_super_admin']);
  await mint('mkt', MKT, A, ['marketing_agent']);
  await mint('ops', OPS, A, ['ops_agent']);
  await mint('ada', ADA, A, ['customer']);
  await mint('bola', BOLA, A, ['customer']);
  await mint('carol', CAROL, A, ['customer']);
  await mint('adminB', ADMIN_B, B, ['tenant_super_admin']);
}, 120_000);

afterAll(async () => {
  await app?.close();
  await t?.close();
});

let cart: string;
const jollof = (extra: Record<string, unknown> = {}) => ({ variantId: J_REG, optionIds: [CHICKEN], ...extra });

describe('opening a cart', () => {
  it('is one active cart per customer per branch (opening again returns the same cart)', async () => {
    const a = await as('ada', http().post('/v1/carts')).send({ branchId: BR }).expect(200);
    const b = await as('ada', http().post('/v1/carts')).send({ branchId: BR }).expect(200);
    expect(b.body.id).toBe(a.body.id);
    expect(a.body).toMatchObject({
      status: 'active', merchant: { id: FOOD, brandName: 'Mama Put' }, lines: [], itemCount: 0,
      subtotal: { amount: 0, currency: 'NGN' }, canCheckout: false, promotion: null,
      branch: { id: BR, minOrder: { amount: 100000 }, status: { orderable: true } },
    });
    cart = a.body.id;
    await as('ada', http().post('/v1/carts')).send({ branchId: BR_GROC }).expect(200);
    const list = await as('ada', http().get('/v1/carts')).expect(200);
    expect(list.body.data).toHaveLength(2);
  });

  it('the database refuses a second active cart for the same branch', async () => {
    await expect(t.exec(`INSERT INTO carts (tenant_id, user_id, branch_id) VALUES ('${A}', '${ADA}', '${BR}')`)).rejects.toThrow(/duplicate key/);
  });

  it('refuses unknown branches and branches of unapproved stores', async () => {
    await as('ada', http().post('/v1/carts')).send({ branchId: u(999) }).expect(404);
    await t.exec(`UPDATE merchants SET status = 'suspended' WHERE id = '${OTHER}'`);
    await as('ada', http().post('/v1/carts')).send({ branchId: BR_OTHER }).expect(404);
    await t.exec(`UPDATE merchants SET status = 'approved' WHERE id = '${OTHER}'`);
  });

  it('is private: other customers, other tenants and anonymous callers cannot see it', async () => {
    await as('bola', http().get(`/v1/carts/${cart}`)).expect(404);
    await as('bola', http().post(`/v1/carts/${cart}/items`)).send(jollof()).expect(404);
    await as('adminB', http().get(`/v1/carts/${cart}`), 'other-co').expect(404); // another tenant: invisible
    await as(null, http().get(`/v1/carts/${cart}`)).expect(401);
    await as('ops', http().get('/v1/carts')).expect(403);
  });
});

describe('cart lines', () => {
  it('requires the required choice and respects min/max per option group', async () => {
    const none = await as('ada', http().post(`/v1/carts/${cart}/items`)).send({ variantId: J_REG }).expect(422);
    expect(none.body).toMatchObject({ code: 'CART_ITEM_INVALID', detail: 'Choose at least 1 for "Choose your protein"' });
    const two = await as('ada', http().post(`/v1/carts/${cart}/items`)).send(jollof({ optionIds: [CHICKEN, BEEF] })).expect(422);
    expect(two.body.detail).toBe('Choose at most 1 for "Choose your protein"');
    const three = await as('ada', http().post(`/v1/carts/${cart}/items`)).send(jollof({ optionIds: [CHICKEN, PLANTAIN, EGG, PLANTAIN] })).expect(422);
    expect(three.body.detail).toBe('An option is selected twice');
  });

  it('refuses switched-off options and options of other products or stores', async () => {
    const off = await as('ada', http().post(`/v1/carts/${cart}/items`)).send(jollof({ optionIds: [CHICKEN, COLESLAW] })).expect(422);
    expect(off.body.detail).toBe('An option is not offered for this product');
    await as('ada', http().post(`/v1/carts/${cart}/items`)).send({ variantId: CAN, optionIds: [PLANTAIN] }).expect(422);
    const foreign = await as('ada', http().post(`/v1/carts/${cart}/items`)).send({ variantId: OTHER_V }).expect(422);
    expect(foreign.body.detail).toBe('This item is not available from this store');
  });

  it('prices lines from the catalogue (base + options) and merges identical lines', async () => {
    await as('ada', http().post(`/v1/carts/${cart}/items`)).send(jollof()).expect(200);
    const r = await as('ada', http().post(`/v1/carts/${cart}/items`)).send(jollof()).expect(200);
    expect(r.body.lines).toHaveLength(1);
    expect(r.body.lines[0]).toMatchObject({
      productName: 'Jollof rice', variantName: 'Regular', quantity: 2,
      options: [{ id: CHICKEN, name: 'Chicken', priceDelta: { amount: 50000 } }],
      unitPrice: { amount: 300000 }, lineTotal: { amount: 600000 }, issues: [],
    });
    expect(r.body).toMatchObject({ itemCount: 2, subtotal: { amount: 600000 }, canCheckout: true });
  });

  it('keeps different choices or notes on separate lines; quantities stop at 99', async () => {
    const r = await as('ada', http().post(`/v1/carts/${cart}/items`)).send(jollof({ optionIds: [BEEF, PLANTAIN], note: 'No pepper' })).expect(200);
    expect(r.body.lines).toHaveLength(2);
    expect(r.body.lines[1]).toMatchObject({ unitPrice: { amount: 300000 }, note: 'No pepper' });
    await as('ada', http().post(`/v1/carts/${cart}/items`)).send(jollof({ quantity: 98 })).expect(400);
  });

  it('edits and removes lines (re-validating choices)', async () => {
    const lines = (await as('ada', http().get(`/v1/carts/${cart}`)).expect(200)).body.lines;
    const second = lines[1].id;
    await as('ada', http().patch(`/v1/carts/${cart}/items/${second}`)).send({ optionIds: [] }).expect(422);
    const r = await as('ada', http().patch(`/v1/carts/${cart}/items/${second}`)).send({ quantity: 3, note: null }).expect(200);
    expect(r.body.lines[1]).toMatchObject({ quantity: 3, note: null, lineTotal: { amount: 900000 } });
    const after = await as('ada', http().delete(`/v1/carts/${cart}/items/${second}`)).expect(200);
    expect(after.body.lines).toHaveLength(1);
    await as('ada', http().delete(`/v1/carts/${cart}/items/${second}`)).expect(404);
  });

  it('checks stock: tracked quantities cap what can be added', async () => {
    const r = await as('ada', http().post(`/v1/carts/${cart}/items`)).send({ variantId: CAN, quantity: 4 }).expect(422);
    expect(r.body.detail).toBe('Only 3 left in stock');
    const ok = await as('ada', http().post(`/v1/carts/${cart}/items`)).send({ variantId: CAN, quantity: 3 }).expect(200);
    expect(ok.body.lines).toHaveLength(2);
  });

  it('flags lines when the catalogue changes after they were added, and shows current prices', async () => {
    await t.exec(`UPDATE inventory SET qty = 1 WHERE variant_id = '${CAN}'`);
    let c = (await as('ada', http().get(`/v1/carts/${cart}`)).expect(200)).body;
    expect(c.lines[1].issues).toEqual(['insufficient_stock']);
    expect(c.canCheckout).toBe(false);
    expect(c.subtotal.amount).toBe(600000); // flagged lines are left out

    await t.exec(`UPDATE inventory SET available = false WHERE variant_id = '${CAN}'`);
    c = (await as('ada', http().get(`/v1/carts/${cart}`)).expect(200)).body;
    expect(c.lines[1].issues).toEqual(['out_of_stock']);

    await t.exec(`UPDATE products SET deleted_at = now() WHERE id = '${DRINK}'`);
    c = (await as('ada', http().get(`/v1/carts/${cart}`)).expect(200)).body;
    expect(c.lines[1].issues).toContain('unavailable');

    await t.exec(`UPDATE product_options SET active = false WHERE id = '${CHICKEN}'`);
    c = (await as('ada', http().get(`/v1/carts/${cart}`)).expect(200)).body;
    expect(c.lines[0].issues).toEqual(['options_invalid']);
    await t.exec(`UPDATE product_options SET active = true WHERE id = '${CHICKEN}'`);

    await t.exec(`UPDATE product_variants SET price_kobo = 260000 WHERE id = '${J_REG}'`);
    c = (await as('ada', http().get(`/v1/carts/${cart}`)).expect(200)).body;
    expect(c.lines[0].unitPrice.amount).toBe(310000);
    await t.exec(`UPDATE product_variants SET price_kobo = 250000 WHERE id = '${J_REG}'`);
  });

  it('a quote is refused while any line has a problem, naming the lines', async () => {
    const r = await as('ada', http().post(`/v1/carts/${cart}/quote`)).send({ addressId: HOME }).expect(409);
    expect(r.body.code).toBe('CART_HAS_ISSUES');
    expect(r.body.errors).toEqual([{ path: 'lines.1', message: 'Malt: unavailable, out_of_stock' }]);
    const line = (await as('ada', http().get(`/v1/carts/${cart}`))).body.lines[1].id;
    await as('ada', http().delete(`/v1/carts/${cart}/items/${line}`)).expect(200);
  });

  it('a line can never hold another merchant\'s product (database trigger)', async () => {
    await expect(t.exec(`INSERT INTO cart_items (tenant_id, cart_id, variant_id, quantity) VALUES ('${A}', '${cart}', '${OTHER_V}', 1)`))
      .rejects.toThrow(/two different merchants/);
  });
});

describe('sold by weight (grocery)', () => {
  let groc: string;
  it('needs a weight, prices per kilogram, and refuses weights on unit products', async () => {
    groc = (await as('ada', http().post('/v1/carts')).send({ branchId: BR_GROC }).expect(200)).body.id;
    const none = await as('ada', http().post(`/v1/carts/${groc}/items`)).send({ variantId: TOM_KG }).expect(422);
    expect(none.body.detail).toBe('Choose a weight for this product');
    const r = await as('ada', http().post(`/v1/carts/${groc}/items`)).send({ variantId: TOM_KG, weightG: 750, quantity: 2 }).expect(200);
    expect(r.body.lines[0]).toMatchObject({ soldBy: 'weight', weightG: 750, unitPrice: { amount: 150000 }, lineTotal: { amount: 300000 } });
    await as('ada', http().post(`/v1/carts/${cart}/items`)).send(jollof({ weightG: 500 })).expect(422);
  });

  it('small orders pay the small-order fee', async () => {
    await t.exec(`INSERT INTO pricing_rules (tenant_id, base_fee_kobo, per_km_kobo, min_fee_kobo, max_fee_kobo, service_fee_bps,
      service_fee_min_kobo, service_fee_max_kobo, small_order_threshold_kobo, small_order_fee_kobo)
      VALUES ('${A}', 50000, 10000, 50000, 300000, 500, 10000, 100000, 300000, 20000)`);
    const line = (await as('ada', http().get(`/v1/carts/${groc}`))).body.lines[0].id;
    await as('ada', http().patch(`/v1/carts/${groc}/items/${line}`)).send({ quantity: 1 }).expect(200);
    const q = await as('ada', http().post(`/v1/carts/${groc}/quote`)).send({ addressId: HOME }).expect(201);
    // 150000 subtotal < 300000: +20000. Service 5% = 7500 → min 10000. VAT 7.5% × (80000 + 10000 + 20000) = 8250.
    expect(q.body).toMatchObject({
      subtotal: { amount: 150000 }, deliveryFee: { amount: 80000 }, serviceFee: { amount: 10000 },
      smallOrderFee: { amount: 20000 }, feeVat: { amount: 8250 }, total: { amount: 268250 },
    });
    await t.exec(`DELETE FROM pricing_rules`);
  });
});

describe('quote preconditions', () => {
  it('without a pricing rule there is no quote', async () => {
    const r = await as('ada', http().post(`/v1/carts/${cart}/quote`)).send({ addressId: HOME }).expect(503);
    expect(r.body.code).toBe('PRICING_NOT_CONFIGURED');
  });

  it('pricing rules are configuration (config.manage), audited, and the default cannot be deleted', async () => {
    await as('mkt', http().put('/v1/admin/pricing-rules')).send(DEFAULT_RULE).expect(403);
    await as('ada', http().put('/v1/admin/pricing-rules')).send(DEFAULT_RULE).expect(403);
    const bad = await as('admin', http().put('/v1/admin/pricing-rules')).send({ ...DEFAULT_RULE, maxFee: 100 }).expect(400);
    expect(bad.body.errors[0].path).toBe('maxFee');
    const r = await as('admin', http().put('/v1/admin/pricing-rules')).send(DEFAULT_RULE).expect(200);
    expect(r.body).toMatchObject({ scope: 'tenant', baseFee: { amount: 50000, currency: 'NGN' }, feeVatBps: 750, surge: [] });
    const again = await as('admin', http().put('/v1/admin/pricing-rules')).send({ ...DEFAULT_RULE, perKm: 10000 }).expect(200);
    expect(again.body.id).toBe(r.body.id); // same scope: replaced, not duplicated
    const del = await as('admin', http().delete(`/v1/admin/pricing-rules/${r.body.id}`)).expect(409);
    expect(del.body.code).toBe('PRICING_DEFAULT_REQUIRED');
    const unknown = await as('admin', http().put('/v1/admin/pricing-rules')).send({ ...DEFAULT_RULE, zoneId: u(999) }).expect(422);
    expect(unknown.body.code).toBe('PRICING_SCOPE_INVALID');
    const audit = await t.query<{ action: string }>(`SELECT action FROM audit_logs WHERE entity_type = 'pricing_rule' ORDER BY id`);
    expect(audit.rows.map((x) => x.action)).toEqual(['pricing_rule.created', 'pricing_rule.updated']);
  });

  it('refuses empty carts, other people\'s addresses, and addresses outside the zone or the store\'s reach', async () => {
    const empty = (await as('bola', http().post('/v1/carts')).send({ branchId: BR }).expect(200)).body.id;
    expect((await as('bola', http().post(`/v1/carts/${empty}/quote`)).send({ addressId: BOLA_HOME }).expect(422)).body.code).toBe('CART_EMPTY');
    await as('ada', http().post(`/v1/carts/${cart}/quote`)).send({ addressId: BOLA_HOME }).expect(404);
    expect((await as('ada', http().post(`/v1/carts/${cart}/quote`)).send({ addressId: IKEJA_ADDR }).expect(422)).body.code).toBe('OUT_OF_ZONE');
    expect((await as('ada', http().post(`/v1/carts/${cart}/quote`)).send({ addressId: FAR_ADDR }).expect(422)).body.code).toBe('OUT_OF_DELIVERY_RANGE');
  });

  it('refuses when the store is closed, paused or below its minimum order', async () => {
    await t.exec(`UPDATE merchant_branches SET is_open = false WHERE id = '${BR}'`);
    expect((await as('ada', http().post(`/v1/carts/${cart}/quote`)).send({ addressId: HOME }).expect(409)).body.code).toBe('BRANCH_CLOSED');
    await t.exec(`UPDATE merchant_branches SET is_open = true, paused_until = '2026-12-07T11:30:00Z' WHERE id = '${BR}'`);
    expect((await as('ada', http().post(`/v1/carts/${cart}/quote`)).send({ addressId: HOME }).expect(409)).body.code).toBe('BRANCH_CLOSED');
    clock.set('2026-12-07T21:30:00Z'); // 22:30 in Lagos, after closing
    await t.exec(`UPDATE merchant_branches SET paused_until = NULL WHERE id = '${BR}'`);
    expect((await as('ada', http().post(`/v1/carts/${cart}/quote`)).send({ addressId: HOME }).expect(409)).body.code).toBe('BRANCH_CLOSED');
    clock.set('2026-12-07T11:00:00Z');
    await t.exec(`UPDATE merchant_branches SET min_order_kobo = 1000000 WHERE id = '${BR}'`);
    const min = await as('ada', http().post(`/v1/carts/${cart}/quote`)).send({ addressId: HOME }).expect(422);
    expect(min.body).toMatchObject({ code: 'BELOW_MINIMUM_ORDER', detail: 'Minimum is NGN 10000.00' });
    await t.exec(`UPDATE merchant_branches SET min_order_kobo = 100000 WHERE id = '${BR}'`);
  });
});

describe('quotes', () => {
  let quoteId: string;
  it('prices the cart with road distance, fees, VAT on fees and tip', async () => {
    const calls = routing.calls;
    const r = await as('ada', http().post(`/v1/carts/${cart}/quote`)).send({ addressId: HOME, tip: 20000 }).expect(201);
    expect(routing.calls).toBe(calls + 1);
    // 600000 items + 80000 delivery + 30000 service (5%) + 8250 VAT (7.5% of 110000) + 20000 tip.
    expect(r.body).toMatchObject({
      cartId: cart,
      expiresAt: '2026-12-07T11:10:00.000Z',
      lines: [{ variantId: J_REG, name: 'Jollof rice (Regular)', quantity: 2, options: ['Chicken'], unitPrice: { amount: 300000 }, lineTotal: { amount: 600000 } }],
      subtotal: { amount: 600000, currency: 'NGN' },
      deliveryFee: { amount: 80000 }, serviceFee: { amount: 30000 }, smallOrderFee: { amount: 0 },
      feeVat: { amount: 8250 }, tip: { amount: 20000 }, discount: { amount: 0 }, total: { amount: 738250 },
      surgeBps: 10000, promotion: null,
      delivery: {
        address: { id: HOME, label: 'Home' }, zone: { id: ZONE, name: 'Lekki Phase 1' },
        distanceM: 3200, durationS: 600, routeProvider: 'fixed', etaMinutes: 30,
      },
    });
    quoteId = r.body.id;
  });

  it('is stored immutably with a hash of its breakdown', async () => {
    const row = (await t.query<{ total_kobo: string; breakdown: unknown; hash: Uint8Array; route_provider: string; address_id: string }>(
      'SELECT total_kobo::text, breakdown, hash, route_provider, address_id::text FROM price_quotes WHERE id = $1', [quoteId])).rows[0]!;
    expect(row).toMatchObject({ total_kobo: '738250', route_provider: 'fixed', address_id: HOME });
    const expected = createHash('sha256').update(canonicalJson(row.breakdown)).digest();
    expect(Buffer.from(row.hash).equals(expected)).toBe(true);
    expect(row.breakdown).toMatchObject({ address: { formatted: '1 Admiralty Rd' }, quote: { total: 738250 } });
    await expect(t.query(`UPDATE price_quotes SET total_kobo = 1 WHERE id = $1`, [quoteId])).rejects.toThrow(/immutable/);
    await expect(t.transaction(async (q) => {
      await q('SET LOCAL ROLE trekk_app');
      await q(`SELECT set_config('app.tenant_id', '${A}', true)`);
      return q('DELETE FROM price_quotes');
    })).rejects.toThrow(/permission denied/);
  });

  it('a zone rule beats the tenant default, and its surge window applies in local time', async () => {
    await as('admin', http().put('/v1/admin/pricing-rules')).send({
      ...DEFAULT_RULE, zoneId: ZONE, surge: [{ weekdays: [1, 2, 3, 4, 5], from: '12:00', to: '14:00', bps: 15000 }],
    }).expect(200);
    const r = await as('ada', http().post(`/v1/carts/${cart}/quote`)).send({ addressId: HOME }).expect(201);
    // 82000 × 1.5 = 123000 → 125000. VAT 7.5% × (125000 + 30000) = 11625.
    expect(r.body).toMatchObject({ surgeBps: 15000, deliveryFee: { amount: 125000 }, feeVat: { amount: 11625 }, total: { amount: 766625 } });
    clock.set('2026-12-07T14:00:00Z'); // 15:00 Lagos: window over
    const later = await as('ada', http().post(`/v1/carts/${cart}/quote`)).send({ addressId: HOME }).expect(201);
    expect(later.body).toMatchObject({ surgeBps: 10000, deliveryFee: { amount: 80000 } });
    clock.set('2026-12-07T11:00:00Z');
    const rules = (await as('admin', http().get('/v1/admin/pricing-rules')).expect(200)).body.data;
    expect(rules.map((x: { scope: string }) => x.scope)).toEqual(['tenant', 'zone']);
    await as('admin', http().delete(`/v1/admin/pricing-rules/${rules[1].id}`)).expect(204);
  });

  it('falls back to the estimate provider label when the route came from it', async () => {
    routing.result = { distanceMeters: 5000, durationSeconds: 900, provider: 'estimate' };
    const r = await as('ada', http().post(`/v1/carts/${cart}/quote`)).send({ addressId: HOME }).expect(201);
    expect(r.body.delivery).toMatchObject({ routeProvider: 'estimate', distanceM: 5000 });
    expect(r.body.deliveryFee.amount).toBe(100000); // 50000 + 50000
    routing.result = { distanceMeters: 3200, durationSeconds: 600, provider: 'fixed' };
  });
});

describe('promotions', () => {
  const promo = (b: Record<string, unknown>) => as('mkt', http().post('/v1/admin/promotions')).send(b);

  it('marketing creates codes; validation follows the type and funding', async () => {
    const r = await promo({ code: 'welcome10', name: 'Welcome 10%', type: 'percent', percentBps: 1000, maxDiscount: 50000 }).expect(201);
    expect(r.body).toMatchObject({ code: 'WELCOME10', funding: 'platform', percentBps: 1000, maxDiscount: { amount: 50000 }, spent: { amount: 0 }, active: true });
    await promo({ code: 'FREEDEL', name: 'Free delivery', type: 'free_delivery', funding: 'merchant', merchantId: FOOD }).expect(201);
    await promo({ code: 'BIGSPEND', name: 'Big spenders', type: 'fixed', amount: 100000, minSubtotal: 1000000 }).expect(201);
    await promo({ code: 'SUYA', name: 'Suya only', type: 'fixed', amount: 10000, funding: 'split', merchantShareBps: 5000, merchantId: OTHER }).expect(201);
    await promo({ code: 'OLD', name: 'Old', type: 'fixed', amount: 10000, startsAt: '2026-11-01T00:00:00Z', endsAt: '2026-12-01T00:00:00Z' }).expect(201);
    await promo({ code: 'ONCE', name: 'Once', type: 'fixed', amount: 10000, perUserLimit: 1 }).expect(201);
    await promo({ code: 'BUDGET', name: 'Tiny budget', type: 'fixed', amount: 10000, budget: 10000 }).expect(201);

    expect((await promo({ code: 'WELCOME10', name: 'x', type: 'fixed', amount: 1 }).expect(409)).body.code).toBe('PROMO_CODE_TAKEN');
    const v = await promo({ code: 'BAD1', name: 'x', type: 'percent' }).expect(400);
    expect(v.body.errors.map((e: { path: string }) => e.path)).toEqual(['percentBps']);
    const f = await promo({ code: 'BAD2', name: 'x', type: 'fixed', amount: 100, funding: 'merchant' }).expect(400);
    expect(f.body.errors.map((e: { path: string }) => e.path)).toEqual(['merchantId']);
    await as('ops', http().post('/v1/admin/promotions')).send({ code: 'NOPE', name: 'x', type: 'fixed', amount: 1 }).expect(403);
    await as('ada', http().get('/v1/admin/promotions')).expect(403);
  });

  it('a percent code applies (any case), capped, and is funded by the platform', async () => {
    const c = await as('ada', http().post(`/v1/carts/${cart}/promo`)).send({ code: 'welcome10' }).expect(200);
    expect(c.body.promotion).toEqual({ code: 'WELCOME10', name: 'Welcome 10%' });
    const q = await as('ada', http().post(`/v1/carts/${cart}/quote`)).send({ addressId: HOME, tip: 20000 }).expect(201);
    // 10% of 600000 = 60000, capped at 50000.
    expect(q.body).toMatchObject({ discount: { amount: 50000 }, feeVat: { amount: 8250 }, total: { amount: 688250 }, promotion: { code: 'WELCOME10', applied: true } });
    const row = (await t.query<{ breakdown: { quote: Record<string, number> } }>('SELECT breakdown FROM price_quotes WHERE id = $1', [q.body.id])).rows[0]!;
    expect(row.breakdown.quote).toMatchObject({ itemDiscount: 50000, platformFundedDiscount: 50000, merchantFundedDiscount: 0 });
  });

  it('free delivery is merchant-funded and VAT follows the fee actually charged', async () => {
    await as('ada', http().post(`/v1/carts/${cart}/promo`)).send({ code: 'FREEDEL' }).expect(200);
    const q = await as('ada', http().post(`/v1/carts/${cart}/quote`)).send({ addressId: HOME, tip: 20000 }).expect(201);
    // Delivery 80000 waived; VAT only on the 30000 service fee = 2250.
    expect(q.body).toMatchObject({ discount: { amount: 80000 }, feeVat: { amount: 2250 }, total: { amount: 652250 } });
    const row = (await t.query<{ breakdown: { quote: Record<string, number> } }>('SELECT breakdown FROM price_quotes WHERE id = $1', [q.body.id])).rows[0]!;
    expect(row.breakdown.quote).toMatchObject({ deliveryDiscount: 80000, merchantFundedDiscount: 80000, platformFundedDiscount: 0 });
  });

  it('a minimum spend not met leaves the code on the cart but unapplied, with the reason', async () => {
    await as('ada', http().post(`/v1/carts/${cart}/promo`)).send({ code: 'BIGSPEND' }).expect(200);
    const q = await as('ada', http().post(`/v1/carts/${cart}/quote`)).send({ addressId: HOME, tip: 20000 }).expect(201);
    expect(q.body).toMatchObject({
      total: { amount: 738250 }, discount: { amount: 0 },
      promotion: { code: 'BIGSPEND', applied: false, rejection: 'min_subtotal_not_met', message: 'Add more items to use this code' },
    });
  });

  it('refuses codes for another store, outside their dates, unknown, used up or over budget', async () => {
    const reason = async (code: string, who = 'ada') =>
      (await as(who, http().post(`/v1/carts/${cart}/promo`)).send({ code })).body;
    expect(await reason('SUYA')).toMatchObject({ code: 'PROMO_INVALID', detail: 'This code is for another store' });
    expect((await reason('OLD')).detail).toBe('This code has expired');
    expect((await reason('NOSUCH')).detail).toBe('No promotion has this code');
    // Redemptions belong to placed orders: stand one in from one of Ada's quotes.
    await t.exec(`
      INSERT INTO orders (id, tenant_id, number, user_id, merchant_id, branch_id, cart_id, quote_id, payment_method, currency,
        subtotal_kobo, delivery_fee_kobo, service_fee_kobo, small_order_fee_kobo, fee_vat_kobo, tip_kobo, item_discount_kobo,
        delivery_discount_kobo, merchant_funded_discount_kobo, total_kobo, address, prep_time_min, route_distance_m, route_duration_s)
      SELECT '${u(900)}', tenant_id, 1, user_id, '${FOOD}', branch_id, cart_id, id, 'cod', 'NGN',
        total_kobo, 0, 0, 0, 0, 0, 0, 0, 0, total_kobo, '{}', 0, 0, 0
      FROM price_quotes WHERE user_id = '${ADA}' ORDER BY created_at LIMIT 1;
      INSERT INTO promo_redemptions (tenant_id, promotion_id, user_id, order_id, amount_kobo)
      SELECT '${A}', id, '${ADA}', '${u(900)}', 10000 FROM promotions WHERE code IN ('ONCE', 'BUDGET');`);
    expect((await reason('ONCE')).detail).toBe('You have already used this code the maximum number of times');
    expect((await reason('BUDGET')).detail).toBe('This promotion has run out');
  });

  it('per-customer limits are per customer', async () => {
    const bolaCart = (await as('bola', http().post('/v1/carts')).send({ branchId: BR }).expect(200)).body.id;
    await as('bola', http().post(`/v1/carts/${bolaCart}/promo`)).send({ code: 'ONCE' }).expect(200);
  });

  it('switching a code off makes existing carts quote without it', async () => {
    await as('ada', http().post(`/v1/carts/${cart}/promo`)).send({ code: 'WELCOME10' }).expect(200);
    const list = (await as('mkt', http().get('/v1/admin/promotions')).expect(200)).body.data as Array<{ id: string; code: string; spent: { amount: number } }>;
    expect(list.find((p) => p.code === 'ONCE')!.spent.amount).toBe(10000);
    const id = list.find((p) => p.code === 'WELCOME10')!.id;
    await as('mkt', http().patch(`/v1/admin/promotions/${id}`)).send({ active: false }).expect(200);
    const q = await as('ada', http().post(`/v1/carts/${cart}/quote`)).send({ addressId: HOME }).expect(201);
    expect(q.body.promotion).toMatchObject({ code: 'WELCOME10', applied: false, rejection: 'inactive' });
    const removed = await as('ada', http().delete(`/v1/carts/${cart}/promo`)).expect(200);
    expect(removed.body.promotion).toBeNull();
    const audit = await t.query<{ action: string }>(`SELECT action FROM audit_logs WHERE entity_type = 'promotion' AND action = 'promotion.updated'`);
    expect(audit.rows).toHaveLength(1);
  });

  it('guessing codes is rate limited', async () => {
    const carol = (await as('carol', http().post('/v1/carts')).send({ branchId: BR }).expect(200)).body.id;
    for (let i = 0; i < 10; i++) await as('carol', http().post(`/v1/carts/${carol}/promo`)).send({ code: `GUESS${i}` }).expect(422);
    const r = await as('carol', http().post(`/v1/carts/${carol}/promo`)).send({ code: 'GUESS10' }).expect(429);
    expect(r.body.code).toBe('RATE_LIMITED');
  });
});

describe('closing a cart', () => {
  it('an abandoned cart cannot change or be quoted; opening the branch again starts a new cart', async () => {
    await as('ada', http().delete(`/v1/carts/${cart}`)).expect(204);
    expect((await as('ada', http().post(`/v1/carts/${cart}/items`)).send(jollof())).body.code).toBe('CART_NOT_ACTIVE');
    expect((await as('ada', http().post(`/v1/carts/${cart}/quote`)).send({ addressId: HOME }).expect(409)).body.code).toBe('CART_NOT_ACTIVE');
    const next = await as('ada', http().post('/v1/carts')).send({ branchId: BR }).expect(200);
    expect(next.body.id).not.toBe(cart);
    expect((await as('ada', http().get(`/v1/carts/${cart}`)).expect(200)).body.status).toBe('abandoned');
  });
});
