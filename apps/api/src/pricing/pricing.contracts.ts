import { z } from 'zod';
import { apiSchema } from '../openapi/contract';
import { MinorAmount, MoneySchema, Timestamp, Uuid } from '../openapi/common-schemas';

const HhMm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$|^24:00$/, 'HH:MM');
const Bps = (max: number) => z.number().int().min(0).max(max);

export const SurgeWindowSchema = apiSchema('SurgeWindow', 'request', z.object({
  weekdays: z.array(z.number().int().min(0).max(6)).min(1).max(7).describe('Local weekdays the window starts on, 0 = Sunday'),
  from: HhMm,
  to: HhMm.describe('Before `from` = runs past midnight'),
  bps: z.number().int().min(10_000).max(30_000).describe('Multiplier in basis points: 12000 = 1.2×'),
}).refine((w) => w.from !== w.to, 'from and to cannot be equal'));

// ───────────── Pricing rules ─────────────

export const PricingRuleBody = apiSchema('PricingRuleInput', 'request', z.object({
  cityId: Uuid.nullable().default(null).describe('Set for a city rule. Leave both null for the tenant default'),
  zoneId: Uuid.nullable().default(null).describe('Set for a zone rule (most specific)'),
  baseFee: MinorAmount,
  perKm: MinorAmount.describe('Per kilometre of road distance'),
  perMinute: MinorAmount.default(0),
  minFee: MinorAmount,
  maxFee: MinorAmount.nullable().default(null),
  roundTo: z.number().int().min(1).max(100_000).default(5000).describe('Round the delivery fee to this many minor units (5000 = ₦50)'),
  serviceFeeBps: Bps(5000).describe('Percent of the item subtotal in basis points (500 = 5%)'),
  serviceFeeMin: MinorAmount.default(0),
  serviceFeeMax: MinorAmount.nullable().default(null),
  smallOrderThreshold: MinorAmount.default(0).describe('Below this subtotal the small-order fee applies. 0 = off'),
  smallOrderFee: MinorAmount.default(0),
  feeVatBps: Bps(5000).default(750).describe('VAT on delivery, service and small-order fees (Nigeria 7.5% = 750)'),
  surge: z.array(SurgeWindowSchema).max(30).default([]),
}).refine((r) => !(r.cityId && r.zoneId), { message: 'A rule is for a city or a zone, not both', path: ['zoneId'] })
  .refine((r) => r.maxFee === null || r.maxFee >= r.minFee, { message: 'maxFee must be at least minFee', path: ['maxFee'] })
  .refine((r) => r.serviceFeeMax === null || r.serviceFeeMax >= r.serviceFeeMin, { message: 'serviceFeeMax must be at least serviceFeeMin', path: ['serviceFeeMax'] }));

export const PricingRuleSchema = apiSchema('PricingRule', 'response', z.object({
  id: z.string(),
  scope: z.enum(['tenant', 'city', 'zone']),
  cityId: z.string().nullable(),
  zoneId: z.string().nullable(),
  baseFee: MoneySchema,
  perKm: MoneySchema,
  perMinute: MoneySchema,
  minFee: MoneySchema,
  maxFee: MoneySchema.nullable(),
  roundTo: z.number().int(),
  serviceFeeBps: z.number().int(),
  serviceFeeMin: MoneySchema,
  serviceFeeMax: MoneySchema.nullable(),
  smallOrderThreshold: MoneySchema,
  smallOrderFee: MoneySchema,
  feeVatBps: z.number().int(),
  surge: z.array(z.object({ weekdays: z.array(z.number().int()), from: z.string(), to: z.string(), bps: z.number().int() })),
  updatedAt: Timestamp,
}));

export const PricingRuleListSchema = apiSchema('PricingRuleList', 'response', z.object({ data: z.array(PricingRuleSchema) }));

// ───────────── Promotions ─────────────

