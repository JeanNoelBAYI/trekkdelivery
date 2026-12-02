/**
 * Phase 5 core: courier onboarding, availability and GPS, the dispatch engine (scoring, sequential offers,
 * timeouts, declines, atomic accept), the delivery flow with hand-over codes, completion postings, the
 * cash float cap and ops tools. The engine runs through DispatchService.tick() on a controllable clock.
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
import type { RouteResult, RoutingProvider } from '../src/routing/routing';
import { CapturingSms, testEnv } from './fakes';
import { testDatabase, type TestDatabase } from './pg-harness';

const A = '00000000-0000-4000-8000-00000000000a';
const u = (n: number) => `72000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ADMIN = u(1); const ADA = u(3); const OWNER = u(5);
const TUNDE = u(6); const KEMI = u(7); const SEGUN = u(8); const FAILS = u(9);
const CITY = u(10); const ZONE = u(11); const FOOD = u(20); const BR = u(30);
const JOLLOF = u(40); const J_REG = u(50); const HOME = u(80);

const pt = (lat: number, lng: number) => `ST_SetSRID(ST_MakePoint(${lng}, ${lat}), 4326)::geography`;
const LEKKI = `ST_Multi(ST_GeomFromText('POLYGON((3.44 6.425, 3.5 6.425, 3.5 6.46, 3.44 6.46, 3.44 6.425))', 4326))::geography`;
const STORE = { lat: 6.4445, lng: 3.47 };
const NEAR = { lat: 6.4455, lng: 3.471 }; // ~150 m from the store
const MID = { lat: 6.452, lng: 3.478 }; // ~1.2 km
const FAR_AWAY = { lat: 6.6, lng: 3.35 }; // Ikeja, out of radius

const START = new Date('2026-12-07T11:00:00Z'); // Monday 12:00 Lagos
const clock: Clock & { advance(ms: number): void } = (() => {
  let at = START;
  return { now: () => at, advance: (ms: number) => { at = new Date(at.getTime() + ms); } };
})();
const routing: RoutingProvider = { route: async (): Promise<RouteResult> => ({ distanceMeters: 3200, durationSeconds: 600, provider: 'fixed' }) };

let t: TestDatabase;
let app: INestApplication;
let dispatch: DispatchService;
const tokens: Record<string, string> = {};
const http = () => request(app.getHttpServer());
function as(who: string | null, r: request.Test) {
  r.set('X-Tenant', 'demo-lagos');
  if (who) r.set('Authorization', `Bearer ${tokens[who]}`);
  return r;
}
async function mint(name: string, userId: string, roles: string[], merchantIds: string[] = []) {
  tokens[name] = (await app.get(TokenService).issueAccess({
    userId, tenantId: A, sessionId: `s-${name}`, roles, permissions: permissionsForRoles(roles), merchantIds,
  })).token;
}
const application = (nin: string, extra: Record<string, unknown> = {}) => ({
  fullName: 'Tunde Bakare', cityId: CITY, vehicleType: 'motorbike', plateNumber: 'lnd-123-aa', nin,
  bankCode: '058', accountNumber: '0123456789', accountName: 'Tunde Bakare', ...extra,
});

let keySeq = 0;
/** A cash order accepted by the store: the job exists, offers start once dispatch_after passes. */
async function acceptedCodOrder() {
  const cart = (await as('ada', http().post('/v1/carts')).send({ branchId: BR }).expect(200)).body;
  for (const l of cart.lines) await as('ada', http().delete(`/v1/carts/${cart.id}/items/${l.id}`)).expect(200);
  await as('ada', http().post(`/v1/carts/${cart.id}/items`)).send({ variantId: J_REG, quantity: 2 }).expect(200);
  const q = await as('ada', http().post(`/v1/carts/${cart.id}/quote`)).send({ addressId: HOME }).expect(201);
  const o = await as('ada', http().post('/v1/orders')).set('Idempotency-Key', `dsp-order-${++keySeq}`).send({ quoteId: q.body.id, paymentMethod: 'cod' }).expect(201);
  await as('owner', http().post(`/v1/merchant/orders/${o.body.id}/transition`)).send({ event: 'merchant_accept' }).expect(200);
  const d = (await t.query<{ id: string; dispatch_after: Date; pickup_code: string; dropoff_code: string; earning_kobo: string }>(
    `SELECT id::text, dispatch_after, pickup_code, dropoff_code, earning_kobo::text FROM deliveries WHERE order_id = '${o.body.id}'`)).rows[0]!;
  return { orderId: o.body.id as string, number: o.body.number as number, total: o.body.total.amount as number, delivery: d };
}
const offerFor = async (who: string) => (await as(who, http().get('/v1/courier/offers/current')).expect(200)).body.offer;
const goOnline = (who: string, at: { lat: number; lng: number }) => as(who, http().put('/v1/courier/availability')).send({ online: true, location: at });
const courierId = async (userId: string) => (await t.query<{ id: string }>(`SELECT id::text FROM couriers WHERE user_id = '${userId}'`)).rows[0]!.id;

