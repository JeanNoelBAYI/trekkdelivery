/**
 * Failure scenarios (Phase 9): what customers and staff see when a dependency breaks. Each answer must be a
 * clear, typed problem (never a 500), unaffected features must keep working, and nothing may be half-written.
 * Scenarios covered elsewhere: Paystack down at checkout and declined cards (orders-http), duplicate and late
 * webhooks (orders-http), simultaneous offer accepts (dispatch-http), push service down and poison outbox events
 * (integrations), provider timeouts/circuit breaker (integrations), unbalanced ledger refused at commit (ledger).
 */
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/bootstrap';
import { ProviderHttp, ProviderUnavailable, type FetchLike } from '../src/common/provider-http';
import { FailClosedRateLimiter, MemoryRateLimiter, type RateLimiter } from '../src/common/rate-limiter';
import { PgAuditWriter, PgUserStore } from '../src/db/identity-stores';
import { PgIdempotencyStore, PgOtpStore, PgSessionStore, PgTenantDirectory } from '../src/db/stores';
import { lifecycle } from '../src/health/lifecycle';
import { permissionsForRoles } from '../src/identity/permissions';
import { TokenService } from '../src/identity/token.service';
import type { Mailer } from '../src/integrations/mailer';
import { EmailProblems } from '../src/integrations/mailer';
import { TermiiSmsSender } from '../src/integrations/sms';
import { testEnv } from './fakes';
import { testDatabase, type TestDatabase } from './pg-harness';

const A = '00000000-0000-4000-8000-00000000000a';
const ADMIN = '76000000-0000-4000-8000-000000000001';

/** A switchable outage for each dependency. */
const outage = { redis: false, smsHttp: false, smtp: false, redisPing: true };
class FlakyLimiter implements RateLimiter {
  private readonly inner = new MemoryRateLimiter();
  async hit(k: string, l: number, w: number, now?: Date) {
    if (outage.redis) throw new Error('connect ECONNREFUSED 127.0.0.1:6379');
    return this.inner.hit(k, l, w, now);
  }
}
const smsFetch: FetchLike = async () => {
  if (outage.smsHttp) throw new Error('getaddrinfo ENOTFOUND v3.api.termii.com');
  return { ok: true, status: 200, text: async () => JSON.stringify({ code: 'ok', message_id: 'm', balance: 1 }) };
};
const mailer: Mailer & { sent: number } = {
  sent: 0,
  async send() {
    if (outage.smtp) throw EmailProblems.unavailable('connect ETIMEDOUT smtp.example.com:587');
    this.sent += 1;
    return { id: 'x' };
  },
};

let t: TestDatabase;
let app: INestApplication;
let admin: string;
const http = () => request(app.getHttpServer());

beforeAll(async () => {
  t = await testDatabase();
  await t.exec(`
    INSERT INTO tenants (id, slug, name, status) VALUES ('${A}', 'demo-lagos', 'Demo Lagos', 'active');
    INSERT INTO users (id, tenant_id, email, display_name) VALUES ('${ADMIN}', '${A}', 'admin@a.test', 'Admin');
    INSERT INTO role_assignments (tenant_id, user_id, role_id) SELECT '${A}', '${ADMIN}', id FROM roles WHERE key = 'tenant_super_admin' AND tenant_id IS NULL;
  `);
  const db = t.db();
  const limiter = new FailClosedRateLimiter(new FlakyLimiter());
  app = await createApp(testEnv(), {
    tenantDirectory: new PgTenantDirectory(db, 0), idempotencyStore: new PgIdempotencyStore(db), sessionStore: new PgSessionStore(db),
    otpStore: new PgOtpStore(db), rateLimiter: limiter, userStore: new PgUserStore(db), auditWriter: new PgAuditWriter(db), db,
    smsSender: new TermiiSmsSender(async () => null, { apiKey: 'k', senderId: 'Trekk' }, limiter, smsFetch),
    mailer, readinessChecks: { redis: async () => outage.redisPing },
  }, process.env.DEBUG_API ? {} : { logger: false });
  await app.init();
  admin = (await app.get(TokenService).issueAccess({ userId: ADMIN, tenantId: A, sessionId: 's-admin', roles: ['tenant_super_admin'], permissions: permissionsForRoles(['tenant_super_admin']), merchantIds: [] })).token;
}, 120_000);
afterAll(async () => {
  lifecycle.draining = false;
  await app?.close();
  await t?.close();
});

