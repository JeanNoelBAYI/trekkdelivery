/**
 * Who is told what, for each business event. Pure: the publisher loads the facts and sends.
 * Messages are short, say what happened and what (if anything) to do, and never include addresses,
 * phone numbers or codes (lock screens are public).
 */

export type Audience = 'customer' | 'store' | 'courier';

export interface Message {
  audience: Audience;
  kind: string;
  title: string;
  body: string;
  /** Opened by the app on tap. */
  data: Record<string, string>;
}

export interface OrderFacts {
  orderId: string;
  number: number;
  storeName: string;
  courierFirstName: string | null;
}

export function orderStatusMessages(to: string, from: string, f: OrderFacts): Message[] {
  const n = `#${f.number}`;
  const customer = (kind: string, title: string, body: string): Message => ({ audience: 'customer', kind, title, body, data: { orderId: f.orderId, screen: 'order' } });
  const store = (kind: string, title: string, body: string): Message => ({ audience: 'store', kind, title, body, data: { orderId: f.orderId, screen: 'store-orders' } });
  switch (to) {
    case 'ORDER_PLACED':
      return [store('store.new_order', `New order ${n}`, 'Open the orders board to accept it.')];
    case 'MERCHANT_ACCEPTED':
      return [customer('order.accepted', `${f.storeName} accepted your order`, `Order ${n} is being prepared.`)];
    case 'MERCHANT_REJECTED':
      return [customer('order.rejected', `${f.storeName} could not take your order`, `Order ${n} was cancelled. Any payment is refunded automatically.`)];
    case 'MERCHANT_CANCELLED':
      return [customer('order.cancelled', `Order ${n} was cancelled`, `${f.storeName} cancelled it. Any payment is refunded automatically.`)];
    case 'CUSTOMER_CANCELLED':
      // The customer did it (or ops on their behalf): tell the store so it stops preparing.
      return from === 'ORDER_PLACED' || from === 'MERCHANT_ACCEPTED' || from === 'PREPARING' || from === 'READY_FOR_PICKUP'
        ? [store('store.order_cancelled', `Order ${n} was cancelled`, 'Stop preparing it.')]
        : [];
    case 'READY_FOR_PICKUP':
      return [];
    case 'ORDER_PICKED_UP':
      return [customer('order.picked_up', 'Your order is on the way', f.courierFirstName ? `${f.courierFirstName} has picked up order ${n}.` : `Order ${n} has been picked up.`)];
    case 'DELIVERED':
      return [customer('order.delivered', 'Delivered', `Order ${n} has been delivered. Enjoy, and rate it when you have a moment.`)];
    case 'DELIVERY_FAILED':
      return [customer('order.delivery_failed', `We could not deliver order ${n}`, 'Open the order for what happens next, or contact support.')];
    case 'REFUNDED':
      return [customer('order.refunded', 'Refund processed', `Your refund for order ${n} is on its way back to your card.`)];
    default:
      return [];
  }
}

export function deliveryStatusMessages(to: string, f: OrderFacts): Message[] {
  if (to === 'COURIER_ASSIGNED') {
    return [{
      audience: 'customer', kind: 'order.courier_assigned', title: 'A rider is on the way to the store',
      body: f.courierFirstName ? `${f.courierFirstName} will pick up order #${f.number}.` : `A rider will pick up order #${f.number}.`,
      data: { orderId: f.orderId, screen: 'order' },
    }];
  }
  if (to === 'COURIER_ARRIVED_AT_DESTINATION') {
    return [{
      audience: 'customer', kind: 'order.courier_arrived', title: 'Your rider has arrived',
      body: `Have your hand-over code for order #${f.number} ready.`, data: { orderId: f.orderId, screen: 'order' },
    }];
  }
  return [];
}

export function offerMessage(o: { offerId: string; earningNaira: string; storeName: string; seconds: number }): Message {
  return {
    audience: 'courier', kind: 'courier.offer', title: `New job: ${o.earningNaira}`,
    body: `Pickup at ${o.storeName}. Answer within ${o.seconds} seconds.`, data: { offerId: o.offerId, screen: 'work' },
  };
}
