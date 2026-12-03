import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  COURIER_ACTIVE_DELIVERY_STATES, orderCompletionPostings, rankCandidates, searchRadiusMeters, splitOrder, withinCashFloat,
  type Quote,
} from '@trekk/domain';
import { auditRecord, AUDIT_WRITER, type AuditWriter } from '../audit/audit';
import { CLOCK, type Clock } from '../common/clock';
import { Problems } from '../common/problem';
import type { Principal } from '../common/request-context';
import { DB, type Db, type Tx } from '../db/db';
import { Prisma } from '../generated/prisma/client';
import { LedgerService } from '../ledger/ledger.service';
import { lockOrder, transition } from '../orders/order-flow';
import { DeliveryProblems, deliveryTransition, dispatchSettings, lockDelivery, type DeliveryRef, type Settings } from './delivery-flow';

/** A courier is not offered the same job again for this long after they let it go. */
const REOFFER_AFTER_MS = 5 * 60_000;
const ACTIVE = COURIER_ACTIVE_DELIVERY_STATES.map((s) => Prisma.sql`${s}::"DeliveryStatus"`);

interface CandidateRow {
  id: string; lat: number; lng: number; activeJobs: number; offered7d: number; accepted7d: number;
  idleSince: Date | null; cashHeld: bigint; floatCap: bigint | null;
}

export interface TickResult { expired: number; offered: number; waiting: number }

