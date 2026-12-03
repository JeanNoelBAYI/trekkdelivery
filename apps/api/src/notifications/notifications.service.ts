import { Inject, Injectable, Logger } from '@nestjs/common';
import { CLOCK, type Clock } from '../common/clock';
import { ProviderUnavailable } from '../common/provider-http';
import { DB, type Db, type Tx } from '../db/db';
import { deliveryStatusMessages, offerMessage, orderStatusMessages, type Audience, type Message, type OrderFacts } from './messages';
import { PUSH_SENDER, type PushSender } from './push';

/** Events older than this when first seen are marked published without notifying (backlog, outage). */
const STALE_MS = 30 * 60_000;
const MAX_ATTEMPTS = 10;

export interface PublishResult { events: number; offers: number; sent: number; skipped: number; failed: number }

const naira = (kobo: bigint) => `₦${(Number(kobo) / 100).toLocaleString('en-NG', { maximumFractionDigits: 0 })}`;

/**
 * Outbox publisher (docs/02 §6): reads committed business events, tells the right people, marks them
 * published. Each (event, person, channel) is notified at most once: the notification row is written
 * before the push is sent, under a unique index, so a re-run or a second worker never repeats it.
 * Also pushes new courier offers (they are rows, not outbox events), keyed by offer id.
 */
