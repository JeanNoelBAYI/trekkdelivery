import { Inject, Injectable } from '@nestjs/common';
import type { DeliveryFeeRule, FeeRule, PromotionInput, SurgeWindow } from '@trekk/domain';
import type { z } from 'zod';
import { auditRecord, AUDIT_WRITER, type AuditWriter } from '../audit/audit';
import { tenantCurrency } from '../catalog/branches';
import { CLOCK, type Clock } from '../common/clock';
import { isUniqueViolation } from '../common/db-errors';
import { ProblemError, Problems } from '../common/problem';
import { RequestContextStore } from '../common/request-context';
import { DB, type Db, type Tx } from '../db/db';
import type { PricingRule as PricingRuleRow, Promotion } from '../generated/prisma/client';
import { toMoney } from '../openapi/common-schemas';
import type { CreatePromotionBody, PricingRuleBody, UpdatePromotionBody } from './pricing.contracts';

export const PricingProblems = {
  notConfigured: () => new ProblemError(503, 'PRICING_NOT_CONFIGURED', 'Delivery pricing is not set up for this area yet'),
  defaultRequired: () => new ProblemError(409, 'PRICING_DEFAULT_REQUIRED', 'The tenant default pricing rule cannot be deleted'),
  scopeInvalid: () => new ProblemError(422, 'PRICING_SCOPE_INVALID', 'The city or zone does not exist'),
  codeTaken: () => new ProblemError(409, 'PROMO_CODE_TAKEN', 'A promotion with this code already exists'),
  promoInvalid: (reason: PromoRejection) => new ProblemError(422, 'PROMO_INVALID', 'This code cannot be used', PROMO_REJECTION_TEXT[reason]),
};

export type PromoRejection =
  | 'not_found' | 'inactive' | 'not_started' | 'expired' | 'wrong_merchant' | 'usage_limit_reached' | 'budget_exhausted'
  | 'min_subtotal_not_met' | 'no_discount';

export const PROMO_REJECTION_TEXT: Record<PromoRejection, string> = {
  not_found: 'No promotion has this code',
  inactive: 'This code has been switched off',
  not_started: 'This code is not active yet',
  expired: 'This code has expired',
  wrong_merchant: 'This code is for another store',
  usage_limit_reached: 'You have already used this code the maximum number of times',
  budget_exhausted: 'This promotion has run out',
  min_subtotal_not_met: 'Add more items to use this code',
  no_discount: 'This code gives no discount on this order',
};

/** The pricing that applies to one delivery, resolved from the most specific rule. */
export interface ResolvedPricing {
  ruleId: string;
  deliveryFee: Omit<DeliveryFeeRule, 'surgeBps'>;
  fees: FeeRule;
  surge: SurgeWindow[];
}

const n = (v: bigint | null) => (v === null ? null : Number(v));

/** Zone rule, else city rule, else the tenant default. Runs inside a tenant transaction. */
export async function resolvePricing(tx: Tx, cityId: string, zoneId: string): Promise<ResolvedPricing | null> {
  const rows = await tx.pricingRule.findMany({
    where: { OR: [{ zoneId }, { cityId, zoneId: null }, { cityId: null, zoneId: null }] },
  });
  const r = rows.find((x) => x.zoneId === zoneId) ?? rows.find((x) => x.cityId === cityId) ?? rows.find((x) => !x.cityId && !x.zoneId);
  if (!r) return null;
  return {
    ruleId: r.id,
    deliveryFee: {
      baseFee: Number(r.baseFeeKobo), perKm: Number(r.perKmKobo), perMinute: Number(r.perMinKobo),
      minFee: Number(r.minFeeKobo), maxFee: n(r.maxFeeKobo), roundTo: r.roundToKobo,
    },
    fees: {
      serviceFeeBps: r.serviceFeeBps, serviceFeeMin: Number(r.serviceFeeMinKobo), serviceFeeMax: n(r.serviceFeeMaxKobo),
      smallOrderThreshold: Number(r.smallOrderThresholdKobo), smallOrderFee: Number(r.smallOrderFeeKobo), feeVatBps: r.feeVatBps,
    },
    surge: r.surge as unknown as SurgeWindow[],
  };
}

/** Domain input for a promotion row. */
export function promotionInput(p: Promotion): PromotionInput {
  return {
    id: p.id,
    type: p.type,
    ...(p.percentBps !== null ? { percentBps: p.percentBps } : {}),
    ...(p.amountKobo !== null ? { amount: Number(p.amountKobo) } : {}),
    maxDiscount: n(p.maxDiscountKobo),
    minSubtotal: Number(p.minSubtotalKobo),
    funding: p.funding,
    ...(p.merchantShareBps !== null ? { merchantShareBps: p.merchantShareBps } : {}),
  };
}

/**
 * Whether a customer may use a promotion on a cart from `merchantId` right now. Amount checks
 * (minimum subtotal) happen in the quote engine. Budgets and per-customer limits count
 * redemptions written by placed orders; the order step re-checks them under a lock (slice 3).
 */
