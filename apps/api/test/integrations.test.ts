/**
 * Phase 8 integrations: the shared provider client (timeouts, retries, circuit breaker), Termii SMS, Dojah identity
 * checks, Google Places, Expo push and the outbox publisher, email accounts (invites, password reset, authenticator
 * reset), Paystack key checks and bank account lookup. Provider HTTP is faked at the fetch level, so request shapes
 * are checked against each provider's documented API.
 */
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/bootstrap';
import type { Clock } from '../src/common/clock';
import { CircuitBreaker, ProviderHttp, ProviderUnavailable, type FetchLike } from '../src/common/provider-http';
import { MemoryRateLimiter } from '../src/common/rate-limiter';
import { PgAuditWriter, PgUserStore } from '../src/db/identity-stores';
import { PgIdempotencyStore, PgOtpStore, PgSessionStore, PgTenantDirectory } from '../src/db/stores';
import { DispatchService } from '../src/dispatch/dispatch.service';
import { hashPassword } from '../src/identity/crypto';
import { permissionsForRoles } from '../src/identity/permissions';
import { TokenService } from '../src/identity/token.service';
import { DojahIdentityCheck, namesMatch } from '../src/integrations/kyc';
import { MemoryMailer } from '../src/integrations/mailer';
import { GooglePlaces } from '../src/integrations/places';
import { TermiiSmsSender } from '../src/integrations/sms';
import { orderStatusMessages } from '../src/notifications/messages';
import { NotificationsService } from '../src/notifications/notifications.service';
import { ExpoPushSender, MemoryPushSender } from '../src/notifications/push';
import type { InitializeInput, PaystackGateway, Verified } from '../src/payments/paystack';
import { PLATFORM_TENANT_ID } from '../src/platform/platform.service';
import type { RouteResult, RoutingProvider } from '../src/routing/routing';
import { CapturingSms, testEnv } from './fakes';
import { testDatabase, type TestDatabase } from './pg-harness';

// ───────────── fake HTTP ─────────────

type Call = { url: string; method: string; headers: Record<string, string>; body: unknown };
function fakeFetch(route: (c: Call) => { status: number; body?: unknown } | 'throw') {
  const calls: Call[] = [];
  const fn: FetchLike = async (url, init) => {
    const c = { url, method: init.method, headers: init.headers, body: init.body ? JSON.parse(init.body) : undefined };
    calls.push(c);
    const r = route(c);
    if (r === 'throw') throw new Error('socket hang up');
    return { ok: r.status < 400, status: r.status, text: async () => (r.body === undefined ? '' : JSON.stringify(r.body)) };
  };
  return { calls, fn };
}
const noSleep = async () => {};

// ───────────── units: provider client and adapters ─────────────

describe('provider client', () => {
  it('retries safe calls on 5xx and timeouts, never unsafe ones; 4xx is an answer', async () => {
    let n = 0;
    const f = fakeFetch(() => (++n < 3 ? { status: 503 } : { status: 200, body: { ok: 1 } }));
    const http = new ProviderHttp('t-retry', { fetchFn: f.fn, sleep: noSleep });
    expect((await http.request('https://x.test/a', { safeToRetry: true })).body).toEqual({ ok: 1 });
    expect(f.calls).toHaveLength(3);

    const g = fakeFetch(() => ({ status: 502 }));
    await expect(new ProviderHttp('t-unsafe', { fetchFn: g.fn, sleep: noSleep }).request('https://x.test/pay', { method: 'POST', body: {} })).rejects.toBeInstanceOf(ProviderUnavailable);
    expect(g.calls).toHaveLength(1);

    const h = fakeFetch(() => ({ status: 401, body: { message: 'bad key' } }));
    const r = await new ProviderHttp('t-4xx', { fetchFn: h.fn, sleep: noSleep }).request('https://x.test/b', { safeToRetry: true });
    expect([r.status, h.calls.length]).toEqual([401, 1]);
  });

  it('opens the circuit after repeated failures, fails fast, then lets one probe through after the cool-down', async () => {
    let now = 0;
    const breaker = new CircuitBreaker(3, 10_000, () => now);
    let up = false;
    const f = fakeFetch(() => (up ? { status: 200, body: {} } : 'throw'));
    const http = new ProviderHttp('t-breaker', { fetchFn: f.fn, breaker, sleep: noSleep });
    for (let i = 0; i < 3; i++) await expect(http.request('https://x.test')).rejects.toThrow(/socket hang up/);
    expect(breaker.state).toBe('open');
    await expect(http.request('https://x.test')).rejects.toMatchObject({ circuitOpen: true });
    expect(f.calls).toHaveLength(3); // the 4th call never left the process
    now += 10_000;
    expect(breaker.state).toBe('half-open');
    up = true;
    await http.request('https://x.test');
    expect(breaker.state).toBe('closed');
  });
});

