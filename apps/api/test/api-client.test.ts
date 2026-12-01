/**
 * @trekk/api-client against the real API over HTTP (real fetch, real server on a random port).
 * Proves the generated types match the server and the client's session handling works.
 */
import type { INestApplication } from '@nestjs/common';
import { ApiError, createTrekkClient, isApiError, memoryTokenStore, type Tokens } from '@trekk/api-client';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/bootstrap';
import { MemoryRateLimiter } from '../src/common/rate-limiter';
import { PgAuditWriter, PgUserStore } from '../src/db/identity-stores';
import { PgIdempotencyStore, PgOtpStore, PgSessionStore, PgTenantDirectory } from '../src/db/stores';
import { CapturingSms, testEnv } from './fakes';
import { testDatabase, type TestDatabase } from './pg-harness';

let t: TestDatabase;
let app: INestApplication;
let origin: string;
const sms = new CapturingSms();

beforeAll(async () => {
  t = await testDatabase();
  await t.exec(`INSERT INTO tenants (slug, name, status) VALUES ('demo-lagos', 'Demo Lagos', 'active')`);
  const db = t.db();
  app = await createApp(testEnv(), {
    tenantDirectory: new PgTenantDirectory(db), idempotencyStore: new PgIdempotencyStore(db),
    sessionStore: new PgSessionStore(db), otpStore: new PgOtpStore(db), smsSender: sms,
    rateLimiter: new MemoryRateLimiter(), userStore: new PgUserStore(db), auditWriter: new PgAuditWriter(db),
    db: db,
  }, { logger: false });
  await app.listen(0, '127.0.0.1');
  origin = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
}, 60_000);

afterAll(async () => {
  await app?.close();
  await t?.close();
});

/** Wraps fetch to record every request the client sends. */
function recordingFetch() {
  const sent: Array<{ method: string; path: string; headers: Headers }> = [];
  const fetchFn = async (req: Request) => {
    sent.push({ method: req.method, path: new URL(req.url).pathname, headers: new Headers(req.headers) });
    return fetch(req);
  };
  return { sent, fetchFn };
}

async function signedInClient(phone: string, extra: Partial<Parameters<typeof createTrekkClient>[0]> = {}) {
  const tokens = memoryTokenStore();
  const rec = recordingFetch();
  const client = createTrekkClient({ baseUrl: origin, tenant: 'demo-lagos', tokens, fetch: rec.fetchFn, ...extra });
  await client.auth.requestOtp(phone);
  const session = await client.auth.verifyOtp(phone, sms.lastCode(), 'client-test');
  return { client, tokens, session, sent: rec.sent };
}

/** Replaces the stored access token with an invalid one, as if it had expired. */
async function expireAccess(tokens: ReturnType<typeof memoryTokenStore>) {
  const cur = (await tokens.get())!;
  await tokens.set({ ...cur, accessToken: 'expired.or.garbage' } satisfies Tokens);
}

describe('@trekk/api-client', () => {
  it('signs in with OTP and makes typed calls', async () => {
    const { client, session } = await signedInClient('08036660001');
    expect(session.user.roles).toEqual(['customer']);
    const me = await client.call(client.api.GET('/me'));
    expect(me.phone).toBe('+2348036660001'); // `me` is typed as PublicUser
    const updated = await client.call(client.api.PATCH('/me', { body: { displayName: 'Typed Client' } }));
    expect(updated.displayName).toBe('Typed Client');
  });

  it('surfaces problem+json as ApiError with the stable code', async () => {
    const client = createTrekkClient({ baseUrl: origin, tenant: 'demo-lagos' });
    const err = await client.auth.requestOtp('12').catch((e: unknown) => e);
    expect(isApiError(err, 'VALIDATION_FAILED')).toBe(true);
    expect((err as ApiError).problem.errors?.[0]?.path).toBe('phone');
    const wrongTenant = createTrekkClient({ baseUrl: origin, tenant: 'nope' });
    expect(isApiError(await wrongTenant.auth.requestOtp('08036660009').catch((e) => e), 'TENANT_UNKNOWN')).toBe(true);
  });

  it('refreshes an expired access token once and retries, keeping the same Idempotency-Key', async () => {
    const { client, tokens, sent } = await signedInClient('08036660002');
    const before = (await tokens.get())!;
    await expireAccess(tokens);
    sent.length = 0;

    const me = await client.call(client.api.PATCH('/me', { body: { locale: 'yo' } }));
    expect(me.locale).toBe('yo');
    expect(sent.map((s) => `${s.method} ${s.path}`)).toEqual(['PATCH /v1/me', 'POST /v1/auth/refresh', 'PATCH /v1/me']);
    const [first, , retry] = sent;
    expect(first!.headers.get('Idempotency-Key')).toBeTruthy();
    expect(retry!.headers.get('Idempotency-Key')).toBe(first!.headers.get('Idempotency-Key'));
    expect(retry!.headers.get('X-Tenant')).toBe('demo-lagos');
    expect((await tokens.get())!.refreshToken).not.toBe(before.refreshToken); // rotated and stored
  });

  it('shares one refresh between concurrent calls', async () => {
    const { client, tokens, sent } = await signedInClient('08036660003');
    await expireAccess(tokens);
    sent.length = 0;
    const results = await Promise.all([1, 2, 3, 4].map(() => client.call(client.api.GET('/me'))));
    expect(results.every((r) => r.phone === '+2348036660003')).toBe(true);
    expect(sent.filter((s) => s.path === '/v1/auth/refresh')).toHaveLength(1);
  });

  it('when the login is gone: clears tokens, reports once, and the call fails as UNAUTHENTICATED', async () => {
    const onSessionExpired = vi.fn();
    const { client, tokens } = await signedInClient('08036660004', { onSessionExpired });
    const stolen = (await tokens.get())!;
    // The login is revoked elsewhere (another device signed it out).
    const other = createTrekkClient({ baseUrl: origin, tenant: 'demo-lagos', tokens: memoryTokenStore(stolen) });
    await other.auth.logout();
    await expireAccess(tokens);

    const err = await client.call(client.api.GET('/me')).catch((e: unknown) => e);
    expect(isApiError(err, 'UNAUTHENTICATED')).toBe(true);
    expect(onSessionExpired).toHaveBeenCalledTimes(1);
    expect(await tokens.get()).toBeNull();
  });

  it('logout forgets tokens locally even if the server call fails', async () => {
    const { client, tokens } = await signedInClient('08036660005');
    await expireAccess(tokens);
    const broken = createTrekkClient({ baseUrl: 'http://127.0.0.1:9', tenant: 'demo-lagos', tokens });
    await broken.auth.logout().catch(() => undefined);
    expect(await tokens.get()).toBeNull();
    expect(await client.auth.isSignedIn()).toBe(false);
  });
});
