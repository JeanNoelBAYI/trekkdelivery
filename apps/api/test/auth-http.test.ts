/**
 * Auth endpoints end to end: HTTP → guards → services → Prisma → RLS → Postgres.
 * PGlite by default; set TEST_DATABASE_URL to run on a real server.
 */
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/bootstrap';
import { MemoryRateLimiter } from '../src/common/rate-limiter';
import { PgAuditWriter, PgUserStore } from '../src/db/identity-stores';
import { PgIdempotencyStore, PgOtpStore, PgSessionStore, PgTenantDirectory } from '../src/db/stores';
import { base32Decode, hashPassword, hotp, totpStep } from '../src/identity/crypto';
import { CapturingSms, testEnv } from './fakes';
import { testDatabase, type TestDatabase } from './pg-harness';

const A = '00000000-0000-4000-8000-00000000000a';
const B = '00000000-0000-4000-8000-00000000000b';
const OPS = '30000000-0000-4000-8000-0000000000a1';
const MERCHANT = '40000000-0000-4000-8000-0000000000a1';
const STAFF_PASSWORD = 'night shift at ikeja hub';

let t: TestDatabase;
let app: INestApplication;
let sms: CapturingSms;

const http = () => request(app.getHttpServer());
const inA = (r: request.Test) => r.set('X-Tenant', 'demo-lagos');
const bearer = (r: request.Test, token: string) => r.set('Authorization', `Bearer ${token}`);

async function otpLogin(phone: string, tenant = 'demo-lagos', deviceId?: string) {
  await http().post('/v1/auth/otp/request').set('X-Tenant', tenant).send({ phone }).expect(202);
  const res = await http().post('/v1/auth/otp/verify').set('X-Tenant', tenant).send({ phone, code: sms.lastCode(), deviceId });
  expect(res.status).toBe(200);
  return res.body as { accessToken: string; refreshToken: string; user: { id: string; roles: string[] } } & Record<string, unknown>;
}

beforeAll(async () => {
  t = await testDatabase();
  const staffHash = await hashPassword(STAFF_PASSWORD);
  await t.exec(`
    INSERT INTO tenants (id, slug, name, status) VALUES
      ('${A}', 'demo-lagos', 'Demo Lagos', 'active'), ('${B}', 'other-co', 'Other Co', 'active');
    INSERT INTO users (id, tenant_id, email, password_hash, display_name) VALUES
      ('${OPS}', '${A}', 'Ops.Lead@demo.test', '${staffHash}', 'Ops Lead');
    INSERT INTO role_assignments (tenant_id, user_id, role_id)
      SELECT '${A}', '${OPS}', id FROM roles WHERE tenant_id IS NULL AND key IN ('ops_agent', 'customer');
  `);
  const db = t.db();
  sms = new CapturingSms();
  app = await createApp(testEnv(), {
    tenantDirectory: new PgTenantDirectory(db),
    idempotencyStore: new PgIdempotencyStore(db),
    sessionStore: new PgSessionStore(db),
    otpStore: new PgOtpStore(db),
    smsSender: sms,
    rateLimiter: new MemoryRateLimiter(),
    userStore: new PgUserStore(db),
    auditWriter: new PgAuditWriter(db),
    db: db,
  }, { logger: false });
  await app.init();
}, 60_000);

afterAll(async () => {
  await app?.close();
  await t?.close();
});

