/**
 * The Postgres stores, through Prisma, through RLS, on a real Postgres engine.
 * Same scenarios as the in-memory tests, so the fakes and the real adapters cannot drift.
 */
import { Controller, HttpCode, Post, type INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/bootstrap';
import { MemoryRateLimiter } from '../src/common/rate-limiter';
import { ProblemError } from '../src/common/problem';
import { RequestContextStore, type TenantRef } from '../src/common/request-context';
import type { Db } from '../src/db/db';
import { PgAuditWriter, PgUserStore } from '../src/db/identity-stores';
import { PgIdempotencyStore, PgOtpStore, PgSessionStore, PgTenantDirectory } from '../src/db/stores';
import { Idempotent } from '../src/idempotency/idempotency';
import { Can } from '../src/identity/decorators';
import { OtpService } from '../src/identity/otp.service';
import { permissionsForRoles } from '../src/identity/permissions';
import { REUSE_GRACE_MS, SessionService } from '../src/identity/session.service';
import { TokenService } from '../src/identity/token.service';
import { CapturingSms, Probe, testEnv } from './fakes';
import { testDatabase, type TestDatabase } from './pg-harness';

const A: TenantRef = { id: '00000000-0000-4000-8000-00000000000a', slug: 'demo-lagos', status: 'active' };
const B: TenantRef = { id: '00000000-0000-4000-8000-00000000000b', slug: 'other-co', status: 'active' };
const UA = '10000000-0000-4000-8000-00000000000a';

let pg: TestDatabase;
let db: Db;
const inA = <T>(fn: () => Promise<T>) => RequestContextStore.run({ requestId: 'test', tenant: A }, fn);
const inB = <T>(fn: () => Promise<T>) => RequestContextStore.run({ requestId: 'test', tenant: B }, fn);
const code = async (p: Promise<unknown>) => p.then(() => 'NO_ERROR', (e) => (e instanceof ProblemError ? e.code : Promise.reject(e)));

beforeAll(async () => {
  pg = await testDatabase();
  await pg.exec(`
    INSERT INTO tenants (id, slug, name, status) VALUES
      ('${A.id}', 'demo-lagos', 'Demo Lagos', 'active'), ('${B.id}', 'other-co', 'Other', 'active'),
      ('00000000-0000-4000-8000-00000000000c', 'paused-co', 'Paused', 'suspended');
    INSERT INTO tenant_domains (tenant_id, host, kind) VALUES ('${A.id}', 'order.demo-lagos.test', 'customer');
    INSERT INTO users (id, tenant_id, phone_e164) VALUES ('${UA}', '${A.id}', '+2348031234567');
  `);
  db = pg.db();
}, 60_000);

afterAll(async () => {
  await pg?.close();
});

describe('PgTenantDirectory', () => {
  it('resolves by slug and by host, and returns null for unknowns', async () => {
    const dir = new PgTenantDirectory(db);
    expect(await dir.findBySlug('demo-lagos')).toEqual(A);
    expect(await dir.findByHost('order.demo-lagos.test')).toEqual(A);
    expect(await dir.findBySlug('nope')).toBeNull();
    expect((await dir.findBySlug('paused-co'))?.status).toBe('suspended');
  });
});

describe('PgSessionStore + SessionService', () => {
  const t0 = new Date('2026-12-01T10:00:00Z');
  const later = (ms: number) => new Date(t0.getTime() + ms);

  it('rotates, detects reuse and revokes the family', () => inA(async () => {
    const svc = new SessionService(new PgSessionStore(db), testEnv());
    const first = await svc.start(A.id, UA, 'phone', t0);
    const second = await svc.rotate(first.token, later(1000));
    expect(await code(svc.rotate(first.token, later(2000)))).toBe('REFRESH_CONCURRENT');
    expect(await code(svc.rotate(first.token, later(1000 + REUSE_GRACE_MS + 1)))).toBe('REFRESH_REUSED');
    expect(await code(svc.rotate(second.token, later(60_000)))).toBe('REFRESH_INVALID');
  }));

  it('only one of two concurrent rotations wins', () => inA(async () => {
    const svc = new SessionService(new PgSessionStore(db), testEnv());
    const s = await svc.start(A.id, UA, null, t0);
    const results = await Promise.all([1, 2].map(() => code(svc.rotate(s.token, later(1000)))));
    expect(results.sort()).toEqual(['NO_ERROR', 'REFRESH_CONCURRENT']);
  }));

  it('another tenant cannot see or rotate the session', async () => {
    const svc = new SessionService(new PgSessionStore(db), testEnv());
    const s = await inA(() => svc.start(A.id, UA, null, t0));
    expect(await inB(() => code(svc.rotate(s.token, later(1000))))).toBe('REFRESH_INVALID');
    expect(await inA(() => code(svc.rotate(s.token, later(1000))))).toBe('NO_ERROR');
  });
});

describe('PgOtpStore + OtpService', () => {
  const t0 = new Date('2026-12-01T10:00:00Z');
  it('send, lockout, single use, tenant-bound', () => inA(async () => {
    const sms = new CapturingSms();
    const svc = new OtpService(new PgOtpStore(db), sms, new MemoryRateLimiter(), testEnv());
    await svc.request(A.id, '08051112222', 'login', 'ip', t0);
    const right = sms.lastCode();
    expect(await inB(() => code(svc.verify(B.id, '08051112222', 'login', right, t0)))).toBe('OTP_INVALID');
    expect(await svc.verify(A.id, '08051112222', 'login', right, t0)).toBe('+2348051112222');
    expect(await code(svc.verify(A.id, '08051112222', 'login', right, t0))).toBe('OTP_INVALID');

    await svc.request(A.id, '08051112222', 'login', 'ip', t0);
    const wrong = sms.lastCode() === '000000' ? '111111' : '000000';
    for (let i = 0; i < 4; i++) await code(svc.verify(A.id, '08051112222', 'login', wrong, t0));
    expect(await code(svc.verify(A.id, '08051112222', 'login', wrong, t0))).toBe('OTP_LOCKED');
    expect(await code(svc.verify(A.id, '08051112222', 'login', sms.lastCode(), t0))).toBe('OTP_LOCKED');
  }));
});

describe('PgIdempotencyStore through the full HTTP pipeline', () => {
  let app: INestApplication;
  let token: string;
  let charges = 0;

  @Controller('probe')
  class PayProbe {
    @Post('pay') @Can('order.place') @Idempotent() @HttpCode(201) @Probe('pgPay', 201)
    pay() { charges += 1; return { charge: charges }; }
  }

  beforeAll(async () => {
    app = await createApp(testEnv(), {
      tenantDirectory: new PgTenantDirectory(db),
      idempotencyStore: new PgIdempotencyStore(db),
      sessionStore: new PgSessionStore(db),
      otpStore: new PgOtpStore(db),
      smsSender: new CapturingSms(),
      rateLimiter: new MemoryRateLimiter(),
      userStore: new PgUserStore(db),
      auditWriter: new PgAuditWriter(db),
      db,
      extraControllers: [PayProbe],
    }, { logger: false });
    await app.init();
    token = (await app.get(TokenService).issueAccess({
      userId: UA, tenantId: A.id, sessionId: 's', roles: ['customer'], permissions: permissionsForRoles(['customer']),
    })).token;
  });
  afterAll(() => app?.close());

  const pay = (key: string, body: object, host?: string) => {
    const r = request(app.getHttpServer()).post('/v1/probe/pay').set('Authorization', `Bearer ${token}`).set('Idempotency-Key', key);
    return (host ? r.set('Host', host) : r.set('X-Tenant', 'demo-lagos')).send(body);
  };

  it('charges once for retried requests, including concurrent ones', async () => {
    const first = await pay('pg-key-00001', { amount: 1 }).expect(201);
    const retry = await pay('pg-key-00001', { amount: 1 }).expect(201);
    expect(retry.body).toEqual(first.body);
    expect(retry.headers['idempotent-replayed']).toBe('true');

    const before = charges;
    const burst = await Promise.all([1, 2, 3].map(() => pay('pg-key-00002', { amount: 2 })));
    expect(charges - before).toBe(1);
    expect(burst.filter((r) => r.status === 201)).not.toHaveLength(0);
    expect(burst.every((r) => r.status === 201 || r.body.code === 'IDEMPOTENCY_IN_FLIGHT')).toBe(true);
  });

  it('refuses a reused key with a different body, and resolves tenants by host from the database', async () => {
    expect((await pay('pg-key-00001', { amount: 999 }).expect(422)).body.code).toBe('IDEMPOTENCY_KEY_REUSED');
    await pay('pg-key-00003', { amount: 3 }, 'order.demo-lagos.test').expect(201);
    expect((await request(app.getHttpServer()).post('/v1/probe/pay').set('X-Tenant', 'paused-co').expect(403)).body.code).toBe('TENANT_SUSPENDED');
  });
});
