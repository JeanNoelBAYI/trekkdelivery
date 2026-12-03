import { createHash, randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { COURIER_ACTIVE_DELIVERY_STATES, orderMachine, type ActorType, type OrderStatus } from '@trekk/domain';
import type { z } from 'zod';
import { auditRecord, AUDIT_WRITER, type AuditWriter } from '../audit/audit';
import { tenantCurrency } from '../catalog/branches';
import { canonicalJson, CartProblems, CartService } from '../cart/cart.service';
import { CLOCK, type Clock } from '../common/clock';
import { ProblemError, Problems } from '../common/problem';
import { RequestContextStore, type Principal } from '../common/request-context';
import { ENV, type Env } from '../config/env';
import { IntegrationProblems } from '../integrations/integrations.service';
import { DB, type Db, type Tx } from '../db/db';
import { Policies } from '../identity/policies';
import { toMoney } from '../openapi/common-schemas';
import { PROMO_REJECTION_TEXT, promoEligibility } from '../pricing/pricing.service';
import { PAYSTACK, type PaystackGateway } from '../payments/paystack';
import { newReference, PaymentsService, type PendingRefund } from '../payments/payments.service';
import { TenantSecrets } from '../payments/tenant-secrets';
import type { OrderQuery, PaymentSettingsBody, PaystackKeysBody, PlaceOrderBody } from './orders.contracts';
import { cancelDeliveryForOrder, createDeliveryForOrder } from '../dispatch/delivery-flow';
import { CUSTOMER_SELF_CANCEL, lockOrder, OrderProblems, transition, type OrderRef } from './order-flow';

export const OpsProblems = {
  notRefundable: (detail: string) => new ProblemError(409, 'NOT_REFUNDABLE', 'This order cannot be refunded here', detail),
};

export const ItemProblems = {
  tooLate: () => new ProblemError(409, 'ITEM_CHANGE_NOT_ALLOWED', 'Items can only be changed after accepting and before pickup'),
  alreadyChanged: () => new ProblemError(409, 'ITEM_ALREADY_CHANGED', 'This item was already removed or replaced'),
  lastItem: () => new ProblemError(409, 'LAST_ITEM', 'This is the last item of the order', 'Cancel the order instead (the customer is refunded in full)'),
  substituteInvalid: () => new ProblemError(422, 'SUBSTITUTE_INVALID', 'Choose another available item from your store'),
  substituteDearer: () => new ProblemError(422, 'SUBSTITUTE_TOO_EXPENSIVE', 'The replacement costs more than the original', 'Choose an item of the same or lower price'),
};

/** Card orders not paid within this window cannot be retried (prices were held for the quote). */
export const PAYMENT_WINDOW_MS = 30 * 60_000;
const FIRST_ORDER_NUMBER = 100001;
const DEFAULT_COD_MAX = 2_000_000n; // ₦20,000

interface QuoteLine { variantId: string; name: string; quantity: number; weightG: number | null; options: string[]; optionIds: string[]; note: string | null; unitPrice: number; lineTotal: number }
interface QuoteBreakdown {
  quote: {
    subtotal: number; deliveryFee: number; serviceFee: number; smallOrderFee: number; itemDiscount: number; deliveryDiscount: number;
    merchantFundedDiscount: number; feeVat: number; tip: number; total: number;
  };
  lines: QuoteLine[];
  branch: { id: string; name: string; merchantId: string; prepTimeMin: number };
  address: Record<string, unknown>;
  zone: { id: string; name: string };
  promotion: { id: string; code: string; applied: boolean } | null;
}

/** The attempt that matters: one in flight, else the successful one, else the most recent. */
export function currentPayment<T extends { status: string }>(payments: T[]): T | undefined {
  return payments.find((x) => x.status === 'pending') ?? payments.find((x) => x.status === 'succeeded') ?? payments[0];
}

const lineKey = (l: { variantId: string; quantity: number; weightG: number | null; optionIds: string[]; note: string | null }) =>
  `${l.variantId}|${l.quantity}|${l.weightG ?? ''}|${[...l.optionIds].sort().join(',')}|${l.note ?? ''}`;

@Injectable()
export class OrdersService {
  private readonly log = new Logger('Orders');

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(PAYSTACK) private readonly paystack: PaystackGateway,
    @Inject(AUDIT_WRITER) private readonly audit: AuditWriter,
    private readonly carts: CartService,
    private readonly payments: PaymentsService,
    private readonly secrets: TenantSecrets,
    @Inject(ENV) private readonly env: Env,
  ) {}

  // ───────────── Views ─────────────

  private async view(tx: Tx, id: string, actor: ActorType) {
    const o = await tx.order.findUniqueOrThrow({
      where: { id },
      include: {
        items: { orderBy: { id: 'asc' } },
        history: { orderBy: { version: 'asc' } },
        payments: { orderBy: { createdAt: 'desc' } },
        refunds: { orderBy: { createdAt: 'desc' }, take: 1 },
        reviews: { where: { targetType: 'merchant' }, take: 1 },
      },
    });
    const [merchant, branch] = await Promise.all([
      tx.merchant.findUniqueOrThrow({ where: { id: o.merchantId }, select: { id: true, brandName: true } }),
      tx.merchantBranch.findUniqueOrThrow({ where: { id: o.branchId }, select: { id: true, name: true } }),
    ]);
    const c = o.currency;
    const m = (v: bigint | number) => toMoney(v, c);
    const courierJob = await this.courierJob(tx, id, actor);
    const pay = currentPayment(o.payments);
    const refund = o.refunds[0];
    const a = o.address as { label: string; formatted: string; landmark: string | null; instructions: string | null; lat: number; lng: number };
    const actions: string[] = [];
    if (actor === 'customer') {
      if (CUSTOMER_SELF_CANCEL.includes(o.status)) actions.push('cancel');
      if (o.status === 'PAYMENT_FAILED') actions.push('retry_payment');
      if (o.status === 'PAYMENT_PENDING' && o.paymentMethod === 'card') actions.push('verify_payment');
      if (o.status === 'DELIVERED' && o.reviews.length === 0) actions.push('review');
    } else if (actor === 'merchant') {
      for (const e of orderMachine.availableEvents(o.status, 'merchant')) actions.push(e);
    }
    return {
      id: o.id, number: o.number, status: o.status, version: o.version,
      merchant, branch,
      items: o.items.map((i) => ({
        id: i.id, name: i.name, quantity: i.quantity, weightG: i.weightG, options: i.options, note: i.note,
        unitPrice: m(i.unitPriceKobo), lineTotal: m(i.lineTotalKobo),
        status: i.status as 'ok' | 'removed' | 'substituted', substituteName: i.substituteName, refund: m(i.refundKobo),
      })),
      itemRefund: m(o.itemRefundKobo),
      amountDue: m(o.totalKobo - o.itemRefundKobo),
      subtotal: m(o.subtotalKobo), deliveryFee: m(o.deliveryFeeKobo), serviceFee: m(o.serviceFeeKobo),
      smallOrderFee: m(o.smallOrderFeeKobo), feeVat: m(o.feeVatKobo), tip: m(o.tipKobo),
      discount: m(o.itemDiscountKobo + o.deliveryDiscountKobo), total: m(o.totalKobo),
      payment: pay ? {
        method: pay.method, provider: pay.provider, status: pay.status, reference: pay.reference, amount: m(pay.amountKobo),
        authorizationUrl: pay.authorizationUrl, accessCode: pay.accessCode, failureReason: pay.failureReason,
        paidAt: pay.paidAt?.toISOString() ?? null,
      } : null,
      delivery: {
        address: { label: a.label, formatted: a.formatted, landmark: a.landmark ?? null, instructions: a.instructions ?? null, lat: a.lat, lng: a.lng },
        distanceM: o.routeDistanceM,
        etaMinutes: o.prepTimeMin + Math.ceil(o.routeDurationS / 60),
      },
      instructions: o.instructions, cancelReason: o.cancelReason,
      refund: refund ? { status: refund.status, amount: m(refund.amountKobo) } : null,
      courierJob,
      review: o.reviews[0] ? { rating: o.reviews[0].rating, comment: o.reviews[0].comment, createdAt: o.reviews[0].createdAt.toISOString() } : null,
      history: o.history.map((h) => ({ status: h.toStatus, at: h.at.toISOString(), actor: h.actorType })),
      actions,
      createdAt: o.createdAt.toISOString(), placedAt: o.placedAt?.toISOString() ?? null,
    };
  }

  /** The courier job as each party may see it: codes only to the party who hands over; position only to the customer, while live. */
  private async courierJob(tx: Tx, orderId: string, actor: ActorType) {
    const d = await tx.delivery.findFirst({ where: { orderId }, include: { courier: { select: { fullName: true, vehicleType: true, plateNumber: true } } } });
    if (!d) return null;
    let location: { lat: number; lng: number; at: string } | null = null;
    if (d.courierId && (actor === 'customer' || actor === 'ops') && (COURIER_ACTIVE_DELIVERY_STATES as readonly string[]).includes(d.status)) {
      const [r] = await tx.$queryRaw<Array<{ lat: number; lng: number; at: Date | null }>>`
        SELECT ST_Y(last_location::geometry) AS lat, ST_X(last_location::geometry) AS lng, last_location_at AS at FROM couriers WHERE id = ${d.courierId}::uuid`;
      if (r?.at) location = { lat: r.lat, lng: r.lng, at: r.at.toISOString() };
    }
    return {
      status: d.status,
      courier: d.courier ? { firstName: d.courier.fullName.split(/\s+/)[0]!, vehicleType: d.courier.vehicleType, plateNumber: d.courier.plateNumber } : null,
      location,
      pickupCode: actor === 'merchant' || actor === 'ops' ? d.pickupCode : null,
      dropoffCode: actor === 'customer' ? d.dropoffCode : null,
    };
  }

  private async ownOrder(tx: Tx, p: Principal, id: string) {
    const o = await tx.order.findFirst({ where: { id, userId: p.userId }, select: { id: true } });
    if (!o) throw Problems.notFound('Order');
  }

  async mine(p: Principal, q: z.infer<typeof OrderQuery>) {
    return this.db.inTenant(async (tx) => {
      const rows = await tx.order.findMany({
        where: { userId: p.userId, ...(q.status ? { status: q.status } : {}) }, orderBy: { createdAt: 'desc' }, take: q.limit, select: { id: true },
      });
      return Promise.all(rows.map((r) => this.view(tx, r.id, 'customer')));
    });
  }

  async get(p: Principal, id: string) {
    return this.db.inTenant(async (tx) => {
      await this.ownOrder(tx, p, id);
      return this.view(tx, id, 'customer');
    });
  }

  // ───────────── Checkout ─────────────

  /**
   * Turns a quote into an order. One transaction re-checks everything that may have changed since
   * the quote (cart, availability, opening, promo limits), takes the next order number, writes the
   * order, its items, history, outbox event, promo redemption and payment row, and closes the cart.
   * Card payments are then initialised with Paystack; cash orders go straight to the store.
   */
  async place(p: Principal, b: z.infer<typeof PlaceOrderBody>) {
    const now = this.clock.now();
    const keys = b.paymentMethod === 'card' ? await this.secrets.paystack() : null;

    const placed = await this.db.inTenant(async (tx) => {
      const quote = await tx.priceQuote.findFirst({ where: { id: b.quoteId, userId: p.userId } });
      if (!quote) throw Problems.notFound('Quote');
      if (await tx.order.findFirst({ where: { quoteId: quote.id }, select: { id: true } })) throw OrderProblems.quoteUsed();
      if (quote.expiresAt <= now) throw OrderProblems.quoteExpired();
      const hash = createHash('sha256').update(canonicalJson(quote.breakdown)).digest();
      if (!hash.equals(Buffer.from(quote.hash))) throw new Error(`price quote ${quote.id} failed its integrity check`);
      const bd = quote.breakdown as unknown as QuoteBreakdown;

      const cart = await this.carts.ownCart(tx, p, quote.cartId, true);
      if (cart.status !== 'active') throw CartProblems.notActive();
      const now_ = cart.items.map(lineKey).sort().join('\n');
      const quoted = bd.lines.map(lineKey).sort().join('\n');
      if (now_ !== quoted) throw OrderProblems.quoteStale();
      const v = await this.carts.view(tx, cart);
      const bad = v.lines.flatMap((l, i) => (l.issues.length ? [{ path: `lines.${i}`, message: `${l.variant?.product.name ?? 'Item'}: ${l.issues.join(', ')}` }] : []));
      if (bad.length) throw CartProblems.hasIssues(bad);
      if (!v.status.orderable) throw CartProblems.branchClosed();

      const total = BigInt(bd.quote.total);
      if (b.paymentMethod === 'cod') {
        const s = await tx.paymentSettings.findUnique({ where: { tenantId: p.tenantId } });
        const max = s?.codMaxOrderKobo ?? DEFAULT_COD_MAX;
        if (s && !s.codEnabled) throw OrderProblems.codNotAvailable('Cash on delivery is switched off');
        if (!v.branch.acceptsCod) throw OrderProblems.codNotAvailable('This store does not take cash');
        if (total > max) throw OrderProblems.codNotAvailable(`Cash orders are limited to ${v.currency} ${(Number(max) / 100).toFixed(2)}`);
      }

      let promotionId: string | null = null;
      if (bd.promotion?.applied) {
        await tx.$queryRaw`SELECT id FROM promotions WHERE id = ${bd.promotion.id}::uuid FOR UPDATE`;
        const promo = await tx.promotion.findUniqueOrThrow({ where: { id: bd.promotion.id } });
        const why = await promoEligibility(tx, promo, { userId: p.userId, merchantId: bd.branch.merchantId, now });
        if (why) throw OrderProblems.promoNoLongerValid(PROMO_REJECTION_TEXT[why]);
        promotionId = promo.id;
      }

      const [counter] = await tx.$queryRaw<Array<{ value: bigint }>>`
        INSERT INTO tenant_counters (tenant_id, name, value) VALUES (${p.tenantId}::uuid, 'order', ${FIRST_ORDER_NUMBER})
        ON CONFLICT (tenant_id, name) DO UPDATE SET value = tenant_counters.value + 1 RETURNING value`;
      const number = Number(counter!.value);
      const q = bd.quote;
      const order = await tx.order.create({
        data: {
          id: randomUUID(), tenantId: p.tenantId, number, userId: p.userId, merchantId: bd.branch.merchantId, branchId: bd.branch.id,
          cartId: cart.id, quoteId: quote.id, paymentMethod: b.paymentMethod, currency: quote.currency,
          subtotalKobo: BigInt(q.subtotal), deliveryFeeKobo: BigInt(q.deliveryFee), serviceFeeKobo: BigInt(q.serviceFee),
          smallOrderFeeKobo: BigInt(q.smallOrderFee), feeVatKobo: BigInt(q.feeVat), tipKobo: BigInt(q.tip),
          itemDiscountKobo: BigInt(q.itemDiscount), deliveryDiscountKobo: BigInt(q.deliveryDiscount),
          merchantFundedDiscountKobo: BigInt(q.merchantFundedDiscount), totalKobo: total, promotionId,
          address: { ...bd.address, zone: bd.zone } as object, instructions: b.instructions || null,
          prepTimeMin: bd.branch.prepTimeMin, routeDistanceM: quote.routeDistanceM, routeDurationS: quote.routeDurationS,
          createdAt: now, updatedAt: now,
        },
      });
      await tx.orderItem.createMany({
        data: bd.lines.map((l) => ({
          tenantId: p.tenantId, orderId: order.id, variantId: l.variantId, name: l.name.slice(0, 220), quantity: l.quantity,
          weightG: l.weightG, options: l.options, optionIds: l.optionIds, note: l.note,
          unitPriceKobo: BigInt(l.unitPrice), lineTotalKobo: BigInt(l.lineTotal),
        })),
      });
      await tx.orderStatusHistory.create({
        data: { tenantId: p.tenantId, orderId: order.id, toStatus: 'PAYMENT_PENDING', event: 'create', actorType: 'customer', actorId: p.userId, version: 1, at: now },
      });
      await tx.outboxEvent.create({
        data: {
          tenantId: p.tenantId, aggregateType: 'order', aggregateId: order.id, version: 1, type: 'order.created', occurredAt: now,
          payload: { orderId: order.id, number, branchId: bd.branch.id, merchantId: bd.branch.merchantId, total: q.total, paymentMethod: b.paymentMethod },
        },
      });
      if (promotionId) {
        await tx.promoRedemption.create({
          data: { tenantId: p.tenantId, promotionId, userId: p.userId, orderId: order.id, amountKobo: BigInt(q.itemDiscount + q.deliveryDiscount), createdAt: now },
        });
      }
      await tx.cart.update({ where: { id: cart.id }, data: { status: 'converted', updatedAt: now } });

      const payment = await tx.payment.create({
        data: {
          tenantId: p.tenantId, orderId: order.id, provider: b.paymentMethod === 'card' ? 'paystack' : 'cod', method: b.paymentMethod,
          reference: newReference(number), amountKobo: total, currency: quote.currency, createdAt: now,
        },
      });
      let ref: OrderRef = { id: order.id, tenantId: p.tenantId, number, status: 'PAYMENT_PENDING', version: 1 };
      if (b.paymentMethod === 'cod') {
        // Cash: nothing to wait for. The rider collects at the door (Phase 5 tracks the cash).
        ref = await transition(tx, ref, 'payment_confirmed', 'system', { at: now, reason: 'cash on delivery' });
        await transition(tx, ref, 'place', 'system', { at: now });
      }
      return { order, payment };
    });

    if (keys) await this.initializeCard(p, placed.order.id, placed.payment.id, placed.payment.reference, Number(placed.payment.amountKobo), placed.order.currency, placed.order.number, keys.secretKey);
    return this.db.inTenant((tx) => this.view(tx, placed.order.id, 'customer'));
  }

  /** Starts the Paystack transaction. If Paystack cannot be reached the payment and order are marked failed; the customer can retry. */
  private async initializeCard(p: Principal, orderId: string, paymentId: string, reference: string, amountKobo: number, currency: string, number: number, secretKey: string) {
    const user = await this.db.inTenant((tx) => tx.user.findUniqueOrThrow({ where: { id: p.userId }, select: { email: true } }));
    try {
      const init = await this.paystack.initialize({
        secretKey, amountKobo, currency, reference,
        // Paystack requires an email. Customers who signed up by phone get a non-deliverable placeholder (no PII sent).
        email: user.email ?? `c-${p.userId}@customers.trekk.delivery`,
        metadata: { orderId, orderNumber: number, tenant: RequestContextStore.requireTenant().slug },
      });
      await this.db.inTenant((tx) => tx.payment.update({ where: { id: paymentId }, data: { authorizationUrl: init.authorizationUrl, accessCode: init.accessCode } }));
    } catch (e) {
      this.log.warn(`Paystack initialise failed for order ${number}: ${e instanceof Error ? e.message : String(e)}`);
      const now = this.clock.now();
      await this.db.inTenant(async (tx) => {
        await tx.payment.update({ where: { id: paymentId }, data: { status: 'failed', failureReason: 'Payment provider unavailable' } });
        const o = (await lockOrder(tx, orderId))!;
        if (o.status === 'PAYMENT_PENDING') await transition(tx, o, 'payment_failed', 'system', { at: now, reason: 'provider unavailable' });
      });
    }
  }

  async retryPayment(p: Principal, id: string) {
    const keys = await this.secrets.paystack();
    const now = this.clock.now();
    const created = await this.db.inTenant(async (tx) => {
      await this.ownOrder(tx, p, id);
      const o = (await lockOrder(tx, id))!;
      const row = await tx.order.findUniqueOrThrow({ where: { id }, select: { createdAt: true, paymentMethod: true, totalKobo: true, currency: true } });
      if (row.paymentMethod !== 'card') throw OrderProblems.invalidTransition(o.status, 'payment_retry');
      if (now.getTime() - row.createdAt.getTime() > PAYMENT_WINDOW_MS) throw OrderProblems.paymentWindowClosed();
      await transition(tx, o, 'payment_retry', 'customer', { at: now, actorId: p.userId });
      return tx.payment.create({
        data: { tenantId: p.tenantId, orderId: id, provider: 'paystack', method: 'card', reference: newReference(o.number), amountKobo: row.totalKobo, currency: row.currency, createdAt: now },
      });
    });
    const o = await this.db.inTenant((tx) => tx.order.findUniqueOrThrow({ where: { id }, select: { number: true } }));
    await this.initializeCard(p, id, created.id, created.reference, Number(created.amountKobo), created.currency, o.number, keys.secretKey);
    return this.db.inTenant((tx) => this.view(tx, id, 'customer'));
  }

  /** "I've paid": asks Paystack directly instead of waiting for the webhook. Safe to call repeatedly. */
  async verifyPayment(p: Principal, id: string) {
    const payment = await this.db.inTenant(async (tx) => {
      await this.ownOrder(tx, p, id);
      return this.payments.latestPayment(tx, id);
    });
    if (payment.provider === 'paystack' && payment.status === 'pending') await this.payments.verifyAndApply(payment);
    return this.db.inTenant((tx) => this.view(tx, id, 'customer'));
  }

  // ───────────── Cancellation and merchant actions ─────────────

  /** Inside a transaction after a cancel/reject: release the promo use and refund captured money. */
  private async afterClose(tx: Tx, o: OrderRef, reason: string, at: Date): Promise<PendingRefund[]> {
    await tx.promoRedemption.deleteMany({ where: { orderId: o.id } });
    await tx.payment.updateMany({ where: { orderId: o.id, status: 'pending', method: 'card' }, data: { status: 'abandoned' } });
    const captured = await tx.payment.findFirst({ where: { orderId: o.id, status: 'succeeded', method: 'card' } });
    if (!captured) return [];
    // Everything not refunded yet (items the store could not supply may already have been refunded).
    const refund = await this.payments.recordRefund(tx, o, captured, reason);
    if (!refund) return [];
    await transition(tx, o, 'start_refund', 'system', { at, reason });
    return [refund];
  }

  async cancel(p: Principal, id: string, reason?: string) {
    const now = this.clock.now();
    const refunds = await this.db.inTenant(async (tx) => {
      await this.ownOrder(tx, p, id);
      const o = (await lockOrder(tx, id))!;
      if (!CUSTOMER_SELF_CANCEL.includes(o.status)) {
        if (o.status === 'MERCHANT_ACCEPTED' || o.status === 'PREPARING' || o.status === 'READY_FOR_PICKUP') throw OrderProblems.cancelNotAllowed();
        throw OrderProblems.invalidTransition(o.status, 'customer_cancel');
      }
      const why = reason || 'Cancelled by the customer';
      const closed = await transition(tx, o, 'customer_cancel', 'customer', { at: now, actorId: p.userId, reason: why });
      return this.afterClose(tx, closed, why, now);
    });
    await this.payments.sendRefunds(refunds);
    return this.db.inTenant((tx) => this.view(tx, id, 'customer'));
  }

  async merchantList(p: Principal, q: z.infer<typeof OrderQuery>) {
    return this.db.inTenant(async (tx) => {
      const rows = await tx.order.findMany({
        where: {
          merchantId: { in: [...p.merchantIds] },
          // Unpaid card orders are not the store's business yet.
          status: q.status ?? { notIn: ['PAYMENT_PENDING', 'PAYMENT_FAILED'] as OrderStatus[] },
          ...(q.branchId ? { branchId: q.branchId } : {}),
        },
        orderBy: { createdAt: 'desc' }, take: q.limit, select: { id: true },
      });
      return Promise.all(rows.map((r) => this.view(tx, r.id, 'merchant')));
    });
  }

  async merchantGet(p: Principal, id: string) {
    return this.db.inTenant(async (tx) => {
      const o = await tx.order.findUnique({ where: { id }, select: { merchantId: true, status: true } });
      if (!o || o.status === 'PAYMENT_PENDING' || o.status === 'PAYMENT_FAILED') throw Problems.notFound('Order');
      Policies.actsForMerchant(p, o.merchantId);
      return this.view(tx, id, 'merchant');
    });
  }

  async merchantTransition(p: Principal, id: string, event: 'merchant_accept' | 'merchant_reject' | 'start_preparing' | 'mark_ready' | 'merchant_cancel', reason?: string, prepTimeMin?: number) {
    const closing = event === 'merchant_reject' || event === 'merchant_cancel';
    if (closing && !reason) throw OrderProblems.reasonRequired();
    const now = this.clock.now();
    const { refunds, from, to } = await this.db.inTenant(async (tx) => {
      const row = await tx.order.findUnique({ where: { id }, select: { merchantId: true } });
      if (!row) throw Problems.notFound('Order');
      Policies.actsForMerchant(p, row.merchantId);
      const o = (await lockOrder(tx, id))!;
      const next = await transition(tx, o, event, 'merchant', { at: now, actorId: p.userId, reason: reason ?? null });
      // Accepting opens the courier job (timed to the prep time the store gives); closing withdraws it (only before pickup).
      if (event === 'merchant_accept' && prepTimeMin) await tx.order.update({ where: { id }, data: { prepTimeMin } });
      if (event === 'merchant_accept') await createDeliveryForOrder(tx, id, now);
      if (closing) await cancelDeliveryForOrder(tx, id, now);
      return { refunds: closing ? await this.afterClose(tx, next, reason!, now) : [], from: o.status, to: next.status };
    });
    if (closing) {
      await this.audit.write(auditRecord({ action: `order.${event}`, entityType: 'order', entityId: id, before: { status: from }, after: { status: to, reason } }));
    }
    await this.payments.sendRefunds(refunds);
    return this.db.inTenant((tx) => this.view(tx, id, 'merchant'));
  }

  /**
   * The store cannot supply an item (PRD J2). Before pickup only. "refund" removes the line and refunds it;
   * "substitute" sends a same-or-cheaper item from the same store and refunds the difference. Card payments get a
   * partial Paystack refund; for cash on delivery the courier collects less. The customer sees the change on the order.
   */
  async itemUnavailable(p: Principal, id: string, itemId: string, action: 'refund' | 'substitute', substituteVariantId?: string) {
    if (action === 'substitute' && !substituteVariantId) {
      throw Problems.validation([{ path: 'substituteVariantId', message: 'Choose the item to send instead' }]);
    }
    const now = this.clock.now();
    const refunds = await this.db.inTenant(async (tx) => {
      const row = await tx.order.findUnique({ where: { id }, select: { merchantId: true } });
      if (!row) throw Problems.notFound('Order');
      Policies.actsForMerchant(p, row.merchantId);
      const o = (await lockOrder(tx, id))!;
      if (!(['MERCHANT_ACCEPTED', 'PREPARING', 'READY_FOR_PICKUP'] as OrderStatus[]).includes(o.status)) throw ItemProblems.tooLate();
      const item = await tx.orderItem.findFirst({ where: { id: itemId, orderId: id } });
      if (!item) throw Problems.notFound('Item');
      if (item.status !== 'ok') throw ItemProblems.alreadyChanged();
      let refund = item.lineTotalKobo;
      let substitute: { id: string; name: string } | null = null;
      if (action === 'refund') {
        const remaining = await tx.orderItem.count({ where: { orderId: id, status: { not: 'removed' }, id: { not: itemId } } });
        if (!remaining) throw ItemProblems.lastItem();
      } else {
        const v = await tx.productVariant.findFirst({
          where: { id: substituteVariantId, active: true, product: { merchantId: row.merchantId, active: true, deletedAt: null } },
          include: { product: { select: { name: true, soldBy: true } } },
        });
        if (!v || v.id === item.variantId) throw ItemProblems.substituteInvalid();
        const unit = item.weightG && v.product.soldBy === 'weight' ? (v.priceKobo * BigInt(item.weightG) + 500n) / 1000n : v.priceKobo;
        const cost = unit * BigInt(item.quantity);
        if (cost > item.lineTotalKobo) throw ItemProblems.substituteDearer();
        refund = item.lineTotalKobo - cost;
        substitute = { id: v.id, name: v.name === 'Regular' ? v.product.name : `${v.product.name} (${v.name})` };
      }
      await tx.orderItem.update({
        where: { id: itemId },
        data: action === 'refund'
          ? { status: 'removed', refundKobo: refund }
          : { status: 'substituted', substituteVariantId: substitute!.id, substituteName: substitute!.name, refundKobo: refund },
      });
      const out: PendingRefund[] = [];
      if (refund > 0n) {
        await tx.order.update({ where: { id }, data: { itemRefundKobo: { increment: refund } } });
        const captured = await tx.payment.findFirst({ where: { orderId: id, status: 'succeeded', method: 'card' } });
        if (captured) {
          const r = await this.payments.recordRefund(tx, o, captured, `Item unavailable: ${item.name}`, refund);
          if (r) out.push(r);
        }
        // Cash on delivery: the courier collects the new amount.
        await tx.delivery.updateMany({ where: { orderId: id, codAmountKobo: { gt: 0n } }, data: { codAmountKobo: { decrement: refund } } });
      }
      // An item change is an order change: bump the version so clients drop stale views and events stay ordered.
      const bumped = await tx.order.updateMany({ where: { id, version: o.version }, data: { version: o.version + 1, updatedAt: now } });
      if (bumped.count !== 1) throw OrderProblems.conflict();
      await tx.outboxEvent.create({
        data: {
          tenantId: o.tenantId, aggregateType: 'order', aggregateId: id, version: o.version + 1, type: 'order.items_changed',
          payload: { orderId: id, itemId, action, substitute: substitute?.name ?? null, refundKobo: Number(refund) }, occurredAt: now,
        },
      });
      return out;
    });
    await this.audit.write(auditRecord({ action: `order.item_${action === 'refund' ? 'removed' : 'substituted'}`, entityType: 'order', entityId: id, after: { itemId, substituteVariantId: substituteVariantId ?? null } }));
    await this.payments.sendRefunds(refunds);
    return this.db.inTenant((tx) => this.view(tx, id, 'merchant'));
  }

  async adminGet(id: string) {
    return this.db.inTenant(async (tx) => {
      if (!(await tx.order.findUnique({ where: { id }, select: { id: true } }))) throw Problems.notFound('Order');
      return this.view(tx, id, 'ops');
    });
  }

  /** Ops cancels for either party before pickup (PRD J4): reason required, full refund, courier job withdrawn, audited. */
  async opsCancel(p: Principal, id: string, reason: string) {
    const now = this.clock.now();
    const { refunds, from } = await this.db.inTenant(async (tx) => {
      const o = await lockOrder(tx, id);
      if (!o) throw Problems.notFound('Order');
      const event = orderMachine.can(o.status, 'customer_cancel', 'ops') ? 'customer_cancel' : 'merchant_cancel';
      const next = await transition(tx, o, event, 'ops', { at: now, actorId: p.userId, reason });
      await cancelDeliveryForOrder(tx, id, now);
      return { refunds: await this.afterClose(tx, next, reason, now), from: o.status };
    });
    await this.audit.write(auditRecord({ action: 'order.ops_cancelled', entityType: 'order', entityId: id, before: { status: from }, reason }));
    await this.payments.sendRefunds(refunds);
    return this.db.inTenant((tx) => this.view(tx, id, 'ops'));
  }

  /**
   * Ops refunds a card order after the fact: a failed delivery is refunded in full (the order moves to REFUND_PENDING);
   * a delivered or disputed order can get a partial goodwill refund, booked as a platform expense. Cash orders cannot be
   * refunded through Paystack.
   */
  async opsRefund(p: Principal, id: string, reason: string, amountKobo?: number) {
    const now = this.clock.now();
    const refunds = await this.db.inTenant(async (tx) => {
      const o = await lockOrder(tx, id);
      if (!o) throw Problems.notFound('Order');
      const captured = await tx.payment.findFirst({ where: { orderId: id, status: 'succeeded', method: 'card' } });
      if (!captured) throw OpsProblems.notRefundable('Only card payments can be refunded here; cash orders are settled in cash');
      const completed = !!(await tx.ledgerTransaction.findFirst({ where: { refType: 'order', refId: id, type: 'order.completed' }, select: { id: true } }));
      if (o.status === 'DELIVERY_FAILED') {
        const r = await this.payments.recordRefund(tx, o, captured, reason, amountKobo === undefined ? undefined : BigInt(amountKobo), completed);
        if (!r) throw OpsProblems.notRefundable('Everything was already refunded');
        await transition(tx, o, 'start_refund', 'ops', { at: now, actorId: p.userId, reason });
        return [r];
      }
      if (o.status === 'DELIVERED' || o.status === 'DISPUTED') {
        if (amountKobo === undefined) throw Problems.validation([{ path: 'amount', message: 'Give the amount to refund for a delivered order' }]);
        const r = await this.payments.recordRefund(tx, o, captured, reason, BigInt(amountKobo), true);
        if (!r) throw OpsProblems.notRefundable('Everything was already refunded');
        return [r];
      }
      throw OpsProblems.notRefundable(`Orders that are ${o.status} are refunded by cancelling them`);
    });
    await this.audit.write(auditRecord({ action: 'order.ops_refund', entityType: 'order', entityId: id, after: { amount: refunds[0]!.amountKobo }, reason }));
    await this.payments.sendRefunds(refunds);
    return this.db.inTenant((tx) => this.view(tx, id, 'ops'));
  }

  async adminList(q: z.infer<typeof OrderQuery>) {
    return this.db.inTenant(async (tx) => {
      const rows = await tx.order.findMany({
        where: { ...(q.status ? { status: q.status } : {}), ...(q.branchId ? { branchId: q.branchId } : {}) },
        orderBy: { createdAt: 'desc' }, take: q.limit, select: { id: true },
      });
      return Promise.all(rows.map((r) => this.view(tx, r.id, 'ops')));
    });
  }

  // ───────────── Payment settings (tenant super admin) ─────────────

  async settings() {
    const tenant = RequestContextStore.requireTenant();
    const [row, currency, meta, keys] = await Promise.all([
      this.db.inTenant((tx) => tx.paymentSettings.findUnique({ where: { tenantId: tenant.id } })),
      this.db.inTenant((tx) => tenantCurrency(tx)),
      this.secrets.metadata('paystack'),
      this.secrets.get<{ publicKey: string; secretKey: string }>('paystack'),
    ]);
    return {
      codEnabled: row?.codEnabled ?? true,
      codMaxOrder: toMoney(row?.codMaxOrderKobo ?? DEFAULT_COD_MAX, currency),
      paystack: {
        configured: !!keys,
        mode: keys ? (keys.secretKey.startsWith('sk_live_') ? 'live' as const : 'test' as const) : null,
        publicKey: keys?.publicKey ?? null,
        updatedAt: meta?.updatedAt.toISOString() ?? null,
        webhookPath: `/v1/webhooks/paystack/${tenant.slug}`,
      },
    };
  }

  async putSettings(b: z.infer<typeof PaymentSettingsBody>) {
    const tenantId = RequestContextStore.requireTenant().id;
    const before = await this.settings();
    await this.db.inTenant((tx) => tx.paymentSettings.upsert({
      where: { tenantId },
      create: { tenantId, codEnabled: b.codEnabled, codMaxOrderKobo: BigInt(b.codMaxOrder) },
      update: { codEnabled: b.codEnabled, codMaxOrderKobo: BigInt(b.codMaxOrder) },
    }));
    const after = await this.settings();
    await this.audit.write(auditRecord({ action: 'payment_settings.updated', entityType: 'payment_settings', entityId: tenantId, before: { codEnabled: before.codEnabled, codMaxOrder: before.codMaxOrder }, after: { codEnabled: after.codEnabled, codMaxOrder: after.codMaxOrder } }));
    return after;
  }

  /**
   * Live keys need both the platform switch (PAYSTACK_LIVE_ALLOWED, production only) and a tenant the platform
   * has taken live. Every key is checked with Paystack before it is saved.
   */
  async putPaystackKeys(b: z.infer<typeof PaystackKeysBody>) {
    const tenant = RequestContextStore.requireTenant();
    if (b.secretKey.startsWith('sk_live_')) {
      if (!this.env.PAYSTACK_LIVE_ALLOWED) throw Problems.validation([{ path: 'secretKey', message: 'Live keys are not accepted on this server. Use test keys' }]);
      if (tenant.status !== 'active') throw Problems.validation([{ path: 'secretKey', message: 'Live keys are accepted once the platform has taken this organisation live' }]);
    }
    const check = this.paystack.checkKey ? await this.paystack.checkKey(b.secretKey) : 'valid';
    if (check === 'invalid') throw IntegrationProblems.rejected('Paystack', 'The secret key was refused');
    if (check === 'unreachable') throw IntegrationProblems.unreachable('Paystack');
    await this.secrets.put('paystack', { secretKey: b.secretKey, publicKey: b.publicKey });
    if (this.paystack.checkKey) await this.secrets.markVerified('paystack');
    // The secret never reaches the audit log; only which kind of key was set.
    await this.audit.write(auditRecord({ action: 'integration.paystack.updated', entityType: 'integration', entityId: 'paystack', after: { mode: b.secretKey.slice(3, 7), publicKey: b.publicKey } }));
    return this.settings();
  }
}
