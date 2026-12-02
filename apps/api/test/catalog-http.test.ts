/**
 * Geo, merchants and catalogue end to end: HTTP → guards → services → SQL/PostGIS → RLS.
 * PGlite + PostGIS by default; set TEST_DATABASE_URL to run on a real server.
 *
 * Map used throughout (Lagos, approximate):
 *   Lekki zone: a box around Lekki Phase 1. Branch "Admiralty" at its centre, 2 km radius.
 *   Customer NEAR: ~800 m from the branch. FAR: inside the zone, ~3 km away (beyond the radius).
 *   IKEJA: outside every zone.
 */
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
import { CapturingSms, testEnv } from './fakes';
import { testDatabase, type TestDatabase } from './pg-harness';

const A = '00000000-0000-4000-8000-00000000000a';
const B = '00000000-0000-4000-8000-00000000000b';
const ADMIN = '50000000-0000-4000-8000-000000000001';
const OPS = '50000000-0000-4000-8000-000000000002';
const ADA = '50000000-0000-4000-8000-000000000003';
const BOLA = '50000000-0000-4000-8000-000000000004';
const ADMIN_B = '50000000-0000-4000-8000-000000000005';

const NEAR = { lat: 6.4400, lng: 3.4750 };
const FAR = { lat: 6.4520, lng: 3.4520 };
const IKEJA = { lat: 6.6018, lng: 3.3515 };
const BRANCH_PIN = { lat: 6.4445, lng: 3.4700 };
const LEKKI = {
  type: 'Polygon',
  coordinates: [[[3.440, 6.425], [3.500, 6.425], [3.500, 6.460], [3.440, 6.460], [3.440, 6.425]]],
} as const;

// Monday 2026-12-07 12:00 in Lagos (UTC+1).
const clock: Clock & { set(iso: string): void } = (() => {
  let at = new Date('2026-12-07T11:00:00Z');
  return { now: () => at, set: (iso: string) => { at = new Date(iso); } };
})();

let t: TestDatabase;
let app: INestApplication;
const tokens: Record<string, string> = {};
const http = () => request(app.getHttpServer());

function as(who: keyof typeof tokens | null, r: request.Test, tenant = 'demo-lagos') {
  r.set('X-Tenant', tenant);
  if (who) r.set('Authorization', `Bearer ${tokens[who]}`);
  return r;
}

async function mint(name: string, userId: string, tenantId: string, roles: string[], merchantIds: string[] = []) {
  tokens[name] = (await app.get(TokenService).issueAccess({
    userId, tenantId, sessionId: `s-${name}`, roles, permissions: permissionsForRoles(roles), merchantIds,
  })).token;
}

let cityId: string;
let zoneId: string;
let merchantId: string;
let branchId: string;