describe('phone OTP sign-up and sign-in', () => {
  it('first verification creates a customer; the next one signs the same person in', async () => {
    const first = await otpLogin('0803 555 0101');
    expect(first.user.roles).toEqual(['customer']);
    expect(first).toMatchObject({ tokenType: 'Bearer', mfaEnrollmentRequired: false, withheldRoles: [] });
    const again = await otpLogin('+2348035550101');
    expect(again.user.id).toBe(first.user.id);

    const me = await bearer(inA(http().get('/v1/me')), first.accessToken).expect(200);
    expect(me.body).toMatchObject({ phone: '+2348035550101', phoneVerified: true, hasPassword: false, roles: ['customer'] });

    const audit = await t.query<{ action: string; actor_type: string }>(`SELECT action, actor_type FROM audit_logs WHERE tenant_id = $1 AND actor_id = $2 ORDER BY id`, [A, first.user.id]);
    expect(audit.rows.map((r) => `${r.action}:${r.actor_type}`)).toEqual(['user.registered:customer', 'auth.login.otp:customer', 'auth.login.otp:customer']);
  });

  it('a wrong code is refused and nothing is created', async () => {
    await inA(http().post('/v1/auth/otp/request')).send({ phone: '08035550102' }).expect(202);
    const wrong = sms.lastCode() === '000000' ? '111111' : '000000';
    const r = await inA(http().post('/v1/auth/otp/verify')).send({ phone: '08035550102', code: wrong }).expect(400);
    expect(r.body.code).toBe('OTP_INVALID');
    expect((await t.query(`SELECT 1 FROM users WHERE phone_e164 = '+2348035550102'`)).rows).toHaveLength(0);
  });

  it('the same number in another tenant is a different account', async () => {
    const a = await otpLogin('08035550103');
    const b = await otpLogin('08035550103', 'other-co');
    expect(b.user.id).not.toBe(a.user.id);
  });

  it('validates input', async () => {
    const r = await inA(http().post('/v1/auth/otp/verify')).send({ phone: '0803', code: '12' }).expect(400);
    expect(r.body.errors.map((e: { path: string }) => e.path).sort()).toEqual(['code', 'phone']);
  });
});

describe('sessions', () => {
  it('refresh rotates; replaying the old token right away is a retry race', async () => {
    const s = await otpLogin('08035550201');
    const next = await inA(http().post('/v1/auth/refresh')).send({ refreshToken: s.refreshToken }).expect(200);
    expect(next.body.refreshToken).not.toBe(s.refreshToken);
    expect(next.body.user.roles).toEqual(['customer']);
    expect((await inA(http().post('/v1/auth/refresh')).send({ refreshToken: s.refreshToken }).expect(409)).body.code).toBe('REFRESH_CONCURRENT');
  });

  it('tokens are bound to their tenant', async () => {
    const s = await otpLogin('08035550202');
    expect((await bearer(http().get('/v1/me').set('X-Tenant', 'other-co'), s.accessToken).expect(403)).body.code).toBe('TENANT_MISMATCH');
    expect((await http().post('/v1/auth/refresh').set('X-Tenant', 'other-co').send({ refreshToken: s.refreshToken }).expect(401)).body.code).toBe('REFRESH_INVALID');
  });

  it('lists devices, revokes another device, and refuses other people\'s sessions', async () => {
    const phone = await otpLogin('08035550203', 'demo-lagos', 'pixel-7');
    const laptop = await otpLogin('08035550203', 'demo-lagos', 'web-chrome');
    const list = await bearer(inA(http().get('/v1/auth/sessions')), phone.accessToken).expect(200);
    expect(list.body.data).toHaveLength(2);
    const other = list.body.data.find((s: { current: boolean }) => !s.current);
    expect(other.deviceId).toBe('web-chrome');

    await bearer(inA(http().delete(`/v1/auth/sessions/${other.id}`)), phone.accessToken).expect(204);
    await inA(http().post('/v1/auth/refresh')).send({ refreshToken: laptop.refreshToken }).expect(401);

    const stranger = await otpLogin('08035550204');
    const strangers = await bearer(inA(http().get('/v1/auth/sessions')), stranger.accessToken).expect(200);
    await bearer(inA(http().delete(`/v1/auth/sessions/${strangers.body.data[0].id}`)), phone.accessToken).expect(404);
    await bearer(inA(http().delete('/v1/auth/sessions/not-a-uuid')), phone.accessToken).expect(400);
  });

  it('logout ends the session', async () => {
    const s = await otpLogin('08035550205');
    await bearer(inA(http().post('/v1/auth/logout')), s.accessToken).expect(204);
    await inA(http().post('/v1/auth/refresh')).send({ refreshToken: s.refreshToken }).expect(401);
  });

  it('a suspended account cannot refresh or sign in, and its session is revoked', async () => {
    const s = await otpLogin('08035550206');
    await t.exec(`UPDATE users SET status = 'suspended' WHERE id = '${s.user.id}'`);
    expect((await inA(http().post('/v1/auth/refresh')).send({ refreshToken: s.refreshToken }).expect(403)).body.code).toBe('ACCOUNT_SUSPENDED');
    await inA(http().post('/v1/auth/otp/request')).send({ phone: '08035550206' }).expect(202);
    expect((await inA(http().post('/v1/auth/otp/verify')).send({ phone: '08035550206', code: sms.lastCode() }).expect(403)).body.code).toBe('ACCOUNT_SUSPENDED');
    const revoked = await t.query<{ n: number }>(`SELECT count(*)::int AS n FROM sessions WHERE user_id = $1 AND revoked_at IS NULL`, [s.user.id]);
    expect(revoked.rows[0]!.n).toBe(0);
  });
});

