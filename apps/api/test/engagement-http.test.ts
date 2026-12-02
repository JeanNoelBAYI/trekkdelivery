/**
 * Phase 4 customer features behind the app: store reviews, support requests and the NDPA rights
 * (marketing consent, data export, account erasure), over HTTP on the real schema.
 */
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/bootstrap';
import { MemoryRateLimiter } from '../src/common/rate-limiter';
import { PgAuditWriter, PgUserStore } from '../src/db/identity-stores';
import { PgIdempotencyStore, PgOtpStore, PgSessionStore, PgTenantDirectory } from '../src/db/stores';
import { permissionsForRoles } from '../src/identity/permissions';
import { TokenService } from '../src/identity/token.service';
import type { RouteResult, RoutingProvider } from '../src/routing/routing';
import { CapturingSms, testEnv } from './fakes';
import { testDatabase, type TestDatabase } from './pg-harness';

const A = '00000000-0000-4000-8000-00000000000a';
const B = '00000000-0000-4000-8000-00000000000b';
const u = (n: number) => `71000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ADMIN = u(1); const ADA = u(3); const BOLA = u(4); const CHI = u(5);
const CITY = u(10); const ZONE = u(11); const FOOD = u(20); const BR = u(30);
const JOLLOF = u(40); const J_REG = u(50);
const HOME = u(80); const BOLA_HOME = u(81); const CHI_HOME = u(82);
const CHI_PHONE = '+2348030000005';

const pt = (lat: number, lng: number) => `ST_SetSRID(ST_MakePoint(${lng}, ${lat}), 4326)::geography`;
const LEKKI = `ST_Multi(ST_GeomFromText('POLYGON((3.44 6.425, 3.5 6.425, 3.5 6.46, 3.44 6.46, 3.44 6.425))', 4326))::geography`;
const clock = { now: () => new Date('2026-12-07T11:00:00Z') }; // Monday 12:00 in Lagos
const routing: RoutingProvider = { route: async (): Promise<RouteResult> => ({ distanceMeters: 3200, durationSeconds: 600, provider: 'fixed' }) };
const sms = new CapturingSms();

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

let keySeq = 0;
/** A cash-on-delivery order: placed straight to the store. */
async function codOrder(who: string, address: string) {
  const cart = (await as(who, http().post('/v1/carts')).send({ branchId: BR }).expect(200)).body;
  await as(who, http().post(`/v1/carts/${cart.id}/items`)).send({ variantId: J_REG, quantity: 2 }).expect(200);
  const q = await as(who, http().post(`/v1/carts/${cart.id}/quote`)).send({ addressId: address }).expect(201);
  const o = await as(who, http().post('/v1/orders')).set('Idempotency-Key', `eng-order-${++keySeq}`).send({ quoteId: q.body.id, paymentMethod: 'cod' }).expect(201);
  return { id: o.body.id as string, number: o.body.number as number, quoteId: q.body.id as string };
}
/** Deliveries come with Phase 5; tests move the order there directly. */
const deliver = (id: string) => t.exec(`UPDATE orders SET status = 'DELIVERED' WHERE id = '${id}'`);

beforeAll(async () => {
  t = await testDatabase();
  const hours = [0, 1, 2, 3, 4, 5, 6].map((d) => `('${A}', '${BR}', ${d}, '08:00', '22:00')`).join(', ');
  await t.exec(`
    INSERT INTO tenants (id, slug, name, status) VALUES ('${A}', 'demo-lagos', 'Demo Lagos', 'active'), ('${B}', 'other-co', 'Other Co', 'active');
    INSERT INTO users (id, tenant_id, email, phone_e164, display_name) VALUES
      ('${ADMIN}', '${A}', 'admin@a.test', NULL, 'Admin'), ('${ADA}', '${A}', NULL, '+2348030000001', 'Ada'),
      ('${BOLA}', '${A}', 'bola@example.com', '+2348030000002', 'Bola'), ('${CHI}', '${A}', 'chi@example.com', '${CHI_PHONE}', 'Chi Okafor');
    INSERT INTO cities (id, tenant_id, name, center) VALUES ('${CITY}', '${A}', 'Lagos', ${pt(6.5244, 3.3792)});
    INSERT INTO delivery_zones (id, tenant_id, city_id, name, area) VALUES ('${ZONE}', '${A}', '${CITY}', 'Lekki Phase 1', ${LEKKI});
    INSERT INTO merchants (id, tenant_id, brand_name, category, status) VALUES ('${FOOD}', '${A}', 'Mama Put', 'food', 'approved');
    INSERT INTO merchant_branches (id, tenant_id, merchant_id, city_id, name, location, address, delivery_radius_m, min_order_kobo, prep_time_min) VALUES
      ('${BR}', '${A}', '${FOOD}', '${CITY}', 'Admiralty', ${pt(6.4445, 3.47)}, 'Admiralty Way', 3000, 0, 20);
    INSERT INTO opening_hours (tenant_id, branch_id, weekday, opens, closes) VALUES ${hours};
    INSERT INTO products (id, tenant_id, merchant_id, name) VALUES ('${JOLLOF}', '${A}', '${FOOD}', 'Jollof rice');
    INSERT INTO product_variants (id, tenant_id, product_id, name, price_kobo) VALUES ('${J_REG}', '${A}', '${JOLLOF}', 'Regular', 250000);
    INSERT INTO addresses (id, tenant_id, user_id, label, location, formatted, landmark, instructions, is_default) VALUES
      ('${HOME}', '${A}', '${ADA}', 'Home', ${pt(6.44, 3.475)}, '1 Admiralty Rd', 'Blue gate', NULL, true),
      ('${BOLA_HOME}', '${A}', '${BOLA}', 'Home', ${pt(6.4405, 3.4745)}, '2 Admiralty Rd', NULL, NULL, true),
      ('${CHI_HOME}', '${A}', '${CHI}', 'Home', ${pt(6.4412, 3.4761)}, '7 Chi Close, Lekki', 'Opposite the mosque', 'Call Chi on arrival', true);
    INSERT INTO pricing_rules (tenant_id, base_fee_kobo, per_km_kobo, min_fee_kobo, max_fee_kobo, service_fee_bps, service_fee_min_kobo,
      service_fee_max_kobo, small_order_threshold_kobo, small_order_fee_kobo)
      VALUES ('${A}', 50000, 10000, 50000, 300000, 500, 10000, 100000, 300000, 20000);
  `);
  const db = t.db();
  app = await createApp(testEnv(), {
    tenantDirectory: new PgTenantDirectory(db, 0), idempotencyStore: new PgIdempotencyStore(db), sessionStore: new PgSessionStore(db),
    otpStore: new PgOtpStore(db), smsSender: sms, rateLimiter: new MemoryRateLimiter(), userStore: new PgUserStore(db),
    auditWriter: new PgAuditWriter(db), db, clock, routing,
  }, process.env.DEBUG_API ? {} : { logger: false });
  await app.init();
  await mint('admin', ADMIN, A, ['tenant_super_admin']);
  await mint('ada', ADA, A, ['customer']);
  await mint('bola', BOLA, A, ['customer']);
  await mint('chi', CHI, A, ['customer']);
}, 120_000);

afterAll(async () => {
  await app?.close();
  await t?.close();
});

describe('store reviews', () => {
  it('only delivered orders can be reviewed, once, by their customer; the store rating follows', async () => {
    const o = await codOrder('ada', HOME);
    const early = await as('ada', http().post(`/v1/orders/${o.id}/review`)).send({ rating: 5 }).expect(409);
    expect(early.body.code).toBe('REVIEW_NOT_ALLOWED');
    expect((await as('ada', http().get(`/v1/orders/${o.id}`)).expect(200)).body.actions).not.toContain('review');

    await deliver(o.id);
    const before = await as('ada', http().get(`/v1/orders/${o.id}`)).expect(200);
    expect(before.body.actions).toContain('review');
    expect(before.body.review).toBeNull();

    await as('bola', http().post(`/v1/orders/${o.id}/review`)).send({ rating: 1 }).expect(404);
    await as('ada', http().post(`/v1/orders/${o.id}/review`)).send({ rating: 6 }).expect(400);
    const r = await as('ada', http().post(`/v1/orders/${o.id}/review`)).send({ rating: 4, comment: ' Hot and fast ' }).expect(201);
    expect(r.body).toMatchObject({ rating: 4, comment: 'Hot and fast' });
    const again = await as('ada', http().post(`/v1/orders/${o.id}/review`)).send({ rating: 5 }).expect(409);
    expect(again.body.code).toBe('ALREADY_REVIEWED');

    const after = await as('ada', http().get(`/v1/orders/${o.id}`)).expect(200);
    expect(after.body.review).toMatchObject({ rating: 4, comment: 'Hot and fast' });
    expect(after.body.actions).not.toContain('review');

    const b = await codOrder('bola', BOLA_HOME);
    await deliver(b.id);
    await as('bola', http().post(`/v1/orders/${b.id}/review`)).send({ rating: 5 }).expect(201);

    const list = await as(null, http().get(`/v1/merchants/${FOOD}/reviews`)).expect(200);
    expect(list.body.rating).toEqual({ average: 4.5, count: 2 });
    expect(list.body.data).toHaveLength(2);
    expect(JSON.stringify(list.body)).not.toMatch(/Ada|Bola|\+234/); // reviews carry no customer details
    const cards = await as(null, http().get('/v1/merchants').query({ lat: 6.44, lng: 3.475 })).expect(200);
    expect(cards.body.data[0].rating).toEqual({ average: 4.5, count: 2 });
    const menu = await as(null, http().get(`/v1/branches/${BR}/catalog`)).expect(200);
    expect(menu.body.merchant.rating).toEqual({ average: 4.5, count: 2 });

    // Moderated reviews stop counting.
    await t.exec(`UPDATE reviews SET hidden = true WHERE rating = 5`);
    expect((await as(null, http().get(`/v1/merchants/${FOOD}/reviews`))).body.rating).toEqual({ average: 4, count: 1 });
    expect((await as(null, http().get(`/v1/merchants/${FOOD}/reviews`), 'other-co').expect(404)).body.code).toBe('NOT_FOUND');
  }, 30_000);
});

describe('support requests', () => {
  let ticketId: string;

  it('a customer opens a request about their own order and sees the conversation without internal notes', async () => {
    const o = await codOrder('ada', HOME);
    const other = await codOrder('bola', BOLA_HOME);
    await as('ada', http().post('/v1/support/tickets')).send({ category: 'order_issue', orderId: other.id, subject: 'Late', message: 'Where is it?' }).expect(404);

    const r = await as('ada', http().post('/v1/support/tickets'))
      .send({ category: 'missing_or_wrong_item', orderId: o.id, subject: 'Missing drink', message: 'The Zobo was not in the bag' }).expect(201);
    ticketId = r.body.id;
    expect(r.body).toMatchObject({ status: 'open', subject: 'Missing drink', order: { id: o.id, number: o.number }, messages: [{ from: 'you', body: 'The Zobo was not in the bag' }] });

    await t.exec(`
      INSERT INTO ticket_messages (tenant_id, ticket_id, author_id, author_role, body, internal) VALUES
        ('${A}', '${ticketId}', '${ADMIN}', 'staff', 'Customer has 3 refunds this month', true),
        ('${A}', '${ticketId}', '${ADMIN}', 'staff', 'Sorry! We are refunding the drink.', false);
      UPDATE support_tickets SET status = 'resolved' WHERE id = '${ticketId}';`);
    const seen = await as('ada', http().get(`/v1/support/tickets/${ticketId}`)).expect(200);
    expect(seen.body.status).toBe('resolved');
    expect(seen.body.messages.map((m: { from: string; body: string }) => `${m.from}: ${m.body}`)).toEqual([
      'you: The Zobo was not in the bag', 'support: Sorry! We are refunding the drink.',
    ]);
    await as('bola', http().get(`/v1/support/tickets/${ticketId}`)).expect(404);

    const reply = await as('ada', http().post(`/v1/support/tickets/${ticketId}/messages`)).send({ body: 'Still waiting for the refund' }).expect(201);
    expect(reply.body.status).toBe('open'); // a reply reopens a resolved request
    expect(reply.body.messages).toHaveLength(3);

    const mine = await as('ada', http().get('/v1/support/tickets')).expect(200);
    expect(mine.body.data.map((x: { id: string }) => x.id)).toEqual([ticketId]);
    expect((await as('bola', http().get('/v1/support/tickets')).expect(200)).body.data).toEqual([]);
  });

  it('closed requests take no replies; open requests are capped; messages are append-only for the API role', async () => {
    await t.exec(`UPDATE support_tickets SET status = 'closed' WHERE id = '${ticketId}'`);
    const closed = await as('ada', http().post(`/v1/support/tickets/${ticketId}/messages`)).send({ body: 'Hello?' }).expect(409);
    expect(closed.body.code).toBe('TICKET_CLOSED');

    for (let i = 0; i < 5; i++) await as('bola', http().post('/v1/support/tickets')).send({ category: 'other', subject: `Question ${i}`, message: 'Hi' }).expect(201);
    const capped = await as('bola', http().post('/v1/support/tickets')).send({ category: 'other', subject: 'One more', message: 'Hi' });
    expect([409, 429]).toContain(capped.status); // the open cap and the hourly limit are both 5

    await expect(t.exec(`SET ROLE trekk_app; SELECT set_config('app.tenant_id', '${A}', false); UPDATE ticket_messages SET body = 'edited'`))
      .rejects.toThrow(/permission denied/);
    await t.exec('RESET ROLE');
  });
});

describe('privacy (NDPA)', () => {
  it('marketing is off until the customer opts in; consent changes are audited', async () => {
    const r0 = await as('chi', http().get('/v1/me/privacy')).expect(200);
    expect(r0.body).toMatchObject({ marketingOptIn: false, marketingOptInAt: null });
    expect(r0.body.retention.length).toBeGreaterThan(3);
    const on = await as('chi', http().put('/v1/me/privacy')).send({ marketingOptIn: true }).expect(200);
    expect(on.body.marketingOptIn).toBe(true);
    expect(on.body.marketingOptInAt).not.toBeNull();
    await as('chi', http().put('/v1/me/privacy')).send({ marketingOptIn: true }).expect(200); // no change, no audit row
    await as('chi', http().put('/v1/me/privacy')).send({ marketingOptIn: false }).expect(200);
    const audit = await t.query<{ before: unknown; after: unknown }>(`SELECT before, after FROM audit_logs WHERE action = 'privacy.marketing_consent' AND entity_id = '${CHI}' ORDER BY created_at`);
    expect(audit.rows.map((a) => a.after)).toEqual([{ marketingOptIn: true }, { marketingOptIn: false }]);
  });

  it('exports everything held about the customer', async () => {
    await codOrder('chi', CHI_HOME);
    const r = await as('chi', http().get('/v1/me/export')).expect(200);
    expect(r.body.profile).toMatchObject({ phoneE164: CHI_PHONE, displayName: 'Chi Okafor', email: 'chi@example.com' });
    expect(r.body.addresses[0]).toMatchObject({ formatted: '7 Chi Close, Lekki', landmark: 'Opposite the mosque' });
    expect(r.body.orders[0]).toMatchObject({ status: 'ORDER_PLACED', paymentMethod: 'cod', address: { formatted: '7 Chi Close, Lekki' } });
    expect(JSON.stringify(r.body)).not.toContain('ADA'); // nobody else's data
    expect((await t.query(`SELECT 1 FROM audit_logs WHERE action = 'privacy.data_exported' AND entity_id = '${CHI}'`)).rows).toHaveLength(1);
  });

  it('deletion waits for orders in progress, then removes personal data and keeps the order for accounting', async () => {
    const active = await as('chi', http().post('/v1/me/delete')).send({ confirm: 'DELETE' }).expect(409);
    expect(active.body.code).toBe('ACCOUNT_HAS_ACTIVE_ORDERS');
    await as('chi', http().post('/v1/me/delete')).send({ confirm: 'yes' }).expect(400);
    const [order] = (await as('chi', http().get('/v1/orders')).expect(200)).body.data;
    await as('chi', http().post(`/v1/orders/${order.id}/cancel`)).send({}).expect(200);
    await as('chi', http().post('/v1/support/tickets')).send({ category: 'account', subject: 'Bye', message: 'Closing my account' }).expect(201);

    await as('chi', http().post('/v1/me/delete')).send({ confirm: 'DELETE', reason: 'Moving abroad' }).expect(204);

    const user = (await t.query<Record<string, unknown>>(`SELECT phone_e164, email, display_name, status::text, deleted_at FROM users WHERE id = '${CHI}'`)).rows[0]!;
    expect(user).toMatchObject({ phone_e164: null, email: null, display_name: null, status: 'deleted' });
    expect(user.deleted_at).not.toBeNull();
    expect((await t.query(`SELECT 1 FROM addresses WHERE user_id = '${CHI}'`)).rows).toHaveLength(0);
    expect((await t.query(`SELECT 1 FROM sessions WHERE user_id = '${CHI}'`)).rows).toHaveLength(0);

    const kept = (await t.query<{ address: Record<string, unknown>; total: string; status: string }>(
      `SELECT address, total_kobo::text AS total, status::text FROM orders WHERE user_id = '${CHI}'`)).rows[0]!;
    expect(kept.status).toBe('CUSTOMER_CANCELLED');
    expect(Number(kept.total)).toBeGreaterThan(0);
    expect(kept.address).toMatchObject({ erased: true, formatted: 'Address removed (account deleted)', zone: { name: 'Lekki Phase 1' }, lat: 6.44, lng: 3.48 });
    expect(JSON.stringify(kept.address)).not.toMatch(/Chi Close|mosque|Call Chi/);
    const quotes = (await t.query<{ b: string }>(`SELECT breakdown::text AS b FROM price_quotes WHERE user_id = '${CHI}'`)).rows;
    expect(quotes.length).toBeGreaterThan(0);
    for (const q of quotes) expect(q.b).not.toMatch(/Chi Close|mosque|Call Chi/);
    // Quotes are still immutable outside erasure.
    await expect(t.exec(`UPDATE price_quotes SET breakdown = '{}' WHERE user_id = '${CHI}'`)).rejects.toThrow(/immutable/);
    expect((await t.query(`SELECT reason FROM audit_logs WHERE action = 'account.erased' AND entity_id = '${CHI}'`)).rows).toEqual([{ reason: 'Moving abroad' }]);

    // The same phone number starts a brand-new, empty account.
    await as(null, http().post('/v1/auth/otp/request')).send({ phone: CHI_PHONE }).expect(202);
    const fresh = await as(null, http().post('/v1/auth/otp/verify')).send({ phone: CHI_PHONE, code: sms.lastCode() }).expect(200);
    expect(fresh.body.user.id).not.toBe(CHI);
    const orders = await http().get('/v1/orders').set('X-Tenant', 'demo-lagos').set('Authorization', `Bearer ${fresh.body.accessToken}`).expect(200);
    expect(orders.body.data).toEqual([]);
  });

  it('staff accounts are not closed from the app', async () => {
    const r = await as('admin', http().post('/v1/me/delete')).send({ confirm: 'DELETE' }).expect(409);
    expect(r.body.code).toBe('STAFF_ACCOUNT');
  });
});
