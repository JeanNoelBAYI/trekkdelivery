import { RequestContextStore, type TenantRef } from '../common/request-context';
import { Prisma } from '../generated/prisma/client';
import type { BeginResult, IdempotencyStore, StoredResponse } from '../idempotency/idempotency';
import type { OtpChallenge, OtpPurpose, OtpStore } from '../identity/otp.service';
import type { AuthLevel, SessionRow, SessionStore } from '../identity/session.service';
import type { TenantDirectory } from '../tenancy/tenant-directory';
import type { Db } from './db';

/** Postgres implementations of the store contracts. Exercised against real Postgres in test/stores.test.ts. */

export class PgTenantDirectory implements TenantDirectory {
  private readonly cache = new Map<string, { value: TenantRef | null; at: number }>();
  /** Short TTL keeps suspensions effective within seconds. Replaced by Redis + invalidation events later. */
  constructor(private readonly db: Db, private readonly ttlMs = 15_000) {}

  findBySlug(slug: string): Promise<TenantRef | null> {
    return this.cached(`s:${slug}`, async () => {
      const t = await this.db.client.tenant.findUnique({ where: { slug }, select: { id: true, slug: true, status: true } });
      return t ?? null;
    });
  }

  findByHost(host: string): Promise<TenantRef | null> {
    return this.cached(`h:${host}`, async () => {
      const d = await this.db.client.tenantDomain.findUnique({
        where: { host },
        select: { tenant: { select: { id: true, slug: true, status: true } } },
      });
      return d?.tenant ?? null;
    });
  }

  profile(tenantId: string): Promise<{ name: string; branding: unknown } | null> {
    return this.db.client.tenant.findUnique({ where: { id: tenantId }, select: { name: true, branding: true } });
  }

  private async cached(key: string, load: () => Promise<TenantRef | null>): Promise<TenantRef | null> {
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.at < this.ttlMs) return hit.value;
    const value = await load();
    this.cache.set(key, { value, at: Date.now() });
    return value;
  }
}

export class PgIdempotencyStore implements IdempotencyStore {
  constructor(private readonly db: Db) {}

  begin(scopeKey: string, requestHash: string, ttlSeconds: number, now: Date): Promise<BeginResult> {
    const tenantId = RequestContextStore.requireTenant().id;
    return this.db.inTenant(async (tx) => {
      await tx.idempotencyKey.deleteMany({ where: { scopeKey, expiresAt: { lte: now } } });
      // ON CONFLICT DO NOTHING: exactly one concurrent request wins the key.
      const created = await tx.idempotencyKey.createMany({
        data: [{ scopeKey, tenantId, requestHash, createdAt: now, expiresAt: new Date(now.getTime() + ttlSeconds * 1000) }],
        skipDuplicates: true,
      });
      if (created.count === 1) return { state: 'new' } as const;
      const row = await tx.idempotencyKey.findUnique({ where: { scopeKey } });
      if (!row) return { state: 'in_flight' } as const;
      if (row.requestHash !== requestHash) return { state: 'mismatch' } as const;
      if (row.statusCode === null) return { state: 'in_flight' } as const;
      return { state: 'done', response: { status: row.statusCode, body: row.response } } as const;
    });
  }

  async complete(scopeKey: string, response: StoredResponse): Promise<void> {
    await this.db.inTenant((tx) => tx.idempotencyKey.updateMany({
      where: { scopeKey },
      data: { statusCode: response.status, response: (response.body ?? Prisma.JsonNull) as Prisma.InputJsonValue },
    }));
  }

  async release(scopeKey: string): Promise<void> {
    await this.db.inTenant((tx) => tx.idempotencyKey.deleteMany({ where: { scopeKey, statusCode: null } }));
  }
}

export class PgSessionStore implements SessionStore {
  constructor(private readonly db: Db) {}

  async insert(row: SessionRow): Promise<void> {
    await this.db.inTenant((tx) => tx.session.create({ data: row }), row.tenantId);
  }

  async findById(id: string): Promise<SessionRow | null> {
    const r = await this.db.inTenant((tx) => tx.session.findUnique({ where: { id }, select: SESSION_FIELDS }));
    return r ? toSession(r) : null;
  }

  async markRotated(id: string, at: Date): Promise<boolean> {
    const r = await this.db.inTenant((tx) => tx.session.updateMany({ where: { id, rotatedAt: null, revokedAt: null }, data: { rotatedAt: at } }));
    return r.count === 1;
  }

  async revokeFamily(familyId: string, at: Date, reason: string): Promise<void> {
    await this.db.inTenant((tx) => tx.session.updateMany({ where: { familyId, revokedAt: null }, data: { revokedAt: at, revokeReason: reason } }));
  }

  async revokeAllForUser(userId: string, at: Date, reason: string, exceptFamilyId?: string): Promise<void> {
    await this.db.inTenant((tx) => tx.session.updateMany({
      where: { userId, revokedAt: null, ...(exceptFamilyId ? { familyId: { not: exceptFamilyId } } : {}) },
      data: { revokedAt: at, revokeReason: reason },
    }));
  }

  async upgradeFamily(familyId: string, level: AuthLevel): Promise<void> {
    await this.db.inTenant((tx) => tx.session.updateMany({ where: { familyId, revokedAt: null }, data: { authLevel: level } }));
  }

  async listActive(userId: string, now: Date): Promise<SessionRow[]> {
    const rows = await this.db.inTenant((tx) => tx.session.findMany({
      where: { userId, revokedAt: null, rotatedAt: null, expiresAt: { gt: now } },
      select: SESSION_FIELDS,
      orderBy: { createdAt: 'desc' },
    }));
    return rows.map(toSession);
  }
}

const SESSION_FIELDS = {
  id: true, tenantId: true, userId: true, familyId: true, deviceId: true, refreshHash: true,
  authLevel: true, createdAt: true, expiresAt: true, familyExpiresAt: true, rotatedAt: true, revokedAt: true, revokeReason: true,
} as const;

const toSession = (r: Omit<SessionRow, 'authLevel'> & { authLevel: string }): SessionRow => ({ ...r, authLevel: r.authLevel as AuthLevel });

export class PgOtpStore implements OtpStore {
  constructor(private readonly db: Db) {}

  async replaceOpen(ch: OtpChallenge): Promise<void> {
    await this.db.inTenant(async (tx) => {
      await tx.otpChallenge.updateMany({
        where: { phone: ch.phone, purpose: ch.purpose, consumedAt: null },
        data: { consumedAt: ch.createdAt },
      });
      await tx.otpChallenge.create({ data: ch });
    }, ch.tenantId);
  }

  findOpen(tenantId: string, phone: string, purpose: OtpPurpose, now: Date): Promise<OtpChallenge | null> {
    return this.db.inTenant((tx) => tx.otpChallenge.findFirst({
      where: { phone, purpose, consumedAt: null, expiresAt: { gt: now } },
      orderBy: { createdAt: 'desc' },
    }), tenantId);
  }

  incrementAttempts(id: string): Promise<number> {
    return this.db.inTenant(async (tx) => {
      const r = await tx.otpChallenge.update({ where: { id }, data: { attempts: { increment: 1 } }, select: { attempts: true } });
      return r.attempts;
    });
  }

  async consume(id: string, at: Date): Promise<boolean> {
    const r = await this.db.inTenant((tx) => tx.otpChallenge.updateMany({ where: { id, consumedAt: null }, data: { consumedAt: at } }));
    return r.count === 1;
  }
}
