import { ORDER_STATES } from '@trekk/domain';
import { z } from 'zod';
import { apiSchema } from '../openapi/contract';
import { MinorAmount, MoneySchema, Timestamp, Uuid } from '../openapi/common-schemas';

const Status = z.enum(ORDER_STATES);

export const PlaceOrderBody = apiSchema('PlaceOrderInput', 'request', z.object({
  quoteId: Uuid.describe('From POST /carts/{id}/quote, before it expires'),
  paymentMethod: z.enum(['card', 'cod']).describe('card = Paystack (card, transfer, USSD); cod = cash on delivery'),
  instructions: z.string().trim().max(500).optional().describe('For the store and the rider, e.g. "call at the gate"'),
}));

export const CancelOrderBody = apiSchema('CancelOrderInput', 'request', z.object({
  reason: z.string().trim().max(300).optional(),
}));

export const MERCHANT_EVENTS = ['merchant_accept', 'merchant_reject', 'start_preparing', 'mark_ready', 'merchant_cancel'] as const;

export const MerchantTransitionBody = apiSchema('MerchantOrderTransition', 'request', z.object({
  event: z.enum(MERCHANT_EVENTS),
  reason: z.string().trim().min(3).max(300).optional().describe('Required to reject or cancel'),
  prepTimeMin: z.number().int().min(5).max(120).optional().describe('merchant_accept: minutes until ready (default: the branch prep time). Couriers are timed to it'),
}));

export const ItemUnavailableBody = apiSchema('ItemUnavailableInput', 'request', z.object({
  action: z.enum(['refund', 'substitute']).describe('refund: remove the item and refund it; substitute: send another item of the same or lower price, refund the difference'),
  substituteVariantId: z.uuid().optional().describe('Required to substitute: a variant from the same store'),
}));

export const OrderQuery = apiSchema('OrderQuery', 'request', z.object({
  status: Status.optional(),
  branchId: Uuid.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
}));

export const PaymentSchema = apiSchema('OrderPayment', 'response', z.object({
  method: z.enum(['card', 'cod']),
  provider: z.string(),
  status: z.enum(['pending', 'succeeded', 'failed', 'abandoned']),
  reference: z.string(),
  amount: MoneySchema,
  authorizationUrl: z.string().nullable().describe('Open this (web) to pay. Mobile can use accessCode with the Paystack SDK'),
  accessCode: z.string().nullable(),
  failureReason: z.string().nullable(),
  paidAt: Timestamp.nullable(),
}));

export const OrderSchema = apiSchema('Order', 'response', z.object({
  id: z.string(),
  number: z.number().int(),
  status: Status,
  version: z.number().int().describe('Increases on every change; real-time events carry it'),
  merchant: z.object({ id: z.string(), brandName: z.string() }),
  branch: z.object({ id: z.string(), name: z.string() }),
  items: z.array(z.object({
    name: z.string(), quantity: z.number().int(), weightG: z.number().int().nullable(), options: z.array(z.string()),
    note: z.string().nullable(), unitPrice: MoneySchema, lineTotal: MoneySchema,
    id: z.string(),
    status: z.enum(['ok', 'removed', 'substituted']).describe('removed: the store did not have it (refunded); substituted: replaced, difference refunded'),
    substituteName: z.string().nullable(),
    refund: MoneySchema,
  })),
  itemRefund: MoneySchema.describe('Items the store could not supply'),
  amountDue: MoneySchema.describe('What the order finally costs: total minus item refunds (cash to collect for cash on delivery)'),
  subtotal: MoneySchema,
  deliveryFee: MoneySchema,
  serviceFee: MoneySchema,
  smallOrderFee: MoneySchema,
  feeVat: MoneySchema,
  tip: MoneySchema,
  discount: MoneySchema,
  total: MoneySchema,
  payment: PaymentSchema.nullable(),
  delivery: z.object({
    address: z.object({ label: z.string(), formatted: z.string(), landmark: z.string().nullable(), instructions: z.string().nullable(), lat: z.number(), lng: z.number() }),
    distanceM: z.number().int(),
    etaMinutes: z.number().int(),
  }),
  instructions: z.string().nullable(),
  cancelReason: z.string().nullable(),
  refund: z.object({ status: z.enum(['pending', 'processed', 'failed']), amount: MoneySchema }).nullable(),
  courierJob: z.object({
    status: z.enum(['COURIER_ASSIGNMENT_PENDING', 'COURIER_ASSIGNED', 'COURIER_ARRIVED_AT_PICKUP', 'ORDER_PICKED_UP', 'IN_TRANSIT', 'COURIER_ARRIVED_AT_DESTINATION', 'DELIVERED', 'DELIVERY_FAILED', 'RETURNING_TO_MERCHANT', 'RETURNED', 'CANCELLED']),
    courier: z.object({ firstName: z.string(), vehicleType: z.string(), plateNumber: z.string().nullable() }).nullable(),
    location: z.object({ lat: z.number(), lng: z.number(), at: Timestamp }).nullable().describe('Customer: the courier position while the job is live'),
    pickupCode: z.string().nullable().describe('Store only: the courier must type it at pickup'),
    dropoffCode: z.string().nullable().describe('Customer only: give it to the courier at hand-over'),
  }).nullable().describe('The courier job, once the store accepted'),
  review: z.object({ rating: z.number().int(), comment: z.string().nullable(), createdAt: Timestamp }).nullable().describe('Rating of the store by the customer'),
  history: z.array(z.object({ status: Status, at: Timestamp, actor: z.string() })),
  actions: z.array(z.string()).describe('What the caller can do now, e.g. cancel, retry_payment, verify_payment, review'),
  createdAt: Timestamp,
  placedAt: Timestamp.nullable(),
}));

export const OrderListSchema = apiSchema('OrderList', 'response', z.object({ data: z.array(OrderSchema) }));

// ───────────── Admin: payment settings and Paystack keys ─────────────

export const PaymentSettingsBody = apiSchema('PaymentSettingsInput', 'request', z.object({
  codEnabled: z.boolean(),
  codMaxOrder: MinorAmount.describe('Largest order total payable in cash'),
}));

export const PaymentSettingsSchema = apiSchema('PaymentSettings', 'response', z.object({
  codEnabled: z.boolean(),
  codMaxOrder: MoneySchema,
  paystack: z.object({
    configured: z.boolean(),
    mode: z.enum(['test', 'live']).nullable(),
    publicKey: z.string().nullable().describe('Safe to show; the secret key is never returned'),
    updatedAt: Timestamp.nullable(),
    webhookPath: z.string().describe('Set this (with your API host) as the webhook URL in the Paystack dashboard'),
  }),
}));

export const PaystackKeysBody = apiSchema('PaystackKeysInput', 'request', z.object({
  secretKey: z.string().trim().regex(/^sk_(test|live)_[A-Za-z0-9]{20,80}$/, 'a Paystack secret key (sk_test_…)'),
  publicKey: z.string().trim().regex(/^pk_(test|live)_[A-Za-z0-9]{20,80}$/, 'a Paystack public key (pk_test_…)'),
}).refine((k) => k.secretKey.slice(3, 7) === k.publicKey.slice(3, 7), { message: 'Both keys must be test keys or both live', path: ['publicKey'] }));

export const WebhookAckSchema = apiSchema('WebhookAck', 'response', z.object({ received: z.boolean(), duplicate: z.boolean() }));
