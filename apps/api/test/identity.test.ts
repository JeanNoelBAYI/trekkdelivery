import { describe, expect, it } from 'vitest';
import { MemoryRateLimiter } from '../src/common/rate-limiter';
import { ProblemError } from '../src/common/problem';
import { DEV_DATA_KEY, parseEnv } from '../src/config/env';
import {
  base32Decode, base32Encode, hashPassword, hotp, newTotpSecret, passwordNeedsRehash, passwordProblem,
  totpStep, verifyPassword, verifyTotp,
} from '../src/identity/crypto';
import { OTP_MAX_ATTEMPTS, OtpService } from '../src/identity/otp.service';
import { PERMISSIONS, STAFF_ROLES, SYSTEM_ROLES, isPermission, permissionsForRoles } from '../src/identity/permissions';
import { REUSE_GRACE_MS, SessionService } from '../src/identity/session.service';
import { TokenService } from '../src/identity/token.service';
import { CapturingSms, MemoryOtpStore, MemorySessionStore, TENANT_A, TENANT_B, testEnv } from './fakes';

const code = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    if (e instanceof ProblemError) return e.code;
    throw e;
  }
  return 'NO_ERROR';
};

describe('environment', () => {
  const prod = {
    NODE_ENV: 'production', DATABASE_URL: 'postgresql://u:p@db:5432/t', REDIS_URL: 'redis://r:6379',
    JWT_ACCESS_SECRET: 'change-me-dev-only-xxxxxxxxxxxxxxxxxxxx', JWT_REFRESH_SECRET: 'change-me-dev-only-xxxxxxxxxxxxxxxxxxxx',
    HASH_PEPPER: 'short-pepper-1234', SMS_PROVIDER: 'console', DATA_ENCRYPTION_KEY: DEV_DATA_KEY,
  };
  it('refuses development secrets and the console SMS sink in production', () => {
    expect(() => parseEnv(prod)).toThrow(/JWT_ACCESS_SECRET[\s\S]*HASH_PEPPER[\s\S]*JWT_REFRESH_SECRET[\s\S]*SMS_PROVIDER/);
  });
  it('accepts real secrets', () => {
    const env = parseEnv({ ...prod, JWT_ACCESS_SECRET: 'a'.repeat(40), JWT_REFRESH_SECRET: 'b'.repeat(40), HASH_PEPPER: 'c'.repeat(40), SMS_PROVIDER: 'termii', DATA_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'), MAPS_PROVIDER: 'google', GOOGLE_MAPS_SERVER_KEY: 'k', KYC_PROVIDER: 'dojah', SMTP_URL: 'smtp://user:pass@smtp.example.com:587', WEB_BASE_URL: 'https://app.example.com', PUSH_PROVIDER: 'expo' });
    expect(env.PORT).toBe(3000);
  });
  it('needs email, https links and real push outside development; live Paystack only in production', () => {
    const ok = { ...prod, JWT_ACCESS_SECRET: 'a'.repeat(40), JWT_REFRESH_SECRET: 'b'.repeat(40), HASH_PEPPER: 'c'.repeat(40), SMS_PROVIDER: 'termii', DATA_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'), MAPS_PROVIDER: 'google', GOOGLE_MAPS_SERVER_KEY: 'k', KYC_PROVIDER: 'dojah', SMTP_URL: 'smtp://smtp.example.com', WEB_BASE_URL: 'https://app.example.com', PUSH_PROVIDER: 'expo' };
    expect(() => parseEnv({ ...ok, SMTP_URL: undefined })).toThrow(/SMTP_URL/);
    expect(() => parseEnv({ ...ok, WEB_BASE_URL: 'http://app.example.com' })).toThrow(/WEB_BASE_URL: must be https/);
    expect(() => parseEnv({ ...ok, PUSH_PROVIDER: 'log' })).toThrow(/PUSH_PROVIDER/);
    expect(() => parseEnv({ ...ok, NODE_ENV: 'staging', PAYSTACK_LIVE_ALLOWED: 'true' })).toThrow(/PAYSTACK_LIVE_ALLOWED/);
    expect(parseEnv({ ...ok, NODE_ENV: 'production', PAYSTACK_LIVE_ALLOWED: 'true' }).PAYSTACK_LIVE_ALLOWED).toBe(true);
  });
  it('needs road distance (google, with its key) outside development', () => {
    expect(() => parseEnv(prod)).toThrow(/MAPS_PROVIDER: delivery fees need road distance/);
    expect(() => parseEnv({ ...prod, MAPS_PROVIDER: 'google' })).toThrow(/GOOGLE_MAPS_SERVER_KEY: is required/);
    expect(() => parseEnv(prod)).toThrow(/KYC_PROVIDER: the sandbox identity check is development-only/);
  });
  it('reports missing variables by name', () => {
    expect(() => parseEnv({})).toThrow(/DATABASE_URL/);
  });
});

describe('passwords', () => {
  it('hashes with argon2id and verifies', async () => {
    const h = await hashPassword('correct horse battery');
    expect(h.startsWith('$argon2id$')).toBe(true);
    expect(passwordNeedsRehash(h)).toBe(false);
    expect(await verifyPassword(h, 'correct horse battery')).toBe(true);
    expect(await verifyPassword(h, 'correct horse batterY')).toBe(false);
    expect(await verifyPassword('not-a-hash', 'x')).toBe(false);
  });
  it('flags weaker legacy hashes for rehash', () => {
    expect(passwordNeedsRehash('$argon2id$v=19$m=4096,t=1,p=1$abc$def')).toBe(true);
    expect(passwordNeedsRehash('$2b$10$bcrypt')).toBe(true);
  });
  it('applies the length-first policy', () => {
    expect(passwordProblem('short')).toMatch(/at least/);
    expect(passwordProblem('password123')).toMatch(/common/);
    expect(passwordProblem('aaaaaaaaaaaa')).toMatch(/repeated/);
    expect(passwordProblem('adaeze-loves-jollof', ['Adaeze'])).toMatch(/name/);
    expect(passwordProblem('a long and fine passphrase')).toBeNull();
  });
});

describe('TOTP (RFC 6238 vectors)', () => {
  const secret = Buffer.from('12345678901234567890');
  it('matches the published SHA-1 vectors', () => {
    expect(hotp(secret, totpStep(59_000), 8)).toBe('94287082');
    expect(hotp(secret, totpStep(1_111_111_109_000), 8)).toBe('07081804');
    expect(hotp(secret, totpStep(20_000_000_000_000), 8)).toBe('65353130');
  });
  it('round-trips base32', () => {
    const b = Buffer.from('hello totp world!!');
    expect(base32Decode(base32Encode(b)).equals(b)).toBe(true);
  });
  it('accepts ±1 step, rejects replays and far drift', () => {
    const s = newTotpSecret();
    const now = 1_700_000_000_000;
    const step = totpStep(now);
    const current = hotp(base32Decode(s), step);
    expect(verifyTotp(s, current, now)).toBe(step);
    expect(verifyTotp(s, current, now, step)).toBeNull(); // replay
    expect(verifyTotp(s, hotp(base32Decode(s), step - 1), now)).toBe(step - 1);
    expect(verifyTotp(s, hotp(base32Decode(s), step - 3), now)).toBeNull();
    expect(verifyTotp(s, '12a456', now)).toBeNull();
  });
});

describe('permission catalogue', () => {
  it('every system role grants only known permissions', () => {
    for (const perms of Object.values(SYSTEM_ROLES)) for (const p of perms) expect(isPermission(p)).toBe(true);
  });
  it('customers cannot refund, configure or read other people', () => {
    const c = permissionsForRoles(['customer']);
    for (const p of ['refund.issue', 'config.manage', 'order.read.any', 'customer.read.any'] as const) expect(c.has(p)).toBe(false);
  });
  it('tenant super admin has every tenant permission but none of the platform ones; unknown roles grant nothing', () => {
    const all = Object.keys(PERMISSIONS);
    const tenantPerms = all.filter((k) => !k.startsWith('platform.'));
    expect(permissionsForRoles(['tenant_super_admin']).size).toBe(tenantPerms.length);
    expect([...permissionsForRoles(['tenant_super_admin'])].some((p) => p.startsWith('platform.'))).toBe(false);
    expect([...permissionsForRoles(['platform_owner'])].filter((p) => p.startsWith('platform.')).sort()).toEqual(['platform.read', 'platform.tenants.manage']);
    expect(STAFF_ROLES.has('platform_owner')).toBe(true);
    expect(permissionsForRoles(['root', 'admin']).size).toBe(0);
    expect(STAFF_ROLES.has('customer')).toBe(false);
  });
});

describe('access tokens', () => {
  const env = testEnv();
  const svc = new TokenService(env);
  const claims = { userId: 'u1', tenantId: TENANT_A.id, sessionId: 'f1', roles: ['customer'], permissions: ['order.place', 'not.a.permission'] };

  it('round-trips and drops unknown permission strings', async () => {
    const { token } = await svc.issueAccess(claims);
    const p = await svc.verifyAccess(token);
    expect(p).toMatchObject({ userId: 'u1', tenantId: TENANT_A.id, sessionId: 'f1' });
    expect([...p.permissions]).toEqual(['order.place']);
  });
  it('expires after the TTL', async () => {
    const t0 = new Date('2026-12-01T10:00:00Z');
    const { token } = await svc.issueAccess(claims, t0);
    await svc.verifyAccess(token, new Date(t0.getTime() + 599_000));
    expect(await code(svc.verifyAccess(token, new Date(t0.getTime() + 601_000)))).toBe('UNAUTHENTICATED');
  });
  it('rejects tokens signed with another key', async () => {
    const other = new TokenService(testEnv({ JWT_ACCESS_SECRET: 'some-other-secret-0123456789' }));
    const { token } = await other.issueAccess(claims);
    expect(await code(svc.verifyAccess(token))).toBe('UNAUTHENTICATED');
  });
});

describe('refresh sessions', () => {
  const make = () => {
    const store = new MemorySessionStore();
    return { store, svc: new SessionService(store, testEnv()) };
  };
  const t0 = new Date('2026-12-01T10:00:00Z');
  const later = (ms: number) => new Date(t0.getTime() + ms);

  it('rotates: the old token stops working and the new one works', async () => {
    const { svc } = make();
    const first = await svc.start(TENANT_A.id, 'u1', 'dev1', t0);
    const second = await svc.rotate(first.token, later(1000));
    expect(second.familyId).toBe(first.familyId);
    const third = await svc.rotate(second.token, later(2000));
    expect(third.userId).toBe('u1');
  });
  it('stores only a hash of the secret', async () => {
    const { svc, store } = make();
    const s = await svc.start(TENANT_A.id, 'u1', null, t0);
    const secret = s.token.split('.')[1]!;
    expect(JSON.stringify([...store.rows.values()])).not.toContain(secret);
  });
  it('treats a quick re-presentation as a retry race, not theft', async () => {
    const { svc } = make();
    const first = await svc.start(TENANT_A.id, 'u1', null, t0);
    const second = await svc.rotate(first.token, later(1000));
    expect(await code(svc.rotate(first.token, later(1000 + REUSE_GRACE_MS - 1)))).toBe('REFRESH_CONCURRENT');
    await svc.rotate(second.token, later(5000)); // family still alive
  });
  it('detects reuse after the grace window and kills the whole family', async () => {
    const { svc } = make();
    const first = await svc.start(TENANT_A.id, 'u1', null, t0);
    const second = await svc.rotate(first.token, later(1000));
    expect(await code(svc.rotate(first.token, later(1000 + REUSE_GRACE_MS + 1)))).toBe('REFRESH_REUSED');
    expect(await code(svc.rotate(second.token, later(60_000)))).toBe('REFRESH_INVALID');
  });
  it('rejects tampered, revoked and expired tokens', async () => {
    const { svc } = make();
    const s = await svc.start(TENANT_A.id, 'u1', null, t0);
    expect(await code(svc.rotate(`${s.token}x`, later(1)))).toBe('REFRESH_INVALID');
    expect(await code(svc.rotate('garbage', later(1)))).toBe('REFRESH_INVALID');
    expect(await code(svc.rotate(s.token, later(31 * 86_400_000)))).toBe('REFRESH_INVALID');
    await svc.revokeAll('u1', 'password_reset', later(2));
    expect(await code(svc.rotate(s.token, later(3)))).toBe('REFRESH_INVALID');
  });
  it('lists one live row per device session', async () => {
    const { svc } = make();
    const a = await svc.start(TENANT_A.id, 'u1', 'phone', t0);
    await svc.start(TENANT_A.id, 'u1', 'laptop', t0);
    await svc.rotate(a.token, later(1000));
    expect((await svc.listActive('u1', later(2000))).length).toBe(2);
  });
  it('a login ends after 90 days however often it is refreshed', async () => {
    const { svc } = make();
    const day = 86_400_000;
    let s = await svc.start(TENANT_A.id, 'u1', null, t0, 'password');
    for (let d = 20; d <= 80; d += 20) s = await svc.rotate(s.token, later(d * day)); // used every 20 days
    expect(s.authLevel).toBe('password');
    expect(s.expiresAt.getTime()).toBe(later(90 * day).getTime()); // capped, not day 80 + 30
    expect(await code(svc.rotate(s.token, later(90 * day + 1)))).toBe('REFRESH_INVALID');
  });
  it('keeps the current device when revoking everything else', async () => {
    const { svc } = make();
    const mine = await svc.start(TENANT_A.id, 'u1', 'mine', t0);
    const other = await svc.start(TENANT_A.id, 'u1', 'other', t0);
    await svc.revokeAll('u1', 'password_changed', later(1), mine.familyId);
    expect(await code(svc.rotate(other.token, later(2)))).toBe('REFRESH_INVALID');
    expect(await code(svc.rotate(mine.token, later(2)))).toBe('NO_ERROR');
  });
});

describe('OTP', () => {
  const make = () => {
    const store = new MemoryOtpStore();
    const sms = new CapturingSms();
    return { store, sms, svc: new OtpService(store, sms, new MemoryRateLimiter(), testEnv()) };
  };
  const t0 = new Date('2026-12-01T10:00:00Z');
  const later = (ms: number) => new Date(t0.getTime() + ms);

  it('sends a code to the normalised number and verifies it once', async () => {
    const { svc, sms, store } = make();
    const r = await svc.request(TENANT_A.id, '0803 123 4567', 'login', '1.1.1.1', t0);
    expect(r.phone).toBe('+234 803 *** 4567');
    expect(sms.sent[0]!.to).toBe('+2348031234567');
    const c = sms.lastCode();
    expect(JSON.stringify(store.rows)).not.toContain(c);
    expect(await svc.verify(TENANT_A.id, '+2348031234567', 'login', c, later(1000))).toBe('+2348031234567');
    expect(await code(svc.verify(TENANT_A.id, '08031234567', 'login', c, later(2000)))).toBe('OTP_INVALID');
  });
  it('a code is bound to its tenant and purpose', async () => {
    const { svc, sms } = make();
    await svc.request(TENANT_A.id, '08031234567', 'login', 'ip', t0);
    const c = sms.lastCode();
    expect(await code(svc.verify(TENANT_B.id, '08031234567', 'login', c, later(1)))).toBe('OTP_INVALID');
    expect(await code(svc.verify(TENANT_A.id, '08031234567', 'reset_password', c, later(1)))).toBe('OTP_INVALID');
  });
  it('expires after 5 minutes', async () => {
    const { svc, sms } = make();
    await svc.request(TENANT_A.id, '08031234567', 'login', 'ip', t0);
    expect(await code(svc.verify(TENANT_A.id, '08031234567', 'login', sms.lastCode(), later(5 * 60_000 + 1)))).toBe('OTP_INVALID');
  });
  it('locks after too many wrong codes, even if the right one comes next', async () => {
    const { svc, sms } = make();
    await svc.request(TENANT_A.id, '08031234567', 'login', 'ip', t0);
    const right = sms.lastCode();
    const wrong = right === '000000' ? '111111' : '000000';
    for (let i = 1; i < OTP_MAX_ATTEMPTS; i++) expect(await code(svc.verify(TENANT_A.id, '08031234567', 'login', wrong, later(i)))).toBe('OTP_INVALID');
    expect(await code(svc.verify(TENANT_A.id, '08031234567', 'login', wrong, later(10)))).toBe('OTP_LOCKED');
    expect(await code(svc.verify(TENANT_A.id, '08031234567', 'login', right, later(11)))).toBe('OTP_LOCKED');
  });
  it('a new request invalidates the previous code', async () => {
    const { svc, sms } = make();
    await svc.request(TENANT_A.id, '08031234567', 'login', 'ip', t0);
    const old = sms.lastCode();
    await svc.request(TENANT_A.id, '08031234567', 'login', 'ip', later(1000));
    const fresh = sms.lastCode();
    if (old !== fresh) expect(await code(svc.verify(TENANT_A.id, '08031234567', 'login', old, later(2000)))).toBe('OTP_INVALID');
    expect(await svc.verify(TENANT_A.id, '08031234567', 'login', fresh, later(2000))).toBe('+2348031234567');
  });
  it('rate-limits per phone (3 per 10 min) and per IP', async () => {
    const { svc } = make();
    for (let i = 0; i < 3; i++) await svc.request(TENANT_A.id, '08031234567', 'login', `ip${i}`, later(i));
    expect(await code(svc.request(TENANT_A.id, '08031234567', 'login', 'ip9', later(10)))).toBe('RATE_LIMITED');
    await svc.request(TENANT_A.id, '08031234567', 'login', 'ip9', later(601_000)); // window passed

    const { svc: s2 } = make();
    for (let i = 0; i < 20; i++) await s2.request(TENANT_A.id, `0803123${String(i).padStart(4, '0')}`, 'login', 'pump', later(i));
    expect(await code(s2.request(TENANT_A.id, '08039999999', 'login', 'pump', later(30)))).toBe('RATE_LIMITED');
  });
  it('rejects invalid numbers before sending anything', async () => {
    const { svc, sms } = make();
    expect(await code(svc.request(TENANT_A.id, '12345', 'login', 'ip', t0))).toBe('VALIDATION_FAILED');
    expect(sms.sent.length).toBe(0);
  });
});

describe('connection settings from parts (AWS)', () => {
  it('builds DATABASE_URL and REDIS_URL from separate values, escaping passwords', async () => {
    const { withConnectionUrls } = await import('../src/config/env');
    const s = withConnectionUrls({ DB_HOST: 'db.internal', DB_USER: 'trekk', DB_PASSWORD: 'p@ss:w/rd#1', DB_SSLMODE: 'verify-full', REDIS_HOST: 'redis.internal', REDIS_AUTH_TOKEN: 'tok/en' });
    expect(s.DATABASE_URL).toBe('postgresql://trekk:p%40ss%3Aw%2Frd%231@db.internal:5432/trekk?sslmode=verify-full');
    expect(s.REDIS_URL).toBe('rediss://:tok%2Fen@redis.internal:6379');
    expect(new URL(s.DATABASE_URL!).password).toBe('p%40ss%3Aw%2Frd%231');
    // An explicit URL always wins (local development, CI).
    expect(withConnectionUrls({ DATABASE_URL: 'postgresql://a:b@h/x', DB_HOST: 'ignored', DB_USER: 'u', DB_PASSWORD: 'p' }).DATABASE_URL).toBe('postgresql://a:b@h/x');
  });
});