describe('Termii SMS', () => {
  it('sends on the DND channel with the tenant account first, the platform account otherwise, within the daily cap', async () => {
    const f = fakeFetch(() => ({ status: 200, body: { code: 'ok', message_id: 'm1', message: 'Successfully Sent', balance: 9 } }));
    const limiter = new MemoryRateLimiter();
    const sms = new TermiiSmsSender(async (t) => (t === 'own' ? { apiKey: 'own-key', senderId: 'JinoExpress', baseUrl: 'https://jino.api.termii.com' } : null), { apiKey: 'plat-key', senderId: 'Trekk' }, limiter, f.fn);
    await sms.send('own', '+2348031234567', 'Your code is 123456');
    await sms.send('other', '+2348031234567', 'Hi');
    expect(f.calls[0]).toMatchObject({ url: 'https://jino.api.termii.com/api/sms/send', method: 'POST', body: { api_key: 'own-key', to: '2348031234567', from: 'JinoExpress', sms: 'Your code is 123456', type: 'plain', channel: 'dnd' } });
    expect(f.calls[1]).toMatchObject({ url: 'https://v3.api.termii.com/api/sms/send', body: { api_key: 'plat-key', from: 'Trekk' } });
    for (let i = 0; i < 5000 - 1; i++) await limiter.hit('budget:sms:own', 5000, 86_400);
    await expect(sms.send('own', '+2348031234567', 'x')).rejects.toMatchObject({ code: 'SMS_DAILY_LIMIT' });
  });

  it('a refusal or an outage is SMS_UNAVAILABLE (and is never retried: no double texts); no account at all is SMS_NOT_CONFIGURED', async () => {
    const refused = fakeFetch(() => ({ status: 400, body: { message: 'Sender ID not approved' } }));
    await expect(new TermiiSmsSender(async () => null, { apiKey: 'k', senderId: 'Trekk' }, new MemoryRateLimiter(), refused.fn).send('t', '+2348031234567', 'x'))
      .rejects.toMatchObject({ code: 'SMS_UNAVAILABLE', detail: 'Termii: Sender ID not approved' });
    const down = fakeFetch(() => ({ status: 500 }));
    await expect(new TermiiSmsSender(async () => null, { apiKey: 'k', senderId: 'Trekk' }, new MemoryRateLimiter(), down.fn).send('t', '+2348031234567', 'x')).rejects.toMatchObject({ code: 'SMS_UNAVAILABLE' });
    expect(down.calls).toHaveLength(1);
    await expect(new TermiiSmsSender(async () => null, null, new MemoryRateLimiter()).send('t', '+2348031234567', 'x')).rejects.toMatchObject({ code: 'SMS_NOT_CONFIGURED' });
  });
});

describe('Dojah identity check', () => {
  it('matches names whatever the order, accents or middle names', () => {
    expect(namesMatch({ first: 'ADÉBÁYỌ̀', last: 'Okafor' }, 'Okafor Adebayo Chukwuemeka')).toBe(true);
    expect(namesMatch({ first: 'Ngozi', last: 'Eze' }, 'ngozi  eze')).toBe(true);
    expect(namesMatch({ first: 'Ngozi', last: 'Eze' }, 'Ngozi Okafor')).toBe(false);
    expect(namesMatch({ first: '', last: 'Eze' }, 'Eze')).toBe(false);
  });

  it('looks up the NIN with the app headers, keeps only the outcome, and separates "no match" from "service down"', async () => {
    const f = fakeFetch((c) => {
      if (c.url.endsWith('nin=70123456789')) return { status: 200, body: { entity: { first_name: 'Tunde', last_name: 'Bakare', photo: 'base64…', date_of_birth: '1990-01-01' } } };
      if (c.url.endsWith('nin=99999999999')) return { status: 404, body: { error: 'NIN not found' } };
      return { status: 502 };
    });
    const kyc = new DojahIdentityCheck(async () => null, { appId: 'app-1', secretKey: 'sec-1', sandbox: true }, new MemoryRateLimiter(), f.fn);
    const ok = await kyc.verifyNin('t', '70123456789', 'Tunde Bakare');
    expect(ok).toMatchObject({ status: 'verified', reason: null, provider: 'dojah' });
    expect(JSON.stringify(ok)).not.toMatch(/1990|base64/);
    expect(f.calls[0]).toMatchObject({ url: 'https://sandbox.dojah.io/api/v1/kyc/nin?nin=70123456789', headers: { AppId: 'app-1', Authorization: 'sec-1' } });
    expect(await kyc.verifyNin('t', '70123456789', 'Someone Else')).toMatchObject({ status: 'failed', reason: 'name_mismatch' });
    expect(await kyc.verifyNin('t', '99999999999', 'Tunde Bakare')).toMatchObject({ status: 'failed', reason: 'not_found' });
    await expect(kyc.verifyNin('t', '12345678901', 'Tunde Bakare')).rejects.toMatchObject({ code: 'KYC_UNAVAILABLE' });
  });
});

describe('Google Places', () => {
  it('autocompletes in Nigeria near the user with one session token, and asks details only for id, address and location', async () => {
    const f = fakeFetch((c) => {
      if (c.url.endsWith('places:autocomplete')) return { status: 200, body: { suggestions: [{ placePrediction: { placeId: 'ChIJ1', text: { text: 'Admiralty Way, Lekki' }, structuredFormat: { mainText: { text: 'Admiralty Way' }, secondaryText: { text: 'Lekki Phase 1, Lagos' } } } }, { queryPrediction: {} }] } };
      if (c.url.includes('/places/ChIJ1')) return { status: 200, body: { id: 'ChIJ1', formattedAddress: 'Admiralty Way, Lekki Phase 1, Lagos', location: { latitude: 6.4445, longitude: 3.47 } } };
      if (c.url.includes('geocode')) return { status: 200, body: { status: 'ZERO_RESULTS', results: [] } };
      return { status: 500 };
    });
    const g = new GooglePlaces('server-key', f.fn);
    expect(await g.autocomplete('admiralty', 'sess-12345678', { lat: 6.44, lng: 3.47 })).toEqual([{ placeId: 'ChIJ1', primary: 'Admiralty Way', secondary: 'Lekki Phase 1, Lagos' }]);
    expect(f.calls[0]).toMatchObject({ headers: { 'X-Goog-Api-Key': 'server-key' }, body: { input: 'admiralty', sessionToken: 'sess-12345678', includedRegionCodes: ['ng'], locationBias: { circle: { center: { latitude: 6.44, longitude: 3.47 } } } } });
    expect(await g.details('ChIJ1', 'sess-12345678')).toEqual({ placeId: 'ChIJ1', formatted: 'Admiralty Way, Lekki Phase 1, Lagos', location: { lat: 6.4445, lng: 3.47 } });
    expect(f.calls[1]).toMatchObject({ url: 'https://places.googleapis.com/v1/places/ChIJ1?sessionToken=sess-12345678', headers: { 'X-Goog-FieldMask': 'id,formattedAddress,location' } });
    expect(await g.reverse(6.44, 3.47)).toBeNull();
  });
});