export async function promoEligibility(
  tx: Tx, p: Promotion, ctx: { userId: string; merchantId: string; now: Date },
): Promise<PromoRejection | null> {
  if (!p.active) return 'inactive';
  if (p.startsAt && p.startsAt > ctx.now) return 'not_started';
  if (p.endsAt && p.endsAt <= ctx.now) return 'expired';
  if (p.merchantId && p.merchantId !== ctx.merchantId) return 'wrong_merchant';
  if (p.perUserLimit !== null) {
    const used = await tx.promoRedemption.count({ where: { promotionId: p.id, userId: ctx.userId } });
    if (used >= p.perUserLimit) return 'usage_limit_reached';
  }
  if (p.budgetKobo !== null) {
    const spent = await tx.promoRedemption.aggregate({ where: { promotionId: p.id }, _sum: { amountKobo: true } });
    if ((spent._sum.amountKobo ?? 0n) >= p.budgetKobo) return 'budget_exhausted';
  }
  return null;
}

@Injectable()
export class PricingService {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(AUDIT_WRITER) private readonly audit: AuditWriter,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  // ───────────── Pricing rules ─────────────

  private ruleView(r: PricingRuleRow, c: string) {
    const m = (v: bigint) => toMoney(v, c);
    return {
      id: r.id,
      scope: r.zoneId ? 'zone' as const : r.cityId ? 'city' as const : 'tenant' as const,
      cityId: r.cityId, zoneId: r.zoneId,
      baseFee: m(r.baseFeeKobo), perKm: m(r.perKmKobo), perMinute: m(r.perMinKobo),
      minFee: m(r.minFeeKobo), maxFee: r.maxFeeKobo === null ? null : m(r.maxFeeKobo), roundTo: r.roundToKobo,
      serviceFeeBps: r.serviceFeeBps, serviceFeeMin: m(r.serviceFeeMinKobo),
      serviceFeeMax: r.serviceFeeMaxKobo === null ? null : m(r.serviceFeeMaxKobo),
      smallOrderThreshold: m(r.smallOrderThresholdKobo), smallOrderFee: m(r.smallOrderFeeKobo),
      feeVatBps: r.feeVatBps, surge: r.surge as unknown as SurgeWindow[], updatedAt: r.updatedAt.toISOString(),
    };
  }

  async listRules() {
    return this.db.inTenant(async (tx) => {
      const [rows, c] = await Promise.all([
        tx.pricingRule.findMany({ orderBy: [{ zoneId: { sort: 'asc', nulls: 'first' } }, { cityId: { sort: 'asc', nulls: 'first' } }] }),
        tenantCurrency(tx),
      ]);
      return rows.map((r) => this.ruleView(r, c));
    });
  }

  /** Creates or replaces the rule for a scope (tenant default, a city or a zone). */
  async putRule(b: z.infer<typeof PricingRuleBody>) {
    const tenantId = RequestContextStore.requireTenant().id;
    const data = {
      baseFeeKobo: BigInt(b.baseFee), perKmKobo: BigInt(b.perKm), perMinKobo: BigInt(b.perMinute),
      minFeeKobo: BigInt(b.minFee), maxFeeKobo: b.maxFee === null ? null : BigInt(b.maxFee), roundToKobo: b.roundTo,
      serviceFeeBps: b.serviceFeeBps, serviceFeeMinKobo: BigInt(b.serviceFeeMin),
      serviceFeeMaxKobo: b.serviceFeeMax === null ? null : BigInt(b.serviceFeeMax),
      smallOrderThresholdKobo: BigInt(b.smallOrderThreshold), smallOrderFeeKobo: BigInt(b.smallOrderFee),
      feeVatBps: b.feeVatBps, surge: b.surge,
    };
    const { view, before } = await this.db.inTenant(async (tx) => {
      if (b.cityId && !(await tx.city.findUnique({ where: { id: b.cityId }, select: { id: true } }))) throw PricingProblems.scopeInvalid();
      if (b.zoneId && !(await tx.deliveryZone.findUnique({ where: { id: b.zoneId }, select: { id: true } }))) throw PricingProblems.scopeInvalid();
      const existing = await tx.pricingRule.findFirst({ where: { cityId: b.cityId, zoneId: b.zoneId } });
      const row = existing
        ? await tx.pricingRule.update({ where: { id: existing.id }, data })
        : await tx.pricingRule.create({ data: { tenantId, cityId: b.cityId, zoneId: b.zoneId, ...data } });
      const c = await tenantCurrency(tx);
      return { view: this.ruleView(row, c), before: existing ? this.ruleView(existing, c) : null };
    });
    await this.audit.write(auditRecord({
      action: before ? 'pricing_rule.updated' : 'pricing_rule.created', entityType: 'pricing_rule', entityId: view.id,
      before, after: view,
    }));
    return view;
  }

