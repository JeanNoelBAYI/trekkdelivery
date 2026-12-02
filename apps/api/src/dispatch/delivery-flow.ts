/**
 * Delivery lifecycle helpers, shared by orders (create on accept, cancel on close) and dispatch.
 * Like order-flow: the domain machine decides, and status, history and an outbox event are written
 * in the caller's transaction.
 */
import {
  ActorNotAllowedError, computeCourierEarning, deliveryMachine, handoverCode, InvalidTransitionError, type ActorType,
  type DeliveryEvent, type DeliveryStatus,
} from '@trekk/domain';
import { ProblemError } from '../common/problem';
import type { Tx } from '../db/db';

export const DeliveryProblems = {
  invalidTransition: (from: string, event: string) =>
    new ProblemError(409, 'DELIVERY_INVALID_TRANSITION', 'This job cannot do that now', `"${event}" is not possible while the job is ${from}`),
  conflict: () => new ProblemError(409, 'DELIVERY_CONFLICT', 'The job changed at the same time. Reload and try again'),
  offerGone: () => new ProblemError(409, 'OFFER_EXPIRED', 'This offer is no longer available'),
  wrongCode: (which: 'pickup' | 'dropoff') => new ProblemError(422, which === 'pickup' ? 'PICKUP_CODE_INVALID' : 'DROPOFF_CODE_INVALID',
    which === 'pickup' ? 'That is not the code for this order' : 'That is not the customer\'s code',
    which === 'pickup' ? 'Ask the store for the 4-digit order code' : 'Ask the customer for the 4-digit code in their app'),
  notCourier: () => new ProblemError(403, 'NOT_A_COURIER', 'This account is not an approved courier'),
  busy: () => new ProblemError(409, 'COURIER_HAS_ACTIVE_JOB', 'Finish your current job first'),
  stale: () => new ProblemError(422, 'LOCATION_STALE', 'Your location is not up to date', 'Turn on location and try again'),
};

export interface Settings {
  offerTimeoutS: number; baseRadiusM: number; maxActiveJobs: number; locationFreshS: number; alertAfterOffers: number;
  cashFloatCapKobo: bigint; courierBaseKobo: bigint; courierPerKmKobo: bigint; courierPerMinKobo: bigint; courierMinKobo: bigint;
  commissionBps: number; commissionVatBps: number;
}

export const DEFAULT_SETTINGS: Settings = {
  offerTimeoutS: 30, baseRadiusM: 5000, maxActiveJobs: 1, locationFreshS: 120, alertAfterOffers: 8,
  cashFloatCapKobo: 2_000_000n, courierBaseKobo: 50_000n, courierPerKmKobo: 10_000n, courierPerMinKobo: 0n, courierMinKobo: 60_000n,
  commissionBps: 1500, commissionVatBps: 750,
};

export async function dispatchSettings(tx: Tx): Promise<Settings> {
  const row = await tx.dispatchSettings.findFirst();
  if (!row) return DEFAULT_SETTINGS;
  const { tenantId: _t, updatedAt: _u, ...s } = row;
  return s;
}

/** A courier leaving now takes about this long to reach a store in Lagos traffic (dispatch lead time). */
export const COURIER_LEAD_S = 10 * 60;

export interface DeliveryRef { id: string; tenantId: string; orderId: string; status: DeliveryStatus; version: number; courierId: string | null }

export async function lockDelivery(tx: Tx, where: { id?: string; orderId?: string }): Promise<DeliveryRef | null> {
  const rows = where.id
    ? await tx.$queryRaw<DeliveryRef[]>`
        SELECT id::text, tenant_id::text AS "tenantId", order_id::text AS "orderId", status::text AS status, version, courier_id::text AS "courierId"
        FROM deliveries WHERE id = ${where.id}::uuid FOR UPDATE`
    : await tx.$queryRaw<DeliveryRef[]>`
        SELECT id::text, tenant_id::text AS "tenantId", order_id::text AS "orderId", status::text AS status, version, courier_id::text AS "courierId"
        FROM deliveries WHERE order_id = ${where.orderId!}::uuid FOR UPDATE`;
  return rows[0] ?? null;
}

export interface DeliveryMeta { at: Date; actorId?: string | null; courierId?: string | null; data?: Record<string, unknown>; set?: Record<string, unknown> }