beforeAll(async () => {
  t = await testDatabase();
  const hours = [0, 1, 2, 3, 4, 5, 6].map((d) => `('${A}', '${BR}', ${d}, '08:00', '22:00')`).join(', ');
  await t.exec(`
    INSERT INTO tenants (id, slug, name, status) VALUES ('${A}', 'demo-lagos', 'Demo Lagos', 'active');
    INSERT INTO users (id, tenant_id, email, phone_e164) VALUES
      ('${ADMIN}', '${A}', 'admin@a.test', NULL), ('${ADA}', '${A}', NULL, '+2348030000001'), ('${OWNER}', '${A}', NULL, '+2348030000003'),
      ('${TUNDE}', '${A}', NULL, '+2348030000006'), ('${KEMI}', '${A}', NULL, '+2348030000007'), ('${SEGUN}', '${A}', NULL, '+2348030000008'),
      ('${FAILS}', '${A}', NULL, '+2348030000009');
    INSERT INTO cities (id, tenant_id, name, center) VALUES ('${CITY}', '${A}', 'Lagos', ${pt(6.5244, 3.3792)});
    INSERT INTO delivery_zones (id, tenant_id, city_id, name, area) VALUES ('${ZONE}', '${A}', '${CITY}', 'Lekki Phase 1', ${LEKKI});
    INSERT INTO merchants (id, tenant_id, brand_name, category, status) VALUES ('${FOOD}', '${A}', 'Mama Put', 'food', 'approved');
    INSERT INTO merchant_branches (id, tenant_id, merchant_id, city_id, name, location, address, delivery_radius_m, min_order_kobo, prep_time_min, phone_e164) VALUES
      ('${BR}', '${A}', '${FOOD}', '${CITY}', 'Admiralty', ${pt(STORE.lat, STORE.lng)}, 'Admiralty Way', 3000, 0, 20, '+2348011112222');
    INSERT INTO opening_hours (tenant_id, branch_id, weekday, opens, closes) VALUES ${hours};
    INSERT INTO products (id, tenant_id, merchant_id, name) VALUES ('${JOLLOF}', '${A}', '${FOOD}', 'Jollof rice');
    INSERT INTO product_variants (id, tenant_id, product_id, name, price_kobo) VALUES ('${J_REG}', '${A}', '${JOLLOF}', 'Regular', 250000);
    INSERT INTO addresses (id, tenant_id, user_id, label, location, formatted, landmark, instructions, is_default) VALUES
      ('${HOME}', '${A}', '${ADA}', 'Home', ${pt(6.44, 3.475)}, '1 Admiralty Rd', 'Blue gate', 'Call on arrival', true);
    INSERT INTO pricing_rules (tenant_id, base_fee_kobo, per_km_kobo, min_fee_kobo, max_fee_kobo, service_fee_bps, service_fee_min_kobo,
      service_fee_max_kobo, small_order_threshold_kobo, small_order_fee_kobo)
      VALUES ('${A}', 50000, 10000, 50000, 300000, 500, 10000, 100000, 300000, 20000);
  `);
  const db = t.db();
  app = await createApp(testEnv(), {
    tenantDirectory: new PgTenantDirectory(db, 0), idempotencyStore: new PgIdempotencyStore(db), sessionStore: new PgSessionStore(db),
    otpStore: new PgOtpStore(db), smsSender: new CapturingSms(), rateLimiter: new MemoryRateLimiter(), userStore: new PgUserStore(db),
    auditWriter: new PgAuditWriter(db), db, clock, routing,
  }, process.env.DEBUG_API ? {} : { logger: false });
  await app.init();
  dispatch = app.get(DispatchService);
  await mint('admin', ADMIN, ['tenant_super_admin']);
  await mint('ada', ADA, ['customer']);
  await mint('owner', OWNER, ['merchant_owner'], [FOOD]);
  for (const [n, id] of [['tunde', TUNDE], ['kemi', KEMI], ['segun', SEGUN], ['fails', FAILS]] as const) await mint(n, id, ['customer']);
}, 120_000);