const Code = z.string().trim().toUpperCase().regex(/^[A-Z0-9]{3,32}$/, '3 to 32 letters and digits');

export const CreatePromotionBody = apiSchema('PromotionInput', 'request', z.object({
  code: Code,
  name: z.string().trim().min(1).max(120),
  type: z.enum(['percent', 'fixed', 'free_delivery']),
  percentBps: z.number().int().min(1).max(10_000).optional().describe('percent only: 1000 = 10%'),
  amount: MinorAmount.min(1).optional().describe('fixed only'),
  maxDiscount: MinorAmount.min(1).nullable().default(null).describe('Cap on the discount'),
  minSubtotal: MinorAmount.default(0),
  funding: z.enum(['platform', 'merchant', 'split']).default('platform'),
  merchantShareBps: z.number().int().min(1).max(9999).optional().describe('split only: the merchant share'),
  merchantId: Uuid.nullable().default(null).describe('Limit the code to one merchant. Required when the merchant funds any of it'),
  startsAt: z.iso.datetime().nullable().default(null),
  endsAt: z.iso.datetime().nullable().default(null),
  budget: MinorAmount.min(1).nullable().default(null).describe('Total discount this code may give. Null = unlimited'),
  perUserLimit: z.number().int().min(1).max(1000).nullable().default(null),
}).superRefine((p, ctx) => {
  const bad = (path: string, message: string) => ctx.addIssue({ code: 'custom', path: [path], message });
  if (p.type === 'percent' && p.percentBps === undefined) bad('percentBps', 'required for percent promotions');
  if (p.type !== 'percent' && p.percentBps !== undefined) bad('percentBps', 'only for percent promotions');
  if (p.type === 'fixed' && p.amount === undefined) bad('amount', 'required for fixed promotions');
  if (p.type !== 'fixed' && p.amount !== undefined) bad('amount', 'only for fixed promotions');
  if (p.funding !== 'platform' && !p.merchantId) bad('merchantId', 'required when the merchant funds the discount');
  if (p.funding === 'split' && p.merchantShareBps === undefined) bad('merchantShareBps', 'required for split funding');
  if (p.funding !== 'split' && p.merchantShareBps !== undefined) bad('merchantShareBps', 'only for split funding');
  if (p.startsAt && p.endsAt && p.endsAt <= p.startsAt) bad('endsAt', 'must be after startsAt');
}));

export const UpdatePromotionBody = apiSchema('PromotionUpdate', 'request', z.object({
  name: z.string().trim().min(1).max(120).optional(),
  active: z.boolean().optional(),
  maxDiscount: MinorAmount.min(1).nullable().optional(),
  minSubtotal: MinorAmount.optional(),
  endsAt: z.iso.datetime().nullable().optional(),
  budget: MinorAmount.min(1).nullable().optional(),
  perUserLimit: z.number().int().min(1).max(1000).nullable().optional(),
}).describe('Code, type, amount and funding are fixed once created: make a new code instead'));

export const PromotionSchema = apiSchema('Promotion', 'response', z.object({
  id: z.string(),
  code: z.string(),
  name: z.string(),
  type: z.enum(['percent', 'fixed', 'free_delivery']),
  percentBps: z.number().int().nullable(),
  amount: MoneySchema.nullable(),
  maxDiscount: MoneySchema.nullable(),
  minSubtotal: MoneySchema,
  funding: z.enum(['platform', 'merchant', 'split']),
  merchantShareBps: z.number().int().nullable(),
  merchantId: z.string().nullable(),
  startsAt: Timestamp.nullable(),
  endsAt: Timestamp.nullable(),
  budget: MoneySchema.nullable(),
  spent: MoneySchema.describe('Discount given so far through placed orders'),
  perUserLimit: z.number().int().nullable(),
  active: z.boolean(),
  createdAt: Timestamp,
}));

export const PromotionListSchema = apiSchema('PromotionList', 'response', z.object({ data: z.array(PromotionSchema) }));
