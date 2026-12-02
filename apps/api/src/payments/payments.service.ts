import { randomBytes } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { compensationRefundPostings, orderMachine, paymentCapturePostings, refundPostings } from '@trekk/domain';
import { FinanceService } from '../finance/finance.service';
import { LedgerService } from '../ledger/ledger.service';
import { CLOCK, type Clock } from '../common/clock';
import { ProblemError, Problems } from '../common/problem';
import { RequestContextStore } from '../common/request-context';
import { DB, type Db, type Tx } from '../db/db';
import type { Payment } from '../generated/prisma/client';
import { lockOrder, transition, type OrderRef } from '../orders/order-flow';
import { PAYSTACK, validPaystackSignature, type PaystackGateway, type Verified } from './paystack';
import { TenantSecrets } from './tenant-secrets';

export const webhookSignatureInvalid = () => new ProblemError(401, 'WEBHOOK_SIGNATURE_INVALID', 'Webhook signature does not match');

/** A refund that was recorded in a transaction and must now be sent to the provider. */
export interface PendingRefund { refundId: string; reference: string; amountKobo: number }

export const newReference = (number: number) => `TRK${number}-${randomBytes(4).toString('hex').toUpperCase()}`;

@Injectable()
export class PaymentsService {
  private readonly log = new Logger('Payments');

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(PAYSTACK) private readonly paystack: PaystackGateway,
    private readonly secrets: TenantSecrets,
    private readonly ledger: LedgerService,
    private readonly finance: FinanceService,
  ) {}

  /**
   * Applies a provider-verified result to a payment and its order. Idempotent: replays and
   * races (webhook and the customer's verify call arriving together) change nothing twice,
   * because both run under the order row lock and check the payment state first.
   * Returns refunds to send when money arrived for an order that can no longer use it.
   */
  async applyVerified(tx: Tx, payment: Payment, v: Verified): Promise<{ outcome: string; refunds: PendingRefund[] }> {
    const now = this.clock.now();
    const order = await lockOrder(tx, payment.orderId);
    if (!order) return { outcome: 'order_missing', refunds: [] };
    const fresh = await tx.payment.findUniqueOrThrow({ where: { id: payment.id } });
    if (fresh.status === 'succeeded') return { outcome: 'already_succeeded', refunds: [] };

    if (v.status === 'success') {
      if (v.amountKobo !== Number(fresh.amountKobo) || v.currency !== fresh.currency) {
        // Never accept a different amount: someone may have tampered with the checkout.
        await tx.payment.update({ where: { id: fresh.id }, data: { status: 'failed', failureReason: `amount mismatch: got ${v.amountKobo} ${v.currency}` } });
        if (order.status === 'PAYMENT_PENDING') await transition(tx, order, 'payment_failed', 'psp', { at: now, reason: 'amount mismatch' });
        this.log.error(`payment ${fresh.reference}: amount mismatch (${v.amountKobo} ${v.currency})`);
        return { outcome: 'amount_mismatch', refunds: [] };
      }
      await tx.payment.update({
        where: { id: fresh.id },
        data: { status: 'succeeded', paidAt: v.paidAt ? new Date(v.paidAt) : now, channel: v.channel, providerTxId: v.id, failureReason: null },
      });
      // The money is now in the tenant's Paystack balance, held for the customer until delivery or refund.
      await this.ledger.post(tx, {
        tenantId: order.tenantId, type: 'payment.captured', refType: 'order', refId: order.id,
        idempotencyKey: `payment.captured:${fresh.id}`, currency: fresh.currency, at: now,
        memo: `Paystack ${fresh.reference}`, postings: paymentCapturePostings(Number(fresh.amountKobo)),
      });
      if (order.status === 'PAYMENT_PENDING') {
        // Any other attempt still open for this order is now moot.
        await tx.payment.updateMany({ where: { orderId: order.id, status: 'pending', id: { not: fresh.id } }, data: { status: 'abandoned' } });
        const confirmed = await transition(tx, order, 'payment_confirmed', 'psp', { at: now });
        await transition(tx, confirmed, 'place', 'system', { at: now });
        return { outcome: 'order_placed', refunds: [] };
      }
      // Paid after the order failed or was cancelled: give the money back.
      const refund = await this.recordRefund(tx, order, fresh, 'Paid after the order was closed');
      if (orderMachine.can(order.status, 'start_refund', 'system')) await transition(tx, order, 'start_refund', 'system', { at: now });
      return { outcome: 'late_payment_refunded', refunds: refund ? [refund] : [] };
    }

    if (['failed', 'abandoned', 'reversed'].includes(v.status) && fresh.status === 'pending') {
      await tx.payment.update({ where: { id: fresh.id }, data: { status: 'failed', failureReason: v.gatewayResponse ?? v.status } });
      if (order.status === 'PAYMENT_PENDING') await transition(tx, order, 'payment_failed', 'psp', { at: now, reason: v.gatewayResponse ?? v.status });
      return { outcome: 'payment_failed', refunds: [] };
    }
    return { outcome: `ignored_${v.status}`, refunds: [] };
  }

  /** Money of a captured payment not yet refunded (pending and processed refunds count; failed ones will be retried). */
  async refundable(tx: Tx, payment: Payment): Promise<bigint> {
    const done = await tx.refund.aggregate({ where: { paymentId: payment.id }, _sum: { amountKobo: true } });
    return payment.amountKobo - (done._sum.amountKobo ?? 0n);
  }

  /**
   * Records a refund of a captured payment (inside the caller's transaction): the given amount (partial, e.g. an
   * unavailable item) or, by default, everything not refunded yet. Returns null when nothing is left to refund.
   */
  async recordRefund(tx: Tx, order: OrderRef, payment: Payment, reason: string, amountKobo?: bigint, afterDelivery = false): Promise<PendingRefund | null> {
    const left = await this.refundable(tx, payment);
    const amount = amountKobo === undefined ? left : (amountKobo < left ? amountKobo : left);
    if (amount <= 0n) return null;
    const r = await tx.refund.create({
      data: { tenantId: order.tenantId, orderId: order.id, paymentId: payment.id, amountKobo: amount, reason, afterDelivery, lastAttemptAt: this.clock.now() },
    });
    return { refundId: r.id, reference: payment.reference, amountKobo: Number(amount) };
  }

  /** Sends recorded refunds to Paystack after the transaction committed. A failure stays visible as a failed refund. */
  async sendRefunds(refunds: PendingRefund[]): Promise<void> {
    if (!refunds.length) return;
    const keys = await this.secrets.paystack();
    for (const r of refunds) {
      try {
        const started = await this.paystack.refund(keys.secretKey, r.reference, r.amountKobo);
        await this.db.inTenant((tx) => tx.refund.update({ where: { id: r.refundId }, data: { providerRef: started.id } }));
      } catch (e) {
        this.log.error(`refund ${r.refundId} not sent: ${e instanceof Error ? e.message : String(e)}`);
        await this.db.inTenant((tx) => tx.refund.update({ where: { id: r.refundId }, data: { status: 'failed' } }));
      }
    }
  }

  /** Sends refunds that Paystack refused earlier again (maintenance job): up to 5 attempts, at most every 15 minutes. */
  async retryFailedRefunds(tenantId: string, now: Date): Promise<number> {
    const due = await this.db.inTenant((tx) => tx.refund.findMany({
      where: { status: 'failed', attempts: { lt: 5 }, OR: [{ lastAttemptAt: null }, { lastAttemptAt: { lt: new Date(now.getTime() - 15 * 60_000) } }] },
      include: { payment: { select: { reference: true } } }, take: 20,
    }), tenantId);
    if (!due.length) return 0;
    await this.db.inTenant((tx) => tx.refund.updateMany({ where: { id: { in: due.map((r) => r.id) } }, data: { status: 'pending', attempts: { increment: 1 }, lastAttemptAt: now } }), tenantId);
    await RequestContextStore.run({ requestId: `retry-refunds-${now.getTime()}`, tenant: { id: tenantId, slug: '', status: 'active' } } as never, () =>
      this.sendRefunds(due.map((r) => ({ refundId: r.id, reference: r.payment.reference, amountKobo: Number(r.amountKobo) }))));
    return due.length;
  }

  /** Asks Paystack for the truth about a payment and applies it (the customer's "I've paid" button). */
  async verifyAndApply(payment: Payment): Promise<string> {
    const keys = await this.secrets.paystack();
    const v = await this.paystack.verify(keys.secretKey, payment.reference);
    const { outcome, refunds } = await this.db.inTenant((tx) => this.applyVerified(tx, payment, v));
    await this.sendRefunds(refunds);
    return outcome;
  }

  // ───────────── Webhooks ─────────────

  async paystackWebhook(raw: Buffer | undefined, signature: string | undefined, body: unknown) {
    const tenantId = RequestContextStore.requireTenant().id;
    const keys = await this.secrets.get<{ secretKey: string }>('paystack', tenantId);
    if (!raw || !keys || !validPaystackSignature(keys.secretKey, raw, signature)) throw webhookSignatureInvalid();

    const evt = body as { event?: string; data?: Record<string, unknown> };
    const type = String(evt.event ?? 'unknown');
    const data = evt.data ?? {};
    const eventKey = `${type}:${String(data['id'] ?? data['reference'] ?? data['transaction_reference'] ?? 'none')}`.slice(0, 160);

    // Record first; an event already processed is acknowledged without doing anything.
    const seen = await this.db.inTenant((tx) => tx.$queryRaw<Array<{ processedAt: Date | null }>>`
      INSERT INTO webhook_events (tenant_id, provider, event_key, type, payload)
      VALUES (${tenantId}::uuid, 'paystack', ${eventKey}, ${type.slice(0, 60)}, ${JSON.stringify(body)}::jsonb)
      ON CONFLICT (tenant_id, provider, event_key) DO UPDATE SET type = EXCLUDED.type
      RETURNING processed_at AS "processedAt"`);
    if (seen[0]?.processedAt) return { received: true, duplicate: true };

    let outcome = 'ignored';
    if (type === 'charge.success') {
      const reference = String(data['reference'] ?? '');
      const payment = await this.db.inTenant((tx) => tx.payment.findUnique({ where: { reference } }));
      if (!payment) outcome = 'unknown_reference';
      // Never trust the webhook body alone: confirm with the verify API (amount, currency, status).
      else outcome = await this.verifyAndApply(payment);
    } else if (type === 'transfer.success' || type === 'transfer.failed' || type === 'transfer.reversed') {
      // Payouts: confirmed with Paystack's transfer verify before anything changes.
      outcome = await this.finance.applyTransferEvent(String(data['reference'] ?? ''));
    } else if (type === 'refund.processed' || type === 'refund.failed') {
      outcome = await this.applyRefundEvent(String(data['transaction_reference'] ?? ''), type === 'refund.processed', data['id'] === undefined ? null : String(data['id']));
    }
    await this.db.inTenant((tx) => tx.webhookEvent.updateMany({
      where: { provider: 'paystack', eventKey }, data: { processedAt: this.clock.now(), outcome },
    }));
    return { received: true, duplicate: false };
  }

  /** Matches the refund by Paystack's refund id when known (several partial refunds per payment), else the oldest open one. */
  private async applyRefundEvent(reference: string, processed: boolean, providerRefundId: string | null): Promise<string> {
    const now = this.clock.now();
    return this.db.inTenant(async (tx) => {
      const payment = await tx.payment.findUnique({ where: { reference } });
      if (!payment) return 'unknown_reference';
      const open = { paymentId: payment.id, status: { in: ['pending', 'failed'] as Array<'pending' | 'failed'> } };
      const refund = (providerRefundId ? await tx.refund.findFirst({ where: { ...open, providerRef: providerRefundId } }) : null)
        ?? await tx.refund.findFirst({ where: open, orderBy: { createdAt: 'asc' } });
      if (!refund) return 'no_open_refund';
      const order = (await lockOrder(tx, payment.orderId))!;
      await tx.refund.update({ where: { id: refund.id }, data: processed ? { status: 'processed', processedAt: now } : { status: 'failed' } });
      if (processed) {
        await this.ledger.post(tx, {
          tenantId: order.tenantId, type: 'refund.processed', refType: 'order', refId: order.id,
          idempotencyKey: `refund.processed:${refund.id}`, currency: payment.currency, at: now,
          // Before completion the customer's prepayment is released; after it, the refund is a platform expense.
          memo: `Refund of ${payment.reference}`, postings: refund.afterDelivery ? compensationRefundPostings(Number(refund.amountKobo)) : refundPostings(Number(refund.amountKobo)),
        });
      }
      if (processed && order.status === 'REFUND_PENDING') await transition(tx, order, 'refund_completed', 'psp', { at: now });
      return processed ? 'refund_processed' : 'refund_failed';
    });
  }

  /** Loads a payment owned by an order the caller may see (404 otherwise). */
  async latestPayment(tx: Tx, orderId: string) {
    const all = await tx.payment.findMany({ where: { orderId }, orderBy: { createdAt: 'desc' } });
    const p = all.find((x) => x.status === 'pending') ?? all.find((x) => x.status === 'succeeded') ?? all[0];
    if (!p) throw Problems.notFound('Payment');
    return p;
  }
}
