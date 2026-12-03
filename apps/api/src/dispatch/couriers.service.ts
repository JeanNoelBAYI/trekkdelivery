import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { cashRemittancePostings, COURIER_ACTIVE_DELIVERY_STATES } from '@trekk/domain';
import type { z } from 'zod';
import { auditRecord, AUDIT_WRITER, type AuditWriter } from '../audit/audit';
import { tenantCurrency } from '../catalog/branches';
import { CLOCK, type Clock } from '../common/clock';
import { CryptoBox } from '../common/crypto-box';
import { isUniqueViolation } from '../common/db-errors';
import { ProblemError, Problems } from '../common/problem';
import { RequestContextStore, type Principal } from '../common/request-context';
import { ENV, type Env } from '../config/env';
import { DB, type Db, type Tx } from '../db/db';
import { Prisma } from '../generated/prisma/client';
import { keyedHash } from '../identity/crypto';
import { IDENTITY_CHECK, type IdentityCheck } from '../integrations/kyc';
import { LedgerService } from '../ledger/ledger.service';
import { toMoney } from '../openapi/common-schemas';
import type { CourierApplicationBody, DispatchSettingsBody, LocationBody } from './couriers.contracts';
import { DeliveryProblems, deliveryTransition, dispatchSettings, lockDelivery } from './delivery-flow';

/** Location points older than this do not move the live position (they still go to history). */
const LIVE_MAX_AGE_MS = 5 * 60_000;

export const CourierProblems = {
  alreadyApplied: () => new ProblemError(409, 'ALREADY_APPLIED', 'You have already applied'),
  ninInUse: () => new ProblemError(409, 'NIN_IN_USE', 'This NIN is already registered with another courier account'),
  notApproved: () => new ProblemError(409, 'COURIER_NOT_APPROVED', 'Your account is not approved yet'),
  kycNotVerified: () => new ProblemError(409, 'KYC_NOT_VERIFIED', 'The identity check has not passed'),
  locationRequired: () => new ProblemError(400, 'VALIDATION_FAILED', 'Request validation failed', undefined, [{ path: 'location', message: 'Share your location to go online' }]),
  reasonRequired: () => new ProblemError(400, 'VALIDATION_FAILED', 'Request validation failed', undefined, [{ path: 'reason', message: 'A reason is required' }]),
  cashTooHigh: () => new ProblemError(422, 'REMITTANCE_EXCEEDS_CASH', 'That is more than the cash this courier holds'),
  courierBusy: () => new ProblemError(409, 'COURIER_HAS_ACTIVE_JOB', 'This courier has a job in progress'),
  notPending: () => new ProblemError(409, 'DELIVERY_NOT_PENDING', 'This job already has a courier or is closed'),
};

