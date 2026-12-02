import { StateMachine, type TransitionDef } from './state-machine';

/** Order states: merchant, payment and customer view. See docs/02-architecture.md §5.1 */
export const ORDER_STATES = [
  'PAYMENT_PENDING',
  'PAYMENT_FAILED',
  'PAYMENT_CONFIRMED',
  'ORDER_PLACED',
  'MERCHANT_ACCEPTED',
  'MERCHANT_REJECTED',
  'PREPARING',
  'READY_FOR_PICKUP',
  'ORDER_PICKED_UP',
  'DELIVERED',
  'DELIVERY_FAILED',
  'CUSTOMER_CANCELLED',
  'MERCHANT_CANCELLED',
  'REFUND_PENDING',
  'REFUNDED',
  'DISPUTED',
] as const;
export type OrderStatus = (typeof ORDER_STATES)[number];

export type OrderEvent =
  | 'payment_confirmed'
  | 'payment_failed'
  | 'payment_retry'
  | 'place'
  | 'merchant_accept'
  | 'merchant_reject'
  | 'start_preparing'
  | 'mark_ready'
  | 'picked_up'
  | 'delivered'
  | 'delivery_failed'
  | 'customer_cancel'
  | 'merchant_cancel'
  | 'start_refund'
  | 'refund_completed'
  | 'open_dispute'
  | 'resolve_dispute_no_refund';

const T: TransitionDef<OrderStatus, OrderEvent>[] = [
  // Payment. COD orders are confirmed by the system at placement.
  { event: 'payment_confirmed', from: ['PAYMENT_PENDING'], to: 'PAYMENT_CONFIRMED', actors: ['psp', 'system'] },
  { event: 'payment_failed', from: ['PAYMENT_PENDING'], to: 'PAYMENT_FAILED', actors: ['psp', 'system'] },
  { event: 'payment_retry', from: ['PAYMENT_FAILED'], to: 'PAYMENT_PENDING', actors: ['customer'] },
  // Release to merchant (immediately, or at the scheduled release time).
  { event: 'place', from: ['PAYMENT_CONFIRMED'], to: 'ORDER_PLACED', actors: ['system'] },
  // Merchant handling. 'system' rejects on acceptance timeout.
  { event: 'merchant_accept', from: ['ORDER_PLACED'], to: 'MERCHANT_ACCEPTED', actors: ['merchant', 'ops'] },
  { event: 'merchant_reject', from: ['ORDER_PLACED'], to: 'MERCHANT_REJECTED', actors: ['merchant', 'ops', 'system'] },
  { event: 'start_preparing', from: ['MERCHANT_ACCEPTED'], to: 'PREPARING', actors: ['merchant', 'ops'] },
  { event: 'mark_ready', from: ['PREPARING'], to: 'READY_FOR_PICKUP', actors: ['merchant', 'ops'] },
  // Driven by the Delivery machine (system). Handover from ACCEPTED or PREPARING is allowed because
  // merchants often hand the bag over without tapping "preparing" or "ready" first (the courier's pickup
  // code proves the hand-over).
  { event: 'picked_up', from: ['MERCHANT_ACCEPTED', 'PREPARING', 'READY_FOR_PICKUP'], to: 'ORDER_PICKED_UP', actors: ['system', 'ops'] },
  { event: 'delivered', from: ['ORDER_PICKED_UP'], to: 'DELIVERED', actors: ['system', 'ops'] },
  { event: 'delivery_failed', from: ['ORDER_PICKED_UP'], to: 'DELIVERY_FAILED', actors: ['system', 'ops'] },
  // Cancellations. Ops may cancel on behalf of either party (with a reason code, audited).
  {
    event: 'customer_cancel',
    from: ['PAYMENT_PENDING', 'PAYMENT_FAILED', 'PAYMENT_CONFIRMED', 'ORDER_PLACED', 'MERCHANT_ACCEPTED'],
    to: 'CUSTOMER_CANCELLED',
    actors: ['customer', 'ops', 'system'],
  },
  {
    event: 'merchant_cancel',
    from: ['MERCHANT_ACCEPTED', 'PREPARING', 'READY_FOR_PICKUP'],
    to: 'MERCHANT_CANCELLED',
    actors: ['merchant', 'ops'],
  },
  // Refunds (full). Partial refunds are refund records and do not change order status.
  // The service only fires start_refund when money was actually captured (not COD, not unpaid).
  {
    event: 'start_refund',
    from: ['MERCHANT_REJECTED', 'CUSTOMER_CANCELLED', 'MERCHANT_CANCELLED', 'DELIVERY_FAILED', 'DISPUTED'],
    to: 'REFUND_PENDING',
    actors: ['system', 'ops', 'finance'],
  },
  { event: 'refund_completed', from: ['REFUND_PENDING'], to: 'REFUNDED', actors: ['psp', 'system'] },
  // Disputes after delivery.
  { event: 'open_dispute', from: ['DELIVERED'], to: 'DISPUTED', actors: ['customer', 'ops'] },
  { event: 'resolve_dispute_no_refund', from: ['DISPUTED'], to: 'DELIVERED', actors: ['ops', 'finance'] },
];

export const orderMachine = new StateMachine<OrderStatus, OrderEvent>('order', ORDER_STATES, T);

/** Order is still moving (for "active orders" dashboards and the customer's live screen). */
export const ACTIVE_ORDER_STATES: readonly OrderStatus[] = [
  'PAYMENT_PENDING', 'PAYMENT_CONFIRMED', 'ORDER_PLACED', 'MERCHANT_ACCEPTED', 'PREPARING', 'READY_FOR_PICKUP', 'ORDER_PICKED_UP',
];

/** States in which a courier job should exist or be dispatchable. */
export const DISPATCHABLE_ORDER_STATES: readonly OrderStatus[] = ['MERCHANT_ACCEPTED', 'PREPARING', 'READY_FOR_PICKUP'];
