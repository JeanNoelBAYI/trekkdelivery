import { Inject, Injectable } from '@nestjs/common';
import { normalizePhone, parseHhMm } from '@trekk/domain';
import { auditRecord, AUDIT_WRITER, type AuditWriter } from '../audit/audit';
import { CLOCK, type Clock } from '../common/clock';
import { ProblemError, Problems } from '../common/problem';
import { RequestContextStore, type Principal } from '../common/request-context';
import { DB, type Db, type Tx } from '../db/db';
import { Prisma } from '../generated/prisma/client';
import { Policies } from '../identity/policies';
import { branchSummary, geoPoint, hoursFor, likePattern, loadBranches, tenantCurrency } from './branches';
import type { HoursSlotInput } from './catalog.contracts';
import { ratingOf, ratingsFor } from '../engagement/ratings';

type MerchantStatus = 'draft' | 'pending' | 'approved' | 'suspended';
type Category = 'food' | 'grocery' | 'pharmacy' | 'retail';

/** Who may move a merchant where. Approval also requires the readiness checklist. */
const TRANSITIONS: Record<MerchantStatus, readonly MerchantStatus[]> = {
  draft: ['pending', 'approved'],
  pending: ['approved', 'suspended'],
  approved: ['suspended'],
  suspended: ['approved'],
};

export const MerchantProblems = {
  transition: (from: string, to: string) =>
    new ProblemError(409, 'MERCHANT_STATUS_INVALID', 'That status change is not allowed', `A ${from} merchant cannot become ${to}`),
  notReady: (missing: string[]) =>
    new ProblemError(422, 'MERCHANT_NOT_READY', 'Merchant is not ready for approval', missing.join('; '),
      missing.map((m) => ({ path: 'status', message: m }))),
  invalidPhone: () => new ProblemError(400, 'VALIDATION_FAILED', 'Request validation failed', undefined, [{ path: 'phone', message: 'Enter a valid phone number' }]),
  outsideCity: () => new ProblemError(422, 'BRANCH_OUTSIDE_CITY', 'Branch location is not inside any delivery zone of that city'),
  overlappingHours: (weekday: number) =>
    new ProblemError(400, 'VALIDATION_FAILED', 'Request validation failed', undefined, [{ path: 'slots', message: `slots overlap on weekday ${weekday}` }]),
};

@Injectable()
export class MerchantService {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(AUDIT_WRITER) private readonly audit: AuditWriter,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  // ───────────── Discovery (customers, public) ─────────────

