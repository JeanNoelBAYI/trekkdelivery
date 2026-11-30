import { Body, Controller, Get, HttpCode, Post, type INestApplication } from '@nestjs/common';
import { orderMachine } from '@trekk/domain';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createApp } from '../src/bootstrap';
import { ZodPipe } from '../src/common/zod.pipe';
import { Idempotent } from '../src/idempotency/idempotency';
import { Can, CurrentPrincipal, Public } from '../src/identity/decorators';
import { permissionsForRoles } from '../src/identity/permissions';
import { TokenService } from '../src/identity/token.service';
import type { Principal } from '../src/common/request-context';
import { memoryAdapters, Probe, TENANT_A, TENANT_B, testEnv } from './fakes';

const Body1 = z.object({ amount: z.number().int().positive(), note: z.string().max(10).optional() });

let calls = 0;

@Controller('probe')
class ProbeController {
  @Get('public') @Public() @Probe('pub')
  pub() { return { ok: true }; }

  @Get('mine') @Can('order.read.own') @Probe('mine')
  mine(@CurrentPrincipal() p: Principal) { return { userId: p.userId }; }

  @Get('refund') @Can('refund.issue') @Probe('refund')
  refund() { return { ok: true }; }

  @Post('pay') @Can('order.place') @Idempotent({ required: true }) @HttpCode(201) @Probe('pay', 201)
  pay(@Body(new ZodPipe(Body1)) body: z.infer<typeof Body1>) { calls += 1; return { charged: body.amount, call: calls }; }

  @Post('flaky') @Can('order.place') @Idempotent({ required: true }) @Probe('flaky', 201)
  flaky() { calls += 1; if (calls % 2 === 1) throw new Error('db connection reset (secret detail)'); return { call: calls }; }

  @Post('transition') @Can('order.place') @Probe('transition', 201)
  transition() { return orderMachine.next('DELIVERED', 'merchant_accept', 'merchant'); }

  @Get('boom') @Public() @Probe('boom')
  boom() { throw new Error('password=hunter2 leaked?'); }
}

let app: INestApplication;
let customerToken: string;
let otherTenantToken: string;

async function tokenFor(tenantId: string, roles: string[]) {
  const t = app.get(TokenService);
  return (await t.issueAccess({ userId: 'u-1', tenantId, sessionId: 's-1', roles, permissions: permissionsForRoles(roles) })).token;
}

beforeAll(async () => {
  app = await createApp(testEnv(), memoryAdapters({ extraControllers: [ProbeController] }), { logger: false });
  await app.init();
  customerToken = await tokenFor(TENANT_A.id, ['customer']);
  otherTenantToken = await tokenFor(TENANT_B.id, ['customer']);
});
afterAll(() => app.close());

const http = () => request(app.getHttpServer());
const asA = (r: request.Test) => r.set('X-Tenant', TENANT_A.slug);

describe('tenancy resolution', () => {
  it('health works without a tenant', async () => {
    const r = await http().get('/v1/health').expect(200);
    expect(r.body.status).toBe('ok');
  });
  it('tenant-scoped route without tenant is refused', async () => {
    const r = await http().get('/v1/probe/public').expect(400);
    expect(r.body.code).toBe('TENANT_REQUIRED');
    expect(r.headers['content-type']).toMatch(/application\/problem\+json/);
  });
  it('unknown and malformed X-Tenant are 404', async () => {
    expect((await http().get('/v1/probe/public').set('X-Tenant', 'nope').expect(404)).body.code).toBe('TENANT_UNKNOWN');
    expect((await http().get('/v1/probe/public').set('X-Tenant', '../etc').expect(404)).body.code).toBe('TENANT_UNKNOWN');
  });
  it('suspended tenant is refused', async () => {
    expect((await http().get('/v1/probe/public').set('X-Tenant', 'paused-co').expect(403)).body.code).toBe('TENANT_SUSPENDED');
  });
  it('resolves the tenant from a white-label host', async () => {
    await http().get('/v1/probe/public').set('Host', 'order.demo-lagos.test').expect(200);
  });
  it('echoes a safe request id and replaces an unsafe one', async () => {
    const ok = await asA(http().get('/v1/probe/public').set('X-Request-Id', 'abc12345-req')).expect(200);
    expect(ok.headers['x-request-id']).toBe('abc12345-req');
    const bad = await asA(http().get('/v1/probe/public').set('X-Request-Id', '<script>')).expect(200);
    expect(bad.headers['x-request-id']).not.toBe('<script>');
  });
});

describe('tenant profile', () => {
  it('is public, tenant-scoped and passes through only safe branding values', async () => {
    const r = await asA(http().get('/v1/tenant')).expect(200);
    expect(r.body).toEqual({ slug: 'demo-lagos', name: 'Demo Lagos', branding: { primaryColor: '#F68B1E', logoUrl: null } });
    await http().get('/v1/tenant').expect(400);
  });
});

