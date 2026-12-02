import { Inject, Injectable } from '@nestjs/common';
import type { OrderStatus } from '@trekk/domain';
import type { z } from 'zod';
import { auditRecord, AUDIT_WRITER, type AuditWriter } from '../audit/audit';
import { isUniqueViolation } from '../common/db-errors';
import { ProblemError, Problems } from '../common/problem';
import { checkAll, RATE_LIMITER, type RateLimiter, type RateRule } from '../common/rate-limiter';
import type { Principal } from '../common/request-context';
import { DB, type Db, type Tx } from '../db/db';
import { toMoney } from '../openapi/common-schemas';
import type { CreateTicketBody, ReviewBody } from './engagement.contracts';
import { ratingOf, ratingsFor } from './ratings';

const RULES = {
  tickets: { name: 'ticket:user:1h', limit: 5, windowSeconds: 3600 },
  messages: { name: 'ticket-msg:user:10m', limit: 20, windowSeconds: 600 },
  export: { name: 'export:user:1h', limit: 3, windowSeconds: 3600 },
} as const satisfies Record<string, RateRule>;

export const MAX_OPEN_TICKETS = 5;

/** Orders that are over: nothing left to deliver, pay or refund. Erasure waits for everything else. */
const SETTLED: readonly OrderStatus[] = ['DELIVERED', 'DELIVERY_FAILED', 'MERCHANT_REJECTED', 'CUSTOMER_CANCELLED', 'MERCHANT_CANCELLED', 'REFUNDED', 'PAYMENT_FAILED'];

/** NDPA notice shown in the app. Mirrors docs/03 §3. */
export const RETENTION = [
  { data: 'Orders, payments and receipts', kept: '7 years (tax and accounting law). Your name, phone and address are removed from them if you delete your account' },
  { data: 'Saved addresses', kept: 'Until you delete them or your account' },
  { data: 'Support conversations', kept: '1 year after they are closed' },
  { data: 'Sign-in codes and sessions', kept: '30 days after they expire' },
  { data: 'Marketing preferences', kept: 'Until you change them' },
];

export const EngagementProblems = {
  reviewNotAllowed: () => new ProblemError(409, 'REVIEW_NOT_ALLOWED', 'You can review an order once it has been delivered'),
  alreadyReviewed: () => new ProblemError(409, 'ALREADY_REVIEWED', 'You already reviewed this order'),
  ticketLimit: () => new ProblemError(409, 'TICKET_LIMIT', `You have ${MAX_OPEN_TICKETS} open requests. We will reply to those first`),
  ticketClosed: () => new ProblemError(409, 'TICKET_CLOSED', 'This request is closed. Open a new one if you still need help'),
  activeOrders: (n: number) => new ProblemError(409, 'ACCOUNT_HAS_ACTIVE_ORDERS', 'You have orders in progress',
    `Wait until your ${n === 1 ? 'order is' : `${n} orders are`} delivered, cancelled or refunded, then try again`),
  staffAccount: () => new ProblemError(409, 'STAFF_ACCOUNT', 'Staff and store accounts are closed by an administrator'),
};