  /**
   * Approved merchants with a branch that delivers to the point: inside an active zone of the branch's
   * city and within the branch radius. One card per merchant (nearest branch); orderable ones first.
   */
  async discover(q: { lat: number; lng: number; category?: Category; q?: string; limit: number }) {
    const now = this.clock.now();
    return this.db.inTenant(async (tx) => {
      const pt = geoPoint(q.lat, q.lng);
      const zones = await tx.$queryRaw<Array<{ cityId: string }>>`
        SELECT DISTINCT city_id::text AS "cityId" FROM delivery_zones WHERE active AND ST_Covers(area, ${pt})`;
      if (!zones.length) return { serviceable: false, data: [] };

      const search = q.q
        ? Prisma.sql`AND (m.brand_name ILIKE ${likePattern(q.q)} OR EXISTS (
            SELECT 1 FROM products p WHERE p.merchant_id = m.id AND p.active AND p.deleted_at IS NULL AND p.name ILIKE ${likePattern(q.q)}))`
        : Prisma.empty;
      const candidates = await tx.$queryRaw<Array<{ merchantId: string; branchId: string; brandName: string; category: Category; description: string | null; logoUrl: string | null }>>`
        SELECT DISTINCT ON (m.id) m.id::text AS "merchantId", b.id::text AS "branchId", m.brand_name AS "brandName",
               m.category::text AS category, m.description, m.logo_url AS "logoUrl"
        FROM merchants m
        JOIN merchant_branches b ON b.merchant_id = m.id AND b.active
        WHERE m.status = 'approved'
          AND b.city_id IN (${Prisma.join(zones.map((z) => Prisma.sql`${z.cityId}::uuid`))})
          AND ST_DWithin(b.location, ${pt}, b.delivery_radius_m)
          ${q.category ? Prisma.sql`AND m.category = ${q.category}::"MerchantCategory"` : Prisma.empty}
          ${search}
        ORDER BY m.id, ST_Distance(b.location, ${pt})`;
      if (!candidates.length) return { serviceable: true, data: [] };

      const ids = candidates.map((c) => c.branchId);
      const [branches, hours, currency, ratings] = await Promise.all([
        loadBranches(tx, Prisma.sql`b.id IN (${Prisma.join(ids.map((id) => Prisma.sql`${id}::uuid`))})`, q),
        hoursFor(tx, ids),
        tenantCurrency(tx),
        ratingsFor(tx, candidates.map((c) => c.merchantId)),
      ]);
      const byId = new Map(branches.map((b) => [b.id, b]));
      const cards = candidates.map((c) => ({
        id: c.merchantId, brandName: c.brandName, category: c.category, description: c.description, logoUrl: c.logoUrl,
        rating: ratingOf(ratings, c.merchantId),
        branch: branchSummary(byId.get(c.branchId)!, hours.get(c.branchId) ?? [], currency, now),
      }));
      cards.sort((a, b) => Number(b.branch.status.orderable) - Number(a.branch.status.orderable)
        || (a.branch.distanceM ?? 0) - (b.branch.distanceM ?? 0) || a.brandName.localeCompare(b.brandName));
      return { serviceable: true, data: cards.slice(0, q.limit) };
    });
  }

  async detail(id: string, from?: { lat: number; lng: number }) {
    const now = this.clock.now();
    return this.db.inTenant(async (tx) => {
      const m = await tx.merchant.findFirst({
        where: { id, status: 'approved' },
        select: { id: true, brandName: true, category: true, description: true, logoUrl: true },
      });
      if (!m) throw Problems.notFound('Merchant');
      const branches = await loadBranches(tx, Prisma.sql`b.merchant_id = ${id}::uuid AND b.active`, from);
      const [hours, currency, ratings] = await Promise.all([hoursFor(tx, branches.map((b) => b.id)), tenantCurrency(tx), ratingsFor(tx, [id])]);
      let serving = new Set<string>();
      if (from) {
        const rows = await tx.$queryRaw<Array<{ id: string }>>`
          SELECT b.id::text FROM merchant_branches b
          WHERE b.merchant_id = ${id}::uuid AND b.active
            AND ST_DWithin(b.location, ${geoPoint(from.lat, from.lng)}, b.delivery_radius_m)
            AND EXISTS (SELECT 1 FROM delivery_zones z WHERE z.active AND z.city_id = b.city_id AND ST_Covers(z.area, ${geoPoint(from.lat, from.lng)}))`;
        serving = new Set(rows.map((r) => r.id));
      }
      return {
        ...m,
        rating: ratingOf(ratings, id),
        branches: branches
          .map((b) => ({ ...branchSummary(b, hours.get(b.id) ?? [], currency, now), deliversToPoint: from ? serving.has(b.id) : null }))
          .sort((a, b) => (a.distanceM ?? 0) - (b.distanceM ?? 0) || a.name.localeCompare(b.name)),
      };
    });
  }

  // ───────────── Merchant portal ─────────────