describe('Expo push', () => {
  it('sends in chunks of 100 and reports unregistered devices', async () => {
    const f = fakeFetch((c) => ({ status: 200, body: { data: (c.body as Array<{ to: string }>).map((m) => (m.to.includes('Gone') ? { status: 'error', message: 'not registered', details: { error: 'DeviceNotRegistered' } } : { status: 'ok', id: 'tk' })) } }));
    const tickets = await new ExpoPushSender('expo-token', f.fn).send(Array.from({ length: 150 }, (_, i) => ({ to: i === 7 ? 'ExponentPushToken[Gone]' : `ExponentPushToken[t${i}]`, title: 'T', body: 'B', data: {} })));
    expect(f.calls).toHaveLength(2);
    expect(f.calls[0]!.headers).toMatchObject({ Authorization: 'Bearer expo-token' });
    expect((f.calls[0]!.body as unknown[]).length).toBe(100);
    expect(tickets[7]).toEqual({ ok: false, error: 'DeviceNotRegistered', unregistered: true });
    expect(tickets.filter((t) => t.ok)).toHaveLength(149);
  });

  it('message rules: the store hears about new orders, the customer about progress; nothing private on the lock screen', () => {
    const f = { orderId: 'o', number: 100123, storeName: 'Mama Put', courierFirstName: 'Tunde' };
    expect(orderStatusMessages('ORDER_PLACED', 'PAYMENT_CONFIRMED', f)).toEqual([expect.objectContaining({ audience: 'store', title: 'New order #100123' })]);
    expect(orderStatusMessages('ORDER_PICKED_UP', 'READY_FOR_PICKUP', f)[0]).toMatchObject({ audience: 'customer', body: 'Tunde has picked up order #100123.' });
    expect(orderStatusMessages('PREPARING', 'MERCHANT_ACCEPTED', f)).toEqual([]);
  });
});

// ───────────── HTTP ─────────────

