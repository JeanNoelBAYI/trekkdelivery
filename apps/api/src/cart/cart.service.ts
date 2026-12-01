import { createHash } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { computeQuote, surgeBpsAt, type PromotionInput } from '@trekk/domain';
import type { z } from 'zod';
import { branchStatus, geoPoint, hoursFor, loadBranches, tenantCurrency } from '../catalog/branches';
import { CLOCK, type Clock } from '../common/clock';
import { isUniqueViolation } from '../common/db-errors';
import { ProblemError, Problems, type FieldError } from '../common/problem';
import { checkAll, RATE_LIMITER, type RateLimiter, type RateRule } from '../common/rate-limiter';
import type { Principal } from '../common/request-context';
import { DB, type Db, type Tx } from '../db/db';
import { Prisma } from '../generated/prisma/client';
import { zoneAt } from '../geo/geo.service';
import { toMoney } from '../openapi/common-schemas';
import {
  PROMO_REJECTION_TEXT, PricingProblems, PricingService, promoEligibility, promotionInput, resolvePricing, type PromoRejection,
} from '../pricing/pricing.service';
import { ROUTING, type RoutingProvider } from '../routing/routing';
import type { AddCartItemBody, CART_ISSUES, QuoteBody, UpdateCartItemBody } from './cart.contracts';

export const QUOTE_TTL_MS = 10 * 60_000;
export const MAX_CART_LINES = 50;

const RULES = {
  promo: { name: 'promo:user:10m', limit: 10, windowSeconds: 600 },
  quote: { name: 'quote:user:10m', limit: 60, windowSeconds: 600 },
} as const satisfies Record<string, RateRule>;

export const CartProblems = {
  notActive: () => new ProblemError(409, 'CART_NOT_ACTIVE', 'This cart can no longer be changed'),
  full: () => new ProblemError(422, 'CART_FULL', `A cart holds up to ${MAX_CART_LINES} lines`),
  itemInvalid: (detail: string) => new ProblemError(422, 'CART_ITEM_INVALID', 'This item cannot be added as chosen', detail),
  empty: () => new ProblemError(422, 'CART_EMPTY', 'The cart is empty'),
  hasIssues: (errors: FieldError[]) =>
    new ProblemError(409, 'CART_HAS_ISSUES', 'Some items are no longer available as chosen', 'Update or remove them, then try again', errors),
  branchClosed: () => new ProblemError(409, 'BRANCH_CLOSED', 'This store is not taking orders right now'),
  outOfZone: () => new ProblemError(422, 'OUT_OF_ZONE', 'We do not deliver to this address yet'),
  outOfRange: () => new ProblemError(422, 'OUT_OF_DELIVERY_RANGE', 'This store does not deliver that far'),
  belowMinimum: (min: string) => new ProblemError(422, 'BELOW_MINIMUM_ORDER', 'Below the minimum order for this store', `Minimum is ${min}`),
};

type Issue = (typeof CART_ISSUES)[number];

type VariantFull = Prisma.ProductVariantGetPayload<{
  include: {
    product: {
      include: {
        category: { select: { active: true } };
        optionGroups: { include: { group: { include: { options: true } } } };
      };
    };
  };
}>;

interface ItemRow { id: string; variantId: string; quantity: number; weightG: number | null; optionIds: string[]; note: string | null }

interface PricedLine {
  item: ItemRow;
  variant: VariantFull | undefined;
  options: Array<{ id: string; name: string; priceDelta: number }>;
  unitPrice: number;
  lineTotal: number;
  issues: Issue[];
}

/** Checks a selection against a product's option groups. Returns a reason, or null when valid. */
function optionProblem(v: VariantFull, optionIds: readonly string[]): string | null {
  if (new Set(optionIds).size !== optionIds.length) return 'An option is selected twice';
  const byId = new Map<string, string>(); // active option id → group id
  for (const { group } of v.product.optionGroups) for (const o of group.options) if (o.active) byId.set(o.id, group.id);
  for (const id of optionIds) if (!byId.has(id)) return 'An option is not offered for this product';
  for (const { group } of v.product.optionGroups) {
    const n = optionIds.filter((id) => byId.get(id) === group.id).length;
    if (n < group.minSelect) return `Choose at least ${group.minSelect} for "${group.name}"`;
    if (n > group.maxSelect) return `Choose at most ${group.maxSelect} for "${group.name}"`;
  }
  return null;
}