describe('profile and password', () => {
  it('updates allowed fields only (no mass assignment)', async () => {
    const s = await otpLogin('08035550301');
    const r = await bearer(inA(http().patch('/v1/me')), s.accessToken).send({ displayName: 'Adaeze', locale: 'yo' }).expect(200);
    expect(r.body).toMatchObject({ displayName: 'Adaeze', locale: 'yo' });
    await bearer(inA(http().patch('/v1/me')), s.accessToken).send({ status: 'active' }).expect(400);
    await bearer(inA(http().patch('/v1/me')), s.accessToken).send({ displayName: 'X', roles: ['tenant_super_admin'] }).expect(400);
  });

  it('sets a first password, then logs in with phone + password; changing it signs out other devices', async () => {
    const device1 = await otpLogin('08035550302', 'demo-lagos', 'phone-1');
    const device2 = await otpLogin('08035550302', 'demo-lagos', 'phone-2');
    const weak = await bearer(inA(http().post('/v1/me/password')), device1.accessToken).send({ newPassword: 'short' }).expect(400);
    expect(weak.body.errors[0].path).toBe('newPassword');
    await bearer(inA(http().post('/v1/me/password')), device1.accessToken).send({ newPassword: 'jollof rice on sunday' }).expect(204);

    await inA(http().post('/v1/auth/refresh')).send({ refreshToken: device2.refreshToken }).expect(401); // signed out
    await inA(http().post('/v1/auth/refresh')).send({ refreshToken: device1.refreshToken }).expect(200); // kept

    const login = await inA(http().post('/v1/auth/login')).send({ identifier: '0803 555 0302', password: 'jollof rice on sunday' }).expect(200);
    expect(login.body.user.hasPassword).toBe(true);

    const change = await bearer(inA(http().post('/v1/me/password')), login.body.accessToken).send({ currentPassword: 'wrong guess here', newPassword: 'a whole new phrase' }).expect(400);
    expect(change.body.code).toBe('CURRENT_PASSWORD_INVALID');
  });

  it('wrong password and unknown account look identical', async () => {
    const wrong = await inA(http().post('/v1/auth/login')).send({ identifier: 'ops.lead@demo.test', password: 'not it at all' }).expect(401);
    const unknown = await inA(http().post('/v1/auth/login')).send({ identifier: 'nobody@demo.test', password: 'not it at all' }).expect(401);
    expect(wrong.body.code).toBe('INVALID_CREDENTIALS');
    expect({ ...unknown.body, instance: '', requestId: '' }).toEqual({ ...wrong.body, instance: '', requestId: '' });
  });

  it('locks an identifier after 5 attempts in 15 minutes', async () => {
    for (let i = 0; i < 5; i++) await inA(http().post('/v1/auth/login')).send({ identifier: 'brute@demo.test', password: `guess number ${i}` }).expect(401);
    const r = await inA(http().post('/v1/auth/login')).send({ identifier: 'BRUTE@demo.test', password: 'guess number 6' }).expect(429);
    expect(Number(r.headers['retry-after'])).toBeGreaterThan(800);
  });
});