@Injectable()
export class CouriersService {
  private readonly box: CryptoBox;

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(AUDIT_WRITER) private readonly audit: AuditWriter,
    @Inject(ENV) private readonly env: Env,
    private readonly ledger: LedgerService,
    @Inject(IDENTITY_CHECK) private readonly identity: IdentityCheck,
  ) {
    this.box = new CryptoBox(env.DATA_ENCRYPTION_KEY);
  }

  // ───────────── Views ─────────────

  private async cashHeld(tx: Tx, courierIds: string[]): Promise<Map<string, bigint>> {
    const out = new Map<string, bigint>();
    if (!courierIds.length) return out;
    const rows = await tx.$queryRaw<Array<{ id: string; held: bigint }>>`
      SELECT a.owner_id::text AS id, COALESCE(SUM(CASE WHEN e.direction = 'dr' THEN e.amount_kobo ELSE -e.amount_kobo END), 0)::bigint AS held
      FROM ledger_accounts a JOIN ledger_entries e ON e.account_id = a.id
      WHERE a.code = 'courier_cash_held' AND a.owner_id IN (${Prisma.join(courierIds.map((id) => Prisma.sql`${id}::uuid`))})
      GROUP BY a.owner_id`;
    for (const r of rows) out.set(r.id, r.held);
    return out;
  }

  private async views(tx: Tx, ids: string[]) {
    if (!ids.length) return [];
    const [rows, currency, s] = await Promise.all([
      tx.courier.findMany({ where: { id: { in: ids } }, orderBy: { createdAt: 'desc' } }),
      tenantCurrency(tx), dispatchSettings(tx),
    ]);
    const cities = new Map((await tx.city.findMany({ where: { id: { in: rows.map((r) => r.cityId) } }, select: { id: true, name: true } })).map((c) => [c.id, c]));
    const held = await this.cashHeld(tx, ids);
    return rows.map((c) => ({
      id: c.id, status: c.status, kycStatus: c.kycStatus, fullName: c.fullName, city: cities.get(c.cityId)!,
      vehicleType: c.vehicleType, plateNumber: c.plateNumber, ninLast4: c.ninLast4,
      bank: { code: c.bankCode, accountLast4: c.bankAccountLast4, accountName: c.bankAccountName },
      online: c.online, lastLocationAt: c.lastLocationAt?.toISOString() ?? null, decisionReason: c.decisionReason,
      cashHeld: toMoney(held.get(c.id) ?? 0n, currency), cashFloatCap: toMoney(c.cashFloatCapKobo ?? s.cashFloatCapKobo, currency),
      createdAt: c.createdAt.toISOString(),
    }));
  }

  private async mine(tx: Tx, p: Principal) {
    const c = await tx.courier.findFirst({ where: { userId: p.userId } });
    if (!c) throw Problems.notFound('Courier profile');
    return c;
  }

  // ───────────── Courier self-service ─────────────

  /** Any signed-in user can apply; the courier role is granted when ops approves. */
  async apply(p: Principal, b: z.infer<typeof CourierApplicationBody>) {
    const tenantId = p.tenantId;
    const id = randomUUID();
    const ninHash = keyedHash(this.env.HASH_PEPPER, 'nin', tenantId, b.nin);
    // Cheap refusals first: an identity check costs money.
    await this.db.inTenant(async (tx) => {
      if (await tx.courier.findFirst({ where: { userId: p.userId }, select: { id: true } })) throw CourierProblems.alreadyApplied();
      if (await tx.courier.findFirst({ where: { ninHash }, select: { id: true } })) throw CourierProblems.ninInUse();
    });
    const kyc = await this.identity.verifyNin(tenantId, b.nin, b.fullName);
    const now = this.clock.now();
    await this.db.inTenant(async (tx) => {
      if (await tx.courier.findFirst({ where: { userId: p.userId }, select: { id: true } })) throw CourierProblems.alreadyApplied();
      const city = await tx.city.findFirst({ where: { id: b.cityId, active: true }, select: { id: true } });
      if (!city) throw Problems.notFound('City');
      try {
        await tx.courier.create({
          data: {
            id, tenantId, userId: p.userId, cityId: b.cityId, fullName: b.fullName, vehicleType: b.vehicleType, plateNumber: b.plateNumber ?? null,
            ninLast4: b.nin.slice(-4), ninHash,
            kycStatus: kyc.status, kycProvider: kyc.provider, kycReference: kyc.reference, kycCheckedAt: now,
            bankCode: b.bankCode, bankAccountSealed: new Uint8Array(this.box.seal(b.accountNumber, `courier-bank:${id}`)),
            bankAccountLast4: b.accountNumber.slice(-4), bankAccountName: b.accountName, createdAt: now, updatedAt: now,
          },
        });
      } catch (e) {
        if (isUniqueViolation(e)) throw CourierProblems.ninInUse();
        throw e;
      }
    });
    await this.audit.write(auditRecord({ action: 'courier.applied', entityType: 'courier', entityId: id, after: { vehicleType: b.vehicleType, kycStatus: kyc.status, kycReason: kyc.reason } }));
    return this.db.inTenant(async (tx) => (await this.views(tx, [id]))[0]!);
  }

  async profile(p: Principal) {
    return this.db.inTenant(async (tx) => (await this.views(tx, [(await this.mine(tx, p)).id]))[0]!);
  }

  async setAvailability(p: Principal, online: boolean, location?: { lat: number; lng: number }) {
    const now = this.clock.now();
    await this.db.inTenant(async (tx) => {
      const c = await this.mine(tx, p);
      if (online) {
        if (c.status !== 'approved') throw CourierProblems.notApproved();
        if (!location) throw CourierProblems.locationRequired();
        await tx.$executeRaw`
          UPDATE couriers SET online = true, online_since = COALESCE(CASE WHEN online THEN online_since END, ${now}),
            last_location = ST_SetSRID(ST_MakePoint(${location.lng}, ${location.lat}), 4326)::geography, last_location_at = ${now}, updated_at = ${now}
          WHERE id = ${c.id}::uuid`;
      } else {
        const active = await tx.delivery.count({ where: { courierId: c.id, status: { in: [...COURIER_ACTIVE_DELIVERY_STATES] } } });
        if (active) throw DeliveryProblems.busy();
        // Going offline declines any live offer.
        const pending = await tx.deliveryOffer.findMany({ where: { courierId: c.id, status: 'pending' }, select: { id: true, deliveryId: true } });
        for (const o of pending) {
          await tx.deliveryOffer.update({ where: { id: o.id }, data: { status: 'declined', respondedAt: now } });
          await tx.delivery.update({ where: { id: o.deliveryId }, data: { failedOffers: { increment: 1 } } });
        }
        await tx.courier.update({ where: { id: c.id }, data: { online: false, onlineSince: null, updatedAt: now } });
      }
    });
    return this.profile(p);
  }

  /**
   * GPS batch from the app: history for every point, live position from the newest recent one.
   * The hottest write in the system (every online courier, every 4–15 s), so it is two statements:
   * who is this courier (and their active job), then one INSERT of all points with the live-position UPDATE.
   */
  async location(p: Principal, points: z.infer<typeof LocationBody>['points']) {
    const now = this.clock.now();
    return this.db.inTenant(async (tx) => {
      const [c] = await tx.$queryRaw<Array<{ id: string; tenantId: string; online: boolean; job: string | null }>>`
        SELECT c.id::text, c.tenant_id::text AS "tenantId", c.online,
               (SELECT d.id::text FROM deliveries d WHERE d.courier_id = c.id AND d.status::text = ANY(${[...COURIER_ACTIVE_DELIVERY_STATES]}::text[]) LIMIT 1) AS job
        FROM couriers c WHERE c.user_id = ${p.userId}::uuid`;
      if (!c) throw Problems.notFound('Courier profile');
      // Clock skew guard: points from the future are clamped to now.
      const clean = points.map((pt) => ({ ...pt, at: new Date(Math.min(new Date(pt.at).getTime(), now.getTime())) }))
        .sort((a, b) => a.at.getTime() - b.at.getTime());
      const latest = clean.at(-1)!;
      const live = now.getTime() - latest.at.getTime() <= LIVE_MAX_AGE_MS;
      const int = (v: number | undefined, mod?: number) => (v === undefined ? null : mod ? Math.round(v) % mod : Math.round(v));
      await tx.$executeRaw`
        WITH ins AS (
          INSERT INTO courier_locations (tenant_id, courier_id, delivery_id, location, accuracy_m, heading, speed_kmh, recorded_at, received_at)
          SELECT ${c.tenantId}::uuid, ${c.id}::uuid, ${c.job}::uuid, ST_SetSRID(ST_MakePoint(p.lng, p.lat), 4326)::geography, p.acc, p.hd, p.sp, p.at, ${now}
          FROM unnest(${clean.map((x) => x.lat)}::float8[], ${clean.map((x) => x.lng)}::float8[], ${clean.map((x) => int(x.accuracyM))}::int[],
                      ${clean.map((x) => int(x.heading, 360))}::int[], ${clean.map((x) => int(x.speedKmh))}::int[], ${clean.map((x) => x.at.toISOString())}::timestamptz[])
               AS p(lat, lng, acc, hd, sp, at)
          RETURNING 1)
        UPDATE couriers SET last_location = ST_SetSRID(ST_MakePoint(${latest.lng}, ${latest.lat}), 4326)::geography, last_location_at = ${latest.at}
        WHERE ${live} AND id = ${c.id}::uuid AND (last_location_at IS NULL OR last_location_at <= ${latest.at}) AND (SELECT count(*) FROM ins) > 0`;
      return { accepted: clean.length, online: c.online };
    });
  }

  async earnings(p: Principal) {
    const now = this.clock.now();
    return this.db.inTenant(async (tx) => {
      const c = await this.mine(tx, p);
      const currency = await tenantCurrency(tx);
      const m = (v: bigint | number) => toMoney(v, currency);
      const startToday = new Date(now); startToday.setUTCHours(-1, 0, 0, 0); // Lagos midnight (UTC+1)
      if (startToday > now) startToday.setUTCDate(startToday.getUTCDate() - 1);
      const week = new Date(now.getTime() - 7 * 86_400_000);
      const done = await tx.delivery.findMany({
        where: { courierId: c.id, status: 'DELIVERED', deliveredAt: { gte: week } }, orderBy: { deliveredAt: 'desc' },
        select: { orderId: true, deliveredAt: true, earningKobo: true, tipKobo: true, codAmountKobo: true },
      });
      const numbers = new Map((await tx.order.findMany({ where: { id: { in: done.map((d) => d.orderId) } }, select: { id: true, number: true } })).map((o) => [o.id, o.number]));
      const sum = (rows: typeof done) => ({
        jobs: rows.length,
        earnings: m(rows.reduce((s, d) => s + d.earningKobo, 0n)),
        tips: m(rows.reduce((s, d) => s + d.tipKobo, 0n)),
      });
      const [bal] = await tx.$queryRaw<Array<{ owed: bigint }>>`
        SELECT COALESCE(SUM(CASE WHEN e.direction = 'cr' THEN e.amount_kobo ELSE -e.amount_kobo END), 0)::bigint AS owed
        FROM ledger_accounts a JOIN ledger_entries e ON e.account_id = a.id
        WHERE a.code IN ('courier_payable', 'courier_tips_payable') AND a.owner_id = ${c.id}::uuid`;
      const held = (await this.cashHeld(tx, [c.id])).get(c.id) ?? 0n;
      return {
        today: sum(done.filter((d) => d.deliveredAt! >= startToday)),
        last7Days: sum(done),
        balance: m(bal?.owed ?? 0n),
        cashHeld: m(held),
        recent: done.slice(0, 20).map((d) => ({
          orderNumber: numbers.get(d.orderId)!, deliveredAt: d.deliveredAt!.toISOString(), earning: m(d.earningKobo), tip: m(d.tipKobo),
          cashCollected: d.codAmountKobo > 0n ? m(d.codAmountKobo) : null,
        })),
      };
    });
  }

  // ───────────── Ops ─────────────

  async adminList(status?: string) {
    return this.db.inTenant(async (tx) => {
      const rows = await tx.courier.findMany({ where: status ? { status: status as 'applied' } : {}, orderBy: { createdAt: 'desc' }, take: 200, select: { id: true } });
      return { data: await this.views(tx, rows.map((r) => r.id)) };
    });
  }

  async decide(id: string, status: 'approved' | 'rejected' | 'suspended', reason?: string) {
    if (status !== 'approved' && !reason) throw CourierProblems.reasonRequired();
    const now = this.clock.now();
    const before = await this.db.inTenant(async (tx) => {
      const c = await tx.courier.findUnique({ where: { id } });
      if (!c) throw Problems.notFound('Courier');
      const allowed = { applied: ['approved', 'rejected'], approved: ['suspended'], suspended: ['approved'], rejected: ['approved'] }[c.status];
      if (!allowed.includes(status)) throw new ProblemError(409, 'COURIER_STATUS_INVALID', 'That status change is not allowed', `A ${c.status} courier cannot become ${status}`);
      if (status === 'approved' && c.kycStatus !== 'verified') throw CourierProblems.kycNotVerified();
      if (status === 'suspended') {
        const active = await tx.delivery.count({ where: { courierId: id, status: { in: [...COURIER_ACTIVE_DELIVERY_STATES] } } });
        if (active) throw CourierProblems.courierBusy();
        await tx.deliveryOffer.updateMany({ where: { courierId: id, status: 'pending' }, data: { status: 'withdrawn', respondedAt: now } });
      }
      await tx.courier.update({
        where: { id },
        data: {
          status, decisionReason: status === 'approved' ? null : reason!, updatedAt: now,
          ...(status === 'approved' ? { approvedAt: now } : { online: false, onlineSince: null }),
        },
      });
      const role = await tx.role.findFirstOrThrow({ where: { tenantId: null, key: 'courier' }, select: { id: true } });
      if (status === 'approved') {
        const has = await tx.roleAssignment.findFirst({ where: { userId: c.userId, roleId: role.id }, select: { id: true } });
        if (!has) await tx.roleAssignment.create({ data: { tenantId: c.tenantId, userId: c.userId, roleId: role.id, grantedBy: RequestContextStore.require().principal?.userId ?? null } });
      } else {
        await tx.roleAssignment.deleteMany({ where: { userId: c.userId, roleId: role.id } });
      }
      return c.status;
    });
    await this.audit.write(auditRecord({ action: `courier.${status}`, entityType: 'courier', entityId: id, before: { status: before }, after: { status }, reason }));
    return this.db.inTenant(async (tx) => (await this.views(tx, [id]))[0]!);
  }

  async remitCash(id: string, amount: number, method: string, reference?: string) {
    const now = this.clock.now();
    const recordedBy = RequestContextStore.require().principal!.userId;
    await this.db.inTenant(async (tx) => {
      const c = await tx.courier.findUnique({ where: { id }, select: { id: true, tenantId: true } });
      if (!c) throw Problems.notFound('Courier');
      await tx.$executeRaw`SELECT 1 FROM couriers WHERE id = ${id}::uuid FOR UPDATE`;
      const held = (await this.cashHeld(tx, [id])).get(id) ?? 0n;
      if (BigInt(amount) > held) throw CourierProblems.cashTooHigh();
      const r = await tx.cashRemittance.create({ data: { tenantId: c.tenantId, courierId: id, amountKobo: BigInt(amount), method, reference: reference ?? null, recordedBy, createdAt: now } });
      await this.ledger.post(tx, {
        tenantId: c.tenantId, type: 'cash.remitted', refType: 'courier', refId: id, idempotencyKey: `cash.remitted:${r.id}`,
        currency: await tenantCurrency(tx), postings: cashRemittancePostings(amount), owners: { courier: id }, at: now, memo: `${method}${reference ? ` ${reference}` : ''}`,
      });
    });
    await this.audit.write(auditRecord({ action: 'courier.cash_remitted', entityType: 'courier', entityId: id, after: { amount, method, reference: reference ?? null } }));
    return this.db.inTenant(async (tx) => (await this.views(tx, [id]))[0]!);
  }

  async settings() {
    return this.db.inTenant(async (tx) => {
      const [s, c] = await Promise.all([dispatchSettings(tx), tenantCurrency(tx)]);
      return {
        offerTimeoutS: s.offerTimeoutS, baseRadiusM: s.baseRadiusM, maxActiveJobs: s.maxActiveJobs, locationFreshS: s.locationFreshS, alertAfterOffers: s.alertAfterOffers,
        cashFloatCap: toMoney(s.cashFloatCapKobo, c), courierBase: toMoney(s.courierBaseKobo, c), courierPerKm: toMoney(s.courierPerKmKobo, c),
        courierPerMinute: toMoney(s.courierPerMinKobo, c), courierMinimum: toMoney(s.courierMinKobo, c), commissionBps: s.commissionBps, commissionVatBps: s.commissionVatBps,
      };
    });
  }

  async putSettings(b: z.infer<typeof DispatchSettingsBody>) {
    const tenantId = RequestContextStore.requireTenant().id;
    const data = {
      offerTimeoutS: b.offerTimeoutS, baseRadiusM: b.baseRadiusM, maxActiveJobs: b.maxActiveJobs, locationFreshS: b.locationFreshS, alertAfterOffers: b.alertAfterOffers,
      cashFloatCapKobo: BigInt(b.cashFloatCap), courierBaseKobo: BigInt(b.courierBase), courierPerKmKobo: BigInt(b.courierPerKm),
      courierPerMinKobo: BigInt(b.courierPerMinute), courierMinKobo: BigInt(b.courierMinimum), commissionBps: b.commissionBps, commissionVatBps: b.commissionVatBps,
    };
    await this.db.inTenant((tx) => tx.dispatchSettings.upsert({ where: { tenantId }, create: { tenantId, ...data }, update: data }));
    await this.audit.write(auditRecord({ action: 'dispatch.settings_updated', entityType: 'tenant', entityId: tenantId, after: b }));
    return this.settings();
  }

  /** Jobs waiting for a courier, most offers refused first (the ops "unassigned" queue). */
  async unassigned() {
    return this.db.inTenant(async (tx) => {
      const rows = await tx.delivery.findMany({ where: { status: 'COURIER_ASSIGNMENT_PENDING' }, orderBy: [{ unassignedAlert: 'desc' }, { failedOffers: 'desc' }, { createdAt: 'asc' }], take: 200 });
      const numbers = new Map((await tx.order.findMany({ where: { id: { in: rows.map((r) => r.orderId) } }, select: { id: true, number: true } })).map((o) => [o.id, o.number]));
      return {
        data: rows.map((d) => ({
          id: d.id, orderId: d.orderId, orderNumber: numbers.get(d.orderId)!, status: d.status, failedOffers: d.failedOffers, alert: d.unassignedAlert,
          dispatchAfter: d.dispatchAfter.toISOString(), createdAt: d.createdAt.toISOString(),
        })),
      };
    });
  }

  /** Ops assigns a courier directly (they agreed by phone). Live offers for the job are withdrawn. */
  async manualAssign(deliveryId: string, courierId: string, reason: string) {
    const now = this.clock.now();
    const actorId = RequestContextStore.require().principal!.userId;
    await this.db.inTenant(async (tx) => {
      const c = await tx.courier.findUnique({ where: { id: courierId } });
      if (!c) throw Problems.notFound('Courier');
      if (c.status !== 'approved') throw CourierProblems.notApproved();
      const d = await lockDelivery(tx, { id: deliveryId });
      if (!d) throw Problems.notFound('Delivery');
      if (d.status !== 'COURIER_ASSIGNMENT_PENDING') throw CourierProblems.notPending();
      const active = await tx.delivery.count({ where: { courierId, status: { in: [...COURIER_ACTIVE_DELIVERY_STATES] } } });
      if (active >= (await dispatchSettings(tx)).maxActiveJobs) throw CourierProblems.courierBusy();
      await tx.deliveryOffer.updateMany({ where: { deliveryId, status: 'pending' }, data: { status: 'withdrawn', respondedAt: now } });
      await tx.deliveryOffer.updateMany({ where: { courierId, status: 'pending' }, data: { status: 'withdrawn', respondedAt: now } });
      await deliveryTransition(tx, d, 'assign', 'ops', { at: now, actorId, courierId, data: { reason }, set: { assignedAt: now, unassignedAlert: false } });
    });
    await this.audit.write(auditRecord({ action: 'delivery.manually_assigned', entityType: 'delivery', entityId: deliveryId, after: { courierId }, reason }));
    return this.unassigned();
  }
}
