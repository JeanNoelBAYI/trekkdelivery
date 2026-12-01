/**
 * In-memory adapters for unit tests ONLY. They implement the same contracts as the
 * Postgres adapters, including the compare-and-set semantics the services rely on.
 */
import { z } from 'zod';
import { Db } from '../src/db/db';
import { MemoryRateLimiter } from '../src/common/rate-limiter';
import { apiSchema, Contract } from '../src/openapi/contract';
import type { TenantRef } from '../src/common/request-context';
import { parseEnv, type Env } from '../src/config/env';
import type { Adapters } from '../src/app.module';
import type { BeginResult, IdempotencyStore, StoredResponse } from '../src/idempotency/idempotency';
import type { OtpChallenge, OtpPurpose, OtpStore, SmsSender } from '../src/identity/otp.service';
import type { SessionRow, SessionStore } from '../src/identity/session.service';
import type { TenantDirectory } from '../src/tenancy/tenant-directory';
import type { AuditRecord, AuditWriter } from '../src/audit/audit';
import type { UserStore } from '../src/identity/user-store';
import type { AuthLevel } from '../src/identity/session.service';
import { DEV_DATA_KEY } from '../src/config/env';

export const TENANT_A: TenantRef = { id: '00000000-0000-4000-8000-00000000000a', slug: 'demo-lagos', status: 'active' };
export const TENANT_B: TenantRef = { id: '00000000-0000-4000-8000-00000000000b', slug: 'other-co', status: 'active' };
export const TENANT_SUSPENDED: TenantRef = { id: '00000000-0000-4000-8000-00000000000c', slug: 'paused-co', status: 'suspended' };

export function testEnv(overrides: Record<string, string> = {}): Env {
  return parseEnv({
    NODE_ENV: 'test',
    DATABASE_URL: 'postgresql://u:p@localhost:5432/trekk',
    REDIS_URL: 'redis://localhost:6379',
    JWT_ACCESS_SECRET: 'test-access-secret-0123456789',
    JWT_REFRESH_SECRET: 'test-refresh-secret-0123456789',
    HASH_PEPPER: 'test-pepper-0123456789abcdef',
    DATA_ENCRYPTION_KEY: DEV_DATA_KEY,
    ...overrides,
  });
}

export class MemoryTenantDirectory implements TenantDirectory {
  constructor(
    private readonly tenants: TenantRef[] = [TENANT_A, TENANT_B, TENANT_SUSPENDED],
    private readonly hosts: Record<string, string> = { 'order.demo-lagos.test': TENANT_A.slug },
  ) {}
  async findBySlug(slug: string) {
    return this.tenants.find((t) => t.slug === slug) ?? null;
  }
  async profile(tenantId: string) {
    const t = this.tenants.find((x) => x.id === tenantId);
    return t ? { name: t.slug === 'demo-lagos' ? 'Demo Lagos' : t.slug, branding: { primaryColor: '#F68B1E', logoUrl: 'javascript:alert(1)' } } : null;
  }
  async findByHost(host: string) {
    const slug = this.hosts[host];
    return slug ? this.findBySlug(slug) : null;
  }
}

export class MemoryIdempotencyStore implements IdempotencyStore {
  readonly rows = new Map<string, { hash: string; response?: StoredResponse; expiresAt: number }>();
  async begin(scopeKey: string, requestHash: string, ttl: number, now: Date): Promise<BeginResult> {
    const row = this.rows.get(scopeKey);
    if (row && row.expiresAt > now.getTime()) {
      if (row.hash !== requestHash) return { state: 'mismatch' };
      return row.response ? { state: 'done', response: row.response } : { state: 'in_flight' };
    }
    this.rows.set(scopeKey, { hash: requestHash, expiresAt: now.getTime() + ttl * 1000 });
    return { state: 'new' };
  }
  async complete(scopeKey: string, response: StoredResponse) {
    const row = this.rows.get(scopeKey);
    if (row) row.response = response;
  }
  async release(scopeKey: string) {
    this.rows.delete(scopeKey);
  }
}