@Injectable()
export class NotificationsService {
  private readonly log = new Logger('Notifications');

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(PUSH_SENDER) private readonly push: PushSender,
  ) {}

  async publish(limit = 100): Promise<PublishResult> {
    const now = this.clock.now();
    const r: PublishResult = { events: 0, offers: 0, sent: 0, skipped: 0, failed: 0 };
    const events = await this.db.client.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('SET LOCAL ROLE trekk_platform');
      return tx.$queryRaw<Array<{ id: string; tenantId: string; type: string; payload: Record<string, unknown>; occurredAt: Date }>>`
        UPDATE outbox_events SET attempts = attempts + 1
        WHERE id IN (
          SELECT id FROM outbox_events WHERE published_at IS NULL AND attempts < ${MAX_ATTEMPTS}
          ORDER BY occurred_at LIMIT ${limit} FOR UPDATE SKIP LOCKED)
        RETURNING id::text, tenant_id::text AS "tenantId", type, payload, occurred_at AS "occurredAt"`;
    });
    for (const e of events.sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime())) {
      try {
        if (now.getTime() - e.occurredAt.getTime() < STALE_MS) this.add(r, await this.handleEvent(e));
        await this.db.inTenant((tx) => tx.outboxEvent.updateMany({ where: { id: e.id }, data: { publishedAt: now } }), e.tenantId);
        r.events += 1;
      } catch (err) {
        // Stays unpublished; retried next tick until MAX_ATTEMPTS.
        this.log.warn(`event ${e.type} ${e.id}: ${(err as Error).message}`);
      }
    }
    const offers = await this.db.client.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('SET LOCAL ROLE trekk_platform');
      return tx.$queryRaw<Array<{ id: string; tenantId: string }>>`
        SELECT o.id::text, o.tenant_id::text AS "tenantId" FROM delivery_offers o
        WHERE o.status = 'pending' AND o.expires_at > ${now} AND o.created_at > ${new Date(now.getTime() - 120_000)}
          AND NOT EXISTS (SELECT 1 FROM notifications n WHERE n.tenant_id = o.tenant_id AND n.event_id = o.id)
        LIMIT 50`;
    });
    for (const o of offers) {
      try {
        this.add(r, await this.handleOffer(o.tenantId, o.id, now));
        r.offers += 1;
      } catch (err) {
        this.log.warn(`offer ${o.id}: ${(err as Error).message}`);
      }
    }
    return r;
  }

  private add(r: Pick<PublishResult, 'sent' | 'skipped' | 'failed'>, x: Pick<PublishResult, 'sent' | 'skipped' | 'failed'>) {
    r.sent += x.sent; r.skipped += x.skipped; r.failed += x.failed;
  }

  private async handleEvent(e: { id: string; tenantId: string; type: string; payload: Record<string, unknown> }) {
    const empty = { sent: 0, skipped: 0, failed: 0 };
    if (e.type !== 'order.status_changed' && e.type !== 'delivery.status_changed') return empty;
    const orderId = String(e.payload['orderId'] ?? '');
    if (!orderId) return empty;
    const facts = await this.db.inTenant((tx) => this.orderFacts(tx, orderId), e.tenantId);
    if (!facts) return empty;
    const messages = e.type === 'order.status_changed'
      ? orderStatusMessages(String(e.payload['to']), String(e.payload['from']), facts.facts)
      : deliveryStatusMessages(String(e.payload['to']), facts.facts);
    const total = { ...empty };
    for (const m of messages) {
      const users = m.audience === 'customer' ? [facts.customerId] : m.audience === 'store' ? facts.storeUserIds : facts.courierUserId ? [facts.courierUserId] : [];
      this.add(total, await this.deliver(e.tenantId, e.id, users, m));
    }
    return total;
  }

  private async orderFacts(tx: Tx, orderId: string): Promise<{ facts: OrderFacts; customerId: string; storeUserIds: string[]; courierUserId: string | null } | null> {
    const o = await tx.order.findFirst({ where: { id: orderId }, select: { id: true, number: true, userId: true, merchantId: true } });
    if (!o) return null;
    const merchant = await tx.merchant.findFirst({ where: { id: o.merchantId }, select: { brandName: true } });
    const d = await tx.delivery.findFirst({ where: { orderId }, select: { courierId: true } });
    const courier = d?.courierId ? await tx.courier.findFirst({ where: { id: d.courierId }, select: { userId: true, fullName: true } }) : null;
    const staff = await tx.roleAssignment.findMany({ where: { scopeId: o.merchantId, role: { key: { in: ['merchant_owner', 'merchant_staff'] } } }, select: { userId: true } });
    return {
      facts: { orderId: o.id, number: o.number, storeName: merchant?.brandName ?? 'The store', courierFirstName: courier?.fullName.split(/\s+/)[0] ?? null },
      customerId: o.userId, storeUserIds: [...new Set(staff.map((s) => s.userId))], courierUserId: courier?.userId ?? null,
    };
  }

  private async handleOffer(tenantId: string, offerId: string, now: Date) {
    const info = await this.db.inTenant(async (tx) => {
      const o = await tx.deliveryOffer.findFirst({ where: { id: offerId, status: 'pending' }, select: { courierId: true, expiresAt: true, deliveryId: true } });
      if (!o) return null;
      const d = await tx.delivery.findFirstOrThrow({ where: { id: o.deliveryId }, select: { earningKobo: true, tipKobo: true, orderId: true } });
      const order = await tx.order.findFirstOrThrow({ where: { id: d.orderId }, select: { merchantId: true } });
      const merchant = await tx.merchant.findFirst({ where: { id: order.merchantId }, select: { brandName: true } });
      const c = await tx.courier.findFirstOrThrow({ where: { id: o.courierId }, select: { userId: true } });
      return { userId: c.userId, earning: d.earningKobo + d.tipKobo, store: merchant?.brandName ?? 'the store', seconds: Math.max(0, Math.round((o.expiresAt.getTime() - now.getTime()) / 1000)) };
    }, tenantId);
    if (!info) return { sent: 0, skipped: 0, failed: 0 };
    return this.deliver(tenantId, offerId, [info.userId], offerMessage({ offerId, earningNaira: naira(info.earning), storeName: info.store, seconds: info.seconds }));
  }

  /** Writes the log row (the at-most-once guard), then pushes to every device the person has. */
  private async deliver(tenantId: string, eventId: string, userIds: string[], m: Message) {
    const out = { sent: 0, skipped: 0, failed: 0 };
    for (const userId of userIds) {
      const devices = await this.db.inTenant(async (tx) => {
        const ds = await tx.device.findMany({ where: { userId, pushToken: { not: null } }, select: { id: true, pushToken: true } });
        const claimed = await tx.notification.createMany({
          data: [{ tenantId, userId, eventId, channel: 'push', kind: m.kind, title: m.title, body: m.body, status: ds.length ? 'sent' : 'skipped', error: ds.length ? null : 'no device registered' }],
          skipDuplicates: true,
        });
        return claimed.count ? ds : null;
      }, tenantId);
      if (devices === null) continue; // already notified
      if (!devices.length) { out.skipped += 1; continue; }
      let error: string | null = null;
      try {
        const tickets = await this.push.send(devices.map((d) => ({ to: d.pushToken!, title: m.title, body: m.body, data: { ...m.data, kind: m.kind } })));
        const gone = devices.filter((_, i) => { const t = tickets[i]; return t && !t.ok && t.unregistered; }).map((d) => d.id);
        if (gone.length) await this.db.inTenant((tx) => tx.device.updateMany({ where: { id: { in: gone } }, data: { pushToken: null } }), tenantId);
        if (!tickets.some((t) => t.ok)) error = tickets.map((t) => (t.ok ? '' : t.error)).filter(Boolean).join('; ').slice(0, 300) || 'not delivered';
      } catch (e) {
        error = (e instanceof ProviderUnavailable ? e.reason : (e as Error).message).slice(0, 300);
      }
      if (error) {
        out.failed += 1;
        await this.db.inTenant((tx) => tx.notification.updateMany({ where: { eventId, userId, channel: 'push' }, data: { status: 'failed', error } }), tenantId);
      } else {
        out.sent += 1;
      }
    }
    return out;
  }

  /** Recent messages for one person (the app's notification list). */
  async recent(userId: string) {
    const rows = await this.db.inTenant((tx) => tx.notification.findMany({ where: { userId }, orderBy: { createdAt: 'desc' }, take: 50, select: { id: true, kind: true, title: true, body: true, status: true, createdAt: true } }));
    return { data: rows.map((n) => ({ ...n, createdAt: n.createdAt.toISOString() })) };
  }
}

export type { Audience };