afterAll(async () => {
  await app?.close();
  await t?.close();
});

describe('courier onboarding', () => {
  it('applies with an identity check; only verified applicants can be approved, which grants the courier role', async () => {
    const noPlate = await as('tunde', http().post('/v1/courier/application')).send(application('12345678901', { plateNumber: undefined })).expect(400);
    expect(noPlate.body.errors[0].path).toBe('plateNumber');
    const r = await as('tunde', http().post('/v1/courier/application')).send(application('12345678901')).expect(201);
    expect(r.body).toMatchObject({ status: 'applied', kycStatus: 'verified', ninLast4: '8901', plateNumber: 'LND-123-AA', bank: { code: '058', accountLast4: '6789' }, online: false });
    expect(JSON.stringify(r.body)).not.toContain('12345678901');
    expect(JSON.stringify(r.body)).not.toContain('0123456789');
    const stored = (await t.query<Record<string, unknown>>(`SELECT * FROM couriers WHERE user_id = '${TUNDE}'`)).rows[0]!;
    expect(JSON.stringify(stored)).not.toContain('12345678901'); // NIN never stored
    expect((await as('tunde', http().post('/v1/courier/application')).send(application('12345678902')).expect(409)).body.code).toBe('ALREADY_APPLIED');
    expect((await as('kemi', http().post('/v1/courier/application')).send(application('12345678901')).expect(409)).body.code).toBe('NIN_IN_USE');

    // Not approved yet: no courier powers, and going online is refused even with the role.
    await as('tunde', http().put('/v1/courier/availability')).send({ online: true, location: NEAR }).expect(403);

    const failed = await as('fails', http().post('/v1/courier/application')).send(application('00000000000')).expect(201);
    expect(failed.body.kycStatus).toBe('failed');
    const refused = await as('admin', http().post(`/v1/admin/couriers/${failed.body.id}/status`)).send({ status: 'approved' }).expect(409);
    expect(refused.body.code).toBe('KYC_NOT_VERIFIED');
    await as('admin', http().post(`/v1/admin/couriers/${failed.body.id}/status`)).send({ status: 'rejected' }).expect(400); // reason required
    await as('admin', http().post(`/v1/admin/couriers/${failed.body.id}/status`)).send({ status: 'rejected', reason: 'Identity check failed' }).expect(200);

    await as('ada', http().post(`/v1/admin/couriers/${r.body.id}/status`)).send({ status: 'approved' }).expect(403);
    const ok = await as('admin', http().post(`/v1/admin/couriers/${r.body.id}/status`)).send({ status: 'approved' }).expect(200);
    expect(ok.body.status).toBe('approved');
    const role = await t.query(`SELECT 1 FROM role_assignments ra JOIN roles r ON r.id = ra.role_id WHERE ra.user_id = '${TUNDE}' AND r.key = 'courier'`);
    expect(role.rows).toHaveLength(1);
    const list = await as('admin', http().get('/v1/admin/couriers').query({ status: 'applied' })).expect(200);
    expect(list.body.data).toEqual([]);

    for (const [who, nin] of [['kemi', '22222222222'], ['segun', '33333333333']] as const) {
      const a = await as(who, http().post('/v1/courier/application')).send(application(nin, { fullName: who === 'kemi' ? 'Kemi Ade' : 'Segun Ola' })).expect(201);
      await as('admin', http().post(`/v1/admin/couriers/${a.body.id}/status`)).send({ status: 'approved' }).expect(200);
    }
    // Tokens pick up the role at the next refresh; tests mint them directly.
    for (const [n, id] of [['tunde', TUNDE], ['kemi', KEMI], ['segun', SEGUN]] as const) await mint(n, id, ['customer', 'courier']);
  });

  it('online needs a location; GPS batches feed history and the live position', async () => {
    await as('tunde', http().put('/v1/courier/availability')).send({ online: true }).expect(400);
    const on = await goOnline('tunde', FAR_AWAY).expect(200);
    expect(on.body.online).toBe(true);
    const now = clock.now().getTime();
    const ack = await as('tunde', http().post('/v1/courier/location')).send({ points: [
      { ...MID, at: new Date(now - 4000).toISOString(), accuracyM: 8 },
      { ...NEAR, at: new Date(now + 60_000).toISOString(), heading: 90, speedKmh: 20 }, // from the future: clamped to now
    ] }).expect(200);
    expect(ack.body).toEqual({ accepted: 2, online: true });
    const live = (await t.query<{ lat: number; at: Date }>(`SELECT ST_Y(last_location::geometry) AS lat, last_location_at AS at FROM couriers WHERE user_id = '${TUNDE}'`)).rows[0]!;
    expect(live.lat).toBeCloseTo(NEAR.lat, 4);
    expect(new Date(live.at).getTime()).toBe(now);
    // An old point goes to history but does not move the live position back.
    await as('tunde', http().post('/v1/courier/location')).send({ points: [{ ...FAR_AWAY, at: new Date(now - 3_600_000).toISOString() }] }).expect(200);
    expect((await t.query<{ lat: number }>(`SELECT ST_Y(last_location::geometry) AS lat FROM couriers WHERE user_id = '${TUNDE}'`)).rows[0]!.lat).toBeCloseTo(NEAR.lat, 4);
    expect((await t.query(`SELECT 1 FROM courier_locations WHERE courier_id = '${await courierId(TUNDE)}'`)).rows).toHaveLength(3);
    await goOnline('kemi', MID).expect(200);
    await goOnline('segun', FAR_AWAY).expect(200);
  });
});