describe('failure scenarios', () => {
  it('Redis down: sign-in codes fail closed with a clear 503; everything not rate-limited keeps working', async () => {
    outage.redis = true;
    const r = await http().post('/v1/auth/otp/request').set('X-Tenant', 'demo-lagos').send({ phone: '08031234567' });
    expect([r.status, r.body.code]).toEqual([503, 'TEMPORARILY_UNAVAILABLE']);
    await http().get('/v1/tenant').set('X-Tenant', 'demo-lagos').expect(200);
    await http().get('/v1/admin/staff').set('X-Tenant', 'demo-lagos').set('Authorization', `Bearer ${admin}`).expect(200);
    outage.redis = false;
    await http().post('/v1/auth/otp/request').set('X-Tenant', 'demo-lagos').send({ phone: '08031234567' }).expect(202);
  });

  it('readiness: up only when the database and Redis answer, and 503 while draining for shutdown', async () => {
    expect((await http().get('/v1/health/ready').expect(200)).body).toEqual({ status: 'ready', checks: { database: 'up', redis: 'up' } });
    outage.redisPing = false;
    const down = await http().get('/v1/health/ready').expect(503);
    expect(down.body).toMatchObject({ code: 'NOT_READY', detail: 'down: redis' });
    await http().get('/v1/health').expect(200); // liveness is unaffected: do not restart the process for a Redis outage
    outage.redisPing = true;
    lifecycle.draining = true;
    expect((await http().get('/v1/health/ready').expect(503)).body.detail).toBe('draining');
    await http().get('/v1/tenant').set('X-Tenant', 'demo-lagos').expect(200); // in-flight traffic still served while draining
    lifecycle.draining = false;
  });

  it('SMS provider unreachable: the customer is told to try again (503), not a 500; it works once Termii is back', async () => {
    outage.smsHttp = true;
    const r = await http().post('/v1/auth/otp/request').set('X-Tenant', 'demo-lagos').send({ phone: '08039876543' });
    expect([r.status, r.body.code]).toEqual([503, 'SMS_UNAVAILABLE']);
    outage.smsHttp = false;
    await http().post('/v1/auth/otp/request').set('X-Tenant', 'demo-lagos').send({ phone: '08039876543' }).expect(202);
  });

  it('email down: an invitation is still created and its link handed to the admin; "forgot password" answers as usual', async () => {
    outage.smtp = true;
    const r = await http().post('/v1/admin/staff').set('X-Tenant', 'demo-lagos').set('Authorization', `Bearer ${admin}`)
      .send({ email: 'new@a.test', name: 'New Person', role: 'ops_agent' }).expect(201);
    expect(r.body).toMatchObject({ emailed: false, inviteUrl: expect.stringMatching(/token=/) });
    await http().post('/v1/auth/password/forgot').set('X-Tenant', 'demo-lagos').send({ email: 'admin@a.test' }).expect(202);
    outage.smtp = false;
  });

  it('a provider that hangs is cut off at its timeout instead of holding the request', async () => {
    const hang: FetchLike = (_u, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'TimeoutError' }))));
    const started = Date.now();
    await expect(new ProviderHttp('t-hang', { fetchFn: hang, timeoutMs: 150, retries: 1, sleep: async () => {} }).request('https://x.test', { safeToRetry: true }))
      .rejects.toMatchObject({ reason: 'timed out' } satisfies Partial<ProviderUnavailable>);
    expect(Date.now() - started).toBeLessThan(1500);
  });
});