  async mine(p: Principal) {
    if (!p.merchantIds.length) return [];
    const now = this.clock.now();
    return this.db.inTenant(async (tx) => {
      const merchants = await tx.merchant.findMany({
        where: { id: { in: [...p.merchantIds] } },
        select: { id: true, brandName: true, category: true, status: true },
        orderBy: { brandName: 'asc' },
      });
      const branches = await loadBranches(tx, Prisma.sql`b.merchant_id IN (${Prisma.join(merchants.map((m) => Prisma.sql`${m.id}::uuid`))})`);
      const [hours, currency] = await Promise.all([hoursFor(tx, branches.map((b) => b.id)), tenantCurrency(tx)]);
      return merchants.map((m) => ({
        ...m,
        branches: branches.filter((b) => b.merchantId === m.id).map((b) => ({
          ...branchSummary(b, hours.get(b.id) ?? [], currency, now),
          isOpen: b.isOpen, active: b.active, phone: b.phone, hours: hours.get(b.id) ?? [],
        })),
      }));
    });
  }

  async updateBranch(p: Principal, branchId: string, b: {
    isOpen?: boolean; pausedUntil?: string | null; prepTimeMin?: number; deliveryRadiusM?: number; minOrder?: number; acceptsCod?: boolean;
  }) {
    const before = await this.db.inTenant(async (tx) => {
      const row = await this.branchFor(tx, p, branchId);
      await tx.merchantBranch.update({
        where: { id: branchId },
        data: {
          isOpen: b.isOpen,
          pausedUntil: b.pausedUntil === undefined ? undefined : b.pausedUntil === null ? null : new Date(b.pausedUntil),
          prepTimeMin: b.prepTimeMin,
          deliveryRadiusM: b.deliveryRadiusM,
          minOrderKobo: b.minOrder === undefined ? undefined : BigInt(b.minOrder),
          acceptsCod: b.acceptsCod,
        },
      });
      return row;
    });
    await this.audit.write(auditRecord({
      action: 'branch.updated', entityType: 'merchant_branch', entityId: branchId,
      before: { isOpen: before.isOpen, pausedUntil: before.pausedUntil, prepTimeMin: before.prepTimeMin, deliveryRadiusM: before.deliveryRadiusM, minOrderKobo: Number(before.minOrderKobo), acceptsCod: before.acceptsCod },
      after: b,
    }));
    return this.myBranch(p, branchId);
  }

  async setHours(p: Principal, branchId: string, slots: HoursSlotInput[]) {
    assertNoOverlap(slots);
    await this.db.inTenant(async (tx) => {
      await this.branchFor(tx, p, branchId);
      await tx.openingHours.deleteMany({ where: { branchId } });
      if (slots.length) {
        await tx.openingHours.createMany({ data: slots.map((s) => ({ tenantId: p.tenantId, branchId, ...s })) });
      }
    });
    await this.audit.write(auditRecord({ action: 'branch.hours_set', entityType: 'merchant_branch', entityId: branchId, after: { slots } }));
    return this.myBranch(p, branchId);
  }

  private async myBranch(p: Principal, branchId: string) {
    const all = await this.mine(p);
    for (const m of all) for (const b of m.branches) if (b.id === branchId) return b;
    throw Problems.notFound('Branch');
  }

  /** The branch, if the caller acts for its merchant (404 otherwise, so ids cannot be probed). */
  private async branchFor(tx: Tx, p: Principal, branchId: string) {
    const row = await tx.merchantBranch.findUnique({ where: { id: branchId } });
    if (!row) throw Problems.notFound('Branch');
    Policies.actsForMerchant(p, row.merchantId);
    return row;
  }

  // ───────────── Admin ─────────────

  async adminList(f: { status?: MerchantStatus; category?: Category }) {
    const rows = await this.db.inTenant((tx) => tx.merchant.findMany({
      where: { status: f.status, category: f.category },
      orderBy: { createdAt: 'desc' },
      take: 500,
      include: { _count: { select: { branches: true } } },
    }));
    return rows.map(toAdminMerchant);
  }

