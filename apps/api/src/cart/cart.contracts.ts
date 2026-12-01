import { z } from 'zod';
import { apiSchema } from '../openapi/contract';
import { MinorAmount, MoneySchema, Timestamp, Uuid } from '../openapi/common-schemas';
import { OpenStateSchema } from '../catalog/catalog.contracts';

const OptionIds = z.array(Uuid).max(30).default([]);

export const OpenCartBody = apiSchema('OpenCartInput', 'request', z.object({ branchId: Uuid }));

export const AddCartItemBody = apiSchema('CartItemInput', 'request', z.object({
  variantId: Uuid,
  quantity: z.number().int().min(1).max(99).default(1),
  weightG: z.number().int().min(50).max(50_000).optional().describe('Products sold by weight: grams per unit. Required for them, refused for others'),
  optionIds: OptionIds.describe('Selected options, e.g. the chosen protein'),
  note: z.string().trim().max(200).optional(),
}));

export const UpdateCartItemBody = apiSchema('CartItemUpdate', 'request', z.object({
  quantity: z.number().int().min(1).max(99).optional(),
  weightG: z.number().int().min(50).max(50_000).optional(),
  optionIds: z.array(Uuid).max(30).optional(),
  note: z.string().trim().max(200).nullable().optional(),
}));

export const ApplyPromoBody = apiSchema('ApplyPromoInput', 'request', z.object({ code: z.string().trim().min(3).max(32) }));

export const CART_ISSUES = ['unavailable', 'out_of_stock', 'insufficient_stock', 'options_invalid', 'weight_invalid'] as const;

export const CartLineSchema = apiSchema('CartLine', 'response', z.object({
  id: z.string(),
  productId: z.string(),
  productName: z.string(),
  variantId: z.string(),
  variantName: z.string(),
  soldBy: z.enum(['unit', 'weight']),
  quantity: z.number().int(),
  weightG: z.number().int().nullable(),
  options: z.array(z.object({ id: z.string(), name: z.string(), priceDelta: MoneySchema })),
  note: z.string().nullable(),
  unitPrice: MoneySchema.describe('Current price including options (and weight)'),
  lineTotal: MoneySchema,
  issues: z.array(z.enum(CART_ISSUES)).describe('Empty when the line can be ordered. Fix or remove lines with issues before quoting'),
}));

export const CartSchema = apiSchema('Cart', 'response', z.object({
  id: z.string(),
  status: z.enum(['active', 'checkout', 'converted', 'abandoned']),
  merchant: z.object({ id: z.string(), brandName: z.string(), category: z.string() }),
  branch: z.object({ id: z.string(), name: z.string(), minOrder: MoneySchema, acceptsCod: z.boolean(), status: OpenStateSchema }),
  lines: z.array(CartLineSchema),
  itemCount: z.number().int(),
  subtotal: MoneySchema.describe('Lines without issues. Fees come with a quote'),
  promotion: z.object({ code: z.string(), name: z.string() }).nullable(),
  canCheckout: z.boolean().describe('Lines all orderable, the branch open, and the minimum order met'),
  updatedAt: Timestamp,
}));

export const CartListSchema = apiSchema('CartList', 'response', z.object({ data: z.array(CartSchema) }));

// ───────────── Quote ─────────────

export const QuoteBody = apiSchema('QuoteInput', 'request', z.object({
  addressId: Uuid,
  tip: MinorAmount.max(5_000_000).default(0).describe('Goes entirely to the rider'),
}));

export const QuoteSchema = apiSchema('Quote', 'response', z.object({
  id: z.string().describe('Send this to place the order before it expires'),
  cartId: z.string(),
  expiresAt: Timestamp,
  lines: z.array(z.object({
    variantId: z.string(), name: z.string(), quantity: z.number().int(), weightG: z.number().int().nullable(),
    options: z.array(z.string()), unitPrice: MoneySchema, lineTotal: MoneySchema,
  })),
  subtotal: MoneySchema,
  deliveryFee: MoneySchema,
  serviceFee: MoneySchema,
  smallOrderFee: MoneySchema,
  feeVat: MoneySchema.describe('VAT on delivery, service and small-order fees'),
  tip: MoneySchema,
  discount: MoneySchema.describe('Item discount plus delivery discount'),
  total: MoneySchema,
  surgeBps: z.number().int().describe('10000 = no surge'),
  promotion: z.object({
    code: z.string(),
    applied: z.boolean(),
    rejection: z.string().optional().describe('Why the code did not apply, e.g. min_subtotal_not_met'),
    message: z.string().optional(),
  }).nullable(),
  delivery: z.object({
    address: z.object({ id: z.string(), label: z.string(), formatted: z.string() }),
    zone: z.object({ id: z.string(), name: z.string() }),
    distanceM: z.number().int().describe('Road distance'),
    durationS: z.number().int(),
    routeProvider: z.string().describe('google, or estimate when road data was unavailable'),
    etaMinutes: z.number().int().describe('Preparation plus travel'),
  }),
}));