const A = '00000000-0000-4000-8000-00000000000a';
const u = (n: number) => `75000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ADMIN = u(1); const OPS = u(2); const ADA = u(5); const OWNER = u(6); const R1 = u(7); const R2 = u(8); const PLAT = u(9);
const CITY = u(10); const ZONE = u(11); const FOOD = u(20); const BR = u(30); const JOLLOF = u(40); const J_REG = u(50); const HOME = u(80);
const SECRET = 'sk_test_' + 'a1b2c3d4e5'.repeat(4);
const PUBLIC = 'pk_test_' + 'f6e7d8c9b0'.repeat(4);
const pt = (lat: number, lng: number) => `ST_SetSRID(ST_MakePoint(${lng}, ${lat}), 4326)::geography`;
const LEKKI = `ST_Multi(ST_GeomFromText('POLYGON((3.44 6.425, 3.5 6.425, 3.5 6.46, 3.44 6.46, 3.44 6.425))', 4326))::geography`;
const clock: Clock & { advance(ms: number): void } = (() => {
  let at = new Date('2026-12-08T11:00:00Z');
  return { now: () => at, advance: (ms: number) => { at = new Date(at.getTime() + ms); } };
})();
const routing: RoutingProvider = { route: async (): Promise<RouteResult> => ({ distanceMeters: 3200, durationSeconds: 600, provider: 'fixed' }) };

class FakePaystack implements PaystackGateway {
  async initialize(i: InitializeInput) { return { authorizationUrl: 'https://checkout.paystack.test/x', accessCode: 'x', reference: i.reference }; }
  async verify(): Promise<Verified> { throw new Error('not used'); }
  async refund() { return { id: '1', status: 'pending' }; }
  async checkKey(k: string) { return k === SECRET ? 'valid' as const : 'invalid' as const; }
  async resolveAccount(_k: string, acct: string, bank: string) { return acct === '0123456789' && bank === '058' ? { accountName: 'ADA LOVELACE' } : null; }
  async banks() { return [{ name: 'Guaranty Trust Bank', code: '058' }, { name: 'Zenith Bank', code: '057' }]; }
}

// Termii and Dojah credential checks (balance calls) answered here.
const providerFetch = fakeFetch((c) => {
  if (c.url.includes('/api/get-balance')) return c.url.includes('api_key=good-termii-key') ? { status: 200, body: { user: 'Jino', balance: 120, currency: 'NGN' } } : { status: 401, body: { message: 'Invalid API key' } };
  if (c.url.endsWith('/api/v1/balance')) return c.headers['AppId'] === 'dojah-app-1' ? { status: 200, body: { entity: { wallet_balance: '5000' } } } : { status: 401, body: { error: 'Unauthorized' } };
  return { status: 500 };
});
// Courier identity: Dojah sandbox answering for two NINs.
const dojahFetch = fakeFetch((c) => (c.url.endsWith('nin=11111111111')
  ? { status: 200, body: { entity: { first_name: 'Rider', last_name: 'One' } } }
  : c.url.endsWith('nin=22222222222') ? { status: 200, body: { entity: { first_name: 'Chidi', last_name: 'Obi' } } } : { status: 404, body: { error: 'not found' } }));

const mailer = new MemoryMailer();
const push = new MemoryPushSender();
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
async function mint(name: string, userId: string, roles: string[], merchantIds: string[] = [], tenantId = A) {
  tokens[name] = (await app.get(TokenService).issueAccess({ userId, tenantId, sessionId: `s-${name}`, roles, permissions: permissionsForRoles(roles), merchantIds })).token;
}
const linkToken = (text: string) => /token=([A-Za-z0-9_-]+)/.exec(text)![1]!;
const publish = () => app.get(NotificationsService).publish();

beforeAll(async () => {
  t = await testDatabase();
  const hours = [0, 1, 2, 3, 4, 5, 6].map((d) => `('${A}', '${BR}', ${d}, '00:00', '23:59')`).join(', ');
  const role = (user: string, key: string, scope: string | null = null) =>
    `INSERT INTO role_assignments (tenant_id, user_id, role_id, scope_id) SELECT '${A}', '${user}', id, ${scope ? `'${scope}'` : 'NULL'} FROM roles WHERE key = '${key}' AND tenant_id IS NULL;`;
  await t.exec(`
    INSERT INTO tenants (id, slug, name, status) VALUES ('${A}', 'demo-lagos', 'Demo Lagos', 'active');
    INSERT INTO users (id, tenant_id, email, phone_e164, display_name, password_hash) VALUES
      ('${ADMIN}', '${A}', 'admin@a.test', NULL, 'Amaka Admin', '${await hashPassword('old admin password 1')}'),
      ('${OPS}', '${A}', 'ops@a.test', NULL, 'Obi Ops', NULL),
      ('${ADA}', '${A}', NULL, '+2348030000001', 'Ada', NULL), ('${OWNER}', '${A}', NULL, '+2348030000002', 'Owner', NULL),
      ('${R1}', '${A}', NULL, '+2348030000003', NULL, NULL), ('${R2}', '${A}', NULL, '+2348030000004', NULL, NULL),
      ('${PLAT}', '${PLATFORM_TENANT_ID}', 'owner@trekk.test', NULL, NULL, NULL);
    INSERT INTO staff_profiles (user_id, tenant_id, totp_enrolled_at, totp_secret_enc) VALUES ('${OPS}', '${A}', now(), '\\x00');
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
    ${role(ADMIN, 'tenant_super_admin')} ${role(OPS, 'ops_agent')} ${role(OWNER, 'merchant_owner', FOOD)}
  `);
  const db = t.db();
  const limiter = new MemoryRateLimiter();
  app = await createApp(testEnv({ DOJAH_SANDBOX: 'true' }), {
    tenantDirectory: new PgTenantDirectory(db, 0), idempotencyStore: new PgIdempotencyStore(db), sessionStore: new PgSessionStore(db),
    otpStore: new PgOtpStore(db), smsSender: sms, rateLimiter: limiter, userStore: new PgUserStore(db),
    auditWriter: new PgAuditWriter(db), db, clock, routing, paystack: new FakePaystack(), mailer, push, providerFetch: providerFetch.fn,
    identityCheck: new DojahIdentityCheck(async () => null, { appId: 'plat-app', secretKey: 'plat-secret', sandbox: true }, limiter, dojahFetch.fn),
  }, process.env.DEBUG_API ? {} : { logger: false });
  await app.init();
  await mint('admin', ADMIN, ['tenant_super_admin']);
  await mint('ops', OPS, ['ops_agent']);
  await mint('ada', ADA, ['customer']);
  await mint('owner', OWNER, ['merchant_owner'], [FOOD]);
  await mint('r1', R1, ['customer']);
  await mint('r2', R2, ['customer']);
  await mint('platform', PLAT, ['platform_owner'], [], PLATFORM_TENANT_ID);
}, 120_000);

afterAll(async () => {
  await app?.close();
  await t?.close();
});

describe('tenant provider accounts', () => {
  it('Paystack keys are checked with Paystack before saving; live keys are refused on this server', async () => {
    const bad = await as('admin', http().put('/v1/admin/integrations/paystack')).send({ secretKey: 'sk_test_' + 'zz'.repeat(20), publicKey: PUBLIC }).expect(422);
    expect(bad.body.code).toBe('INTEGRATION_REJECTED');
    const live = await as('admin', http().put('/v1/admin/integrations/paystack')).send({ secretKey: 'sk_live_' + 'a1'.repeat(20), publicKey: 'pk_live_' + 'b2'.repeat(20) }).expect(400);
    expect(JSON.stringify(live.body)).toMatch(/Live keys are not accepted on this server/);
    await as('admin', http().put('/v1/admin/integrations/paystack')).send({ secretKey: SECRET, publicKey: PUBLIC }).expect(200);
    const s = (await as('admin', http().get('/v1/admin/integrations')).expect(200)).body;
    expect(s.paystack).toMatchObject({ configured: true, mode: 'test' });
    expect(s.paystack.lastVerifiedAt).not.toBeNull();
  });

  it('Termii and Dojah: checked before saving, sealed, never returned; removing one falls back to the platform account', async () => {
    let s = (await as('admin', http().get('/v1/admin/integrations')).expect(200)).body;
    expect(s.sms).toMatchObject({ provider: 'console', account: 'development' });
    const refused = await as('admin', http().put('/v1/admin/integrations/termii')).send({ apiKey: 'wrong-termii-key', senderId: 'JinoExpress' }).expect(422);
    expect(refused.body).toMatchObject({ code: 'INTEGRATION_REJECTED', detail: 'Invalid API key' });
    await as('admin', http().put('/v1/admin/integrations/termii')).send({ apiKey: 'good-termii-key', senderId: 'JinoExpress', baseUrl: 'https://jino.api.termii.com' }).expect(200);
    expect(providerFetch.calls.at(-1)!.url).toBe('https://jino.api.termii.com/api/get-balance?api_key=good-termii-key');
    await as('admin', http().put('/v1/admin/integrations/termii')).send({ apiKey: 'good-termii-key', senderId: 'way too long sender' }).expect(400);
    await as('admin', http().put('/v1/admin/integrations/termii')).send({ apiKey: 'good-termii-key', senderId: 'Jino', baseUrl: 'https://evil.example.com' }).expect(400);

    await as('admin', http().put('/v1/admin/integrations/dojah')).send({ appId: 'dojah-app-1', secretKey: 'dojah-secret-1', sandbox: true }).expect(200);
    expect(providerFetch.calls.at(-1)).toMatchObject({ url: 'https://sandbox.dojah.io/api/v1/balance', headers: { AppId: 'dojah-app-1', Authorization: 'dojah-secret-1' } });
    s = (await as('admin', http().get('/v1/admin/integrations')).expect(200)).body;
    expect(s.identity).toMatchObject({ provider: 'sandbox', account: 'development' });
    expect(JSON.stringify(s)).not.toMatch(/good-termii-key|dojah-secret-1/);
    const sealed = (await t.query<{ c: string }>(`SELECT encode(ciphertext, 'escape') AS c FROM tenant_secrets WHERE provider = 'termii'`)).rows[0]!.c;
    expect(sealed).not.toContain('good-termii-key');
    const audit = (await t.query<{ a: string }>(`SELECT coalesce(after::text, '') AS a FROM audit_logs WHERE action LIKE 'integration.%'`)).rows.map((r) => r.a).join(' ');
    expect(audit).toContain('JinoExpress');
    expect(audit).not.toMatch(/good-termii-key|dojah-secret-1/);

    await as('admin', http().delete('/v1/admin/integrations/dojah')).expect(200);
    await as('admin', http().delete('/v1/admin/integrations/dojah')).expect(404);
    await as('ops', http().put('/v1/admin/integrations/termii')).send({ apiKey: 'good-termii-key', senderId: 'Jino' }).expect(403);
  });

  it('a test text goes through the tenant\'s SMS sender, 5 per hour', async () => {
    const r = await as('admin', http().post('/v1/admin/integrations/sms/test')).send({ phone: '0803 123 4567' }).expect(200);
    expect(r.body).toEqual({ sent: true, to: expect.stringMatching(/\*/) });
    expect(sms.sent.at(-1)).toMatchObject({ to: '+2348031234567', text: expect.stringMatching(/test message/) });
    for (let i = 0; i < 4; i++) await as('admin', http().post('/v1/admin/integrations/sms/test')).send({ phone: '08031234567' }).expect(200);
    await as('admin', http().post('/v1/admin/integrations/sms/test')).send({ phone: '08031234567' }).expect(429);
  });

  it('the platform owner sees provider health; tenants cannot', async () => {
    const h = (await as('platform', http().get('/v1/platform/health/providers'), 'platform').expect(200)).body;
    expect(h.providers.map((p: { name: string }) => p.name)).toEqual(expect.arrayContaining(['termii-check', 'dojah-check', 'dojah']));
    expect(h.providers.find((p: { name: string }) => p.name === 'termii-check')).toMatchObject({ circuit: 'closed' });
    await as('admin', http().get('/v1/platform/health/providers')).expect(403);
  });
});

describe('address search and bank accounts', () => {
  it('suggests places, gives the pin with "do we deliver there", reverse-geocodes, and limits use per person', async () => {
    const s = (await as('ada', http().get('/v1/geo/places/autocomplete?q=admiralty&sessionToken=sess-abcdefgh')).expect(200)).body;
    expect(s).toEqual({ provider: 'development', data: [{ placeId: 'dev-admiralty-way', primary: 'Admiralty Way', secondary: 'Lekki Phase 1, Lagos' }] });
    const d = (await as('ada', http().get('/v1/geo/places/dev-admiralty-way?sessionToken=sess-abcdefgh')).expect(200)).body;
    expect(d).toMatchObject({ formatted: 'Admiralty Way, Lekki Phase 1, Lagos', delivery: { serviceable: true, zone: { name: 'Lekki Phase 1' } } });
    const far = (await as('ada', http().get('/v1/geo/places/dev-allen-avenue?sessionToken=sess-abcdefgh')).expect(200)).body;
    expect(far.delivery.serviceable).toBe(false);
    expect((await as('ada', http().get('/v1/geo/places/nope?sessionToken=sess-abcdefgh')).expect(404)).body.code).toBe('PLACE_NOT_FOUND');
    const rev = (await as('ada', http().get('/v1/geo/reverse?lat=6.4446&lng=3.4701')).expect(200)).body;
    expect(rev).toMatchObject({ formatted: 'Admiralty Way, Lekki Phase 1, Lagos', delivery: { serviceable: true } });
    await as(null, http().get('/v1/geo/reverse?lat=6.4446&lng=3.4701')).expect(401);
    await as('ada', http().get('/v1/geo/places/autocomplete?q=a&sessionToken=sess-abcdefgh')).expect(400);
    let last = 200;
    for (let i = 0; i < 30 && last === 200; i++) last = (await as('ada', http().get('/v1/geo/reverse?lat=6.44&lng=3.47'))).status;
    expect(last).toBe(429);
  });

  it('lists banks and shows the name on an account before it is saved', async () => {
    expect((await as('owner', http().get('/v1/banks')).expect(200)).body.data).toContainEqual({ name: 'Zenith Bank', code: '057' });
    expect((await as('owner', http().post('/v1/banks/resolve')).send({ bankCode: '058', accountNumber: '0123456789' }).expect(200)).body).toEqual({ accountName: 'ADA LOVELACE' });
    expect((await as('owner', http().post('/v1/banks/resolve')).send({ bankCode: '058', accountNumber: '0000000000' }).expect(422)).body.code).toBe('ACCOUNT_NOT_RESOLVED');
    await as('owner', http().post('/v1/banks/resolve')).send({ bankCode: '058', accountNumber: '123' }).expect(400);
  });
});

describe('staff accounts by email', () => {
  it('invite → email with a single-use link → weak password keeps the link → password chosen → sign in', async () => {
    const r = await as('admin', http().post('/v1/admin/staff')).send({ email: 'Fola@A.test', name: 'Fola Finance', role: 'finance_agent' }).expect(201);
    expect(r.body).toMatchObject({ emailed: true, staff: { email: 'fola@a.test', roles: ['finance_agent'], invitePending: true, authenticator: false } });
    const mail = mailer.sent.at(-1)!;
    expect(mail).toMatchObject({ to: 'fola@a.test', fromName: 'Demo Lagos', subject: "You're invited to Demo Lagos" });
    expect(mail.text).toContain('Amaka Admin has invited you');
    expect(mail.text).toContain(r.body.inviteUrl);
    expect(r.body.inviteUrl).toMatch(/^http:\/\/localhost:3100\/staff\/accept\?tenant=demo-lagos&token=/);
    const token = linkToken(r.body.inviteUrl);
    expect((await t.query(`SELECT 1 FROM auth_tokens WHERE token_hash = '${token}'`)).rows).toHaveLength(0); // stored hashed

    await as('admin', http().post('/v1/admin/staff')).send({ email: 'fola@a.test', name: 'Again', role: 'ops_agent' }).expect(409);
    expect((await as(null, http().post('/v1/auth/invites/accept')).send({ token, password: 'short' }).expect(400)).body.code).toBe('PASSWORD_WEAK');
    await as(null, http().post('/v1/auth/invites/accept')).send({ token, password: 'Green plantain market 2026' }).expect(200);
    expect((await as(null, http().post('/v1/auth/invites/accept')).send({ token, password: 'Green plantain market 2026' }).expect(400)).body.code).toBe('LINK_INVALID');
    await as(null, http().post('/v1/auth/invites/accept'), 'other-tenant').send({ token, password: 'x' }).expect(404);
    await as(null, http().post('/v1/auth/login')).send({ identifier: 'fola@a.test', password: 'Green plantain market 2026' }).expect(200);
    const list = (await as('admin', http().get('/v1/admin/staff')).expect(200)).body.data;
    expect(list.find((s: { email: string }) => s.email === 'fola@a.test')).toMatchObject({ invitePending: false });
    await as('ops', http().get('/v1/admin/staff')).expect(403);

    // Fola leaves: access removed → signed out everywhere, cannot sign in; restored → works again.
    const fola = list.find((s: { email: string }) => s.email === 'fola@a.test');
    const session = (await as(null, http().post('/v1/auth/login')).send({ identifier: 'fola@a.test', password: 'Green plantain market 2026' }).expect(200)).body;
    expect((await as('admin', http().post(`/v1/admin/staff/${fola.id}/access`)).send({ active: false, reason: 'Left the company' }).expect(200)).body.status).toBe('suspended');
    await as(null, http().post('/v1/auth/refresh')).send({ refreshToken: session.refreshToken }).expect(401);
    const refused = await as(null, http().post('/v1/auth/login')).send({ identifier: 'fola@a.test', password: 'Green plantain market 2026' });
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect((await t.query(`SELECT 1 FROM audit_logs WHERE action = 'staff.access_removed' AND entity_id = '${fola.id}' AND reason = 'Left the company'`)).rows).toHaveLength(1);
    expect((await as('admin', http().post(`/v1/admin/staff/${ADMIN}/access`)).send({ active: false, reason: 'Oops' }).expect(409)).body.code).toBe('NOT_ON_YOURSELF');
    await as('admin', http().post(`/v1/admin/staff/${fola.id}/access`)).send({ active: true, reason: 'Came back' }).expect(200);
    await as(null, http().post('/v1/auth/login')).send({ identifier: 'fola@a.test', password: 'Green plantain market 2026' }).expect(200);
  });

  it('an expired invite fails; a resent invite replaces the old link', async () => {
    const r = await as('admin', http().post('/v1/admin/staff')).send({ email: 'sam@a.test', name: 'Sam Support', role: 'support_agent' }).expect(201);
    const first = linkToken(r.body.inviteUrl);
    const again = await as('admin', http().post(`/v1/admin/staff/${r.body.staff.id}/invite`)).expect(200);
    expect((await as(null, http().post('/v1/auth/invites/accept')).send({ token: first, password: 'Blue lagoon ferry ride 26' }).expect(400)).body.code).toBe('LINK_INVALID');
    clock.advance(73 * 3600_000);
    expect((await as(null, http().post('/v1/auth/invites/accept')).send({ token: linkToken(again.body.inviteUrl), password: 'Blue lagoon ferry ride 26' }).expect(400)).body.code).toBe('LINK_INVALID');
  });

  it('forgot password: same answer for unknown emails; the link resets the password once and signs out every device', async () => {
    const before = mailer.sent.length;
    const unknown = await as(null, http().post('/v1/auth/password/forgot')).send({ email: 'nobody@a.test' }).expect(202);
    expect(unknown.body).toEqual({ sent: true });
    expect(mailer.sent.length).toBe(before);

    const session = (await as(null, http().post('/v1/auth/login')).send({ identifier: 'admin@a.test', password: 'old admin password 1' }).expect(200)).body;
    const known = await as(null, http().post('/v1/auth/password/forgot')).send({ email: 'ADMIN@a.test' }).expect(202);
    expect(known.body).toEqual(unknown.body);
    const mail = mailer.sent.at(-1)!;
    expect(mail).toMatchObject({ to: 'admin@a.test', subject: 'Reset your Demo Lagos password' });
    const token = linkToken(mail.text);
    await as(null, http().post('/v1/auth/password/reset')).send({ token, password: 'Amaka new long password 26' }).expect(200);
    await as(null, http().post('/v1/auth/password/reset')).send({ token, password: 'Amaka new long password 27' }).expect(400);
    await as(null, http().post('/v1/auth/refresh')).send({ refreshToken: session.refreshToken }).expect(401);
    await as(null, http().post('/v1/auth/login')).send({ identifier: 'admin@a.test', password: 'old admin password 1' }).expect(401);
    await as(null, http().post('/v1/auth/login')).send({ identifier: 'admin@a.test', password: 'Amaka new long password 26' }).expect(200);
    for (let i = 0; i < 2; i++) await as(null, http().post('/v1/auth/password/forgot')).send({ email: 'admin@a.test' }).expect(202);
    await as(null, http().post('/v1/auth/password/forgot')).send({ email: 'admin@a.test' }).expect(429);
  });

  it('an admin resets a colleague\'s authenticator (not their own); it is audited', async () => {
    expect((await as('admin', http().post(`/v1/admin/staff/${ADMIN}/authenticator/reset`)).send({ reason: 'Lost my phone' }).expect(409)).body.code).toBe('NOT_ON_YOURSELF');
    const r = await as('admin', http().post(`/v1/admin/staff/${OPS}/authenticator/reset`)).send({ reason: 'Obi lost his phone' }).expect(200);
    expect(r.body).toMatchObject({ id: OPS, authenticator: false });
    expect((await t.query(`SELECT 1 FROM audit_logs WHERE action = 'staff.mfa_reset' AND entity_id = '${OPS}' AND reason = 'Obi lost his phone'`)).rows).toHaveLength(1);
    await as('admin', http().post(`/v1/admin/staff/${ADA}/authenticator/reset`)).send({ reason: 'Not staff' }).expect(404);
  });
});

describe('courier identity checks (Dojah)', () => {
  it('a matching name is verified; a different name fails with the reason recorded for ops; nothing from the record is kept', async () => {
    const ok = await as('r1', http().post('/v1/courier/application')).send({ fullName: 'Rider One', cityId: CITY, vehicleType: 'bicycle', nin: '11111111111', bankCode: '058', accountNumber: '1000000001', accountName: 'Rider One' }).expect(201);
    expect(ok.body.kycStatus).toBe('verified');
    const bad = await as('r2', http().post('/v1/courier/application')).send({ fullName: 'Not Chidi', cityId: CITY, vehicleType: 'bicycle', nin: '22222222222', bankCode: '058', accountNumber: '1000000002', accountName: 'Chidi Obi' }).expect(201);
    expect(bad.body.kycStatus).toBe('failed');
    expect((await t.query(`SELECT 1 FROM audit_logs WHERE action = 'courier.applied' AND after->>'kycReason' = 'name_mismatch'`)).rows).toHaveLength(1);
    const lookups = dojahFetch.calls.length;
    await as('r2', http().post('/v1/courier/application')).send({ fullName: 'Chidi Obi', cityId: CITY, vehicleType: 'bicycle', nin: '22222222222', bankCode: '058', accountNumber: '1000000002', accountName: 'Chidi Obi' }).expect(409);
    expect(dojahFetch.calls.length).toBe(lookups); // refused before paying for a lookup
    expect((await t.query(`SELECT 1 FROM couriers WHERE kyc_provider = 'dojah' AND kyc_reference LIKE 'dojah-%'`)).rows).toHaveLength(2);
    await as('admin', http().post(`/v1/admin/couriers/${ok.body.id}/status`)).send({ status: 'approved' }).expect(200);
  });
});

describe('push notifications (outbox publisher)', () => {
  it('store hears of a new order, customer of acceptance, rider of an offer; each once; dead devices are dropped; old events are not announced', async () => {
    await as('ada', http().put('/v1/me/push-token')).send({ pushToken: 'ExponentPushToken[ada-phone-123]', platform: 'android' }).expect(200);
    await as('ada', http().put('/v1/me/push-token')).send({ pushToken: 'ExponentPushToken[Unregistered-old]', platform: 'android' }).expect(200);
    await as('owner', http().put('/v1/me/push-token')).send({ pushToken: 'ExponentPushToken[store-tablet-1]', platform: 'android' }).expect(200);
    await as('owner', http().put('/v1/me/push-token')).send({ pushToken: 'not-a-token', platform: 'android' }).expect(400);
    await mint('r1c', R1, ['courier']);
    await as('r1c', http().put('/v1/me/push-token')).send({ pushToken: 'ExponentPushToken[rider-one-xyz]', platform: 'android' }).expect(200);
    await as('r1c', http().put('/v1/courier/availability')).send({ online: true, location: { lat: 6.4446, lng: 3.4701 } }).expect(200);

    // An event from long ago (backlog): published without notifying.
    await t.exec(`INSERT INTO outbox_events (tenant_id, aggregate_type, aggregate_id, version, type, payload, occurred_at)
      VALUES ('${A}', 'order', gen_random_uuid(), 1, 'order.status_changed', '{"orderId":"${u(999)}","to":"DELIVERED","from":"ORDER_PICKED_UP"}', now() - interval '400 days')`);
    await publish();

    const cart = (await as('ada', http().post('/v1/carts')).send({ branchId: BR }).expect(200)).body;
    await as('ada', http().post(`/v1/carts/${cart.id}/items`)).send({ variantId: J_REG, quantity: 1 }).expect(200);
    const q = await as('ada', http().post(`/v1/carts/${cart.id}/quote`)).send({ addressId: HOME }).expect(201);
    const o = (await as('ada', http().post('/v1/orders')).set('Idempotency-Key', 'push-order-1').send({ quoteId: q.body.id, paymentMethod: 'cod' }).expect(201)).body;
    push.sent.length = 0;
    await publish();
    expect(push.sent).toEqual([expect.objectContaining({ to: 'ExponentPushToken[store-tablet-1]', title: `New order #${o.number}` })]);

    await as('owner', http().post(`/v1/merchant/orders/${o.id}/transition`)).send({ event: 'merchant_accept', prepTimeMin: 10 }).expect(200);
    push.sent.length = 0;
    await publish();
    expect(push.sent.map((m) => [m.to, m.title])).toEqual([
      ['ExponentPushToken[ada-phone-123]', 'Mama Put accepted your order'],
      ['ExponentPushToken[Unregistered-old]', 'Mama Put accepted your order'],
    ]);
    expect((await t.query(`SELECT 1 FROM devices WHERE push_token = 'ExponentPushToken[Unregistered-old]'`)).rows).toHaveLength(0);

    await app.get(DispatchService).tick();
    push.sent.length = 0;
    await publish();
    expect(push.sent).toEqual([expect.objectContaining({ to: 'ExponentPushToken[rider-one-xyz]', title: expect.stringMatching(/^New job: ₦/), data: expect.objectContaining({ screen: 'work' }) })]);

    push.sent.length = 0;
    await t.exec(`UPDATE outbox_events SET published_at = NULL`); // a second worker or a replay
    await publish();
    expect(push.sent).toEqual([]);
    const mine = (await as('ada', http().get('/v1/me/notifications')).expect(200)).body.data;
    expect(mine.map((n: { kind: string }) => n.kind)).toEqual(['order.accepted']);
    expect((await t.query(`SELECT 1 FROM notifications WHERE kind = 'order.delivered'`)).rows).toHaveLength(0);

    // Failure: the push service is down. The failure is logged, the event still counts as handled, nothing crashes.
    push.down = true;
    await as('owner', http().post(`/v1/merchant/orders/${o.id}/transition`)).send({ event: 'merchant_cancel', reason: 'Gas ran out' }).expect(200);
    const r = await publish();
    expect(r.failed).toBeGreaterThan(0);
    expect((await t.query<{ s: string; e: string }>(`SELECT status AS s, error AS e FROM notifications WHERE kind = 'order.cancelled'`)).rows).toEqual([{ s: 'failed', e: 'connect ECONNREFUSED' }]);
    expect((await t.query(`SELECT 1 FROM outbox_events WHERE published_at IS NULL AND type = 'order.status_changed'`)).rows).toHaveLength(0);
    push.down = false;

    // Failure: a malformed event (poison message) is retried, never blocks the others, and is given up after 10 attempts.
    await t.exec(`INSERT INTO outbox_events (tenant_id, aggregate_type, aggregate_id, version, type, payload, occurred_at)
      VALUES ('${A}', 'order', gen_random_uuid(), 1, 'order.status_changed', '{"orderId":"not-a-uuid","to":"DELIVERED"}', '${clock.now().toISOString()}')`);
    for (let i = 0; i < 12; i++) await publish();
    expect((await t.query<{ a: number; p: string | null }>(`SELECT attempts AS a, published_at AS p FROM outbox_events WHERE payload->>'orderId' = 'not-a-uuid'`)).rows).toEqual([{ a: 10, p: null }]);

    await as('ada', http().delete('/v1/me/push-token')).send({ pushToken: 'ExponentPushToken[ada-phone-123]' }).expect(200);
    expect((await t.query(`SELECT 1 FROM devices WHERE push_token = 'ExponentPushToken[ada-phone-123]'`)).rows).toHaveLength(0);
  });
});
