import { StateMachine, type TransitionDef } from './state-machine';

/** Delivery = one courier job carrying 1..N orders. See docs/02-architecture.md §5.2 */
export const DELIVERY_STATES = [
  'COURIER_ASSIGNMENT_PENDING',
  'COURIER_ASSIGNED',
  'COURIER_ARRIVED_AT_PICKUP',
  'ORDER_PICKED_UP',
  'IN_TRANSIT',
  'COURIER_ARRIVED_AT_DESTINATION',
  'DELIVERED',
  'DELIVERY_FAILED',
  'RETURNING_TO_MERCHANT',
  'RETURNED',
  'CANCELLED',
] as const;
export type DeliveryStatus = (typeof DELIVERY_STATES)[number];

export type DeliveryEvent =
  | 'assign'
  | 'unassign'
  | 'arrive_pickup'
  | 'pick_up'
  | 'start_transit'
  | 'arrive_destination'
  | 'complete_stop'
  | 'complete'
  | 'fail'
  | 'start_return'
  | 'returned'
  | 'cancel';

const T: TransitionDef<DeliveryStatus, DeliveryEvent>[] = [
  // Assignment comes from accepting a dispatch offer (system) or a manual ops assignment.
  { event: 'assign', from: ['COURIER_ASSIGNMENT_PENDING'], to: 'COURIER_ASSIGNED', actors: ['system', 'ops'] },
  // Courier cancels / goes offline / ops unassigns before pickup: back to the dispatch pool.
  // Recorded in history as COURIER_CANCELLED when actor = courier.
  {
    event: 'unassign',
    from: ['COURIER_ASSIGNED', 'COURIER_ARRIVED_AT_PICKUP'],
    to: 'COURIER_ASSIGNMENT_PENDING',
    actors: ['courier', 'system', 'ops'],
  },
  { event: 'arrive_pickup', from: ['COURIER_ASSIGNED'], to: 'COURIER_ARRIVED_AT_PICKUP', actors: ['courier', 'system', 'ops'] },
  // Pickup requires the order code check (service guard). Allowed directly from ASSIGNED
  // when the arrival geofence did not fire. The arrival timestamp is then backfilled.
  {
    event: 'pick_up',
    from: ['COURIER_ASSIGNED', 'COURIER_ARRIVED_AT_PICKUP'],
    to: 'ORDER_PICKED_UP',
    actors: ['courier', 'ops'],
  },
  { event: 'start_transit', from: ['ORDER_PICKED_UP'], to: 'IN_TRANSIT', actors: ['courier', 'system'] },
  { event: 'arrive_destination', from: ['IN_TRANSIT'], to: 'COURIER_ARRIVED_AT_DESTINATION', actors: ['courier', 'system', 'ops'] },
  // Batched deliveries: drop-off done, more stops remain (service guard checks remaining stops).
  { event: 'complete_stop', from: ['COURIER_ARRIVED_AT_DESTINATION'], to: 'IN_TRANSIT', actors: ['courier', 'ops'] },
  // Requires proof (OTP / photo / ID check). Enforced by the service.
  { event: 'complete', from: ['COURIER_ARRIVED_AT_DESTINATION'], to: 'DELIVERED', actors: ['courier', 'ops'] },
  {
    event: 'fail',
    from: ['ORDER_PICKED_UP', 'IN_TRANSIT', 'COURIER_ARRIVED_AT_DESTINATION'],
    to: 'DELIVERY_FAILED',
    actors: ['courier', 'ops'],
  },
  { event: 'start_return', from: ['DELIVERY_FAILED'], to: 'RETURNING_TO_MERCHANT', actors: ['courier', 'ops', 'system'] },
  { event: 'returned', from: ['RETURNING_TO_MERCHANT'], to: 'RETURNED', actors: ['merchant', 'courier', 'ops'] },
  // Order cancelled before pickup: the job is withdrawn.
  {
    event: 'cancel',
    from: ['COURIER_ASSIGNMENT_PENDING', 'COURIER_ASSIGNED', 'COURIER_ARRIVED_AT_PICKUP'],
    to: 'CANCELLED',
    actors: ['system', 'ops'],
  },
];

export const deliveryMachine = new StateMachine<DeliveryStatus, DeliveryEvent>('delivery', DELIVERY_STATES, T);

/** A courier holds this job (counts towards workload and blocks going offline). */
export const COURIER_ACTIVE_DELIVERY_STATES: readonly DeliveryStatus[] = [
  'COURIER_ASSIGNED',
  'COURIER_ARRIVED_AT_PICKUP',
  'ORDER_PICKED_UP',
  'IN_TRANSIT',
  'COURIER_ARRIVED_AT_DESTINATION',
  'RETURNING_TO_MERCHANT',
];

/** Goods are with the courier: unassignment is no longer automatic (ops must intervene). */
export const GOODS_ON_BOARD_STATES: readonly DeliveryStatus[] = [
  'ORDER_PICKED_UP',
  'IN_TRANSIT',
  'COURIER_ARRIVED_AT_DESTINATION',
  'RETURNING_TO_MERCHANT',
];
