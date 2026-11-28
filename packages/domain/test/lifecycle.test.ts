import { describe, expect, it } from 'vitest';
import {
  ActorNotAllowedError,
  DELIVERY_STATES,
  deliveryMachine,
  InvalidTransitionError,
  ORDER_STATES,
  orderMachine,
  StateMachine,
  trackingStage,
  type DeliveryStatus,
  type OrderStatus,
} from '../src';

function reachable<S extends string>(m: StateMachine<S, string>, start: S): Set<S> {
  const seen = new Set<S>([start]);
  const queue = [start];
  while (queue.length) {
    const s = queue.shift()!;
    for (const t of m.transitions) {
      if (t.from.includes(s) && !seen.has(t.to)) {
        seen.add(t.to);
        queue.push(t.to);
      }
    }
  }
  return seen;
}

describe('order state machine', () => {
  it('runs the happy path', () => {
    let s: OrderStatus = 'PAYMENT_PENDING';
    s = orderMachine.next(s, 'payment_confirmed', 'psp');
    s = orderMachine.next(s, 'place', 'system');
    s = orderMachine.next(s, 'merchant_accept', 'merchant');
    s = orderMachine.next(s, 'start_preparing', 'merchant');
    s = orderMachine.next(s, 'mark_ready', 'merchant');
    s = orderMachine.next(s, 'picked_up', 'system');
    s = orderMachine.next(s, 'delivered', 'system');
    expect(s).toBe('DELIVERED');
  });

  it('runs rejection -> refund', () => {
    let s: OrderStatus = 'ORDER_PLACED';
    s = orderMachine.next(s, 'merchant_reject', 'system'); // acceptance timeout
    s = orderMachine.next(s, 'start_refund', 'system');
    s = orderMachine.next(s, 'refund_completed', 'psp');
    expect(s).toBe('REFUNDED');
    expect(orderMachine.isTerminal('REFUNDED')).toBe(true);
  });

  it('blocks arbitrary jumps', () => {
    expect(() => orderMachine.next('ORDER_PLACED', 'delivered', 'ops')).toThrow(InvalidTransitionError);
    expect(() => orderMachine.next('ORDER_PICKED_UP', 'customer_cancel', 'customer')).toThrow(InvalidTransitionError);
    expect(() => orderMachine.next('DELIVERED', 'merchant_cancel', 'ops')).toThrow(InvalidTransitionError);
  });

  it('enforces who may trigger each event', () => {
    expect(() => orderMachine.next('ORDER_PLACED', 'merchant_accept', 'customer')).toThrow(ActorNotAllowedError);
    expect(() => orderMachine.next('PAYMENT_PENDING', 'payment_confirmed', 'customer')).toThrow(ActorNotAllowedError);
    expect(() => orderMachine.next('PREPARING', 'picked_up', 'courier')).toThrow(ActorNotAllowedError);
  });

  it('exposes a stable error code for the API', () => {
    try {
      orderMachine.next('DELIVERED', 'place', 'system');
    } catch (e) {
      expect((e as InvalidTransitionError).code).toBe('ORDER_INVALID_TRANSITION');
    }
  });

  it('reaches every state from checkout and has only REFUNDED as a true dead end', () => {
    expect(reachable(orderMachine, 'PAYMENT_PENDING').size).toBe(ORDER_STATES.length);
    expect(ORDER_STATES.filter((s) => orderMachine.isTerminal(s))).toEqual(['REFUNDED']);
  });

  it('lists only valid actions per actor (for UI buttons)', () => {
    expect(orderMachine.availableEvents('ORDER_PLACED', 'merchant').sort()).toEqual(['merchant_accept', 'merchant_reject']);
    expect(orderMachine.availableEvents('PREPARING', 'customer')).toEqual([]);
  });
});

describe('delivery state machine', () => {
  it('runs a batched delivery with two drop-offs', () => {
    let s: DeliveryStatus = 'COURIER_ASSIGNMENT_PENDING';
    s = deliveryMachine.next(s, 'assign', 'system');
    s = deliveryMachine.next(s, 'arrive_pickup', 'courier');
    s = deliveryMachine.next(s, 'pick_up', 'courier');
    s = deliveryMachine.next(s, 'start_transit', 'courier');
    s = deliveryMachine.next(s, 'arrive_destination', 'courier');
    s = deliveryMachine.next(s, 'complete_stop', 'courier');
    expect(s).toBe('IN_TRANSIT');
    s = deliveryMachine.next(s, 'arrive_destination', 'courier');
    s = deliveryMachine.next(s, 'complete', 'courier');
    expect(s).toBe('DELIVERED');
  });

  it('sends the job back to the pool when a courier drops it before pickup', () => {
    expect(deliveryMachine.next('COURIER_ASSIGNED', 'unassign', 'courier')).toBe('COURIER_ASSIGNMENT_PENDING');
  });

  it('never auto-unassigns or cancels once goods are on board', () => {
    for (const s of ['ORDER_PICKED_UP', 'IN_TRANSIT', 'COURIER_ARRIVED_AT_DESTINATION'] as const) {
      expect(deliveryMachine.can(s, 'unassign', 'system')).toBe(false);
      expect(deliveryMachine.can(s, 'cancel', 'system')).toBe(false);
    }
  });

  it('handles failed delivery with return to merchant', () => {
    let s: DeliveryStatus = 'COURIER_ARRIVED_AT_DESTINATION';
    s = deliveryMachine.next(s, 'fail', 'courier');
    s = deliveryMachine.next(s, 'start_return', 'system');
    s = deliveryMachine.next(s, 'returned', 'merchant');
    expect(s).toBe('RETURNED');
  });

  it('reaches every state', () => {
    expect(reachable(deliveryMachine, 'COURIER_ASSIGNMENT_PENDING').size).toBe(DELIVERY_STATES.length);
  });

  it('rejects an ambiguous machine definition', () => {
    expect(
      () =>
        new StateMachine('x', ['A', 'B', 'C'], [
          { event: 'go', from: ['A'], to: 'B', actors: ['system'] },
          { event: 'go', from: ['A'], to: 'C', actors: ['system'] },
        ]),
    ).toThrow(/ambiguous/);
  });
});

describe('customer tracking stage', () => {
  it('combines order and delivery state', () => {
    expect(trackingStage('PREPARING', 'COURIER_ASSIGNMENT_PENDING')).toBe('preparing');
    expect(trackingStage('PREPARING', 'COURIER_ASSIGNED')).toBe('courier_heading_to_merchant');
    expect(trackingStage('READY_FOR_PICKUP', 'COURIER_ARRIVED_AT_PICKUP')).toBe('courier_at_merchant');
    expect(trackingStage('ORDER_PICKED_UP', 'IN_TRANSIT')).toBe('on_the_way');
    expect(trackingStage('ORDER_PICKED_UP', 'COURIER_ARRIVED_AT_DESTINATION')).toBe('courier_arriving');
  });

  it('maps every order state', () => {
    for (const s of ORDER_STATES) expect(typeof trackingStage(s)).toBe('string');
  });
});