function weightProblem(v: VariantFull, weightG: number | null | undefined): string | null {
  if (v.product.soldBy === 'weight' && !weightG) return 'Choose a weight for this product';
  if (v.product.soldBy === 'unit' && weightG) return 'This product is sold by the unit, not by weight';
  return null;
}

/** Stable JSON (sorted keys) so the quote hash does not depend on property order. */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson((v as Record<string, unknown>)[k])}`).join(',')}}`;
  }
  return JSON.stringify(v);
}

@Injectable()
export class CartService {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(RATE_LIMITER) private readonly limiter: RateLimiter,
    @Inject(ROUTING) private readonly routing: RoutingProvider,
    private readonly pricing: PricingService,
  ) {}

  // ───────────── Loading and pricing ─────────────

  async ownCart(tx: Tx, p: Principal, id: string, lock = false) {
    if (lock) await tx.$queryRaw`SELECT id FROM carts WHERE id = ${id}::uuid AND user_id = ${p.userId}::uuid FOR UPDATE`;
    const cart = await tx.cart.findFirst({
      where: { id, userId: p.userId },
      include: { items: { orderBy: { createdAt: 'asc' } }, promotion: { select: { code: true, name: true } } },
    });
    if (!cart) throw Problems.notFound('Cart');
    return cart;
  }

  private async mutableCart(tx: Tx, p: Principal, id: string) {
    const cart = await this.ownCart(tx, p, id, true);
    if (cart.status !== 'active') throw CartProblems.notActive();
    return cart;
  }

  private loadVariants(tx: Tx, ids: string[]): Promise<VariantFull[]> {
    return tx.productVariant.findMany({
      where: { id: { in: ids } },
      include: {
        product: {
          include: {
            category: { select: { active: true } },
            optionGroups: { orderBy: { sort: 'asc' }, include: { group: { include: { options: true } } } },
          },
        },
      },
    });
  }

  /** Prices every line at today's catalogue and flags what can no longer be ordered as chosen. */
  private async priceLines(tx: Tx, items: ItemRow[], branchId: string, merchantId: string, merchantApproved: boolean): Promise<PricedLine[]> {
    const variantIds = [...new Set(items.map((i) => i.variantId))];
    const [variants, stock] = await Promise.all([
      this.loadVariants(tx, variantIds),
      tx.inventory.findMany({ where: { branchId, variantId: { in: variantIds } } }),
    ]);
    const vById = new Map(variants.map((v) => [v.id, v]));
    const sById = new Map(stock.map((s) => [s.variantId, s]));
    const unitsWanted = new Map<string, number>();
    for (const i of items) unitsWanted.set(i.variantId, (unitsWanted.get(i.variantId) ?? 0) + i.quantity);

    return items.map((item) => {
      const v = vById.get(item.variantId);
      const issues: Issue[] = [];
      if (!v) return { item, variant: v, options: [], unitPrice: 0, lineTotal: 0, issues: ['unavailable'] };
      const pr = v.product;
      if (!merchantApproved || !v.active || !pr.active || pr.deletedAt || pr.category?.active === false || pr.merchantId !== merchantId) {
        issues.push('unavailable');
      }
      const s = sById.get(v.id);
      if (s && (!s.available || s.qty === 0)) issues.push('out_of_stock');
      else if (s?.qty != null && pr.soldBy === 'unit' && (unitsWanted.get(v.id) ?? 0) > s.qty) issues.push('insufficient_stock');
      if (optionProblem(v, item.optionIds)) issues.push('options_invalid');
      if (weightProblem(v, item.weightG)) issues.push('weight_invalid');

      const all = new Map(pr.optionGroups.flatMap(({ group }) => group.options.map((o) => [o.id, o] as const)));
      const options = item.optionIds.flatMap((id) => {
        const o = all.get(id);
        return o ? [{ id: o.id, name: o.name, priceDelta: Number(o.priceDeltaKobo) }] : [];
      });
      const price = Number(v.priceKobo);
      // Sold by weight: the price is per kilogram.
      const base = pr.soldBy === 'weight' && item.weightG ? Math.round((price * item.weightG) / 1000) : price;
      const unitPrice = base + options.reduce((s, o) => s + o.priceDelta, 0);
      return { item, variant: v, options, unitPrice, lineTotal: unitPrice * item.quantity, issues };
    });
  }

  /** The cart priced at today's catalogue with per-line issues. Also used by checkout to re-check before placing. */
  async view(tx: Tx, cart: Awaited<ReturnType<CartService['ownCart']>>) {
    const now = this.clock.now();
    const [branch] = await loadBranches(tx, Prisma.sql`b.id = ${cart.branchId}::uuid`);
    const merchant = await tx.merchant.findUniqueOrThrow({ where: { id: branch!.merchantId }, select: { id: true, brandName: true, category: true, status: true } });
    const [hours, currency] = await Promise.all([hoursFor(tx, [branch!.id]), tenantCurrency(tx)]);
    const lines = await this.priceLines(tx, cart.items, branch!.id, merchant.id, merchant.status === 'approved');
    const status = branchStatus(branch!, hours.get(branch!.id) ?? [], now);
    const ok = lines.filter((l) => !l.issues.length);
    const subtotal = ok.reduce((s, l) => s + l.lineTotal, 0);
    const m = (v: number | bigint) => toMoney(v, currency);
    return {
      shaped: {
        id: cart.id,
        status: cart.status,
        merchant: { id: merchant.id, brandName: merchant.brandName, category: merchant.category },
        branch: { id: branch!.id, name: branch!.name, minOrder: m(branch!.minOrderKobo), acceptsCod: branch!.acceptsCod, status },
        lines: lines.map((l) => ({
          id: l.item.id,
          productId: l.variant?.productId ?? '',
          productName: l.variant?.product.name ?? 'Unavailable item',
          variantId: l.item.variantId,
          variantName: l.variant?.name ?? '',
          soldBy: l.variant?.product.soldBy ?? 'unit',
          quantity: l.item.quantity,
          weightG: l.item.weightG,
          options: l.options.map((o) => ({ ...o, priceDelta: m(o.priceDelta) })),
          note: l.item.note,
          unitPrice: m(l.unitPrice),
          lineTotal: m(l.lineTotal),
          issues: l.issues,
        })),
        itemCount: lines.reduce((s, l) => s + l.item.quantity, 0),
        subtotal: m(subtotal),
        promotion: cart.promotion ? { code: cart.promotion.code, name: cart.promotion.name } : null,
        canCheckout: cart.status === 'active' && lines.length > 0 && ok.length === lines.length && status.orderable
          && subtotal >= Number(branch!.minOrderKobo),
        updatedAt: cart.updatedAt.toISOString(),
      },
      lines, branch: branch!, merchant, status, currency, subtotal,
    };
  }

  // ───────────── Cart endpoints ─────────────

  async list(p: Principal) {
    return this.db.inTenant(async (tx) => {
      const ids = await tx.cart.findMany({ where: { userId: p.userId, status: 'active' }, orderBy: { updatedAt: 'desc' }, select: { id: true } });
      const out = [];
      for (const { id } of ids) out.push((await this.view(tx, await this.ownCart(tx, p, id))).shaped);
      return out;
    });
  }

  async get(p: Principal, id: string) {
    return this.db.inTenant(async (tx) => (await this.view(tx, await this.ownCart(tx, p, id))).shaped);
  }

  /** The customer's active cart for a branch, created if needed. One per customer per branch. */
  async open(p: Principal, branchId: string) {
    return this.db.inTenant(async (tx) => {
      const [branch] = await loadBranches(tx, Prisma.sql`b.id = ${branchId}::uuid AND b.active`);
      const approved = branch && (await tx.merchant.findFirst({ where: { id: branch.merchantId, status: 'approved' }, select: { id: true } }));
      if (!approved) throw Problems.notFound('Branch');
      let cart = await tx.cart.findFirst({ where: { userId: p.userId, branchId, status: 'active' }, select: { id: true } });
      if (!cart) {
        // A concurrent open loses on the partial unique index; savepoint so the transaction survives.
        await tx.$executeRawUnsafe('SAVEPOINT open_cart');
        try {
          cart = await tx.cart.create({ data: { tenantId: p.tenantId, userId: p.userId, branchId }, select: { id: true } });
          await tx.$executeRawUnsafe('RELEASE SAVEPOINT open_cart');
        } catch (e) {
          if (!isUniqueViolation(e)) throw e;
          await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT open_cart');
          cart = await tx.cart.findFirstOrThrow({ where: { userId: p.userId, branchId, status: 'active' }, select: { id: true } });
        }
      }
      return (await this.view(tx, await this.ownCart(tx, p, cart.id))).shaped;
    });
  }

  async abandon(p: Principal, id: string) {
    await this.db.inTenant(async (tx) => {
      await this.mutableCart(tx, p, id);
      await tx.cart.update({ where: { id }, data: { status: 'abandoned', updatedAt: this.clock.now() } });
    });
  }

  /** Strict check for a line being added or edited (the cart view is lenient and only flags). */
  private async assertOrderable(tx: Tx, branchId: string, variantId: string, quantity: number, weightG: number | null, optionIds: string[], otherUnits: number) {
    const [branch] = await loadBranches(tx, Prisma.sql`b.id = ${branchId}::uuid`);
    const [line] = await this.priceLines(tx, [{ id: '', variantId, quantity, weightG, optionIds, note: null }], branchId, branch!.merchantId, true);
    const v = line!.variant;
    if (!v || line!.issues.includes('unavailable')) throw CartProblems.itemInvalid('This item is not available from this store');
    if (line!.issues.includes('out_of_stock')) throw CartProblems.itemInvalid('This item is out of stock');
    const why = optionProblem(v, optionIds) ?? weightProblem(v, weightG);
    if (why) throw CartProblems.itemInvalid(why);
    const s = await tx.inventory.findUnique({ where: { branchId_variantId: { branchId, variantId } } });
    if (s?.qty != null && v.product.soldBy === 'unit' && quantity + otherUnits > s.qty) {
      throw CartProblems.itemInvalid(`Only ${s.qty} left in stock`);
    }
  }

  private touch(tx: Tx, id: string) {
    return tx.cart.update({ where: { id }, data: { updatedAt: this.clock.now() } });
  }

  async addItem(p: Principal, id: string, b: z.infer<typeof AddCartItemBody>) {
    return this.db.inTenant(async (tx) => {
      const cart = await this.mutableCart(tx, p, id);
      const optionIds = [...b.optionIds].sort();
      const weightG = b.weightG ?? null;
      const note = b.note || null;
      const same = cart.items.find((i) => i.variantId === b.variantId && i.weightG === weightG && i.note === note
        && [...i.optionIds].sort().join() === optionIds.join());
      const quantity = (same?.quantity ?? 0) + b.quantity;
      if (quantity > 99) throw Problems.validation([{ path: 'quantity', message: 'At most 99 of one item' }]);
      if (!same && cart.items.length >= MAX_CART_LINES) throw CartProblems.full();
      const otherUnits = cart.items.filter((i) => i.variantId === b.variantId && i !== same).reduce((s, i) => s + i.quantity, 0);
      await this.assertOrderable(tx, cart.branchId, b.variantId, quantity, weightG, optionIds, otherUnits);
      if (same) await tx.cartItem.update({ where: { id: same.id }, data: { quantity } });
      else await tx.cartItem.create({ data: { tenantId: p.tenantId, cartId: id, variantId: b.variantId, quantity, weightG, optionIds, note } });
      await this.touch(tx, id);
      return (await this.view(tx, await this.ownCart(tx, p, id))).shaped;
    });
  }

  async updateItem(p: Principal, id: string, itemId: string, b: z.infer<typeof UpdateCartItemBody>) {
    return this.db.inTenant(async (tx) => {
      const cart = await this.mutableCart(tx, p, id);
      const item = cart.items.find((i) => i.id === itemId);
      if (!item) throw Problems.notFound('Cart item');
      const next = {
        quantity: b.quantity ?? item.quantity,
        weightG: b.weightG ?? item.weightG,
        optionIds: b.optionIds ? [...b.optionIds].sort() : item.optionIds,
        note: b.note === undefined ? item.note : (b.note || null),
      };
      const otherUnits = cart.items.filter((i) => i.variantId === item.variantId && i.id !== itemId).reduce((s, i) => s + i.quantity, 0);
      await this.assertOrderable(tx, cart.branchId, item.variantId, next.quantity, next.weightG, next.optionIds, otherUnits);
      await tx.cartItem.update({ where: { id: itemId }, data: next });
      await this.touch(tx, id);
      return (await this.view(tx, await this.ownCart(tx, p, id))).shaped;
    });
  }

  async removeItem(p: Principal, id: string, itemId: string) {
    return this.db.inTenant(async (tx) => {
      const cart = await this.mutableCart(tx, p, id);
      if (!cart.items.some((i) => i.id === itemId)) throw Problems.notFound('Cart item');
      await tx.cartItem.delete({ where: { id: itemId } });
      await this.touch(tx, id);
      return (await this.view(tx, await this.ownCart(tx, p, id))).shaped;
    });
  }

  async applyPromo(p: Principal, id: string, code: string) {
    const refusal = await checkAll(this.limiter, [{ rule: RULES.promo, subject: `${p.tenantId}:${p.userId}` }]);
    if (refusal) throw Problems.rateLimited(refusal.retryAfterSeconds);
    return this.db.inTenant(async (tx) => {
      const cart = await this.mutableCart(tx, p, id);
      const [branch] = await loadBranches(tx, Prisma.sql`b.id = ${cart.branchId}::uuid`);
      const promo = await this.pricing.findUsable(tx, code, { userId: p.userId, merchantId: branch!.merchantId });
      await tx.cart.update({ where: { id }, data: { promotionId: promo.id, updatedAt: this.clock.now() } });
      return (await this.view(tx, await this.ownCart(tx, p, id))).shaped;
    });
  }

  async removePromo(p: Principal, id: string) {
    return this.db.inTenant(async (tx) => {
      await this.mutableCart(tx, p, id);
      await tx.cart.update({ where: { id }, data: { promotionId: null, updatedAt: this.clock.now() } });
      return (await this.view(tx, await this.ownCart(tx, p, id))).shaped;
    });
  }

  // ───────────── Quote ─────────────

  /**
   * Prices the cart for delivery to a saved address and stores the result as an immutable,
   * hashed quote valid for 10 minutes. Placing an order (slice 3) references the quote id.
   */
  async quote(p: Principal, id: string, b: z.infer<typeof QuoteBody>) {
    const refusal = await checkAll(this.limiter, [{ rule: RULES.quote, subject: `${p.tenantId}:${p.userId}` }]);
    if (refusal) throw Problems.rateLimited(refusal.retryAfterSeconds);
    const now = this.clock.now();

    const prep = await this.db.inTenant(async (tx) => {
      const cart = await this.ownCart(tx, p, id);
      if (cart.status !== 'active') throw CartProblems.notActive();
      if (!cart.items.length) throw CartProblems.empty();
      const v = await this.view(tx, cart);
      const bad = v.lines.flatMap((l, i) => (l.issues.length ? [{ path: `lines.${i}`, message: `${l.variant?.product.name ?? 'Item'}: ${l.issues.join(', ')}` }] : []));
      if (bad.length) throw CartProblems.hasIssues(bad);
      if (!v.status.orderable) throw CartProblems.branchClosed();

      const [addr] = await tx.$queryRaw<Array<{ id: string; label: string; formatted: string; landmark: string | null; instructions: string | null; lat: number; lng: number; inRange: boolean }>>`
        SELECT a.id::text, a.label, a.formatted, a.landmark, a.instructions,
               ST_Y(a.location::geometry) AS lat, ST_X(a.location::geometry) AS lng,
               ST_DWithin(a.location, ${geoPoint(v.branch.lat, v.branch.lng)}, ${v.branch.deliveryRadiusM}) AS "inRange"
        FROM addresses a WHERE a.id = ${b.addressId}::uuid AND a.user_id = ${p.userId}::uuid`;
      if (!addr) throw Problems.notFound('Address');
      const zone = await zoneAt(tx, addr.lat, addr.lng);
      if (!zone) throw CartProblems.outOfZone();
      if (!addr.inRange) throw CartProblems.outOfRange();
      if (v.subtotal < Number(v.branch.minOrderKobo)) {
        throw CartProblems.belowMinimum(`${v.currency} ${(Number(v.branch.minOrderKobo) / 100).toFixed(2)}`);
      }
      const pricing = await resolvePricing(tx, zone.cityId, zone.id);
      if (!pricing) throw PricingProblems.notConfigured();

      let promo: { id: string; code: string; input: PromotionInput | null; rejection: PromoRejection | null } | null = null;
      if (cart.promotionId) {
        const row = await tx.promotion.findUniqueOrThrow({ where: { id: cart.promotionId } });
        const rejection = await promoEligibility(tx, row, { userId: p.userId, merchantId: v.merchant.id, now });
        promo = { id: row.id, code: row.code, input: rejection ? null : promotionInput(row), rejection };
      }
      return { v, addr, zone, pricing, promo };
    });
    const { v, addr, zone, pricing, promo } = prep;

    const route = await this.routing.route({ lat: v.branch.lat, lng: v.branch.lng }, { lat: addr.lat, lng: addr.lng });
    const surgeBps = surgeBpsAt(pricing.surge, now, v.branch.timezone);
    const q = computeQuote({
      currency: v.currency,
      lines: v.lines.map((l) => ({ variantId: l.item.variantId, unitPrice: l.unitPrice, quantity: l.item.quantity })),
      route: { distanceMeters: route.distanceMeters, durationSeconds: route.durationSeconds },
      deliveryFee: { ...pricing.deliveryFee, surgeBps },
      fees: pricing.fees,
      tip: b.tip,
      promotion: promo?.input ?? null,
    });
    const rejection: PromoRejection | null = promo?.rejection ?? q.promotion?.rejection ?? null;
    const lines = v.lines.map((l) => ({
      variantId: l.item.variantId,
      name: `${l.variant!.product.name} (${l.variant!.name})`,
      quantity: l.item.quantity, weightG: l.item.weightG,
      options: l.options.map((o) => o.name), optionIds: l.item.optionIds, note: l.item.note,
      unitPrice: l.unitPrice, lineTotal: l.lineTotal,
    }));
    const expiresAt = new Date(now.getTime() + QUOTE_TTL_MS);
    const breakdown = {
      version: 1,
      quote: q,
      lines,
      branch: { id: v.branch.id, name: v.branch.name, merchantId: v.merchant.id, prepTimeMin: v.branch.prepTimeMin },
      address: { id: addr.id, label: addr.label, formatted: addr.formatted, landmark: addr.landmark, instructions: addr.instructions, lat: addr.lat, lng: addr.lng },
      zone: { id: zone.id, name: zone.name, cityId: zone.cityId },
      pricingRuleId: pricing.ruleId,
      surgeBps,
      route,
      promotion: promo ? { id: promo.id, code: promo.code, applied: !rejection, rejection } : null,
      createdAt: now.toISOString(),
      expiresAt: expiresAt.toISOString(),
    };
    const hash = createHash('sha256').update(canonicalJson(breakdown)).digest();

    const saved = await this.db.inTenant(async (tx) => {
      const cart = await tx.cart.findFirst({ where: { id, userId: p.userId }, select: { status: true } });
      if (cart?.status !== 'active') throw CartProblems.notActive();
      return tx.priceQuote.create({
        data: {
          tenantId: p.tenantId, cartId: id, userId: p.userId, branchId: v.branch.id, addressId: addr.id,
          promotionId: promo && !rejection ? promo.id : null, currency: v.currency, totalKobo: BigInt(q.total),
          breakdown: breakdown as unknown as Prisma.InputJsonValue, routeDistanceM: route.distanceMeters,
          routeDurationS: route.durationSeconds, routeProvider: route.provider, hash: new Uint8Array(hash),
          expiresAt, createdAt: now,
        },
        select: { id: true },
      });
    });

    const m = (x: number) => toMoney(x, v.currency);
    return {
      id: saved.id,
      cartId: id,
      expiresAt: expiresAt.toISOString(),
      lines: lines.map(({ optionIds: _o, note: _n, ...l }) => ({ ...l, unitPrice: m(l.unitPrice), lineTotal: m(l.lineTotal) })),
      subtotal: m(q.subtotal),
      deliveryFee: m(q.deliveryFee),
      serviceFee: m(q.serviceFee),
      smallOrderFee: m(q.smallOrderFee),
      feeVat: m(q.feeVat),
      tip: m(q.tip),
      discount: m(q.itemDiscount + q.deliveryDiscount),
      total: m(q.total),
      surgeBps,
      promotion: promo
        ? { code: promo.code, applied: !rejection, ...(rejection ? { rejection, message: PROMO_REJECTION_TEXT[rejection] } : {}) }
        : null,
      delivery: {
        address: { id: addr.id, label: addr.label, formatted: addr.formatted },
        zone: { id: zone.id, name: zone.name },
        distanceM: route.distanceMeters,
        durationS: route.durationSeconds,
        routeProvider: route.provider,
        etaMinutes: v.branch.prepTimeMin + Math.ceil(route.durationSeconds / 60),
      },
    };
  }
}
