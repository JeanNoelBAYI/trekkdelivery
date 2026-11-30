import type { AuditRecord, AuditWriter } from '../audit/audit';
import { Prisma } from '../generated/prisma/client';
import type { RoleGrant, StaffTotp, UserRecord, UserStatus, UserStore } from '../identity/user-store';
import type { Db } from './db';

const USER_FIELDS = {
  id: true, tenantId: true, phoneE164: true, email: true, passwordHash: true, displayName: true,
  locale: true, status: true, phoneVerifiedAt: true, emailVerifiedAt: true, createdAt: true,
} as const;

const toUser = (u: Omit<UserRecord, 'status'> & { status: string }): UserRecord => ({ ...u, status: u.status as UserStatus });

/** Users, role grants and staff TOTP. Every query runs inside the tenant's RLS scope. */
export class PgUserStore implements UserStore {
  constructor(private readonly db: Db) {}

  async findById(id: string): Promise<UserRecord | null> {
    const u = await this.db.inTenant((tx) => tx.user.findUnique({ where: { id }, select: USER_FIELDS }));
    return u ? toUser(u) : null;
  }

  async findByPhone(phone: string): Promise<UserRecord | null> {
    const u = await this.db.inTenant((tx) => tx.user.findFirst({ where: { phoneE164: phone }, select: USER_FIELDS }));
    return u ? toUser(u) : null;
  }

  async findByEmail(email: string): Promise<UserRecord | null> {
    // citext column: the comparison is case-insensitive in the database.
    const u = await this.db.inTenant((tx) => tx.user.findFirst({ where: { email }, select: USER_FIELDS }));
    return u ? toUser(u) : null;
  }

  createCustomerByPhone(tenantId: string, phone: string, at: Date): Promise<{ user: UserRecord; created: boolean }> {
    return this.db.inTenant(async (tx) => {
      // ON CONFLICT DO NOTHING: a concurrent sign-up of the same number waits, then sees the other row.
      const ins = await tx.user.createMany({
        data: [{ tenantId, phoneE164: phone, phoneVerifiedAt: at }],
        skipDuplicates: true,
      });
      const user = await tx.user.findFirstOrThrow({ where: { phoneE164: phone }, select: USER_FIELDS });
      if (ins.count === 1) {
        const role = await tx.role.findFirstOrThrow({ where: { tenantId: null, key: 'customer' }, select: { id: true } });
        await tx.roleAssignment.create({ data: { tenantId, userId: user.id, roleId: role.id } });
      }
      return { user: toUser(user), created: ins.count === 1 };
    }, tenantId);
  }

  async markPhoneVerified(userId: string, at: Date): Promise<void> {
    await this.db.inTenant((tx) => tx.user.updateMany({ where: { id: userId, phoneVerifiedAt: null }, data: { phoneVerifiedAt: at } }));
  }

  async updateProfile(userId: string, patch: { displayName?: string | null; locale?: string }): Promise<UserRecord> {
    const u = await this.db.inTenant((tx) => tx.user.update({ where: { id: userId }, data: patch, select: USER_FIELDS }));
    return toUser(u);
  }

  async setPasswordHash(userId: string, hash: string): Promise<void> {
    await this.db.inTenant((tx) => tx.user.update({ where: { id: userId }, data: { passwordHash: hash } }));
  }

  async grants(userId: string): Promise<RoleGrant[]> {
    const rows = await this.db.inTenant((tx) => tx.roleAssignment.findMany({
      where: { userId },
      select: {
        scopeId: true,
        role: { select: { key: true, tenantId: true, scopeType: true, permissions: { select: { permissionKey: true } } } },
      },
    }));
    return rows.map((r) => ({
      roleKey: r.role.key,
      isSystem: r.role.tenantId === null,
      scopeType: r.role.scopeType,
      scopeId: r.scopeId,
      permissions: r.role.permissions.map((p) => p.permissionKey),
    }));
  }

  async totp(userId: string): Promise<StaffTotp> {
    const s = await this.db.inTenant((tx) => tx.staffProfile.findUnique({
      where: { userId },
      select: { totpSecretEnc: true, totpEnrolledAt: true, totpLastStep: true },
    }));
    return {
      secretEnc: s?.totpSecretEnc ?? null,
      enrolledAt: s?.totpEnrolledAt ?? null,
      lastStep: s?.totpLastStep === null || s?.totpLastStep === undefined ? null : Number(s.totpLastStep),
    };
  }

  async setPendingTotp(tenantId: string, userId: string, secretEnc: Uint8Array): Promise<void> {
    const bytes = new Uint8Array(secretEnc);
    await this.db.inTenant((tx) => tx.staffProfile.upsert({
      where: { userId },
      create: { userId, tenantId, totpSecretEnc: bytes },
      update: { totpSecretEnc: bytes, totpEnrolledAt: null, totpLastStep: null },
    }), tenantId);
  }

  async confirmTotp(userId: string, step: number, at: Date): Promise<void> {
    await this.db.inTenant((tx) => tx.staffProfile.update({
      where: { userId },
      data: { totpEnrolledAt: at, totpLastStep: BigInt(step) },
    }));
  }

  async advanceTotpStep(userId: string, step: number): Promise<boolean> {
    const r = await this.db.inTenant((tx) => tx.staffProfile.updateMany({
      where: { userId, OR: [{ totpLastStep: null }, { totpLastStep: { lt: BigInt(step) } }] },
      data: { totpLastStep: BigInt(step) },
    }));
    return r.count === 1;
  }
}

export class PgAuditWriter implements AuditWriter {
  constructor(private readonly db: Db) {}

  async write(r: AuditRecord): Promise<void> {
    const json = (v: unknown) => (v === undefined ? undefined : v === null ? Prisma.JsonNull : (v as Prisma.InputJsonValue));
    await this.db.inTenant((tx) => tx.auditLog.create({
      data: {
        tenantId: r.tenantId,
        actorId: r.actorId ?? null,
        actorType: r.actorType ?? 'system',
        action: r.action,
        entityType: r.entityType,
        entityId: r.entityId ?? null,
        before: json(r.before),
        after: json(r.after),
        reason: r.reason ?? null,
        ip: r.ip,
        userAgent: r.userAgent,
        requestId: r.requestId,
      },
    }), r.tenantId);
  }
}