describe('staff: password + authenticator (TOTP)', () => {
  it('withholds staff roles until MFA, enrols, then requires the code at every login', async () => {
    // 1. Password only: signed in, but without ops powers.
    const pw = await inA(http().post('/v1/auth/login')).send({ identifier: 'OPS.LEAD@demo.test', password: STAFF_PASSWORD, deviceId: 'ops-laptop' }).expect(200);
    expect(pw.body.user.roles).toEqual(['customer']);
    expect(pw.body).toMatchObject({ mfaEnrollmentRequired: true, withheldRoles: ['ops_agent'] });

    // 2. Enrol. The secret is stored encrypted.
    const enrol = await bearer(inA(http().post('/v1/auth/totp/enroll')), pw.body.accessToken).expect(200);
    expect(enrol.body.otpauthUri).toMatch(/^otpauth:\/\/totp\/Trekk%20\(demo-lagos\)%3AOps\.Lead%40demo\.test\?secret=/);
    const stored = await t.query<{ s: Uint8Array }>(`SELECT totp_secret_enc AS s FROM staff_profiles WHERE user_id = $1`, [OPS]);
    expect(Buffer.from(stored.rows[0]!.s).toString('latin1')).not.toContain(enrol.body.secret);

    const secret = base32Decode(enrol.body.secret);
    const step = totpStep(Date.now());
    const bad = await bearer(inA(http().post('/v1/auth/totp/confirm')), pw.body.accessToken).send({ code: hotp(secret, step + 5) }).expect(400);
    expect(bad.body.code).toBe('TOTP_INVALID');
    const ok = await bearer(inA(http().post('/v1/auth/totp/confirm')), pw.body.accessToken).send({ code: hotp(secret, step) }).expect(200);
    expect(ok.body.roles).toEqual(['customer', 'ops_agent']);

    // The upgraded session keeps ops powers across refresh.
    const refreshed = await inA(http().post('/v1/auth/refresh')).send({ refreshToken: pw.body.refreshToken }).expect(200);
    expect(refreshed.body.user.roles).toEqual(['customer', 'ops_agent']);
    await bearer(inA(http().post('/v1/auth/totp/enroll')), ok.body.accessToken).expect(409);

    // 3. Later logins need the code; a used code cannot be replayed.
    const missing = await inA(http().post('/v1/auth/login')).send({ identifier: 'ops.lead@demo.test', password: STAFF_PASSWORD }).expect(401);
    expect(missing.body.code).toBe('MFA_REQUIRED');
    const replay = await inA(http().post('/v1/auth/login')).send({ identifier: 'ops.lead@demo.test', password: STAFF_PASSWORD, totp: hotp(secret, step) }).expect(401);
    expect(replay.body.code).toBe('TOTP_INVALID');
    const mfa = await inA(http().post('/v1/auth/login')).send({ identifier: 'ops.lead@demo.test', password: STAFF_PASSWORD, totp: hotp(secret, step + 1) }).expect(200);
    expect(mfa.body).toMatchObject({ mfaEnrollmentRequired: false, withheldRoles: [] });
    expect(mfa.body.user.roles).toEqual(['customer', 'ops_agent']);

    // 4. OTP sign-in never yields staff powers, even for a staff member's phone.
    await t.exec(`UPDATE users SET phone_e164 = '+2348035550401' WHERE id = '${OPS}'`);
    const viaOtp = await otpLogin('08035550401');
    expect(viaOtp.user.roles).toEqual(['customer']);
    expect(viaOtp.withheldRoles).toEqual(['ops_agent']);

    const actions = await t.query<{ action: string }>(`SELECT action FROM audit_logs WHERE actor_id = $1 ORDER BY id`, [OPS]);
    expect(actions.rows.map((r) => r.action)).toEqual(expect.arrayContaining(['auth.login.password', 'auth.mfa.enrolled', 'auth.login.failed']));
  });

  it('merchant roles carry their merchant scope into the token', async () => {
    const s = await otpLogin('08035550501');
    await t.exec(`INSERT INTO role_assignments (tenant_id, user_id, role_id, scope_id)
      SELECT '${A}', '${s.user.id}', id, '${MERCHANT}' FROM roles WHERE tenant_id IS NULL AND key = 'merchant_owner'`);
    const r = await inA(http().post('/v1/auth/refresh')).send({ refreshToken: s.refreshToken }).expect(200);
    expect(r.body.user.roles).toEqual(['customer', 'merchant_owner']);
    const claims = JSON.parse(Buffer.from(r.body.accessToken.split('.')[1], 'base64url').toString());
    expect(claims.mid).toEqual([MERCHANT]);
    expect(claims.perms).toContain('catalog.manage.own');
  });
});