  async deleteRule(id: string) {
    const before = await this.db.inTenant(async (tx) => {
      const r = await tx.pricingRule.findUnique({ where: { id } });
      if (!r) throw Problems.notFound('Pricing rule');
      if (!r.cityId && !r.zoneId) throw PricingProblems.defaultRequired();
      await tx.pricingRule.delete({ where: { id } });
      return this.ruleView(r, await tenantCurrency(tx));
    });
    await this.audit.write(auditRecord({ action: 'pricing_rule.deleted', entityType: 'pricing_rule', entityId: id, before }));
  }

  // ───────────── Promotions ─────────────

  private async promoView(tx: Tx, p: Promotion, c: string) {
    const spent = await tx.promoRedemption.aggregate({ where: { promotionId: p.id }, _sum: { amountKobo: true } });
    const m = (v: bigint | null) => (v === null ? null : toMoney(v, c));
    return {
      id: p.id, code: p.code, name: p.name, type: p.type, percentBps: p.percentBps,
      amount: m(p.amountKobo), maxDiscount: m(p.maxDiscountKobo), minSubtotal: toMoney(p.minSubtotalKobo, c),
      funding: p.funding, merchantShareBps: p.merchantShareBps, merchantId: p.merchantId,
      startsAt: p.startsAt?.toISOString() ?? null, endsAt: p.endsAt?.toISOString() ?? null,
      budget: m(p.budgetKobo), spent: toMoney(spent._sum.amountKobo ?? 0n, c),
      perUserLimit: p.perUserLimit, active: p.active, createdAt: p.createdAt.toISOString(),
    };
  }

  async listPromotions() {
    return this.db.inTenant(async (tx) => {
      const [rows, c] = await Promise.all([tx.promotion.findMany({ orderBy: { createdAt: 'desc' }, take: 500 }), tenantCurrency(tx)]);
      return Promise.all(rows.map((p) => this.promoView(tx, p, c)));
    });
  }

  async createPromotion(b: z.infer<typeof CreatePromotionBody>) {
    const tenantId = RequestContextStore.requireTenant().id;
    const view = await this.db.inTenant(async (tx) => {
      if (b.merchantId && !(await tx.merchant.findUnique({ where: { id: b.merchantId }, select: { id: true } }))) {
        throw Problems.notFound('Merchant');
      }
      try {
        const p = await tx.promotion.create({
          data: {
            tenantId, code: b.code, name: b.name, type: b.type,
            percentBps: b.percentBps ?? null, amountKobo: b.amount === undefined ? null : BigInt(b.amount),
            maxDiscountKobo: b.maxDiscount === null ? null : BigInt(b.maxDiscount), minSubtotalKobo: BigInt(b.minSubtotal),
            funding: b.funding, merchantShareBps: b.merchantShareBps ?? null, merchantId: b.merchantId,
            startsAt: b.startsAt ? new Date(b.startsAt) : null, endsAt: b.endsAt ? new Date(b.endsAt) : null,
            budgetKobo: b.budget === null ? null : BigInt(b.budget), perUserLimit: b.perUserLimit,
          },
        });
        return this.promoView(tx, p, await tenantCurrency(tx));
      } catch (e) {
        if (isUniqueViolation(e)) throw PricingProblems.codeTaken();
        throw e;
      }
    });
    await this.audit.write(auditRecord({ action: 'promotion.created', entityType: 'promotion', entityId: view.id, after: view }));
    return view;
  }

  async updatePromotion(id: string, b: z.infer<typeof UpdatePromotionBody>) {
    const { view, before } = await this.db.inTenant(async (tx) => {
      const p = await tx.promotion.findUnique({ where: { id } });
      if (!p) throw Problems.notFound('Promotion');
      const endsAt = b.endsAt === undefined ? undefined : b.endsAt === null ? null : new Date(b.endsAt);
      if (endsAt && p.startsAt && endsAt <= p.startsAt) {
        throw Problems.validation([{ path: 'endsAt', message: 'must be after startsAt' }]);
      }
      const big = (v: number | null | undefined) => (v === undefined ? undefined : v === null ? null : BigInt(v));
      const updated = await tx.promotion.update({
        where: { id },
        data: {
          name: b.name, active: b.active, endsAt, perUserLimit: b.perUserLimit,
          maxDiscountKobo: big(b.maxDiscount), budgetKobo: big(b.budget),
          minSubtotalKobo: b.minSubtotal === undefined ? undefined : BigInt(b.minSubtotal),
        },
      });
      const c = await tenantCurrency(tx);
      return { view: await this.promoView(tx, updated, c), before: await this.promoView(tx, p, c) };
    });
    await this.audit.write(auditRecord({ action: 'promotion.updated', entityType: 'promotion', entityId: id, before, after: view }));
    return view;
  }

  /** For the cart: find an active code (case-insensitive input) and check it applies. */
  async findUsable(tx: Tx, code: string, ctx: { userId: string; merchantId: string }) {
    const p = await tx.promotion.findFirst({ where: { code: code.trim().toUpperCase() } });
    if (!p) throw PricingProblems.promoInvalid('not_found');
    const why = await promoEligibility(tx, p, { ...ctx, now: this.clock.now() });
    if (why) throw PricingProblems.promoInvalid(why);
    return p;
  }
}