@Injectable()
export class EngagementService {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(AUDIT_WRITER) private readonly audit: AuditWriter,
    @Inject(RATE_LIMITER) private readonly limiter: RateLimiter,
  ) {}

  private async limit(rule: RateRule, p: Principal) {
    const refusal = await checkAll(this.limiter, [{ rule, subject: `${p.tenantId}:${p.userId}` }]);
    if (refusal) throw Problems.rateLimited(refusal.retryAfterSeconds);
  }

  // ───────────── Reviews ─────────────

  async review(p: Principal, orderId: string, b: z.infer<typeof ReviewBody>) {
    const r = await this.db.inTenant(async (tx) => {
      const o = await tx.order.findFirst({ where: { id: orderId, userId: p.userId }, select: { id: true, status: true, merchantId: true } });
      if (!o) throw Problems.notFound('Order');
      if (o.status !== 'DELIVERED') throw EngagementProblems.reviewNotAllowed();
      try {
        return await tx.review.create({
          data: {
            tenantId: p.tenantId, orderId, authorId: p.userId, targetType: 'merchant', targetId: o.merchantId,
            rating: b.rating, comment: b.comment ?? null,
          },
        });
      } catch (e) {
        if (isUniqueViolation(e)) throw EngagementProblems.alreadyReviewed();
        throw e;
      }
    });
    await this.audit.write(auditRecord({ action: 'review.created', entityType: 'order', entityId: orderId, after: { rating: b.rating, hasComment: !!b.comment } }));
    return { rating: r.rating, comment: r.comment, createdAt: r.createdAt.toISOString() };
  }

  async merchantReviews(merchantId: string) {
    return this.db.inTenant(async (tx) => {
      const m = await tx.merchant.findFirst({ where: { id: merchantId, status: 'approved' }, select: { id: true } });
      if (!m) throw Problems.notFound('Merchant');
      const [ratings, rows] = await Promise.all([
        ratingsFor(tx, [merchantId]),
        tx.review.findMany({
          where: { targetType: 'merchant', targetId: merchantId, hidden: false }, orderBy: { createdAt: 'desc' }, take: 30,
          select: { rating: true, comment: true, createdAt: true },
        }),
      ]);
      return { rating: ratingOf(ratings, merchantId), data: rows.map((r) => ({ ...r, createdAt: r.createdAt.toISOString() })) };
    });
  }

  // ───────────── Support ─────────────

  private async ticketView(tx: Tx, id: string) {
    const t = await tx.supportTicket.findUniqueOrThrow({
      where: { id },
      include: {
        order: { select: { id: true, number: true } },
        messages: { where: { internal: false }, orderBy: { createdAt: 'asc' } },
      },
    });
    return {
      ...summary(t),
      messages: t.messages.map((m) => ({
        id: m.id, from: m.authorRole === 'customer' ? 'you' as const : 'support' as const, body: m.body, createdAt: m.createdAt.toISOString(),
      })),
    };
  }

  private async ownTicket(tx: Tx, p: Principal, id: string) {
    const t = await tx.supportTicket.findFirst({ where: { id, requesterId: p.userId }, select: { id: true, status: true } });
    if (!t) throw Problems.notFound('Support request');
    return t;
  }

  async openTicket(p: Principal, b: z.infer<typeof CreateTicketBody>) {
    await this.limit(RULES.tickets, p);
    const id = await this.db.inTenant(async (tx) => {
      if (b.orderId && !(await tx.order.findFirst({ where: { id: b.orderId, userId: p.userId }, select: { id: true } }))) {
        throw Problems.notFound('Order');
      }
      const open = await tx.supportTicket.count({ where: { requesterId: p.userId, status: { in: ['open', 'waiting_on_customer'] } } });
      if (open >= MAX_OPEN_TICKETS) throw EngagementProblems.ticketLimit();
      const t = await tx.supportTicket.create({
        data: { tenantId: p.tenantId, requesterId: p.userId, orderId: b.orderId ?? null, category: b.category, subject: b.subject },
      });
      await tx.ticketMessage.create({ data: { tenantId: p.tenantId, ticketId: t.id, authorId: p.userId, authorRole: 'customer', body: b.message } });
      return t.id;
    });
    await this.audit.write(auditRecord({ action: 'ticket.opened', entityType: 'support_ticket', entityId: id, after: { category: b.category, orderId: b.orderId ?? null } }));
    return this.db.inTenant((tx) => this.ticketView(tx, id));
  }

  async myTickets(p: Principal) {
    return this.db.inTenant(async (tx) => {
      const rows = await tx.supportTicket.findMany({
        where: { requesterId: p.userId }, orderBy: { updatedAt: 'desc' }, take: 50, include: { order: { select: { id: true, number: true } } },
      });
      return { data: rows.map(summary) };
    });
  }

  async ticket(p: Principal, id: string) {
    return this.db.inTenant(async (tx) => {
      await this.ownTicket(tx, p, id);
      return this.ticketView(tx, id);
    });
  }

  /** A reply from the customer. Reopens a resolved request; a closed one stays closed. */
  async reply(p: Principal, id: string, body: string) {
    await this.limit(RULES.messages, p);
    return this.db.inTenant(async (tx) => {
      const t = await this.ownTicket(tx, p, id);
      if (t.status === 'closed') throw EngagementProblems.ticketClosed();
      await tx.ticketMessage.create({ data: { tenantId: p.tenantId, ticketId: id, authorId: p.userId, authorRole: 'customer', body } });
      await tx.supportTicket.update({ where: { id }, data: { status: 'open' } });
      return this.ticketView(tx, id);
    });
  }

  // ───────────── Privacy ─────────────

  async privacy(p: Principal) {
    const u = await this.db.inTenant((tx) => tx.user.findUniqueOrThrow({ where: { id: p.userId }, select: { marketingOptIn: true, marketingOptInAt: true } }));
    return { marketingOptIn: u.marketingOptIn, marketingOptInAt: u.marketingOptInAt?.toISOString() ?? null, retention: RETENTION };
  }

  async setPrivacy(p: Principal, marketingOptIn: boolean) {
    const before = await this.db.inTenant(async (tx) => {
      const u = await tx.user.findUniqueOrThrow({ where: { id: p.userId }, select: { marketingOptIn: true } });
      if (u.marketingOptIn !== marketingOptIn) {
        await tx.user.update({ where: { id: p.userId }, data: { marketingOptIn, marketingOptInAt: marketingOptIn ? new Date() : null } });
      }
      return u.marketingOptIn;
    });
    // Consent changes are evidence (NDPA): who, when, from where (the audit row carries IP and user agent).
    if (before !== marketingOptIn) {
      await this.audit.write(auditRecord({ action: 'privacy.marketing_consent', entityType: 'user', entityId: p.userId, before: { marketingOptIn: before }, after: { marketingOptIn } }));
    }
    return this.privacy(p);
  }

  async exportData(p: Principal) {
    await this.limit(RULES.export, p);
    const data = await this.db.inTenant(async (tx) => {
      const [user, addresses, orders, reviews, tickets, devices] = await Promise.all([
        tx.user.findUniqueOrThrow({
          where: { id: p.userId },
          select: { id: true, phoneE164: true, email: true, displayName: true, locale: true, status: true, createdAt: true, marketingOptIn: true, marketingOptInAt: true },
        }),
        tx.$queryRaw<Array<Record<string, unknown>>>`
          SELECT id::text, label, formatted, landmark, instructions, is_default AS "isDefault",
                 ST_Y(location::geometry) AS lat, ST_X(location::geometry) AS lng, created_at AS "createdAt"
          FROM addresses WHERE user_id = ${p.userId}::uuid ORDER BY created_at`,
        tx.order.findMany({
          where: { userId: p.userId }, orderBy: { createdAt: 'asc' },
          include: { items: true, payments: { select: { method: true, status: true, amountKobo: true, paidAt: true, reference: true } } },
        }),
        tx.review.findMany({ where: { authorId: p.userId }, select: { orderId: true, rating: true, comment: true, createdAt: true } }),
        tx.supportTicket.findMany({ where: { requesterId: p.userId }, include: { messages: { where: { internal: false }, select: { authorRole: true, body: true, createdAt: true } } } }),
        tx.session.findMany({ where: { userId: p.userId, revokedAt: null }, select: { deviceId: true, userAgent: true, createdAt: true, expiresAt: true } }),
      ]);
      return { user, addresses, orders, reviews, tickets, devices };
    });
    await this.audit.write(auditRecord({ action: 'privacy.data_exported', entityType: 'user', entityId: p.userId }));
    const json = (v: unknown) => JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? Number(x) : x))) as Record<string, unknown>;
    return {
      generatedAt: new Date().toISOString(),
      profile: json(data.user),
      addresses: data.addresses.map(json),
      orders: data.orders.map((o) => json({
        number: o.number, status: o.status, createdAt: o.createdAt, paymentMethod: o.paymentMethod,
        total: toMoney(o.totalKobo, o.currency), address: o.address, instructions: o.instructions,
        items: o.items.map((i) => ({ name: i.name, quantity: i.quantity, options: i.options, lineTotal: toMoney(i.lineTotalKobo, o.currency) })),
        payments: o.payments,
      })),
      reviews: data.reviews.map(json),
      supportTickets: data.tickets.map((t) => json({ subject: t.subject, category: t.category, status: t.status, createdAt: t.createdAt, messages: t.messages })),
      devices: data.devices.map(json),
    };
  }

  /** Right to erasure: pseudonymise the account (docs/03 §3), keeping orders and the ledger for 7 years. */
  async deleteAccount(p: Principal, reason?: string) {
    if (p.roles.some((r) => r !== 'customer')) throw EngagementProblems.staffAccount();
    await this.db.inTenant(async (tx) => {
      const active = await tx.order.count({ where: { userId: p.userId, status: { notIn: [...SETTLED] } } });
      if (active) throw EngagementProblems.activeOrders(active);
      await tx.$executeRaw`SELECT erase_customer(${p.userId}::uuid)`;
    });
    await this.audit.write(auditRecord({ action: 'account.erased', entityType: 'user', entityId: p.userId, reason: reason ?? 'customer request' }));
  }
}

function summary(t: { id: string; category: string; status: string; subject: string; order: { id: string; number: number } | null; createdAt: Date; updatedAt: Date }) {
  return {
    id: t.id, category: t.category as (typeof import('./engagement.contracts'))['TICKET_CATEGORIES'][number],
    status: t.status as 'open' | 'waiting_on_customer' | 'resolved' | 'closed', subject: t.subject, order: t.order,
    createdAt: t.createdAt.toISOString(), updatedAt: t.updatedAt.toISOString(),
  };
}
