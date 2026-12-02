import { Inject, Injectable, Logger } from '@nestjs/common';
import { ACTIVE_ORDER_STATES, COURIER_ACTIVE_DELIVERY_STATES, trackingStage, type DeliveryStatus, type OrderStatus } from '@trekk/domain';
import { auditRecord, AUDIT_WRITER, type AuditWriter } from '../audit/audit';
import { CLOCK, type Clock } from '../common/clock';
import { ProblemError, Problems } from '../common/problem';
import { RequestContextStore } from '../common/request-context';
import { DB, type Db } from '../db/db';
import { Prisma } from '../generated/prisma/client';
import { CouriersService } from '../dispatch/couriers.service';
import { deliveryTransition, lockDelivery } from '../dispatch/delivery-flow';
import { lockOrder, transition } from '../orders/order-flow';
import { PAYMENT_WINDOW_MS } from '../orders/orders.service';
import { PaymentsService } from '../payments/payments.service';

/** When an order counts as delayed on the ops board (minutes). */
const SLA = { accept: 5, courier: 10, pickupAfterReady: 15, deliveryOverEta: 15 } as const;

export const OpsProblems = {
  goodsOnBoard: () => new ProblemError(409, 'GOODS_ON_BOARD', 'The rider already has the order', 'Contact the rider; reassigning is only possible before pickup'),
};

