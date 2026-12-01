/**
 * The only way an order changes status: the domain state machine decides, and the new status,
 * a history row and an outbox event are written in the caller's transaction (decision T10).
 */
import {
  ActorNotAllowedError, InvalidTransitionError, orderMachine, type ActorType, type OrderEvent, type OrderStatus,
} from '@trekk/domain';
import { ProblemError } from '../common/problem';
import type { Tx } from '../db/db';

export const OrderProblems = {
  invalidTransition: (from: string, event: string) =>
    new ProblemError(409, 'ORDER_INVALID_TRANSITION', 'This order cannot do that now', `"${event}" is not possible while the order is ${from}`),
  actorNotAllowed: (event: string) => new ProblemError(403, 'ORDER_ACTOR_NOT_ALLOWED', 'Not allowed to do this to the order', event),
  conflict: () => new ProblemError(409, 'ORDER_CONFLICT', 'The order changed at the same time. Reload and try again'),
  quoteExpired: () => new ProblemError(409, 'QUOTE_EXPIRED', 'This price has expired', 'Get a new quote, then place the order'),
  quoteUsed: () => new ProblemError(409, 'QUOTE_USED', 'An order was already placed with this quote'),
  quoteStale: () => new ProblemError(409, 'QUOTE_STALE', 'Your cart changed after this price was given', 'Get a new quote'),
  promoNoLongerValid: (detail: string) => new ProblemError(409, 'PROMO_NO_LONGER_VALID', 'The promo code can no longer be used', detail),
  codNotAvailable: (detail: string) => new ProblemError(422, 'COD_NOT_AVAILABLE', 'Cash on delivery is not available for this order', detail),
  cancelNotAllowed: () =>
    new ProblemError(409, 'ORDER_CANCEL_NOT_ALLOWED', 'The store has accepted this order', 'Contact support to cancel it'),
  paymentWindowClosed: () =>
    new ProblemError(409, 'PAYMENT_WINDOW_CLOSED', 'This order can no longer be paid', 'Prices are held for 30 minutes. Place a new order'),
  reasonRequired: () => new ProblemError(400, 'VALIDATION_FAILED', 'Request validation failed', undefined, [{ path: 'reason', message: 'A reason is required' }]),
};

export interface OrderRef { id: string; tenantId: string; number: number; status: OrderStatus; version: number }

export interface TransitionMeta { actorId?: string | null; reason?: string | null; at: Date }

/** Applies one event. The caller holds the order row lock (`lockOrder`). Returns the updated ref. */
export async function transition(tx: Tx, o: OrderRef, event: OrderEvent, actor: ActorType, meta: TransitionMeta): Promise<OrderRef> {
  let to: OrderStatus;
  try {
    to = orderMachine.next(o.status, event, actor);
  } catch (e) {
    if (e instanceof InvalidTransitionError) throw OrderProblems.invalidTransition(o.status, event);
    if (e instanceof ActorNotAllowedError) throw OrderProblems.actorNotAllowed(event);
    throw e;
  }
  const version = o.version + 1;
  const cancelled = to === 'CUSTOMER_CANCELLED' || to === 'MERCHANT_CANCELLED' || to === 'MERCHANT_REJECTED';
  const n = await tx.order.updateMany({
    where: { id: o.id, version: o.version },
    data: {
      status: to, version, updatedAt: meta.at,
      ...(to === 'ORDER_PLACED' ? { placedAt: meta.at } : {}),
      ...(cancelled && meta.reason ? { cancelReason: meta.reason } : {}),
    },
  });
  if (n.count !== 1) throw OrderProblems.conflict();
  await tx.orderStatusHistory.create({
    data: {
      tenantId: o.tenantId, orderId: o.id, fromStatus: o.status, toStatus: to, event, actorType: actor,
      actorId: meta.actorId ?? null, reason: meta.reason ?? null, version, at: meta.at,
    },
  });
  await tx.outboxEvent.create({
    data: {
      tenantId: o.tenantId, aggregateType: 'order', aggregateId: o.id, version, type: 'order.status_changed',
      payload: { orderId: o.id, number: o.number, from: o.status, to, event, actorType: actor, at: meta.at.toISOString() },
      occurredAt: meta.at,
    },
  });
  return { ...o, status: to, version };
}

/** Locks the order row for the rest of the transaction. */
export async function lockOrder(tx: Tx, id: string): Promise<OrderRef | null> {
  const rows = await tx.$queryRaw<Array<{ id: string; tenantId: string; number: number; status: OrderStatus; version: number }>>`
    SELECT id::text, tenant_id::text AS "tenantId", number, status::text AS status, version
    FROM orders WHERE id = ${id}::uuid FOR UPDATE`;
  return rows[0] ?? null;
}

/** Statuses from which the customer may still cancel by themselves (before the store accepts; PRD §5.3). */
export const CUSTOMER_SELF_CANCEL: readonly OrderStatus[] = ['PAYMENT_PENDING', 'PAYMENT_FAILED', 'PAYMENT_CONFIRMED', 'ORDER_PLACED'];