  async adminCreate(b: {
    brandName: string; legalName?: string | null; category: Category; description?: string | null; logoUrl?: string | null;
    cacNumber?: string | null; tin?: string | null; owner: { phone: string; displayName?: string };
  }) {
    const phone = normalizePhone(b.owner.phone);
    if (!phone.ok) throw MerchantProblems.invalidPhone();
    const tenantId = RequestContextStore.requireTenant().id;
    const merchant = await this.db.inTenant(async (tx) => {
      const m = await tx.merchant.create({
        data: {
          tenantId, brandName: b.brandName, legalName: b.legalName ?? null, category: b.category, description: b.description ?? null,
          logoUrl: b.logoUrl ?? null, cacNumber: b.cacNumber?.toUpperCase() ?? null, tin: b.tin ?? null,
        },
        include: { _count: { select: { branches: true } } },
      });
      // The owner signs in with an SMS code. An existing account (e.g. a customer) keeps its other roles.
      await tx.user.createMany({
        data: [{ tenantId, phoneE164: phone.e164, displayName: b.owner.displayName ?? null }],
        skipDuplicates: true,
      });
      const owner = await tx.user.findFirstOrThrow({ where: { phoneE164: phone.e164 }, select: { id: true } });
      const role = await tx.role.findFirstOrThrow({ where: { tenantId: null, key: 'merchant_owner' }, select: { id: true } });
      await tx.roleAssignment.create({
        data: { tenantId, userId: owner.id, roleId: role.id, scopeId: m.id, grantedBy: RequestContextStore.require().principal?.userId ?? null },
      });
      return { m, ownerId: owner.id };
    });
    await this.audit.write(auditRecord({
      action: 'merchant.created', entityType: 'merchant', entityId: merchant.m.id,
      after: { brandName: b.brandName, category: b.category, ownerUserId: merchant.ownerId },
    }));
    return toAdminMerchant(merchant.m);
  }

  async adminCreateBranch(merchantId: string, b: {
    cityId: string; name: string; location: { lat: number; lng: number }; address: string; phone?: string | null;
    deliveryRadiusM: number; minOrder: number; prepTimeMin: number; acceptsCod: boolean; hours: HoursSlotInput[];
  }) {
    assertNoOverlap(b.hours);
    let phone: string | null = null;
    if (b.phone) {
      const n = normalizePhone(b.phone);
      if (!n.ok) throw MerchantProblems.invalidPhone();
      phone = n.e164;
    }
    const tenantId = RequestContextStore.requireTenant().id;
    const id = await this.db.inTenant(async (tx) => {
      if (!(await tx.merchant.findUnique({ where: { id: merchantId }, select: { id: true } }))) throw Problems.notFound('Merchant');
      if (!(await tx.city.findUnique({ where: { id: b.cityId }, select: { id: true } }))) throw Problems.notFound('City');
      const inZone = await tx.$queryRaw<Array<{ ok: boolean }>>`
        SELECT EXISTS (SELECT 1 FROM delivery_zones WHERE city_id = ${b.cityId}::uuid AND ST_Covers(area, ${geoPoint(b.location.lat, b.location.lng)})) AS ok`;
      if (!inZone[0]?.ok) throw MerchantProblems.outsideCity();
      const r = await tx.$queryRaw<Array<{ id: string }>>`
        INSERT INTO merchant_branches (tenant_id, merchant_id, city_id, name, location, address, phone_e164,
                                       delivery_radius_m, min_order_kobo, prep_time_min, accepts_cod)
        VALUES (${tenantId}::uuid, ${merchantId}::uuid, ${b.cityId}::uuid, ${b.name}, ${geoPoint(b.location.lat, b.location.lng)},
                ${b.address}, ${phone}, ${b.deliveryRadiusM}, ${BigInt(b.minOrder)}, ${b.prepTimeMin}, ${b.acceptsCod})
        RETURNING id::text`;
      const branchId = r[0]!.id;
      if (b.hours.length) await tx.openingHours.createMany({ data: b.hours.map((s) => ({ tenantId, branchId, ...s })) });
      return branchId;
    });
    await this.audit.write(auditRecord({ action: 'branch.created', entityType: 'merchant_branch', entityId: id, after: { merchantId, name: b.name, cityId: b.cityId } }));
    const now = this.clock.now();
    return this.db.inTenant(async (tx) => {
      const [row] = await loadBranches(tx, Prisma.sql`b.id = ${id}::uuid`);
      const [hours, currency] = await Promise.all([hoursFor(tx, [id]), tenantCurrency(tx)]);
      return { ...branchSummary(row!, hours.get(id) ?? [], currency, now), isOpen: row!.isOpen, active: row!.active, phone: row!.phone, hours: hours.get(id) ?? [] };
    });
  }