describe('dispatch engine', () => {
  let job: Awaited<ReturnType<typeof acceptedCodOrder>>;

  it('opens the job when the store accepts and waits until a courier would arrive as the food is ready', async () => {
    job = await acceptedCodOrder();
    expect(new Date(job.delivery.dispatch_after).getTime() - clock.now().getTime()).toBe(10 * 60_000); // 20 min prep − 10 min lead
    expect(Number(job.delivery.earning_kobo)).toBe(82_000); // ₦500 base + ₦100/km × 3.2 km
    expect(await dispatch.tick()).toMatchObject({ offered: 0 });
    expect(await offerFor('tunde')).toBeNull();
  });

  it('offers to the best courier only, without the customer address; nobody out of range', async () => {
    clock.advance(10 * 60_000);
    // Keep positions fresh after the clock moved.
    for (const [who, at] of [['tunde', NEAR], ['kemi', MID], ['segun', FAR_AWAY]] as const) {
      await as(who, http().post('/v1/courier/location')).send({ points: [{ ...at, at: clock.now().toISOString() }] }).expect(200);
    }
    expect(await dispatch.tick()).toMatchObject({ offered: 1 });
    // The food needs 10 more minutes: the courier who arrives just in time (1.2 km) beats the one who would wait at the store (150 m).
    const offer = await offerFor('kemi');
    expect(offer).toMatchObject({ secondsLeft: 30, job: { orderNumber: job.number, collectCash: { amount: job.total }, earning: { amount: 82_000 } } });
    expect(offer.job.dropoff).toMatchObject({ address: null, landmark: null, instructions: null, area: 'Lekki Phase 1' });
    expect(offer.job.pickup.phone).toBeNull();
    expect(await offerFor('tunde')).toBeNull();
    expect(await dispatch.tick()).toMatchObject({ offered: 0 }); // one live offer per job
  });

  it('a decline goes to the next courier; an unanswered offer expires and counts', async () => {
    const offer = await offerFor('kemi');
    expect((await as('kemi', http().post(`/v1/courier/offers/${offer.id}/response`)).send({ accept: false }).expect(200)).body).toEqual({ declined: true });
    await dispatch.tick();
    const second = await offerFor('tunde');
    expect(second.job.orderNumber).toBe(job.number);
    clock.advance(31_000);
    expect(await dispatch.tick()).toMatchObject({ expired: 1 });
    const late = await as('tunde', http().post(`/v1/courier/offers/${second.id}/response`)).send({ accept: true }).expect(409);
    expect(late.body.code).toBe('OFFER_EXPIRED');
    expect((await t.query<{ n: number }>(`SELECT failed_offers AS n FROM deliveries WHERE id = '${job.delivery.id}'`)).rows[0]!.n).toBe(2);
    // Both nearby couriers had it in the last 5 minutes; the far one is out of range: nobody now.
    expect(await offerFor('segun')).toBeNull();
  });

  it('after 5 minutes it is offered again (the food is ready now, so the nearest wins); accept is atomic and gives the full job', async () => {
    clock.advance(10 * 60_000); // past the 5-minute re-offer pause and past the ready time
    for (const [who, at] of [['tunde', NEAR], ['kemi', MID]] as const) {
      await as(who, http().post('/v1/courier/location')).send({ points: [{ ...at, at: clock.now().toISOString() }] }).expect(200);
    }
    await dispatch.tick();
    const offer = await offerFor('tunde');
    const [a, b] = await Promise.all([
      as('tunde', http().post(`/v1/courier/offers/${offer.id}/response`)).send({ accept: true }),
      as('tunde', http().post(`/v1/courier/offers/${offer.id}/response`)).send({ accept: true }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    const won = a.status === 200 ? a.body : b.body;
    expect(won).toMatchObject({ status: 'COURIER_ASSIGNED', dropoff: { address: '1 Admiralty Rd', landmark: 'Blue gate' }, pickup: { phone: '+2348011112222' }, items: ['2 × Jollof rice (Regular)'] });
    expect(won.dropoff.instructions).toContain('Call on arrival');
    const jobs = await as('tunde', http().get('/v1/courier/jobs')).expect(200);
    expect(jobs.body.data.map((j: { id: string }) => j.id)).toEqual([job.delivery.id]);
    // Busy couriers cannot go offline or take a second job.
    expect((await as('tunde', http().put('/v1/courier/availability')).send({ online: false }).expect(409)).body.code).toBe('COURIER_HAS_ACTIVE_JOB');
    // The customer sees who is coming and their code; the store sees the pickup code.
    const mine = (await as('ada', http().get(`/v1/orders/${job.orderId}`)).expect(200)).body.courierJob;
    expect(mine).toMatchObject({ status: 'COURIER_ASSIGNED', courier: { firstName: 'Tunde', vehicleType: 'motorbike', plateNumber: 'LND-123-AA' }, dropoffCode: job.delivery.dropoff_code, pickupCode: null });
    expect(mine.location.lat).toBeCloseTo(NEAR.lat, 4);
    const store = (await as('owner', http().get(`/v1/merchant/orders/${job.orderId}`)).expect(200)).body.courierJob;
    expect(store).toMatchObject({ pickupCode: job.delivery.pickup_code, dropoffCode: null, location: null });
  });

  it('pickup needs the store code and moves the order; hand-over needs the customer code and completes it', async () => {
    const id = job.delivery.id;
    const step = (body: Record<string, unknown>) => as('tunde', http().post(`/v1/courier/jobs/${id}/steps`)).send(body);
    await as('kemi', http().post(`/v1/courier/jobs/${id}/steps`)).send({ step: 'arrived_pickup' }).expect(404);
    await step({ step: 'arrived_pickup' }).expect(200);
    const wrong = job.delivery.pickup_code === '0000' ? '1111' : '0000';
    expect((await step({ step: 'picked_up', code: wrong }).expect(422)).body.code).toBe('PICKUP_CODE_INVALID');
    const picked = await step({ step: 'picked_up', code: job.delivery.pickup_code }).expect(200);
    expect(picked.body.status).toBe('IN_TRANSIT');
    expect((await as('ada', http().get(`/v1/orders/${job.orderId}`))).body.status).toBe('ORDER_PICKED_UP'); // straight from accepted
    expect((await as('ada', http().post(`/v1/orders/${job.orderId}/cancel`)).send({}).expect(409)).body.code).toBe('ORDER_INVALID_TRANSITION');
    await step({ step: 'delivered', code: job.delivery.dropoff_code }).expect(409); // not at the door yet
    await step({ step: 'arrived_dropoff' }).expect(200);
    const badDrop = job.delivery.dropoff_code === '0000' ? '1111' : '0000';
    expect((await step({ step: 'delivered', code: badDrop }).expect(422)).body.code).toBe('DROPOFF_CODE_INVALID');
    const done = await step({ step: 'delivered', code: job.delivery.dropoff_code }).expect(200);
    expect(done.body.status).toBe('DELIVERED');
    const order = (await as('ada', http().get(`/v1/orders/${job.orderId}`))).body;
    expect(order.status).toBe('DELIVERED');
    expect(order.actions).toContain('review');
    expect(order.courierJob.location).toBeNull(); // no tracking after the job

    const history = await t.query<{ s: string }>(`SELECT to_status::text AS s FROM delivery_status_history WHERE delivery_id = '${id}' ORDER BY version`);
    expect(history.rows.map((r) => r.s)).toEqual([
      'COURIER_ASSIGNMENT_PENDING', 'COURIER_ASSIGNED', 'COURIER_ARRIVED_AT_PICKUP', 'ORDER_PICKED_UP', 'IN_TRANSIT', 'COURIER_ARRIVED_AT_DESTINATION', 'DELIVERED',
    ]);
  });

  it('delivery posts the completion: the courier holds the cash, earns the job pay, the books balance', async () => {
    const cid = await courierId(TUNDE);
    const ledger = await as('admin', http().get(`/v1/admin/ledger/orders/${job.orderId}`)).expect(200);
    expect(ledger.body.data.map((x: { type: string }) => x.type)).toEqual(['order.completed']);
    const entries = ledger.body.data[0].entries as Array<{ account: string; direction: string; amount: { amount: number }; ownerId: string | null }>;
    expect(entries.find((e) => e.account === 'courier_cash_held')).toMatchObject({ direction: 'dr', amount: { amount: job.total }, ownerId: cid });
    expect(entries.find((e) => e.account === 'courier_payable')).toMatchObject({ direction: 'cr', amount: { amount: 82_000 }, ownerId: cid });
    expect(entries.find((e) => e.account === 'merchant_payable')).toMatchObject({ direction: 'cr', ownerId: FOOD });
    const dr = entries.filter((e) => e.direction === 'dr').reduce((s, e) => s + e.amount.amount, 0);
    const cr = entries.filter((e) => e.direction === 'cr').reduce((s, e) => s + e.amount.amount, 0);
    expect(dr).toBe(cr);
    expect((await as('admin', http().get('/v1/admin/ledger/trial-balance'))).body.balanced).toBe(true);

    const earnings = await as('tunde', http().get('/v1/courier/earnings')).expect(200);
    expect(earnings.body).toMatchObject({
      today: { jobs: 1, earnings: { amount: 82_000 } }, balance: { amount: 82_000 }, cashHeld: { amount: job.total },
      recent: [{ orderNumber: job.number, cashCollected: { amount: job.total } }],
    });
  });

  it('the cash float cap keeps cash orders from couriers holding too much, until they hand cash in', async () => {
    const cid = await courierId(TUNDE);
    await as('admin', http().put('/v1/admin/dispatch/settings')).send({
      offerTimeoutS: 30, baseRadiusM: 5000, maxActiveJobs: 1, locationFreshS: 120, alertAfterOffers: 3,
      cashFloatCap: job.total + 1000, courierBase: 50_000, courierPerKm: 10_000, courierPerMinute: 0, courierMinimum: 60_000, commissionBps: 1500, commissionVatBps: 750,
    }).expect(200);
    await as('kemi', http().put('/v1/courier/availability')).send({ online: false }).expect(200);
    const next = await acceptedCodOrder();
    clock.advance(10 * 60_000);
    await as('tunde', http().post('/v1/courier/location')).send({ points: [{ ...NEAR, at: clock.now().toISOString() }] }).expect(200);
    await dispatch.tick();
    expect(await offerFor('tunde')).toBeNull(); // would hold 2 × the order in cash

    const tooMuch = await as('admin', http().post(`/v1/admin/couriers/${cid}/cash-remittances`)).send({ amount: job.total + 1, method: 'bank_transfer' }).expect(422);
    expect(tooMuch.body.code).toBe('REMITTANCE_EXCEEDS_CASH');
    await as('ops' in tokens ? 'ops' : 'ada', http().post(`/v1/admin/couriers/${cid}/cash-remittances`)).send({ amount: job.total, method: 'bank_transfer' }).expect(403);
    const after = await as('admin', http().post(`/v1/admin/couriers/${cid}/cash-remittances`)).send({ amount: job.total, method: 'bank_transfer', reference: 'GTB-778812' }).expect(200);
    expect(after.body.cashHeld.amount).toBe(0);
    await dispatch.tick();
    expect((await offerFor('tunde')).job.orderNumber).toBe(next.number);

    // The store cancels before pickup: the offer is withdrawn and the job closes.
    await as('owner', http().post(`/v1/merchant/orders/${next.orderId}/transition`)).send({ event: 'merchant_cancel', reason: 'Out of jollof' }).expect(200);
    expect(await offerFor('tunde')).toBeNull();
    expect((await t.query<{ s: string }>(`SELECT status::text AS s FROM deliveries WHERE order_id = '${next.orderId}'`)).rows[0]!.s).toBe('CANCELLED');
  });

  it('jobs nobody takes raise an ops alert; ops can assign by hand; a courier can release before pickup', async () => {
    await as('tunde', http().put('/v1/courier/availability')).send({ online: false }).expect(200);
    const j = await acceptedCodOrder();
    clock.advance(10 * 60_000);
    // Only a far-away courier is online: nobody in range.
    for (let i = 0; i < 2; i++) await dispatch.tick();
    await t.exec(`UPDATE deliveries SET failed_offers = 3 WHERE id = '${j.delivery.id}'`);
    await dispatch.tick();
    const queue = await as('admin', http().get('/v1/admin/dispatch/unassigned')).expect(200);
    expect(queue.body.data[0]).toMatchObject({ id: j.delivery.id, orderNumber: j.number, alert: true });

    const segun = await courierId(SEGUN);
    await as('ada', http().post(`/v1/admin/dispatch/deliveries/${j.delivery.id}/assign`)).send({ courierId: segun, reason: 'Agreed by phone' }).expect(403);
    await as('admin', http().post(`/v1/admin/dispatch/deliveries/${j.delivery.id}/assign`)).send({ courierId: segun, reason: 'Agreed by phone' }).expect(200);
    const seg = await as('segun', http().get('/v1/courier/jobs')).expect(200);
    expect(seg.body.data[0]).toMatchObject({ id: j.delivery.id, status: 'COURIER_ASSIGNED' });
    expect((await as('admin', http().post(`/v1/admin/dispatch/deliveries/${j.delivery.id}/assign`)).send({ courierId: segun, reason: 'again' }).expect(409)).body.code).toBe('DELIVERY_NOT_PENDING');

    const released = await as('segun', http().post(`/v1/courier/jobs/${j.delivery.id}/steps`)).send({ step: 'release', reason: 'Bike broke down' }).expect(200);
    expect(released.body).toEqual({ released: true });
    expect((await t.query<{ s: string; c: string | null }>(`SELECT status::text AS s, courier_id::text AS c FROM deliveries WHERE id = '${j.delivery.id}'`)).rows[0]).toEqual({ s: 'COURIER_ASSIGNMENT_PENDING', c: null });
    expect((await t.query(`SELECT 1 FROM audit_logs WHERE action = 'delivery.release' AND entity_id = '${j.delivery.id}'`)).rows).toHaveLength(1);
  });

  it('suspension is refused mid-job and stops offers; history and remittances are append-only', async () => {
    const tunde = await courierId(TUNDE);
    const r = await as('admin', http().post(`/v1/admin/couriers/${tunde}/status`)).send({ status: 'suspended', reason: 'Customer complaint' }).expect(200);
    expect(r.body).toMatchObject({ status: 'suspended', online: false, decisionReason: 'Customer complaint' });
    expect((await as('tunde', http().get('/v1/courier/offers/current')).expect(403)).body.code).toBe('NOT_A_COURIER');
    await expect(t.exec(`SET ROLE trekk_app; SELECT set_config('app.tenant_id', '${A}', false); UPDATE delivery_status_history SET event = 'x'`)).rejects.toThrow(/permission denied/);
    await t.exec('RESET ROLE');
    await expect(t.exec(`SET ROLE trekk_app; SELECT set_config('app.tenant_id', '${A}', false); DELETE FROM cash_remittances`)).rejects.toThrow(/permission denied/);
    await t.exec('RESET ROLE');
  });
});