describe('authentication and permissions', () => {
  it('401 without a token', async () => {
    expect((await asA(http().get('/v1/probe/mine')).expect(401)).body.code).toBe('UNAUTHENTICATED');
  });
  it('401 with a garbage or tampered token', async () => {
    await asA(http().get('/v1/probe/mine').set('Authorization', 'Bearer not.a.jwt')).expect(401);
    const [h, p, s] = customerToken.split('.');
    const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(p!, 'base64url').toString()), perms: ['refund.issue'] })).toString('base64url');
    await asA(http().get('/v1/probe/refund').set('Authorization', `Bearer ${h}.${forged}.${s}`)).expect(401);
  });
  it('a token from another tenant cannot be used here', async () => {
    const r = await asA(http().get('/v1/probe/mine').set('Authorization', `Bearer ${otherTenantToken}`)).expect(403);
    expect(r.body.code).toBe('TENANT_MISMATCH');
  });
  it('allows the permitted route and exposes the principal', async () => {
    const r = await asA(http().get('/v1/probe/mine').set('Authorization', `Bearer ${customerToken}`)).expect(200);
    expect(r.body.userId).toBe('u-1');
  });
  it('403 when the role lacks the permission', async () => {
    expect((await asA(http().get('/v1/probe/refund').set('Authorization', `Bearer ${customerToken}`)).expect(403)).body.code).toBe('FORBIDDEN');
    const finance = await tokenFor(TENANT_A.id, ['finance_agent']);
    await asA(http().get('/v1/probe/refund').set('Authorization', `Bearer ${finance}`)).expect(200);
  });
});

describe('errors', () => {
  it('500s never leak internals', async () => {
    const r = await asA(http().get('/v1/probe/boom')).expect(500);
    expect(r.body.code).toBe('INTERNAL');
    expect(JSON.stringify(r.body)).not.toContain('hunter2');
    expect(r.body.requestId).toBeTruthy();
  });
  it('validation errors list the fields', async () => {
    const r = await asA(http().post('/v1/probe/pay').set('Authorization', `Bearer ${customerToken}`).set('Idempotency-Key', 'val-key-0001'))
      .send({ amount: -5 }).expect(400);
    expect(r.body.code).toBe('VALIDATION_FAILED');
    expect(r.body.errors[0].path).toBe('amount');
  });
  it('domain state-machine errors map to 409 with their stable code', async () => {
    const r = await asA(http().post('/v1/probe/transition').set('Authorization', `Bearer ${customerToken}`)).expect(409);
    expect(r.body.code).toBe('ORDER_INVALID_TRANSITION');
  });
  it('unknown routes are problem+json 404', async () => {
    const r = await asA(http().get('/v1/nowhere')).expect(404);
    expect(r.body.code).toBe('NOT_FOUND');
  });
});

describe('idempotency', () => {
  const pay = (key: string | null, body: object) => {
    const r = asA(http().post('/v1/probe/pay').set('Authorization', `Bearer ${customerToken}`));
    return (key ? r.set('Idempotency-Key', key) : r).send(body);
  };

  it('requires the header on required routes', async () => {
    expect((await pay(null, { amount: 100 }).expect(400)).body.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
    expect((await pay('short', { amount: 100 }).expect(400)).body.code).toBe('IDEMPOTENCY_KEY_INVALID');
  });
  it('replays the first response instead of running twice', async () => {
    const first = await pay('pay-key-0001', { amount: 500 }).expect(201);
    const second = await pay('pay-key-0001', { note: undefined, amount: 500 }).expect(201);
    expect(second.body).toEqual(first.body);
    expect(second.headers['idempotent-replayed']).toBe('true');
  });
  it('refuses the same key with a different body', async () => {
    await pay('pay-key-0002', { amount: 500 }).expect(201);
    expect((await pay('pay-key-0002', { amount: 501 }).expect(422)).body.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });
  it('replays client errors but releases the key after a server error', async () => {
    await pay('pay-key-0003', { amount: 0 }).expect(400);
    const again = await pay('pay-key-0003', { amount: 0 }).expect(400);
    expect(again.headers['idempotent-replayed']).toBe('true');

    calls = 0;
    const flaky = () => asA(http().post('/v1/probe/flaky').set('Authorization', `Bearer ${customerToken}`).set('Idempotency-Key', 'flaky-key-01')).send({});
    await flaky().expect(500);
    const ok = await flaky().expect(201);
    expect(ok.body.call).toBe(2);
  });
});

describe('route permission audit', () => {
  it('refuses to boot when a route declares no permission', async () => {
    @Controller('leaky')
    class Leaky {
      @Get() open() { return 'oops'; }
    }
    await expect(createApp(testEnv(), memoryAdapters({ extraControllers: [Leaky] }), { logger: false }))
      .rejects.toThrow(/Leaky.open: declares neither @Public nor @Can/);
  });
});