@Injectable()
export class DispatchService {
  private readonly log = new Logger('Dispatch');

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(AUDIT_WRITER) private readonly audit: AuditWriter,
    private readonly ledger: LedgerService,
  ) {}

  // ───────────── Engine ─────────────

  /** One pass over every tenant with work: expire unanswered offers, then offer due jobs. Safe to run concurrently. */
  async tick(): Promise<TickResult> {
    const now = this.clock.now();
    const tenants = await this.db.client.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('SET LOCAL ROLE trekk_platform');
      return tx.$queryRaw<Array<{ id: string }>>`
        SELECT DISTINCT tenant_id::text AS id FROM deliveries WHERE status = 'COURIER_ASSIGNMENT_PENDING'
        UNION SELECT DISTINCT tenant_id::text FROM delivery_offers WHERE status = 'pending'`;
    });
    const total: TickResult = { expired: 0, offered: 0, waiting: 0 };
    for (const t of tenants) {
      try {
        const r = await this.tickTenant(t.id, now);
        total.expired += r.expired; total.offered += r.offered; total.waiting += r.waiting;
      } catch (e) {
        this.log.error(`tick for tenant ${t.id} failed: ${(e as Error).message}`);
      }
    }
    return total;
  }

  private async tickTenant(tenantId: string, now: Date): Promise<TickResult> {
    return this.db.inTenant(async (tx) => {
      const s = await dispatchSettings(tx);
      const expired = await tx.$queryRaw<Array<{ deliveryId: string }>>`
        UPDATE delivery_offers SET status = 'expired', responded_at = ${now}
        WHERE status = 'pending' AND expires_at <= ${now} RETURNING delivery_id::text AS "deliveryId"`;
      for (const e of expired) {
        await tx.delivery.updateMany({ where: { id: e.deliveryId }, data: { failedOffers: { increment: 1 } } });
      }
      // Due jobs with no live offer. SKIP LOCKED: another worker may be on the same job.
      const due = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT d.id::text FROM deliveries d
        WHERE d.status = 'COURIER_ASSIGNMENT_PENDING' AND d.dispatch_after <= ${now}
          AND NOT EXISTS (SELECT 1 FROM delivery_offers o WHERE o.delivery_id = d.id AND o.status = 'pending')
        ORDER BY d.dispatch_after
        FOR UPDATE SKIP LOCKED`;
      let offered = 0;
      for (const d of due) if (await this.offerNext(tx, d.id, s, now)) offered++;
      return { expired: expired.length, offered, waiting: due.length - offered };
    }, tenantId);
  }

  /** Picks the best available courier for one job and sends them an offer. Returns false when nobody fits. */
  private async offerNext(tx: Tx, deliveryId: string, s: Settings, now: Date): Promise<boolean> {
    const d = await tx.delivery.findUniqueOrThrow({ where: { id: deliveryId } });
    const [branch] = await tx.$queryRaw<Array<{ lat: number; lng: number; cityId: string }>>`
      SELECT ST_Y(location::geometry) AS lat, ST_X(location::geometry) AS lng, city_id::text AS "cityId"
      FROM merchant_branches WHERE id = ${d.branchId}::uuid`;
    const order = await tx.order.findUniqueOrThrow({ where: { id: d.orderId }, select: { status: true, prepTimeMin: true, updatedAt: true, history: { where: { toStatus: 'MERCHANT_ACCEPTED' }, select: { at: true }, take: 1 } } });
    const radius = Math.max(s.baseRadiusM, searchRadiusMeters(d.failedOffers, s.baseRadiusM));
    const fresh = new Date(now.getTime() - s.locationFreshS * 1000);
    const since7d = new Date(now.getTime() - 7 * 86_400_000);
    const reofferBefore = new Date(now.getTime() - REOFFER_AFTER_MS);
    const pickup = Prisma.sql`ST_SetSRID(ST_MakePoint(${branch!.lng}, ${branch!.lat}), 4326)::geography`;
    const rows = await tx.$queryRaw<CandidateRow[]>`
      SELECT c.id::text, ST_Y(c.last_location::geometry) AS lat, ST_X(c.last_location::geometry) AS lng,
             (SELECT count(*)::int FROM deliveries x WHERE x.courier_id = c.id AND x.status IN (${Prisma.join(ACTIVE)})) AS "activeJobs",
             (SELECT count(*)::int FROM delivery_offers o WHERE o.courier_id = c.id AND o.created_at >= ${since7d} AND o.status <> 'withdrawn' AND o.status <> 'pending') AS "offered7d",
             (SELECT count(*)::int FROM delivery_offers o WHERE o.courier_id = c.id AND o.created_at >= ${since7d} AND o.status = 'accepted') AS "accepted7d",
             COALESCE(c.last_job_ended_at, c.online_since) AS "idleSince",
             COALESCE((SELECT SUM(CASE WHEN e.direction = 'dr' THEN e.amount_kobo ELSE -e.amount_kobo END)
                       FROM ledger_accounts a JOIN ledger_entries e ON e.account_id = a.id
                       WHERE a.code = 'courier_cash_held' AND a.owner_id = c.id), 0)::bigint AS "cashHeld",
             c.cash_float_cap_kobo AS "floatCap"
      FROM couriers c
      WHERE c.status = 'approved' AND c.online AND c.city_id = ${branch!.cityId}::uuid
        AND c.last_location_at >= ${fresh} AND ST_DWithin(c.last_location, ${pickup}, ${radius})
        AND NOT EXISTS (SELECT 1 FROM delivery_offers o WHERE o.courier_id = c.id AND o.status = 'pending')
        AND NOT EXISTS (SELECT 1 FROM delivery_offers o WHERE o.courier_id = c.id AND o.delivery_id = ${deliveryId}::uuid AND o.created_at > ${reofferBefore})`;
    const eligible = rows.filter((r) => r.activeJobs < s.maxActiveJobs
      && (d.codAmountKobo === 0n || withinCashFloat(Number(r.cashHeld), Number(d.codAmountKobo), Number(r.floatCap ?? s.cashFloatCapKobo))));
    if (!eligible.length) {
      if (d.failedOffers >= s.alertAfterOffers && !d.unassignedAlert) await tx.delivery.update({ where: { id: d.id }, data: { unassignedAlert: true } });
      return false;
    }
    const acceptedAt = order.history[0]?.at ?? order.updatedAt;
    const readyAt = acceptedAt.getTime() + order.prepTimeMin * 60_000;
    const ranked = rankCandidates(branch!, Math.max(0, (readyAt - now.getTime()) / 1000), eligible.map((r) => ({
      courierId: r.id, position: { lat: r.lat, lng: r.lng }, activeJobs: r.activeJobs,
      acceptanceRate: r.offered7d ? r.accepted7d / r.offered7d : 1,
      idleMinutes: r.idleSince ? (now.getTime() - r.idleSince.getTime()) / 60_000 : 0,
    })));
    const best = ranked[0]!;
    await tx.deliveryOffer.create({
      data: {
        tenantId: d.tenantId, deliveryId: d.id, courierId: best.courierId, score: best.score, etaS: best.etaToPickupS,
        distanceM: best.distanceM, expiresAt: new Date(now.getTime() + s.offerTimeoutS * 1000), createdAt: now,
      },
    });
    return true;
  }

  // ───────────── Courier side ─────────────

  /** The approved courier behind this login, or 403. */
  async courierOf(tx: Tx, p: Principal) {
    const c = await tx.courier.findFirst({ where: { userId: p.userId } });
    if (!c || c.status !== 'approved') throw DeliveryProblems.notCourier();
    return c;
  }

  async respond(p: Principal, offerId: string, accept: boolean) {
    const now = this.clock.now();
    const jobId = await this.db.inTenant(async (tx) => {
      const c = await this.courierOf(tx, p);
      const offer = await tx.deliveryOffer.findFirst({ where: { id: offerId, courierId: c.id } });
      if (!offer) throw Problems.notFound('Offer');
      const d = (await lockDelivery(tx, { id: offer.deliveryId }))!;
      const fresh = await tx.deliveryOffer.findUniqueOrThrow({ where: { id: offerId } });
      if (fresh.status !== 'pending' || fresh.expiresAt <= now || d.status !== 'COURIER_ASSIGNMENT_PENDING') {
        if (fresh.status === 'pending') {
          await tx.deliveryOffer.update({ where: { id: offerId }, data: { status: 'expired', respondedAt: now } });
          await tx.delivery.update({ where: { id: d.id }, data: { failedOffers: { increment: 1 } } });
        }
        throw DeliveryProblems.offerGone();
      }
      if (!accept) {
        await tx.deliveryOffer.update({ where: { id: offerId }, data: { status: 'declined', respondedAt: now } });
        await tx.delivery.update({ where: { id: d.id }, data: { failedOffers: { increment: 1 } } });
        return null;
      }
      const s = await dispatchSettings(tx);
      const active = await tx.delivery.count({ where: { courierId: c.id, status: { in: [...COURIER_ACTIVE_DELIVERY_STATES] } } });
      if (active >= s.maxActiveJobs) throw DeliveryProblems.busy();
      await tx.deliveryOffer.update({ where: { id: offerId }, data: { status: 'accepted', respondedAt: now } });
      await deliveryTransition(tx, d, 'assign', 'system', { at: now, courierId: c.id, actorId: p.userId, data: { offerId }, set: { assignedAt: now, unassignedAlert: false } });
      return d.id;
    });
    return jobId ? this.job(p, jobId) : { declined: true as const };
  }

  /**
   * The courier's live offer, if any. Polled by every online courier's app (push wakes it sooner), so the usual
   * "no offer" answer is one query: the courier's status and their pending offer together.
   */
  async currentOffer(p: Principal) {
    const now = this.clock.now();
    return this.db.inTenant(async (tx) => {
      const [row] = await tx.$queryRaw<Array<{ status: string; offerId: string | null }>>`
        SELECT c.status::text AS status,
               (SELECT o.id::text FROM delivery_offers o WHERE o.courier_id = c.id AND o.status = 'pending' AND o.expires_at > ${now} LIMIT 1) AS "offerId"
        FROM couriers c WHERE c.user_id = ${p.userId}::uuid`;
      if (!row || row.status !== 'approved') throw DeliveryProblems.notCourier();
      if (!row.offerId) return { offer: null };
      const o = await tx.deliveryOffer.findUniqueOrThrow({ where: { id: row.offerId } });
      const view = await this.jobView(tx, o.deliveryId, false);
      return {
        offer: {
          id: o.id, expiresAt: o.expiresAt.toISOString(), secondsLeft: Math.max(0, Math.round((o.expiresAt.getTime() - now.getTime()) / 1000)),
          distanceToPickupM: o.distanceM, etaToPickupMin: Math.max(1, Math.round(o.etaS / 60)),
          job: view,
        },
      };
    });
  }

  /** What the courier sees about a job. Customer address details only once the job is theirs. */
  private async jobView(tx: Tx, deliveryId: string, mine: boolean) {
    const d = await tx.delivery.findUniqueOrThrow({ where: { id: deliveryId } });
    const o = await tx.order.findUniqueOrThrow({
      where: { id: d.orderId },
      select: { id: true, number: true, status: true, currency: true, address: true, instructions: true, routeDistanceM: true, paymentMethod: true, items: { select: { name: true, quantity: true } } },
    });
    const [b] = await tx.$queryRaw<Array<{ name: string; address: string; lat: number; lng: number; phone: string | null; brandName: string }>>`
      SELECT b.name, b.address, ST_Y(b.location::geometry) AS lat, ST_X(b.location::geometry) AS lng, b.phone_e164 AS phone, m.brand_name AS "brandName"
      FROM merchant_branches b JOIN merchants m ON m.id = b.merchant_id WHERE b.id = ${d.branchId}::uuid`;
    const a = o.address as { label?: string; formatted: string; landmark?: string | null; instructions?: string | null; lat: number; lng: number; zone?: { name: string } };
    const money = (v: bigint) => ({ amount: Number(v), currency: o.currency });
    return {
      id: d.id, status: d.status, orderNumber: o.number, orderStatus: o.status,
      pickup: { name: `${b!.brandName} · ${b!.name}`, address: b!.address, lat: b!.lat, lng: b!.lng, phone: mine ? b!.phone : null },
      dropoff: mine
        ? { area: a.zone?.name ?? null, address: a.formatted, landmark: a.landmark ?? null, instructions: [a.instructions, o.instructions].filter(Boolean).join(' · ') || null, lat: a.lat, lng: a.lng }
        : { area: a.zone?.name ?? null, address: null, landmark: null, instructions: null, lat: Math.round(a.lat * 100) / 100, lng: Math.round(a.lng * 100) / 100 },
      distanceM: o.routeDistanceM,
      earning: money(d.earningKobo), tip: money(d.tipKobo),
      collectCash: d.codAmountKobo > 0n ? money(d.codAmountKobo) : null,
      items: mine ? o.items.map((i) => `${i.quantity} × ${i.name}`) : [],
      assignedAt: d.assignedAt?.toISOString() ?? null, pickedUpAt: d.pickedUpAt?.toISOString() ?? null, deliveredAt: d.deliveredAt?.toISOString() ?? null,
    };
  }

  async job(p: Principal, deliveryId: string) {
    return this.db.inTenant(async (tx) => {
      const c = await this.courierOf(tx, p);
      const d = await tx.delivery.findFirst({ where: { id: deliveryId, courierId: c.id }, select: { id: true } });
      if (!d) throw Problems.notFound('Job');
      return this.jobView(tx, deliveryId, true);
    });
  }

  async activeJobs(p: Principal) {
    return this.db.inTenant(async (tx) => {
      const c = await this.courierOf(tx, p);
      const rows = await tx.delivery.findMany({ where: { courierId: c.id, status: { in: [...COURIER_ACTIVE_DELIVERY_STATES] } }, orderBy: { assignedAt: 'asc' }, select: { id: true } });
      return { data: await Promise.all(rows.map((r) => this.jobView(tx, r.id, true))) };
    });
  }

  /** Courier steps on their own job. Codes prove the hand-overs; pickup and delivery move the order too. */
  async step(p: Principal, deliveryId: string, step: 'arrived_pickup' | 'picked_up' | 'arrived_dropoff' | 'delivered' | 'failed' | 'release', body: { code?: string; reason?: string }) {
    const now = this.clock.now();
    await this.db.inTenant(async (tx) => {
      const c = await this.courierOf(tx, p);
      const owned = await tx.delivery.findFirst({ where: { id: deliveryId, courierId: c.id }, select: { id: true, pickupCode: true, dropoffCode: true } });
      if (!owned) throw Problems.notFound('Job');
      let d: DeliveryRef = (await lockDelivery(tx, { id: deliveryId }))!;
      const meta = { at: now, actorId: p.userId };
      switch (step) {
        case 'arrived_pickup':
          await deliveryTransition(tx, d, 'arrive_pickup', 'courier', meta);
          break;
        case 'picked_up': {
          if (body.code !== owned.pickupCode) throw DeliveryProblems.wrongCode('pickup');
          d = await deliveryTransition(tx, d, 'pick_up', 'courier', { ...meta, set: { pickedUpAt: now } });
          await deliveryTransition(tx, d, 'start_transit', 'system', { at: now });
          const o = (await lockOrder(tx, d.orderId))!;
          await transition(tx, o, 'picked_up', 'system', { at: now, actorId: p.userId });
          break;
        }
        case 'arrived_dropoff':
          await deliveryTransition(tx, d, 'arrive_destination', 'courier', meta);
          break;
        case 'delivered': {
          if (body.code !== owned.dropoffCode) throw DeliveryProblems.wrongCode('dropoff');
          await deliveryTransition(tx, d, 'complete', 'courier', { ...meta, set: { deliveredAt: now } });
          const o = (await lockOrder(tx, d.orderId))!;
          await transition(tx, o, 'delivered', 'system', { at: now, actorId: p.userId });
          await tx.courier.update({ where: { id: c.id }, data: { lastJobEndedAt: now } });
          await this.postCompletion(tx, d.orderId, c.id, now);
          break;
        }
        case 'failed': {
          if (!body.reason) throw Problems.validation([{ path: 'reason', message: 'Say what happened' }]);
          await deliveryTransition(tx, d, 'fail', 'courier', { ...meta, data: { reason: body.reason }, set: { failureReason: body.reason } });
          const o = (await lockOrder(tx, d.orderId))!;
          await transition(tx, o, 'delivery_failed', 'system', { at: now, actorId: p.userId, reason: body.reason });
          await tx.courier.update({ where: { id: c.id }, data: { lastJobEndedAt: now } });
          break;
        }
        case 'release':
          // The courier cannot do the job after all (before pickup): back to dispatch, counted as a refusal.
          await deliveryTransition(tx, d, 'unassign', 'courier', { ...meta, data: { reason: body.reason ?? 'released by courier' } });
          await tx.delivery.update({ where: { id: d.id }, data: { failedOffers: { increment: 1 }, dispatchAfter: now } });
          break;
      }
    });
    if (step === 'failed' || step === 'release') {
      await this.audit.write(auditRecord({ action: `delivery.${step}`, entityType: 'delivery', entityId: deliveryId, reason: body.reason ?? undefined }));
    }
    return step === 'release' ? { released: true as const } : this.job(p, deliveryId);
  }

  /** Revenue is recognised at delivery (T22): release the prepayment (or the courier's cash) into payables and revenue. */
  private async postCompletion(tx: Tx, orderId: string, courierId: string, at: Date) {
    const o = await tx.order.findUniqueOrThrow({ where: { id: orderId }, select: { tenantId: true, quoteId: true, merchantId: true, paymentMethod: true, currency: true, itemRefundKobo: true } });
    const quote = await tx.priceQuote.findUniqueOrThrow({ where: { id: o.quoteId }, select: { breakdown: true } });
    const d = await tx.delivery.findFirstOrThrow({ where: { orderId }, select: { earningKobo: true } });
    const s = await dispatchSettings(tx);
    const quoted = (quote.breakdown as unknown as { quote: Quote }).quote;
    // Items the store could not supply were refunded: the merchant is paid (and commissioned) on what was delivered.
    const refunded = Number(o.itemRefundKobo);
    const q: Quote = refunded ? { ...quoted, subtotal: quoted.subtotal - refunded, total: quoted.total - refunded } : quoted;
    const merchant = await tx.merchant.findUniqueOrThrow({ where: { id: o.merchantId }, select: { commissionBps: true } });
    const split = splitOrder(q, { rateBps: merchant.commissionBps ?? s.commissionBps, fixed: 0, vatBps: s.commissionVatBps }, Number(d.earningKobo));
    await this.ledger.post(tx, {
      tenantId: o.tenantId, type: 'order.completed', refType: 'order', refId: orderId, idempotencyKey: `order.completed:${orderId}`,
      currency: o.currency, postings: orderCompletionPostings(q, split, o.paymentMethod === 'cod' ? 'cod' : 'online'),
      owners: { merchant: o.merchantId, courier: courierId }, at, memo: 'Order delivered',
    });
  }
}
