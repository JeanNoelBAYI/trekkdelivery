/**
 * Property tests for the order state machine: thousands of random walks with random events
 * and random actors. Whatever the sequence, the invariants below must hold.
 */
import { describe, expect, it } from 'vitest';
import { ORDER_STATES, orderMachine, type OrderEvent, type OrderStatus } from '../src/order-lifecycle';
import { ActorNotAllowedError, InvalidTransitionError, type ActorType } from '../src/state-machine';

const EVENTS = [...new Set(orderMachine.transitions.map((t) => t.event))] as OrderEvent[];
const ACTORS: ActorType[] = ['customer', 'merchant', 'courier', 'ops', 'finance', 'system', 'psp'];

function rng(seed: number) {
  let s = seed;
  return (n: number) => {
    s = (s * 1_103_515_245 + 12_345) % 2_147_483_648;
    return s % n;
  };
}

/** Customers can never move an order forward through the store or the delivery. */
const CUSTOMER_EVENTS = new Set<OrderEvent>(['payment_retry', 'customer_cancel', 'open_dispute']);
const PSP_EVENTS = new Set<OrderEvent>(['payment_confirmed', 'payment_failed', 'refund_completed']);
const REFUNDABLE_FROM = new Set<OrderStatus>(['MERCHANT_REJECTED', 'CUSTOMER_CANCELLED', 'MERCHANT_CANCELLED', 'DELIVERY_FAILED', 'DISPUTED']);

describe('order state machine (property)', () => {
  it('every state is reachable from PAYMENT_PENDING, and only a completed refund is terminal', () => {
    const seen = new Set<OrderStatus>(['PAYMENT_PENDING']);
    const queue: OrderStatus[] = ['PAYMENT_PENDING'];
    while (queue.length) {
      const s = queue.shift()!;
      for (const t of orderMachine.transitions) {
        if (t.from.includes(s) && !seen.has(t.to)) { seen.add(t.to); queue.push(t.to); }
      }
    }
    expect([...seen].sort()).toEqual([...ORDER_STATES].sort());
    expect(ORDER_STATES.filter((s) => orderMachine.isTerminal(s))).toEqual(['REFUNDED']);
    for (const a of ACTORS) expect(orderMachine.availableEvents('REFUNDED', a)).toEqual([]);
  });

  it('5,000 random walks of random events by random actors keep every invariant', () => {
    const r = rng(7);
    const violations: string[] = [];
    const check = (ok: boolean, msg: string) => { if (!ok && violations.length < 20) violations.push(msg); };
    let applied = 0;
    let refused = 0;
    for (let walk = 0; walk < 5_000; walk++) {
      let state: OrderStatus = 'PAYMENT_PENDING';
      const path: OrderStatus[] = [state];
      for (let step = 0; step < 30; step++) {
        const event = EVENTS[r(EVENTS.length)]!;
        const actor = ACTORS[r(ACTORS.length)]!;
        if (!orderMachine.can(state, event, actor)) {
          refused++;
          if (step % 10 === 0) { // the refusal path is the same every time: sample it
            let err: unknown;
            try { orderMachine.next(state, event, actor); } catch (e) { err = e; }
            check(err instanceof InvalidTransitionError || err instanceof ActorNotAllowedError, `${state} ${event} ${actor} did not refuse`);
          }
          continue;
        }
        const next = orderMachine.next(state, event, actor);
        applied++;
        const at = `${path.join('>')} --${event}/${actor}--> ${next}`;
        check(ORDER_STATES.includes(next), `unknown state: ${at}`);
        if (actor === 'customer') check(CUSTOMER_EVENTS.has(event), `customer did ${at}`);
        if (actor === 'psp') check(PSP_EVENTS.has(event), `psp did ${at}`);
        if (next === 'ORDER_PLACED') check(state === 'PAYMENT_CONFIRMED', `placed without payment: ${at}`);
        if (next === 'MERCHANT_ACCEPTED') check(path.includes('PAYMENT_CONFIRMED'), `store saw unpaid order: ${at}`);
        if (next === 'ORDER_PICKED_UP') check(path.includes('MERCHANT_ACCEPTED'), `picked up unaccepted order: ${at}`);
        if (next === 'DELIVERED') check(state === 'ORDER_PICKED_UP' || state === 'DISPUTED', `delivered without pickup: ${at}`);
        if (next === 'REFUND_PENDING') check(REFUNDABLE_FROM.has(state), `refund from ${state}: ${at}`);
        if (next === 'REFUNDED') check(state === 'REFUND_PENDING', `refunded without refund pending: ${at}`);
        state = next;
        path.push(state);
        if (orderMachine.isTerminal(state)) break;
      }
    }
    expect(violations).toEqual([]);
    expect(applied).toBeGreaterThan(5_000);
    expect(refused).toBeGreaterThan(applied);
  });
});
