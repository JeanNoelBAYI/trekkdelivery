import type { DeliveryStatus } from './delivery-lifecycle';
import type { OrderStatus } from './order-lifecycle';

/**
 * The single customer-facing progress stage, derived from both machines so that
 * the customer app, web, support console and notifications always agree.
 */
export type TrackingStage =
  | 'awaiting_payment'
  | 'payment_failed'
  | 'waiting_for_merchant'
  | 'preparing'
  | 'courier_heading_to_merchant'
  | 'courier_at_merchant'
  | 'on_the_way'
  | 'courier_arriving'
  | 'delivered'
  | 'cancelled'
  | 'delivery_failed'
  | 'refund_in_progress'
  | 'refunded'
  | 'under_review';

export function trackingStage(order: OrderStatus, delivery?: DeliveryStatus | null): TrackingStage {
  switch (order) {
    case 'PAYMENT_PENDING':
      return 'awaiting_payment';
    case 'PAYMENT_FAILED':
      return 'payment_failed';
    case 'PAYMENT_CONFIRMED':
    case 'ORDER_PLACED':
      return 'waiting_for_merchant';
    case 'MERCHANT_ACCEPTED':
    case 'PREPARING':
    case 'READY_FOR_PICKUP':
      if (delivery === 'COURIER_ARRIVED_AT_PICKUP') return 'courier_at_merchant';
      if (delivery === 'COURIER_ASSIGNED') return 'courier_heading_to_merchant';
      return 'preparing';
    case 'ORDER_PICKED_UP':
      if (delivery === 'COURIER_ARRIVED_AT_DESTINATION') return 'courier_arriving';
      return 'on_the_way';
    case 'DELIVERED':
      return 'delivered';
    case 'DELIVERY_FAILED':
      return 'delivery_failed';
    case 'MERCHANT_REJECTED':
    case 'CUSTOMER_CANCELLED':
    case 'MERCHANT_CANCELLED':
      return 'cancelled';
    case 'REFUND_PENDING':
      return 'refund_in_progress';
    case 'REFUNDED':
      return 'refunded';
    case 'DISPUTED':
      return 'under_review';
  }
}