export class MemorySessionStore implements SessionStore {
  readonly rows = new Map<string, SessionRow>();
  async insert(row: SessionRow) {
    this.rows.set(row.id, { ...row });
  }
  async findById(id: string) {
    const r = this.rows.get(id);
    return r ? { ...r } : null;
  }
  async markRotated(id: string, at: Date) {
    const r = this.rows.get(id);
    if (!r || r.rotatedAt || r.revokedAt) return false;
    r.rotatedAt = at;
    return true;
  }
  async revokeFamily(familyId: string, at: Date, reason: string) {
    for (const r of this.rows.values()) if (r.familyId === familyId && !r.revokedAt) Object.assign(r, { revokedAt: at, revokeReason: reason });
  }
  async revokeAllForUser(userId: string, at: Date, reason: string, exceptFamilyId?: string) {
    for (const r of this.rows.values()) if (r.userId === userId && !r.revokedAt && r.familyId !== exceptFamilyId) Object.assign(r, { revokedAt: at, revokeReason: reason });
  }
  async upgradeFamily(familyId: string, level: AuthLevel) {
    for (const r of this.rows.values()) if (r.familyId === familyId && !r.revokedAt) r.authLevel = level;
  }
  async listActive(userId: string, now: Date) {
    return [...this.rows.values()].filter((r) => r.userId === userId && !r.revokedAt && !r.rotatedAt && r.expiresAt > now);
  }
}

export class MemoryOtpStore implements OtpStore {
  readonly rows: OtpChallenge[] = [];
  async replaceOpen(ch: OtpChallenge) {
    for (const r of this.rows) {
      if (r.tenantId === ch.tenantId && r.phone === ch.phone && r.purpose === ch.purpose && !r.consumedAt) r.consumedAt = ch.createdAt;
    }
    this.rows.push({ ...ch });
  }
  async findOpen(tenantId: string, phone: string, purpose: OtpPurpose, now: Date) {
    const r = this.rows.find((x) => x.tenantId === tenantId && x.phone === phone && x.purpose === purpose && !x.consumedAt && x.expiresAt > now);
    return r ? { ...r } : null;
  }
  async incrementAttempts(id: string) {
    const r = this.rows.find((x) => x.id === id)!;
    r.attempts += 1;
    return r.attempts;
  }
  async consume(id: string, at: Date) {
    const r = this.rows.find((x) => x.id === id);
    if (!r || r.consumedAt) return false;
    r.consumedAt = at;
    return true;
  }
}

export class CapturingSms implements SmsSender {
  readonly sent: Array<{ tenantId: string; to: string; text: string }> = [];
  async send(tenantId: string, to: string, text: string) {
    this.sent.push({ tenantId, to, text });
  }
  lastCode(): string {
    const m = /(\d{6})/.exec(this.sent.at(-1)?.text ?? '');
    if (!m?.[1]) throw new Error('no code sent');
    return m[1];
  }
}

export function memoryAdapters(extra: Partial<Adapters> = {}): Adapters & {
  idempotencyStore: MemoryIdempotencyStore;
  sessionStore: MemorySessionStore;
  otpStore: MemoryOtpStore;
  smsSender: CapturingSms;
} {
  return {
    tenantDirectory: new MemoryTenantDirectory(),
    idempotencyStore: new MemoryIdempotencyStore(),
    sessionStore: new MemorySessionStore(),
    otpStore: new MemoryOtpStore(),
    smsSender: new CapturingSms(),
    rateLimiter: new MemoryRateLimiter(),
    // Users live in Postgres: auth flows are tested end to end in auth-http.test.ts. Any use here is a test bug.
    userStore: unavailable<UserStore>('userStore'),
    auditWriter: new MemoryAuditWriter(),
    // Geo and catalogue run on Postgres (tests in catalog-http.test.ts). Any use here is a test bug.
    db: new Db({ $transaction: () => { throw new Error('db is not available in memory tests'); } } as never),
    ...extra,
  } as never;
}

export class MemoryAuditWriter implements AuditWriter {
  readonly records: AuditRecord[] = [];
  async write(r: AuditRecord) {
    this.records.push(r);
  }
}

const USER_STORE_METHODS = [
  'findById', 'findByPhone', 'findByEmail', 'createCustomerByPhone', 'markPhoneVerified', 'updateProfile',
  'setPasswordHash', 'grants', 'totp', 'setPendingTotp', 'confirmTotp', 'advanceTotpStep',
] as const satisfies ReadonlyArray<keyof UserStore>;

/** Defines only the store's own methods (Nest probes for lifecycle hooks, which must stay undefined). */
function unavailable<T extends object>(name: string): T {
  return Object.fromEntries(USER_STORE_METHODS.map((m) => [m, () => {
    throw new Error(`${name}.${m} is not available in memory tests`);
  }])) as T;
}

/** Contract for test-only probe routes: documents nothing useful, accepts any response body. */
export const Probe = (operationId: string, status = 200) =>
  Contract({
    operationId, tag: 'Probe', summary: operationId,
    response: { status, schema: apiSchema(`${operationId}Response`, 'response', z.unknown()) },
  });