export async function deliveryTransition(tx: Tx, d: DeliveryRef, event: DeliveryEvent, actor: ActorType, meta: DeliveryMeta): Promise<DeliveryRef> {
  let to: DeliveryStatus;
  try {
    to = deliveryMachine.next(d.status, event, actor);
  } catch (e) {
    if (e instanceof InvalidTransitionError || e instanceof ActorNotAllowedError) throw DeliveryProblems.invalidTransition(d.status, event);
    throw e;
  }
  const version = d.version + 1;
  const courierId = to === 'COURIER_ASSIGNMENT_PENDING' || to === 'CANCELLED' ? null : (meta.courierId !== undefined ? meta.courierId : d.courierId);
  const n = await tx.delivery.updateMany({
    where: { id: d.id, version: d.version },
    data: { status: to, version, courierId, updatedAt: meta.at, ...(meta.set ?? {}) },
  });
  if (n.count !== 1) throw DeliveryProblems.conflict();
  await tx.deliveryStatusHistory.create({
    data: {
      tenantId: d.tenantId, deliveryId: d.id, fromStatus: d.status, toStatus: to, event, actorType: actor,
      actorId: meta.actorId ?? null, courierId: courierId ?? d.courierId, version, meta: (meta.data ?? {}) as object, at: meta.at,
    },
  });
  await tx.outboxEvent.create({
    data: {
      tenantId: d.tenantId, aggregateType: 'delivery', aggregateId: d.id, version, type: 'delivery.status_changed',
      payload: { deliveryId: d.id, orderId: d.orderId, from: d.status, to, event, courierId: courierId ?? null, at: meta.at.toISOString() },
      occurredAt: meta.at,
    },
  });
  return { ...d, status: to, version, courierId };
}

/** The store accepted: open the courier job. Offers start when a courier leaving then arrives as the order is ready. */
export async function createDeliveryForOrder(tx: Tx, orderId: string, at: Date): Promise<void> {
  const o = await tx.order.findUniqueOrThrow({
    where: { id: orderId },
    select: { tenantId: true, branchId: true, currency: true, prepTimeMin: true, routeDistanceM: true, routeDurationS: true, paymentMethod: true, totalKobo: true, tipKobo: true },
  });
  if (await tx.delivery.findFirst({ where: { orderId }, select: { id: true } })) return;
  const s = await dispatchSettings(tx);
  const earning = computeCourierEarning(o.currency, {
    base: Number(s.courierBaseKobo), perKm: Number(s.courierPerKmKobo), perMinute: Number(s.courierPerMinKobo), minimum: Number(s.courierMinKobo), boostBps: 10_000,
  }, { distanceMeters: o.routeDistanceM, durationSeconds: o.routeDurationS });
  const leadMs = Math.max(0, o.prepTimeMin * 60 - COURIER_LEAD_S) * 1000;
  const d = await tx.delivery.create({
    data: {
      tenantId: o.tenantId, orderId, branchId: o.branchId, dispatchAfter: new Date(at.getTime() + leadMs),
      pickupCode: handoverCode(), dropoffCode: handoverCode(),
      codAmountKobo: o.paymentMethod === 'cod' ? o.totalKobo : 0n, earningKobo: BigInt(earning.amount), tipKobo: o.tipKobo,
      createdAt: at, updatedAt: at,
    },
  });
  await tx.deliveryStatusHistory.create({
    data: { tenantId: o.tenantId, deliveryId: d.id, fromStatus: null, toStatus: 'COURIER_ASSIGNMENT_PENDING', event: 'created', actorType: 'system', version: 1, at },
  });
}

/** The order closed before pickup (store cancelled, ops): withdraw the job and any live offer. */
export async function cancelDeliveryForOrder(tx: Tx, orderId: string, at: Date): Promise<void> {
  const d = await lockDelivery(tx, { orderId });
  if (!d || !deliveryMachine.can(d.status, 'cancel', 'system')) return;
  await tx.deliveryOffer.updateMany({ where: { deliveryId: d.id, status: 'pending' }, data: { status: 'withdrawn', respondedAt: at } });
  await deliveryTransition(tx, d, 'cancel', 'system', { at, data: { reason: 'order closed' } });
}
