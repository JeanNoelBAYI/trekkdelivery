/**
 * Security (Phase 9): every route in the API contract is called the wrong way, and must refuse before any
 * handler runs. Driven by docs/api/openapi.json, so a new route is covered the day it is added.
 *  - no token on a protected route → 401
 *  - a token from every built-in role that lacks the route's permission → 403
 *  - a token for another tenant → 401/403, never 2xx
 *  - forged, unsigned ("alg: none"), expired and wrong-audience tokens → 401
 *  - public routes never answer 5xx to empty or junk input
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { INestApplication } from '@nestjs/common';
import { SignJWT } from 'jose';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/bootstrap';
import { permissionsForRoles, SYSTEM_ROLES } from '../src/identity/permissions';
import { TokenService } from '../src/identity/token.service';
import { memoryAdapters, TENANT_A, TENANT_B, testEnv } from './fakes';
import { testDatabase, type TestDatabase } from './pg-harness';

type Op = { method: string; path: string; permission: string | null; isPublic: boolean };
const doc = JSON.parse(readFileSync(join(__dirname, '..', '..', '..', 'docs', 'api', 'openapi.json'), 'utf8')) as {
  paths: Record<string, Record<string, { security?: unknown[]; 'x-permission'?: string }>>;
};
const ID = '00000000-0000-4000-8000-0000000000ff';
const ops: Op[] = Object.entries(doc.paths).flatMap(([p, methods]) => Object.entries(methods).map(([m, o]) => ({
  method: m, path: p.replace(/\{[^}]+\}/g, (x) => (x === '{tenant}' ? 'demo-lagos' : x === '{provider}' ? 'termii' : x === '{placeId}' ? 'dev-admiralty-way' : ID)),
  permission: o['x-permission'] ?? null, isPublic: (o.security ?? []).length === 0,
})));
const roles = Object.keys(SYSTEM_ROLES);

let app: INestApplication;
let t: TestDatabase;
const env = testEnv();
const http = () => request(app.getHttpServer());
const call = (op: Op, token?: string, tenant = 'demo-lagos') => {
  const r = (http() as unknown as Record<string, (u: string) => request.Test>)[op.method]!(`/v1${op.path}`).set('X-Tenant', tenant).set('Idempotency-Key', `authz-${Math.random().toString(36).slice(2)}`);
  if (token) r.set('Authorization', `Bearer ${token}`);
  return op.method === 'get' || op.method === 'delete' ? r : r.send({});
};
const tokenFor = async (role: string, tenantId = TENANT_A.id) => (await app.get(TokenService).issueAccess({
  userId: '00000000-0000-4000-8000-0000000000aa', tenantId, sessionId: `s-${role}`, roles: [role], permissions: permissionsForRoles([role]), merchantIds: [],
})).token;

beforeAll(async () => {
  // A real (empty) database: public routes must answer properly, not with a 500.
  t = await testDatabase();
  await t.exec(`INSERT INTO tenants (id, slug, name, status) VALUES ('${TENANT_A.id}', 'demo-lagos', 'Demo Lagos', 'active'), ('${TENANT_B.id}', 'other-co', 'Other', 'active')`);
  app = await createApp(env, memoryAdapters({ db: t.db() }), { logger: false });
  await app.init();
});
afterAll(async () => { await app?.close(); await t?.close(); });

describe('authorization matrix (every route in the contract)', { timeout: 120_000 }, () => {
  it(`covers the whole contract (${ops.length} operations)`, () => {
    expect(ops.length).toBeGreaterThan(120);
    expect(ops.filter((o) => !o.isPublic && !o.permission)).toEqual([]); // every protected route names its permission
  });

  it('protected routes refuse a missing token with 401', async () => {
    const wrong: string[] = [];
    for (const op of ops.filter((o) => !o.isPublic)) {
      const r = await call(op);
      if (r.status !== 401) wrong.push(`${op.method.toUpperCase()} ${op.path} → ${r.status}`);
    }
    expect(wrong).toEqual([]);
  });

  it('every role without the route\'s permission gets 403', async () => {
    const tokens = Object.fromEntries(await Promise.all(roles.map(async (r) => [r, await tokenFor(r)] as const)));
    const wrong: string[] = [];
    let checked = 0;
    for (const op of ops.filter((o) => !o.isPublic && o.permission)) {
      for (const role of roles.filter((r) => !permissionsForRoles([r]).has(op.permission as never))) {
        const r = await call(op, tokens[role]);
        checked += 1;
        if (r.status !== 403) wrong.push(`${role} ${op.method.toUpperCase()} ${op.path} → ${r.status}`);
      }
    }
    expect(wrong).toEqual([]);
    expect(checked).toBeGreaterThan(500);
  });

  it('a token for another tenant never gets through', async () => {
    const other = await tokenFor('tenant_super_admin', TENANT_B.id);
    const wrong: string[] = [];
    for (const op of ops.filter((o) => !o.isPublic)) {
      const r = await call(op, other);
      if (r.status !== 401 && r.status !== 403) wrong.push(`${op.method.toUpperCase()} ${op.path} → ${r.status}`);
    }
    expect(wrong).toEqual([]);
  });

  it('forged, unsigned, expired and wrong-audience tokens are refused', async () => {
    const op = ops.find((o) => o.path === '/me' && o.method === 'get')!;
    const good = await tokenFor('customer');
    const [h, b] = good.split('.');
    const claims = JSON.parse(Buffer.from(b!, 'base64url').toString());
    const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const key = new TextEncoder().encode(env.JWT_ACCESS_SECRET);
    const now = Math.floor(Date.now() / 1000);
    const forged = [
      `${h}.${b64({ ...claims, roles: ['tenant_super_admin'], perms: ['config.manage'] })}.${good.split('.')[2]}`, // payload swapped, old signature
      `${b64({ alg: 'none', typ: 'JWT' })}.${b}.`, // unsigned
      await new SignJWT({ ...claims, exp: now - 60, iat: now - 700 }).setProtectedHeader({ alg: 'HS256' }).sign(key), // expired
      await new SignJWT({ ...claims, aud: 'trekk-platform' }).setProtectedHeader({ alg: 'HS256' }).sign(key), // other audience
      await new SignJWT(claims).setProtectedHeader({ alg: 'HS256' }).sign(new TextEncoder().encode('another-secret-0123456789abcdef')), // other key
      await new SignJWT(claims).setProtectedHeader({ alg: 'HS512' }).sign(key), // other algorithm
      'not-a-token',
    ];
    for (const t of forged) expect((await call(op, t)).status, t.slice(0, 30)).toBe(401);
    expect((await call(op, good)).status).not.toBe(401);
  });

  it('public routes never answer 5xx to empty or junk input', async () => {
    const wrong: string[] = [];
    for (const op of ops.filter((o) => o.isPublic)) {
      for (const body of [{}, { a: 'x'.repeat(5000) }, [] as unknown, 'junk']) {
        const r = await ((http() as unknown as Record<string, (u: string) => request.Test>)[op.method]!(`/v1${op.path}?lat=999&lng=abc`))
          .set('X-Tenant', 'demo-lagos').set('Content-Type', 'application/json').send(typeof body === 'string' ? body : JSON.stringify(body));
        // 503 is an honest "not configured / provider down" answer; 500 would be an unhandled error.
        if (r.status >= 500 && r.status !== 503) wrong.push(`${op.method.toUpperCase()} ${op.path} ${JSON.stringify(body).slice(0, 10)} → ${r.status}`);
      }
    }
    expect(wrong).toEqual([]);
  });
});

describe('security headers and breached passwords', () => {
  it('every API answer carries the protective headers, including errors', async () => {
    for (const r of [await http().get('/v1/health'), await http().get('/v1/me').set('X-Tenant', 'demo-lagos')]) {
      expect(r.headers).toMatchObject({
        'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer',
        'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
      });
      expect(r.headers['x-powered-by']).toBeUndefined();
      expect(r.headers['access-control-allow-origin']).toBeUndefined(); // no CORS
    }
  });

  it('breached passwords are found by hash prefix only (k-anonymity); an outage does not block anyone', async () => {
    const { PwnedPasswords } = await import('../src/identity/breached-passwords');
    const { createHash } = await import('node:crypto');
    const sha = createHash('sha1').update('password123').digest('hex').toUpperCase();
    const asked: string[] = [];
    const ok = new PwnedPasswords(async (url) => {
      asked.push(url);
      return { ok: true, status: 200, text: async () => `0018A45C4D1DEF81644B54AB7F969B88D65:0\r\n${sha.slice(5)}:2254650\r\nFFFFF0000000000000000000000000000000:3` };
    });
    expect(await ok.check('password123')).toBe('breached');
    expect(await ok.check('a much longer passphrase nobody uses 2026')).toBe('ok');
    expect(asked[0]).toBe(`https://api.pwnedpasswords.com/range/${sha.slice(0, 5)}`); // never the password or full hash
    const down = new PwnedPasswords(async () => { throw new Error('ENOTFOUND'); });
    expect(await down.check('password123')).toBe('unknown');
  });
});