  async adminSetStatus(merchantId: string, to: 'pending' | 'approved' | 'suspended', reason: string) {
    const { before, after } = await this.db.inTenant(async (tx) => {
      // Row lock: two admins changing status at once apply one after the other.
      const locked = await tx.$queryRaw<Array<{ status: MerchantStatus }>>`SELECT status::text FROM merchants WHERE id = ${merchantId}::uuid FOR UPDATE`;
      const from = locked[0]?.status;
      if (!from) throw Problems.notFound('Merchant');
      if (!TRANSITIONS[from].includes(to)) throw MerchantProblems.transition(from, to);
      if (to === 'approved') {
        const missing = await this.readiness(tx, merchantId);
        if (missing.length) throw MerchantProblems.notReady(missing);
      }
      const m = await tx.merchant.update({ where: { id: merchantId }, data: { status: to }, include: { _count: { select: { branches: true } } } });
      return { before: from, after: m };
    });
    await this.audit.write(auditRecord({
      action: `merchant.${to === 'approved' ? 'approved' : to === 'suspended' ? 'suspended' : 'submitted'}`,
      entityType: 'merchant', entityId: merchantId, before: { status: before }, after: { status: to }, reason,
    }));
    return toAdminMerchant(after);
  }

  /** What blocks approval: legal identity, a branch customers can find, and something to sell. */
  private async readiness(tx: Tx, merchantId: string): Promise<string[]> {
    const m = await tx.merchant.findUniqueOrThrow({ where: { id: merchantId }, select: { cacNumber: true } });
    const missing: string[] = [];
    if (!m.cacNumber) missing.push('CAC registration number is missing');
    const branches = await tx.merchantBranch.findMany({ where: { merchantId, active: true }, select: { id: true, _count: { select: { hours: true } } } });
    if (!branches.length) missing.push('No active branch');
    else if (!branches.some((b) => b._count.hours > 0)) missing.push('No branch has opening hours');
    const sellable = await tx.product.count({
      where: { merchantId, active: true, deletedAt: null, variants: { some: { active: true } } },
    });
    if (!sellable) missing.push('No active product with a price');
    return missing;
  }
}

function toAdminMerchant(m: {
  id: string; brandName: string; legalName: string | null; category: Category; status: MerchantStatus; description: string | null;
  logoUrl: string | null; cacNumber: string | null; tin: string | null; createdAt: Date; _count: { branches: number };
}) {
  return {
    id: m.id, brandName: m.brandName, legalName: m.legalName, category: m.category, status: m.status, description: m.description,
    logoUrl: m.logoUrl, cacNumber: m.cacNumber, tin: m.tin, branchCount: m._count.branches, createdAt: m.createdAt.toISOString(),
  };
}

/** Slots on the same weekday must not overlap (overnight tails are checked against the next day). */
export function assertNoOverlap(slots: readonly HoursSlotInput[]): void {
  const DAY = 1440;
  const iv = slots.map((s) => {
    const o = parseHhMm(s.opens);
    let c = parseHhMm(s.closes);
    if (c <= o) c += DAY;
    return { weekday: s.weekday, start: s.weekday * DAY + o, end: s.weekday * DAY + c };
  });
  for (let i = 0; i < iv.length; i++) {
    for (let j = i + 1; j < iv.length; j++) {
      const a = iv[i]!;
      const b = iv[j]!;
      for (const shift of [0, 7 * DAY, -7 * DAY]) {
        if (a.start < b.end + shift && b.start + shift < a.end) throw MerchantProblems.overlappingHours(Math.min(a.weekday, b.weekday));
      }
    }
  }
}