@Injectable()
export class OpsService {
  private readonly log = new Logger('Ops');
  private lastMaintenance = 0;

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(AUDIT_WRITER) private readonly audit: AuditWriter,
    private readonly couriers: CouriersService,
    private readonly payments: PaymentsService,
  ) {}

  /** The ops board: every active order with its stage and why it is late, and every online courier. */
  async live() {
    const now = this.clock.now();
    return this.db.inTenant(async (tx) => {
      const rows = await tx.$queryRaw<Array<{
        id: string; number: number; status: OrderStatus; createdAt: Date; placedAt: Date | null; merchant: string; branch: string;
        deliveryStatus: DeliveryStatus | null; courierName: string | null; courierId: string | null; deliveryId: string | null;
        failedOffers: number | null; alert: boolean | null; acceptedAt: Date | null; readyAt: Date | null; pickedUpAt: Date | null;
        etaMin: number; prepMin: number; total: bigint; method: string;
      }>>`
        SELECT o.id::text, o.number, o.status::text AS status, o.created_at AS "createdAt", o.placed_at AS "placedAt",
               m.brand_name AS merchant, b.name AS branch, d.status::text AS "deliveryStatus", c.full_name AS "courierName",
               c.id::text AS "courierId", d.id::text AS "deliveryId", d.failed_offers AS "failedOffers", d.unassigned_alert AS alert,
               (SELECT at FROM order_status_history h WHERE h.order_id = o.id AND h.to_status = 'MERCHANT_ACCEPTED' LIMIT 1) AS "acceptedAt",
               (SELECT at FROM order_status_history h WHERE h.order_id = o.id AND h.to_status = 'READY_FOR_PICKUP' LIMIT 1) AS "readyAt",
               d.picked_up_at AS "pickedUpAt", (o.route_duration_s / 60)::int AS "etaMin", o.prep_time_min AS "prepMin",
               o.total_kobo AS total, o.payment_method::text AS method
        FROM orders o JOIN merchants m ON m.id = o.merchant_id JOIN merchant_branches b ON b.id = o.branch_id
        LEFT JOIN deliveries d ON d.order_id = o.id LEFT JOIN couriers c ON c.id = d.courier_id
        WHERE o.status IN (${Prisma.join(ACTIVE_ORDER_STATES.filter((s) => s !== 'PAYMENT_PENDING').map((s) => Prisma.sql`${s}::"OrderStatus"`))})
        ORDER BY o.created_at`;
      const mins = (from: Date | null) => (from ? Math.floor((now.getTime() - from.getTime()) / 60_000) : 0);
      const orders = rows.map((r) => {
        let delayed: string | null = null;
        if (r.status === 'ORDER_PLACED' && mins(r.placedAt) >= SLA.accept) delayed = `Store has not accepted for ${mins(r.placedAt)} min`;
        else if (r.deliveryStatus === 'COURIER_ASSIGNMENT_PENDING' && (r.alert || (r.acceptedAt && mins(r.acceptedAt) >= Math.max(SLA.courier, r.prepMin)))) delayed = `No rider yet (${r.failedOffers ?? 0} offers refused)`;
        else if (r.readyAt && !r.pickedUpAt && mins(r.readyAt) >= SLA.pickupAfterReady) delayed = `Ready ${mins(r.readyAt)} min ago, not picked up`;
        else if (r.pickedUpAt && mins(r.pickedUpAt) >= r.etaMin + SLA.deliveryOverEta) delayed = `On the road for ${mins(r.pickedUpAt)} min`;
        return {
          id: r.id, number: r.number, status: r.status, stage: trackingStage(r.status, r.deliveryStatus), merchant: r.merchant, branch: r.branch,
          ageMinutes: mins(r.placedAt ?? r.createdAt), paymentMethod: r.method, total: { amount: Number(r.total), currency: 'NGN' },
          delivery: r.deliveryId ? { id: r.deliveryId, status: r.deliveryStatus!, courierId: r.courierId, courierName: r.courierName, failedOffers: r.failedOffers ?? 0 } : null,
          delayed,
        };
      });
      const couriers = await tx.$queryRaw<Array<{ id: string; name: string; lat: number | null; lng: number | null; at: Date | null; jobs: number; vehicle: string }>>`
        SELECT c.id::text, c.full_name AS name, ST_Y(c.last_location::geometry) AS lat, ST_X(c.last_location::geometry) AS lng, c.last_location_at AS at,
               c.vehicle_type::text AS vehicle,
               (SELECT count(*)::int FROM deliveries d WHERE d.courier_id = c.id AND d.status IN (${Prisma.join(COURIER_ACTIVE_DELIVERY_STATES.map((s) => Prisma.sql`${s}::"DeliveryStatus"`))})) AS jobs
        FROM couriers c WHERE c.online ORDER BY c.full_name`;
      return {
        at: now.toISOString(),
        orders,
        delayedCount: orders.filter((o) => o.delayed).length,
        couriers: couriers.map((c) => ({
          id: c.id, name: c.name, vehicleType: c.vehicle, activeJobs: c.jobs,
          location: c.lat === null || c.lng === null || !c.at ? null : { lat: c.lat, lng: c.lng, at: c.at.toISOString(), ageSeconds: Math.round((now.getTime() - c.at.getTime()) / 1000) },
        })),
      };
    });
  }

  /**
   * Takes a job from its courier before pickup (stuck, unreachable, wrong place) and gives it to another courier,
   * or back to automatic dispatch when none is given. After pickup the goods are with the courier: refused.
   */
  async reassign(deliveryId: string, reason: string, courierId?: string) {
    const now = this.clock.now();
    const actorId = RequestContextStore.require().principal!.userId;
    const previous = await this.db.inTenant(async (tx) => {
      const d = await lockDelivery(tx, { id: deliveryId });
      if (!d) throw Problems.notFound('Delivery');
      if (d.status === 'COURIER_ASSIGNMENT_PENDING') return null;
      if (!['COURIER_ASSIGNED', 'COURIER_ARRIVED_AT_PICKUP'].includes(d.status)) throw OpsProblems.goodsOnBoard();
      await deliveryTransition(tx, d, 'unassign', 'ops', { at: now, actorId, data: { reason } });
      await tx.delivery.update({ where: { id: deliveryId }, data: { dispatchAfter: now } });
      return d.courierId;
    });
    await this.audit.write(auditRecord({ action: 'delivery.unassigned', entityType: 'delivery', entityId: deliveryId, before: { courierId: previous }, reason }));
    if (courierId) {
      if (courierId === previous) throw new ProblemError(422, 'SAME_COURIER', 'Choose a different rider');
      await this.couriers.manualAssign(deliveryId, courierId, reason);
    }
    return this.live();
  }

  // ───────────── Maintenance (runs with the dispatch timer / worker) ─────────────

  /**
   * Every minute: card orders still unpaid after the payment window are closed (a late payment is refunded by the
   * webhook path), and refunds Paystack refused are sent again.
   */
  async maintenance(force = false): Promise<{ expired: number; refundsRetried: number }> {
    const now = this.clock.now();
    if (!force && now.getTime() - this.lastMaintenance < 60_000) return { expired: 0, refundsRetried: 0 };
    this.lastMaintenance = now.getTime();
    const cutoff = new Date(now.getTime() - PAYMENT_WINDOW_MS);
    const tenants = await this.db.client.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('SET LOCAL ROLE trekk_platform');
      return tx.$queryRaw<Array<{ id: string }>>`
        SELECT DISTINCT tenant_id::text AS id FROM orders WHERE status IN ('PAYMENT_PENDING', 'PAYMENT_FAILED') AND created_at < ${cutoff}
        UNION SELECT DISTINCT tenant_id::text FROM refunds WHERE status = 'failed' AND attempts < 5`;
    });
    let expired = 0; let refundsRetried = 0;
    for (const t of tenants) {
      try {
        expired += await this.db.inTenant(async (tx) => {
          const stale = await tx.order.findMany({ where: { status: { in: ['PAYMENT_PENDING', 'PAYMENT_FAILED'] }, createdAt: { lt: cutoff } }, select: { id: true }, take: 100 });
          for (const s of stale) {
            let o = (await lockOrder(tx, s.id))!;
            if (o.status === 'PAYMENT_PENDING') o = await transition(tx, o, 'payment_failed', 'system', { at: now, reason: 'not paid in time' });
            await transition(tx, o, 'customer_cancel', 'system', { at: now, reason: 'Payment not completed within 30 minutes' });
            await tx.payment.updateMany({ where: { orderId: s.id, status: 'pending' }, data: { status: 'abandoned' } });
            await tx.promoRedemption.deleteMany({ where: { orderId: s.id } });
          }
          return stale.length;
        }, t.id);
        refundsRetried += await this.payments.retryFailedRefunds(t.id, now);
      } catch (e) {
        this.log.error(`maintenance for tenant ${t.id} failed: ${(e as Error).message}`);
      }
    }
    return { expired, refundsRetried };
  }
}