beforeAll(async () => {
  t = await testDatabase();
  await t.exec(`
    INSERT INTO tenants (id, slug, name, status) VALUES ('${A}', 'demo-lagos', 'Demo Lagos', 'active'), ('${B}', 'other-co', 'Other Co', 'active');
    INSERT INTO users (id, tenant_id, email, phone_e164) VALUES
      ('${ADMIN}', '${A}', 'admin@a.test', NULL), ('${OPS}', '${A}', 'ops@a.test', NULL),
      ('${ADA}', '${A}', NULL, '+2348030000001'), ('${BOLA}', '${A}', NULL, '+2348030000002'),
      ('${ADMIN_B}', '${B}', 'admin@b.test', NULL);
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
  }, { logger: false });
  await app.init();
  await mint('admin', ADMIN, A, ['tenant_super_admin']);
  await mint('ops', OPS, A, ['ops_agent']);
  await mint('ada', ADA, A, ['customer']);
  await mint('bola', BOLA, A, ['customer']);
  await mint('adminB', ADMIN_B, B, ['tenant_super_admin']);
}, 120_000);

afterAll(async () => {
  await app?.close();
  await t?.close();
});

describe('cities and delivery zones (admin)', () => {
  it('creates a city and a zone; the zone comes back as a MultiPolygon with its area', async () => {
    const city = await as('admin', http().post('/v1/admin/cities')).send({ name: 'Lagos', center: { lat: 6.5244, lng: 3.3792 } }).expect(201);
    expect(city.body).toMatchObject({ name: 'Lagos', countryCode: 'NG', timezone: 'Africa/Lagos', active: true });
    expect(city.body.center.lat).toBeCloseTo(6.5244, 6);
    cityId = city.body.id;

    const zone = await as('admin', http().post('/v1/admin/zones')).send({ cityId, name: 'Lekki Phase 1', area: LEKKI }).expect(201);
    expect(zone.body.area.type).toBe('MultiPolygon');
    expect(zone.body.areaKm2).toBeGreaterThan(20);
    expect(zone.body.areaKm2).toBeLessThan(30);
    zoneId = zone.body.id;
  });

  it('refuses self-intersecting shapes, open rings and duplicate names', async () => {
    const bowtie = { type: 'Polygon', coordinates: [[[3.40, 6.40], [3.41, 6.41], [3.41, 6.40], [3.40, 6.41], [3.40, 6.40]]] };
    const bad = await as('admin', http().post('/v1/admin/zones')).send({ cityId, name: 'Bowtie', area: bowtie }).expect(422);
    expect(bad.body.code).toBe('ZONE_AREA_INVALID');
    const open = { type: 'Polygon', coordinates: [[[3.40, 6.40], [3.41, 6.41], [3.41, 6.40], [3.40, 6.41]]] };
    expect((await as('admin', http().post('/v1/admin/zones')).send({ cityId, name: 'Open', area: open }).expect(400)).body.code).toBe('VALIDATION_FAILED');
    const dup = await as('admin', http().post('/v1/admin/zones')).send({ cityId, name: 'Lekki Phase 1', area: LEKKI }).expect(409);
    expect(dup.body.code).toBe('NAME_TAKEN');
  });

  it('is configuration: ops agents and customers cannot draw zones', async () => {
    await as('ops', http().post('/v1/admin/zones')).send({ cityId, name: 'X', area: LEKKI }).expect(403);
    await as('ada', http().get('/v1/admin/zones')).expect(403);
    await as(null, http().get('/v1/admin/zones')).expect(401);
  });

  it('records zone changes in the audit log', async () => {
    const r = await t.query<{ action: string }>(`SELECT action FROM audit_logs WHERE tenant_id = $1 AND entity_type IN ('city', 'delivery_zone') ORDER BY id`, [A]);
    expect(r.rows.map((x) => x.action)).toEqual(['city.created', 'zone.created']);
  });
});

describe('serviceability', () => {
  it('answers with the zone covering the point, and no for points outside', async () => {
    const yes = await as(null, http().get('/v1/geo/serviceability').query(NEAR)).expect(200);
    expect(yes.body).toEqual({ serviceable: true, zone: { id: zoneId, name: 'Lekki Phase 1' }, city: { id: cityId, name: 'Lagos' } });
    const no = await as(null, http().get('/v1/geo/serviceability').query(IKEJA)).expect(200);
    expect(no.body).toEqual({ serviceable: false, zone: null, city: null });
  });

  it('lists the areas we deliver to, with a point inside each that is itself serviceable, per tenant', async () => {
    const r = await as(null, http().get('/v1/geo/areas')).expect(200);
    expect(r.body.data).toEqual([{ id: zoneId, name: 'Lekki Phase 1', city: { id: cityId, name: 'Lagos' }, center: { lat: expect.any(Number), lng: expect.any(Number) } }]);
    const inside = await as(null, http().get('/v1/geo/serviceability').query(r.body.data[0].center)).expect(200);
    expect(inside.body.zone.id).toBe(zoneId);
    expect((await as(null, http().get('/v1/geo/areas'), 'other-co').expect(200)).body.data).toEqual([]);
  });

  it('a switched-off zone stops serving', async () => {
    await as('admin', http().patch(`/v1/admin/zones/${zoneId}`)).send({ active: false }).expect(200);
    expect((await as(null, http().get('/v1/geo/areas'))).body.data).toEqual([]);
    expect((await as(null, http().get('/v1/geo/serviceability').query(NEAR))).body.serviceable).toBe(false);
    await as('admin', http().patch(`/v1/admin/zones/${zoneId}`)).send({ active: true }).expect(200);
  });

  it('zones are per tenant: the same point is not served by another tenant', async () => {
    expect((await as(null, http().get('/v1/geo/serviceability').query(NEAR), 'other-co')).body.serviceable).toBe(false);
    await as('adminB', http().patch(`/v1/admin/zones/${zoneId}`), 'other-co').send({ active: false }).expect(404);
  });

  it('validates coordinates', async () => {
    await as(null, http().get('/v1/geo/serviceability').query({ lat: 91, lng: 3 })).expect(400);
    await as(null, http().get('/v1/geo/serviceability').query({ lat: 'x', lng: 3 })).expect(400);
  });
});

describe('merchant onboarding and approval', () => {
  it('admin onboards a draft merchant with an owner who signs in by phone', async () => {
    const r = await as('admin', http().post('/v1/admin/merchants')).send({
      brandName: 'Mama Put Lekki', category: 'food', owner: { phone: '0803 000 0009', displayName: 'Chioma' },
    }).expect(201);
    expect(r.body).toMatchObject({ brandName: 'Mama Put Lekki', status: 'draft', branchCount: 0, cacNumber: null });
    merchantId = r.body.id;
    const grant = await t.query<{ key: string; scope_id: string; phone_e164: string }>(`
      SELECT r.key, ra.scope_id, u.phone_e164 FROM role_assignments ra JOIN roles r ON r.id = ra.role_id JOIN users u ON u.id = ra.user_id
      WHERE ra.tenant_id = $1 AND ra.scope_id = $2`, [A, merchantId]);
    expect(grant.rows).toEqual([{ key: 'merchant_owner', scope_id: merchantId, phone_e164: '+2348030000009' }]);
    const owner = await t.query<{ id: string }>(`SELECT id FROM users WHERE phone_e164 = '+2348030000009'`);
    await mint('owner', owner.rows[0]!.id, A, ['merchant_owner'], [merchantId]);
  });

  it('approval lists what is missing', async () => {
    const r = await as('admin', http().post(`/v1/admin/merchants/${merchantId}/status`)).send({ status: 'approved', reason: 'checked' }).expect(422);
    expect(r.body.code).toBe('MERCHANT_NOT_READY');
    expect(r.body.detail).toContain('CAC registration number is missing');
    expect(r.body.detail).toContain('No active branch');
    expect(r.body.detail).toContain('No active product with a price');
  });

  it('a branch pin must be inside one of the city zones', async () => {
    const r = await as('admin', http().post(`/v1/admin/merchants/${merchantId}/branches`)).send({
      cityId, name: 'Ikeja', location: IKEJA, address: 'Allen Avenue',
    }).expect(422);
    expect(r.body.code).toBe('BRANCH_OUTSIDE_CITY');
  });

  it('adds a branch with hours; overlapping hours are refused', async () => {
    const overlap = await as('admin', http().post(`/v1/admin/merchants/${merchantId}/branches`)).send({
      cityId, name: 'Admiralty', location: BRANCH_PIN, address: '1 Admiralty Way',
      hours: [{ weekday: 1, opens: '09:00', closes: '15:00' }, { weekday: 1, opens: '14:00', closes: '21:00' }],
    }).expect(400);
    expect(overlap.body.errors[0].message).toContain('overlap');

    const weekdays = [1, 2, 3, 4, 5].map((weekday) => ({ weekday, opens: '09:00', closes: '21:00' }));
    const r = await as('admin', http().post(`/v1/admin/merchants/${merchantId}/branches`)).send({
      cityId, name: 'Admiralty', location: BRANCH_PIN, address: '1 Admiralty Way', phone: '0803 000 0010',
      deliveryRadiusM: 2000, minOrder: 200000, prepTimeMin: 20, hours: weekdays,
    }).expect(201);
    expect(r.body).toMatchObject({
      name: 'Admiralty', phone: '+2348030000010', deliveryRadiusM: 2000, prepTimeMin: 20, minOrder: { amount: 200000, currency: 'NGN' },
      status: { orderable: true, closesAt: '21:00', opensAt: null, pausedUntil: null },
    });
    branchId = r.body.id;
  });
});

let jollofId: string;
let proteinGroupId: string;
let chickenOptionId: string;

describe('catalogue (merchant portal)', () => {
  it('the owner sees their store', async () => {
    const r = await as('owner', http().get('/v1/merchant/merchants')).expect(200);
    expect(r.body.data).toHaveLength(1);
    expect(r.body.data[0]).toMatchObject({ id: merchantId, status: 'draft' });
    expect(r.body.data[0].branches[0].hours).toHaveLength(5);
  });

  it('builds a menu: section, choice with options, product with variants', async () => {
    const rice = await as('owner', http().post(`/v1/merchant/merchants/${merchantId}/categories`)).send({ name: 'Rice dishes', sort: 1 }).expect(201);
    await as('owner', http().post(`/v1/merchant/merchants/${merchantId}/categories`)).send({ name: 'Rice dishes' }).expect(409);

    const protein = await as('owner', http().post(`/v1/merchant/merchants/${merchantId}/option-groups`)).send({
      name: 'Choose your protein', minSelect: 1, maxSelect: 1,
      options: [{ name: 'Chicken', priceDelta: 50000 }, { name: 'Beef', priceDelta: 30000 }, { name: 'Turkey', priceDelta: 80000 }],
    }).expect(201);
    proteinGroupId = protein.body.id;
    chickenOptionId = protein.body.options[0].id;

    const jollof = await as('owner', http().post(`/v1/merchant/merchants/${merchantId}/products`)).send({
      categoryId: rice.body.id, name: 'Party Jollof', dietaryTags: ['Spicy'], optionGroupIds: [proteinGroupId],
      variants: [{ name: 'Regular', price: 250000 }, { name: 'Large', price: 350000 }],
    }).expect(201);
    expect(jollof.body).toMatchObject({ name: 'Party Jollof', dietaryTags: ['spicy'], optionGroupIds: [proteinGroupId], soldBy: 'unit' });
    expect(jollof.body.variants.map((v: { price: { amount: number } }) => v.price.amount)).toEqual([250000, 350000]);
    jollofId = jollof.body.id;

    await as('owner', http().post(`/v1/merchant/merchants/${merchantId}/products`)).send({
      name: 'Zobo (50cl)', variants: [{ name: 'Bottle', price: 80000 }],
    }).expect(201);
  });

  it('enforces category features and references', async () => {
    const weight = await as('owner', http().post(`/v1/merchant/merchants/${merchantId}/products`)).send({
      name: 'Rice by the kg', soldBy: 'weight', variants: [{ name: 'kg', price: 150000 }],
    }).expect(422);
    expect(weight.body.code).toBe('SOLD_BY_WEIGHT_NOT_ALLOWED');
    const noPrice = await as('owner', http().post(`/v1/merchant/merchants/${merchantId}/products`)).send({ name: 'Nothing', variants: [] }).expect(400);
    expect(noPrice.body.code).toBe('VALIDATION_FAILED');
    const minTooHigh = await as('owner', http().post(`/v1/merchant/merchants/${merchantId}/option-groups`)).send({
      name: 'Sides', minSelect: 3, maxSelect: 3, options: [{ name: 'Plantain' }, { name: 'Coleslaw' }],
    }).expect(400);
    expect(minTooHigh.body.errors[0].path).toBe('options');
  });

  it('approval succeeds once the checklist is met, with a reason in the audit log', async () => {
    await as('admin', http().post(`/v1/admin/merchants/${merchantId}/status`)).send({ status: 'approved', reason: 'x' }).expect(400); // reason too short
    const missingCac = await as('admin', http().post(`/v1/admin/merchants/${merchantId}/status`)).send({ status: 'approved', reason: 'documents checked' }).expect(422);
    expect(missingCac.body.detail).toBe('CAC registration number is missing');
    await t.query(`UPDATE merchants SET cac_number = 'RC 1234567' WHERE id = $1`, [merchantId]);
    const ok = await as('admin', http().post(`/v1/admin/merchants/${merchantId}/status`)).send({ status: 'approved', reason: 'documents checked' }).expect(200);
    expect(ok.body.status).toBe('approved');
    await as('admin', http().post(`/v1/admin/merchants/${merchantId}/status`)).send({ status: 'pending', reason: 'go back' }).expect(409);
    const audit = await t.query<{ action: string; reason: string }>(`SELECT action, reason FROM audit_logs WHERE entity_id = $1 AND action LIKE 'merchant.%' ORDER BY id`, [merchantId]);
    expect(audit.rows).toEqual([
      { action: 'merchant.created', reason: null },
      { action: 'merchant.approved', reason: 'documents checked' },
    ]);
  });
});

describe('discovery (customers)', () => {
  it('lists stores whose branch reaches the point, nearest branch, open now', async () => {
    const r = await as(null, http().get('/v1/merchants').query(NEAR)).expect(200);
    expect(r.body.serviceable).toBe(true);
    expect(r.body.data).toHaveLength(1);
    const card = r.body.data[0];
    expect(card).toMatchObject({ id: merchantId, brandName: 'Mama Put Lekki', category: 'food' });
    expect(card.branch).toMatchObject({ id: branchId, status: { orderable: true, closesAt: '21:00' } });
    expect(card.branch.distanceM).toBeGreaterThan(600);
    expect(card.branch.distanceM).toBeLessThan(1000);
  });

  it('inside the zone but beyond the branch radius: served area, no stores', async () => {
    const r = await as(null, http().get('/v1/merchants').query(FAR)).expect(200);
    expect(r.body).toEqual({ serviceable: true, data: [] });
  });

  it('outside every zone: not serviceable', async () => {
    expect((await as(null, http().get('/v1/merchants').query(IKEJA)).expect(200)).body).toEqual({ serviceable: false, data: [] });
  });

  it('filters by category and searches store and product names (wildcards are literal)', async () => {
    expect((await as(null, http().get('/v1/merchants').query({ ...NEAR, category: 'pharmacy' }))).body.data).toHaveLength(0);
    expect((await as(null, http().get('/v1/merchants').query({ ...NEAR, q: 'jollof' }))).body.data).toHaveLength(1);
    expect((await as(null, http().get('/v1/merchants').query({ ...NEAR, q: 'mama put' }))).body.data).toHaveLength(1);
    expect((await as(null, http().get('/v1/merchants').query({ ...NEAR, q: 'pizza' }))).body.data).toHaveLength(0);
    expect((await as(null, http().get('/v1/merchants').query({ ...NEAR, q: '%%' }))).body.data).toHaveLength(0);
  });

  it('outside opening hours a store is listed but not orderable, with the next opening', async () => {
    clock.set('2026-12-12T11:00:00Z'); // Saturday noon: closed on weekends
    try {
      const card = (await as(null, http().get('/v1/merchants').query(NEAR))).body.data[0];
      expect(card.branch.status).toEqual({ orderable: false, closesAt: null, opensAt: { weekday: 1, time: '09:00' }, pausedUntil: null });
    } finally {
      clock.set('2026-12-07T11:00:00Z');
    }
  });

  it('the merchant can pause and switch off the store', async () => {
    const paused = await as('owner', http().patch(`/v1/merchant/branches/${branchId}`)).send({ pausedUntil: '2026-12-07T11:30:00Z' }).expect(200);
    expect(paused.body.status).toMatchObject({ orderable: false, pausedUntil: '2026-12-07T11:30:00.000Z' });
    await as('owner', http().patch(`/v1/merchant/branches/${branchId}`)).send({ pausedUntil: null }).expect(200);
    expect((await as(null, http().get('/v1/merchants').query(NEAR))).body.data[0].branch.status.orderable).toBe(true);
  });

  it('store details say which branches deliver to the point', async () => {
    const r = await as(null, http().get(`/v1/merchants/${merchantId}`).query(FAR)).expect(200);
    expect(r.body.branches).toHaveLength(1);
    expect(r.body.branches[0]).toMatchObject({ id: branchId, deliversToPoint: false });
    expect((await as(null, http().get(`/v1/merchants/${merchantId}`))).body.branches[0].deliversToPoint).toBeNull();
  });

  it('the menu groups products by section with prices, options and availability', async () => {
    const r = await as(null, http().get(`/v1/branches/${branchId}/catalog`)).expect(200);
    expect(r.body.merchant).toMatchObject({ id: merchantId, brandName: 'Mama Put Lekki' });
    expect(r.body.categories.map((c: { name: string }) => c.name)).toEqual(['Rice dishes', 'More']);
    const jollof = r.body.categories[0].products[0];
    expect(jollof).toMatchObject({ id: jollofId, available: true, ageRestricted: false });
    expect(jollof.variants[0]).toEqual({ id: expect.any(String), name: 'Regular', price: { amount: 250000, currency: 'NGN' }, available: true });
    expect(jollof.optionGroups[0]).toMatchObject({ name: 'Choose your protein', minSelect: 1, maxSelect: 1 });
    expect(jollof.optionGroups[0].options[0]).toEqual({ id: chickenOptionId, name: 'Chicken', priceDelta: { amount: 50000, currency: 'NGN' } });
  });

  it('out-of-stock variants show as unavailable; a product with none left is unavailable', async () => {
    const menu = (await as(null, http().get(`/v1/branches/${branchId}/catalog`))).body;
    const [regular, large] = menu.categories[0].products[0].variants;
    await as('owner', http().put(`/v1/merchant/branches/${branchId}/inventory/${regular.id}`)).send({ available: false }).expect(200);
    await as('owner', http().put(`/v1/merchant/branches/${branchId}/inventory/${large.id}`)).send({ available: true, qty: 0 }).expect(200);
    const after = (await as(null, http().get(`/v1/branches/${branchId}/catalog`))).body.categories[0].products[0];
    expect(after.variants.map((v: { available: boolean }) => v.available)).toEqual([false, false]);
    expect(after.available).toBe(false);
    await as('owner', http().put(`/v1/merchant/branches/${branchId}/inventory/${regular.id}`)).send({ available: true }).expect(200);
  });

  it('variants left out of an edit are switched off, not deleted; deleted products disappear', async () => {
    const managed = (await as('owner', http().get(`/v1/merchant/merchants/${merchantId}/catalog`)).expect(200)).body;
    const jollof = managed.products.find((p: { id: string }) => p.id === jollofId);
    const [regular] = jollof.variants;
    const upd = await as('owner', http().patch(`/v1/merchant/products/${jollofId}`)).send({
      variants: [{ id: regular.id, name: 'Regular', price: 270000 }],
    }).expect(200);
    expect(upd.body.variants.map((v: { name: string; active: boolean; price: { amount: number } }) => [v.name, v.active, v.price.amount]))
      .toEqual([['Regular', true, 270000], ['Large', false, 350000]]);
    const menu = (await as(null, http().get(`/v1/branches/${branchId}/catalog`))).body;
    expect(menu.categories[0].products[0].variants.map((v: { name: string }) => v.name)).toEqual(['Regular']);

    const zobo = managed.products.find((p: { name: string }) => p.name.startsWith('Zobo'));
    await as('owner', http().delete(`/v1/merchant/products/${zobo.id}`)).expect(204);
    const again = (await as(null, http().get(`/v1/branches/${branchId}/catalog`))).body;
    expect(again.categories.map((c: { name: string }) => c.name)).toEqual(['Rice dishes']);
    await as('owner', http().delete(`/v1/merchant/products/${zobo.id}`)).expect(404);

    const audit = await t.query<{ before: { prices: unknown[] }; after: { prices: unknown[] } }>(
      `SELECT before, after FROM audit_logs WHERE action = 'catalog.product.updated' AND entity_id = $1`, [jollofId]);
    expect(audit.rows[0]!.after.prices).toContainEqual([regular.id, 270000, true]);
  });

  it('draft and suspended stores are hidden from customers', async () => {
    await as('admin', http().post(`/v1/admin/merchants/${merchantId}/status`)).send({ status: 'suspended', reason: 'hygiene complaint' }).expect(200);
    expect((await as(null, http().get('/v1/merchants').query(NEAR))).body.data).toHaveLength(0);
    await as(null, http().get(`/v1/merchants/${merchantId}`)).expect(404);
    await as(null, http().get(`/v1/branches/${branchId}/catalog`)).expect(404);
    await as('admin', http().post(`/v1/admin/merchants/${merchantId}/status`)).send({ status: 'approved', reason: 'inspection passed' }).expect(200);
  });
});

describe('merchant isolation', () => {
  let otherId: string;
  let otherGroupId: string;

  beforeAll(async () => {
    const other = await as('admin', http().post('/v1/admin/merchants')).send({ brandName: 'Other Kitchen', category: 'food', owner: { phone: '08030000020' } }).expect(201);
    otherId = other.body.id;
    const owner = await t.query<{ id: string }>(`SELECT id FROM users WHERE phone_e164 = '+2348030000020'`);
    await mint('otherOwner', owner.rows[0]!.id, A, ['merchant_owner'], [otherId]);
    otherGroupId = (await as('otherOwner', http().post(`/v1/merchant/merchants/${otherId}/option-groups`)).send({ name: 'Drinks', options: [{ name: 'Coke' }] }).expect(201)).body.id;
  });

  it("an owner cannot see or edit another merchant's catalogue, branches or stock (404)", async () => {
    await as('otherOwner', http().get(`/v1/merchant/merchants/${merchantId}/catalog`)).expect(404);
    await as('otherOwner', http().patch(`/v1/merchant/products/${jollofId}`)).send({ name: 'Hijacked' }).expect(404);
    await as('otherOwner', http().patch(`/v1/merchant/branches/${branchId}`)).send({ isOpen: false }).expect(404);
    await as('otherOwner', http().put(`/v1/merchant/option-groups/${proteinGroupId}`)).send({ name: 'x', options: [{ name: 'y' }] }).expect(404);
    await as('otherOwner', http().post(`/v1/merchant/merchants/${merchantId}/products`)).send({ name: 'x', variants: [{ name: 'x', price: 1 }] }).expect(404);
  });

  it("cannot attach another merchant's option group, even by id", async () => {
    const r = await as('owner', http().patch(`/v1/merchant/products/${jollofId}`)).send({ optionGroupIds: [otherGroupId] }).expect(422);
    expect(r.body.code).toBe('CATALOG_REFERENCE_INVALID');
  });

  it('the database refuses cross-merchant links even if the application forgot to check', async () => {
    const cat = await t.query<{ id: string }>(`SELECT id FROM product_categories WHERE merchant_id = $1 LIMIT 1`, [merchantId]);
    await expect(t.query(`INSERT INTO products (tenant_id, merchant_id, category_id, name) VALUES ($1, $2, $3, 'x')`, [A, otherId, cat.rows[0]!.id]))
      .rejects.toThrow(/two different merchants/);
    await expect(t.query(`INSERT INTO product_option_groups (tenant_id, product_id, group_id) VALUES ($1, $2, $3)`, [A, jollofId, otherGroupId]))
      .rejects.toThrow(/two different merchants/);
  });

  it('prescription-only medicine cannot be listed (OTC pharmacy only)', async () => {
    await expect(t.query(`INSERT INTO products (tenant_id, merchant_id, name, rx_required) VALUES ($1, $2, 'Amoxicillin', true)`, [A, otherId]))
      .rejects.toThrow(/products_otc_only/);
  });

  it("another tenant cannot see this tenant's stores", async () => {
    await as(null, http().get(`/v1/merchants/${merchantId}`), 'other-co').expect(404);
    await as(null, http().get(`/v1/branches/${branchId}/catalog`), 'other-co').expect(404);
    expect((await as('adminB', http().get('/v1/admin/merchants'), 'other-co')).body.data).toEqual([]);
  });
});

describe('customer addresses', () => {
  it('the first address becomes the default; a new default replaces the old one', async () => {
    const home = await as('ada', http().post('/v1/me/addresses')).send({ label: 'Home', formatted: '12 Admiralty Way, Lekki', location: NEAR, landmark: 'Opposite the filling station' }).expect(201);
    expect(home.body).toMatchObject({ label: 'Home', isDefault: true, serviceable: true, zone: { id: zoneId, name: 'Lekki Phase 1' } });
    expect(home.body.location).toEqual(NEAR);
    const office = await as('ada', http().post('/v1/me/addresses')).send({ label: 'Office', formatted: 'Allen Avenue, Ikeja', location: IKEJA, isDefault: true }).expect(201);
    expect(office.body).toMatchObject({ isDefault: true, serviceable: false, zone: null });
    const list = (await as('ada', http().get('/v1/me/addresses')).expect(200)).body.data;
    expect(list.map((a: { label: string; isDefault: boolean }) => [a.label, a.isDefault])).toEqual([['Office', true], ['Home', false]]);
  });

  it('edits keep untouched fields and can clear optional ones', async () => {
    const [, home] = (await as('ada', http().get('/v1/me/addresses'))).body.data;
    const r = await as('ada', http().patch(`/v1/me/addresses/${home.id}`)).send({ landmark: null, instructions: 'Gate 2', isDefault: true }).expect(200);
    expect(r.body).toMatchObject({ label: 'Home', formatted: '12 Admiralty Way, Lekki', landmark: null, instructions: 'Gate 2', isDefault: true });
    const list = (await as('ada', http().get('/v1/me/addresses'))).body.data;
    expect(list.filter((a: { isDefault: boolean }) => a.isDefault)).toHaveLength(1);
  });

  it("another customer's address is not found", async () => {
    const [mine] = (await as('ada', http().get('/v1/me/addresses'))).body.data;
    await as('bola', http().patch(`/v1/me/addresses/${mine.id}`)).send({ label: 'Mine now' }).expect(404);
    await as('bola', http().delete(`/v1/me/addresses/${mine.id}`)).expect(404);
    expect((await as('bola', http().get('/v1/me/addresses'))).body.data).toEqual([]);
  });

  it('deleting the default promotes another address', async () => {
    const list = (await as('ada', http().get('/v1/me/addresses'))).body.data;
    const def = list.find((a: { isDefault: boolean }) => a.isDefault);
    await as('ada', http().delete(`/v1/me/addresses/${def.id}`)).expect(204);
    const after = (await as('ada', http().get('/v1/me/addresses'))).body.data;
    expect(after).toHaveLength(1);
    expect(after[0].isDefault).toBe(true);
  });

  it('a pin is required and capped at 20 addresses', async () => {
    await as('bola', http().post('/v1/me/addresses')).send({ label: 'Home', formatted: 'Somewhere' }).expect(400);
    for (let i = 0; i < 20; i++) {
      await as('bola', http().post('/v1/me/addresses')).send({ label: `A${i}`, formatted: `Street ${i}`, location: NEAR }).expect(201);
    }
    const r = await as('bola', http().post('/v1/me/addresses')).send({ label: 'One more', formatted: 'Street 21', location: NEAR }).expect(422);
    expect(r.body.code).toBe('ADDRESS_LIMIT');
  });
});
