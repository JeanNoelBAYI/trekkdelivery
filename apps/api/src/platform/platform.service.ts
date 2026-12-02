import { Inject, Injectable } from '@nestjs/common';
import { auditRecord, AUDIT_WRITER, type AuditWriter } from '../audit/audit';
import { ProblemError, Problems } from '../common/problem';
import { RequestContextStore } from '../common/request-context';
import { DB, type Db } from '../db/db';
import { isUniqueViolation } from '../common/db-errors';
import { hashPassword, randomToken } from '../identity/crypto';

/** The platform tenant (migration 20261209000000): Platform Console staff sign in here. */
export const PLATFORM_TENANT_ID = '00000000-0000-4000-8000-0000000000f0';

export const PlatformProblems = {
  notPlatform: () => new ProblemError(403, 'FORBIDDEN', 'Platform console only'),
  slugTaken: () => new ProblemError(409, 'SLUG_TAKEN', 'That tenant address is already used'),
  platformTenant: () => new ProblemError(409, 'PLATFORM_TENANT', 'The platform tenant cannot be changed here'),
};

/** Readable one-time password: 4 groups of 4 (≥ 16 characters, passes the password policy). */
const temporaryPassword = () => randomToken(12).replace(/[-_]/g, 'x').slice(0, 16).match(/.{4}/g)!.join('-');

@Injectable()
export class PlatformService {
  constructor(@Inject(DB) private readonly db: Db, @Inject(AUDIT_WRITER) private readonly audit: AuditWriter) {}

  /** Platform permissions only count on the platform tenant (a tenant admin cannot reach other tenants). */
  private guard() {
    if (RequestContextStore.require().principal?.tenantId !== PLATFORM_TENANT_ID) throw PlatformProblems.notPlatform();
  }

  async list() {
    this.guard();
    const since = new Date(Date.now() - 30 * 86_400_000);
    return this.db.client.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('SET LOCAL ROLE trekk_platform');
      const rows = await tx.$queryRaw<Array<{ id: string; slug: string; name: string; status: string; createdAt: Date; branding: { primaryColor?: string | null }; merchants: number; couriers: number; orders30d: number; staff: number }>>`
        SELECT t.id::text, t.slug, t.name, t.status::text, t.created_at AS "createdAt", t.branding,
               (SELECT count(*)::int FROM merchants m WHERE m.tenant_id = t.id AND m.status = 'approved') AS merchants,
               (SELECT count(*)::int FROM couriers c WHERE c.tenant_id = t.id AND c.status = 'approved') AS couriers,
               (SELECT count(*)::int FROM orders o WHERE o.tenant_id = t.id AND o.created_at >= ${since}) AS "orders30d",
               (SELECT count(DISTINCT ra.user_id)::int FROM role_assignments ra JOIN roles r ON r.id = ra.role_id
                 WHERE ra.tenant_id = t.id AND r.key = 'tenant_super_admin') AS staff
        FROM tenants t WHERE t.id <> ${PLATFORM_TENANT_ID}::uuid ORDER BY t.created_at DESC`;
      return {
        data: rows.map((r) => ({
          id: r.id, slug: r.slug, name: r.name, status: r.status as 'onboarding' | 'active' | 'suspended', createdAt: r.createdAt.toISOString(),
          primaryColor: r.branding?.primaryColor ?? null, approvedStores: r.merchants, approvedCouriers: r.couriers, orders30d: r.orders30d, admins: r.staff,
        })),
      };
    });
  }

  /**
   * New tenant in "onboarding" with its first super admin (email + one-time password, shown once).
   * The admin signs in at the tenant's console, sets up an authenticator (required for staff), and configures
   * cities, zones, pricing, payments and branding there: no code or deploy.
   */
  async create(b: { slug: string; name: string; primaryColor?: string; currency: string; admin: { email: string; name: string } }) {
    this.guard();
    const password = temporaryPassword();
    const passwordHash = await hashPassword(password);
    const actor = RequestContextStore.require().principal!.userId;
    const id = await this.db.client.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('SET LOCAL ROLE trekk_platform');
      try {
        const t = await tx.tenant.create({
          data: { slug: b.slug, name: b.name, status: 'onboarding', defaultCurrency: b.currency, branding: { primaryColor: b.primaryColor ?? null, logoUrl: null } },
        });
        const u = await tx.user.create({ data: { tenantId: t.id, email: b.admin.email, displayName: b.admin.name, passwordHash } });
        const role = await tx.role.findFirstOrThrow({ where: { tenantId: null, key: 'tenant_super_admin' }, select: { id: true } });
        await tx.roleAssignment.create({ data: { tenantId: t.id, userId: u.id, roleId: role.id, grantedBy: actor } });
        return t.id;
      } catch (e) {
        if (isUniqueViolation(e)) throw PlatformProblems.slugTaken();
        throw e;
      }
    });
    await this.audit.write(auditRecord({ action: 'platform.tenant_created', entityType: 'tenant', entityId: id, after: { slug: b.slug, name: b.name, adminEmail: b.admin.email } }));
    const t = (await this.list()).data.find((x) => x.id === id)!;
    return { tenant: t, admin: { email: b.admin.email, temporaryPassword: password, signInUrl: `/staff/sign-in?tenant=${b.slug}` } };
  }

  async setStatus(id: string, status: 'onboarding' | 'active' | 'suspended', reason: string) {
    this.guard();
    if (id === PLATFORM_TENANT_ID) throw PlatformProblems.platformTenant();
    const before = await this.db.client.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('SET LOCAL ROLE trekk_platform');
      const t = await tx.tenant.findUnique({ where: { id }, select: { status: true } });
      if (!t) throw Problems.notFound('Tenant');
      await tx.tenant.update({ where: { id }, data: { status } });
      return t.status;
    });
    await this.audit.write(auditRecord({ action: `platform.tenant_${status}`, entityType: 'tenant', entityId: id, before: { status: before }, after: { status }, reason }));
    return (await this.list()).data.find((x) => x.id === id)!;
  }

  /** Tenant super admin: name and colours shown in the apps and the web (the theme follows within a minute). */
  async setBranding(b: { name?: string; primaryColor?: string | null; logoUrl?: string | null }) {
    const tenantId = RequestContextStore.requireTenant().id;
    const t = await this.db.client.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { name: true, branding: true } });
    const branding = { ...(t.branding as object), ...(b.primaryColor !== undefined ? { primaryColor: b.primaryColor } : {}), ...(b.logoUrl !== undefined ? { logoUrl: b.logoUrl } : {}) };
    const updated = await this.db.client.tenant.update({ where: { id: tenantId }, data: { ...(b.name ? { name: b.name } : {}), branding } });
    await this.audit.write(auditRecord({ action: 'tenant.branding_updated', entityType: 'tenant', entityId: tenantId, before: { name: t.name, branding: t.branding }, after: { name: updated.name, branding } }));
    return { slug: updated.slug, name: updated.name, branding: { primaryColor: (branding as { primaryColor?: string | null }).primaryColor ?? null, logoUrl: (branding as { logoUrl?: string | null }).logoUrl ?? null } };
  }
}
