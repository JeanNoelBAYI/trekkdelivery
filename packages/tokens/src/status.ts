import type { DeliveryStatus, OrderStatus, TrackingStage } from '@trekk/domain';
import type { Tone } from './theme';

/**
 * One visual language for statuses across every app (brief rule 8: consistent statuses).
 * Labels are the default English copy; apps translate by key.
 */
export interface StatusStyle {
  tone: Tone;
  label: string;
}

export const ORDER_STATUS_STYLE: Record<OrderStatus, StatusStyle> = {
  PAYMENT_PENDING: { tone: 'neutral', label: 'Awaiting payment' },
  PAYMENT_FAILED: { tone: 'danger', label: 'Payment failed' },
  PAYMENT_CONFIRMED: { tone: 'info', label: 'Paid' },
  ORDER_PLACED: { tone: 'info', label: 'New' },
  MERCHANT_ACCEPTED: { tone: 'brand', label: 'Accepted' },
  MERCHANT_REJECTED: { tone: 'danger', label: 'Rejected' },
  PREPARING: { tone: 'brand', label: 'Preparing' },
  READY_FOR_PICKUP: { tone: 'warning', label: 'Ready for pickup' },
  ORDER_PICKED_UP: { tone: 'brand', label: 'On the way' },
  DELIVERED: { tone: 'success', label: 'Delivered' },
  DELIVERY_FAILED: { tone: 'danger', label: 'Delivery failed' },
  CUSTOMER_CANCELLED: { tone: 'neutral', label: 'Cancelled by customer' },
  MERCHANT_CANCELLED: { tone: 'neutral', label: 'Cancelled by store' },
  REFUND_PENDING: { tone: 'warning', label: 'Refund pending' },
  REFUNDED: { tone: 'neutral', label: 'Refunded' },
  DISPUTED: { tone: 'danger', label: 'Disputed' },
};

export const DELIVERY_STATUS_STYLE: Record<DeliveryStatus, StatusStyle> = {
  COURIER_ASSIGNMENT_PENDING: { tone: 'warning', label: 'Finding courier' },
  COURIER_ASSIGNED: { tone: 'info', label: 'Courier assigned' },
  COURIER_ARRIVED_AT_PICKUP: { tone: 'info', label: 'At store' },
  ORDER_PICKED_UP: { tone: 'brand', label: 'Picked up' },
  IN_TRANSIT: { tone: 'brand', label: 'In transit' },
  COURIER_ARRIVED_AT_DESTINATION: { tone: 'brand', label: 'Arriving' },
  DELIVERED: { tone: 'success', label: 'Delivered' },
  DELIVERY_FAILED: { tone: 'danger', label: 'Failed' },
  RETURNING_TO_MERCHANT: { tone: 'warning', label: 'Returning to store' },
  RETURNED: { tone: 'neutral', label: 'Returned' },
  CANCELLED: { tone: 'neutral', label: 'Cancelled' },
};

export const TRACKING_STAGE_STYLE: Record<TrackingStage, StatusStyle> = {
  awaiting_payment: { tone: 'neutral', label: 'Waiting for payment' },
  payment_failed: { tone: 'danger', label: 'Payment failed' },
  waiting_for_merchant: { tone: 'info', label: 'Waiting for the store' },
  preparing: { tone: 'brand', label: 'Being prepared' },
  courier_heading_to_merchant: { tone: 'brand', label: 'Courier heading to the store' },
  courier_at_merchant: { tone: 'brand', label: 'Courier at the store' },
  on_the_way: { tone: 'brand', label: 'On the way' },
  courier_arriving: { tone: 'brand', label: 'Courier arriving' },
  delivered: { tone: 'success', label: 'Delivered' },
  cancelled: { tone: 'neutral', label: 'Cancelled' },
  delivery_failed: { tone: 'danger', label: 'Delivery failed' },
  refund_in_progress: { tone: 'warning', label: 'Refund in progress' },
  refunded: { tone: 'neutral', label: 'Refunded' },
  under_review: { tone: 'warning', label: 'Under review' },
};
