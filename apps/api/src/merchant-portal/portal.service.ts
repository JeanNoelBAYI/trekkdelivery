import { Inject, Injectable } from '@nestjs/common';
import { normalizePhone, parseMajor } from '@trekk/domain';
import type { z } from 'zod';
import { auditRecord, AUDIT_WRITER, type AuditWriter } from '../audit/audit';
import { geoPoint, tenantCurrency } from '../catalog/branches';
import { CatalogService } from '../catalog/catalog.service';
import { MerchantProblems } from '../catalog/merchant.service';
import { CLOCK, type Clock } from '../common/clock';
import { CryptoBox } from '../common/crypto-box';
import { ProblemError, Problems } from '../common/problem';
import type { Principal } from '../common/request-context';
import { ENV, type Env } from '../config/env';
import { DB, type Db, type Tx } from '../db/db';
import { ratingOf, ratingsFor } from '../engagement/ratings';
import { zoneAt } from '../geo/geo.service';
import { Policies } from '../identity/policies';
import { toMoney } from '../openapi/common-schemas';
import type { MerchantApplicationBody } from './portal.contracts';

export const PortalProblems = {
  alreadyApplied: () => new ProblemError(409, 'ALREADY_APPLIED', 'You already have a store application in review'),
};

/** Lagos is UTC+1 all year (no daylight saving). Statement dates are Lagos calendar days. */
const LAGOS_OFFSET_MS = 60 * 60_000;
const lagosDayStart = (d: string) => new Date(Date.parse(`${d}T00:00:00Z`) - LAGOS_OFFSET_MS);

const CSV_COLUMNS = ['category', 'name', 'variant', 'price', 'description', 'sold_by', 'available'] as const;

/** Minimal RFC 4180 parser: commas, quotes, doubled quotes, CRLF. Returns rows of cells. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = []; let cell = ''; let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (ch === '"') quoted = false; else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); cell = '';
      if (row.some((c) => c.trim() !== '')) rows.push(row);
      row = [];
    } else cell += ch;
  }
  row.push(cell);
  if (row.some((c) => c.trim() !== '')) rows.push(row);
  return rows;
}

@Injectable()
export class PortalService {
  private readonly box: CryptoBox;

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(AUDIT_WRITER) private readonly audit: AuditWriter,
    @Inject(ENV) env: Env,
    private readonly catalog: CatalogService,
  ) {
    this.box = new CryptoBox(env.DATA_ENCRYPTION_KEY);
  }

  // ───────────── Self-service application ─────────────

  /** Any signed-in user can apply to sell. Creates the store (pending review) and its first branch, and makes them owner. */
  async apply(p: Principal, b: z.infer<typeof MerchantApplicationBody>) {
    const phone = normalizePhone(b.branch.phone);
    if (!phone.ok) throw MerchantProblems.invalidPhone();
    const tenantId = p.tenantId;
    const out = await this.db.inTenant(async (tx) => {
      const pending = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT m.id::text FROM role_assignments ra JOIN roles r ON r.id = ra.role_id JOIN merchants m ON m.id = ra.scope_id
        WHERE ra.user_id = ${p.userId}::uuid AND r.key = 'merchant_owner' AND m.status IN ('draft', 'pending') LIMIT 1`;
      if (pending.length) throw PortalProblems.alreadyApplied();
      const zone = await zoneAt(tx, b.branch.location.lat, b.branch.location.lng);
      if (!zone) throw MerchantProblems.outsideCity();
      const m = await tx.merchant.create({
        data: { tenantId, brandName: b.brandName, legalName: b.legalName, category: b.category, description: b.description ?? null, cacNumber: b.cacNumber.toUpperCase().replace(/\s/g, ''), tin: b.tin ?? null, status: 'pending' },
      });
      const [branch] = await tx.$queryRaw<Array<{ id: string }>>`
        INSERT INTO merchant_branches (tenant_id, merchant_id, city_id, name, location, address, phone_e164, delivery_radius_m, min_order_kobo, prep_time_min, accepts_cod)
        VALUES (${tenantId}::uuid, ${m.id}::uuid, ${zone.cityId}::uuid, ${b.branch.name}, ${geoPoint(b.branch.location.lat, b.branch.location.lng)}, ${b.branch.address},
                ${phone.e164}, ${b.branch.deliveryRadiusM}, ${BigInt(b.branch.minOrder)}, ${b.branch.prepTimeMin}, true)
        RETURNING id::text`;
      const role = await tx.role.findFirstOrThrow({ where: { tenantId: null, key: 'merchant_owner' }, select: { id: true } });
      await tx.roleAssignment.create({ data: { tenantId, userId: p.userId, roleId: role.id, scopeId: m.id, grantedBy: p.userId } });
      return { merchantId: m.id, branchId: branch!.id };
    });
    await this.audit.write(auditRecord({ action: 'merchant.applied', entityType: 'merchant', entityId: out.merchantId, after: { brandName: b.brandName, category: b.category } }));
    return { ...out, status: 'pending' as const, nextSteps: await this.db.inTenant((tx) => this.nextSteps(tx, out.merchantId)) };
  }

  /** The approval checklist, in the store owner's words. */
  private async nextSteps(tx: Tx, merchantId: string): Promise<string[]> {
    const m = await tx.merchant.findUniqueOrThrow({ where: { id: merchantId }, select: { bankAccountLast4: true } });
    const steps: string[] = [];
    const hours = await tx.openingHours.count({ where: { branch: { merchantId } } });
    if (!hours) steps.push('Set your opening hours');
    const sellable = await tx.productVariant.count({ where: { active: true, product: { merchantId, active: true, deletedAt: null } } });
    if (!sellable) steps.push('Add your menu or products (or import a CSV file)');
    if (!m.bankAccountLast4) steps.push('Add the bank account we pay you into');
    steps.push('Wait for approval by our team');
    return steps;
  }

  async status(p: Principal, merchantId: string) {
    Policies.actsForMerchant(p, merchantId);
    return this.db.inTenant(async (tx) => {
      const m = await tx.merchant.findUnique({ where: { id: merchantId }, select: { status: true, branches: { select: { id: true }, take: 1 } } });
      if (!m) throw Problems.notFound('Merchant');
      return { merchantId, branchId: m.branches[0]?.id ?? '', status: m.status, nextSteps: m.status === 'approved' ? [] : await this.nextSteps(tx, merchantId) };
    });
  }

  async setBank(p: Principal, merchantId: string, b: { bankCode: string; accountNumber: string; accountName: string }) {
    Policies.actsForMerchant(p, merchantId);
    await this.db.inTenant(async (tx) => {
      if (!(await tx.merchant.findUnique({ where: { id: merchantId }, select: { id: true } }))) throw Problems.notFound('Merchant');
      await tx.merchant.update({
        where: { id: merchantId },
        data: {
          bankCode: b.bankCode, bankAccountSealed: new Uint8Array(this.box.seal(b.accountNumber, `merchant-bank:${merchantId}`)),
          bankAccountLast4: b.accountNumber.slice(-4), bankAccountName: b.accountName,
        },
      });
    });
    await this.audit.write(auditRecord({ action: 'merchant.bank_updated', entityType: 'merchant', entityId: merchantId, after: { bankCode: b.bankCode, last4: b.accountNumber.slice(-4) } }));
    return this.bank(p, merchantId);
  }

  async bank(p: Principal, merchantId: string) {
    Policies.actsForMerchant(p, merchantId);
    const m = await this.db.inTenant((tx) => tx.merchant.findUnique({ where: { id: merchantId }, select: { bankCode: true, bankAccountLast4: true, bankAccountName: true } }));
    if (!m) throw Problems.notFound('Merchant');
    return { bankCode: m.bankCode, accountLast4: m.bankAccountLast4, accountName: m.bankAccountName };
  }

  async setCommission(merchantId: string, commissionBps: number | null) {
    const before = await this.db.inTenant(async (tx) => {
      const m = await tx.merchant.findUnique({ where: { id: merchantId }, select: { commissionBps: true } });
      if (!m) throw Problems.notFound('Merchant');
      await tx.merchant.update({ where: { id: merchantId }, data: { commissionBps } });
      return m.commissionBps;
    });
    await this.audit.write(auditRecord({ action: 'merchant.commission_set', entityType: 'merchant', entityId: merchantId, before: { commissionBps: before }, after: { commissionBps } }));
    return { commissionBps };
  }

  // ───────────── Dashboard and statements ─────────────

  async dashboard(p: Principal, merchantId: string, days: number) {
    Policies.actsForMerchant(p, merchantId);
    const now = this.clock.now();
    const since = new Date(now.getTime() - days * 86_400_000);
    return this.db.inTenant(async (tx) => {
      const currency = await tenantCurrency(tx);
      const [counts] = await tx.$queryRaw<Array<{ orders: number; delivered: number; cancelled: number; pending: number; active: number; gross: bigint }>>`
        SELECT count(*) FILTER (WHERE created_at >= ${since} AND status NOT IN ('PAYMENT_PENDING', 'PAYMENT_FAILED'))::int AS orders,
               count(*) FILTER (WHERE created_at >= ${since} AND status = 'DELIVERED')::int AS delivered,
               count(*) FILTER (WHERE created_at >= ${since} AND status IN ('MERCHANT_REJECTED', 'MERCHANT_CANCELLED', 'CUSTOMER_CANCELLED', 'REFUND_PENDING', 'REFUNDED')
                                AND placed_at IS NOT NULL)::int AS cancelled,
               count(*) FILTER (WHERE status = 'ORDER_PLACED')::int AS pending,
               count(*) FILTER (WHERE status IN ('MERCHANT_ACCEPTED', 'PREPARING', 'READY_FOR_PICKUP', 'ORDER_PICKED_UP'))::int AS active,
               COALESCE(SUM(subtotal_kobo - item_refund_kobo) FILTER (WHERE created_at >= ${since} AND status = 'DELIVERED'), 0)::bigint AS gross
        FROM orders WHERE merchant_id = ${merchantId}::uuid`;
      const [prep] = await tx.$queryRaw<Array<{ minutes: number | null }>>`
        SELECT avg(extract(epoch FROM p.at - a.at) / 60)::float8 AS minutes
        FROM orders o
        JOIN order_status_history a ON a.order_id = o.id AND a.to_status = 'MERCHANT_ACCEPTED'
        JOIN order_status_history p ON p.order_id = o.id AND p.to_status = 'ORDER_PICKED_UP'
        WHERE o.merchant_id = ${merchantId}::uuid AND o.created_at >= ${since}`;
      const top = await tx.$queryRaw<Array<{ name: string; quantity: number; sales: bigint }>>`
        SELECT i.name, SUM(i.quantity)::int AS quantity, SUM(i.line_total_kobo - i.refund_kobo)::bigint AS sales
        FROM order_items i JOIN orders o ON o.id = i.order_id
        WHERE o.merchant_id = ${merchantId}::uuid AND o.status = 'DELIVERED' AND o.created_at >= ${since} AND i.status <> 'removed'
        GROUP BY i.name ORDER BY quantity DESC, sales DESC LIMIT 5`;
      const decided = counts!.delivered + counts!.cancelled;
      return {
        days, orders: counts!.orders, delivered: counts!.delivered, cancelled: counts!.cancelled,
        cancellationRate: decided ? Math.round((counts!.cancelled / decided) * 1000) / 1000 : 0,
        pendingNow: counts!.pending, inProgressNow: counts!.active, gross: toMoney(counts!.gross, currency),
        avgPrepMinutes: prep?.minutes == null ? null : Math.round(prep.minutes * 10) / 10,
        rating: ratingOf(await ratingsFor(tx, [merchantId]), merchantId),
        topItems: top.map((t) => ({ name: t.name, quantity: t.quantity, sales: toMoney(t.sales, currency) })),
      };
    });
  }

  /** One line per delivered order, from the ledger (merchant_payable), so it always matches the books. */
  async statement(p: Principal, merchantId: string, from: string, to: string) {
    Policies.actsForMerchant(p, merchantId);
    if (to < from) throw Problems.validation([{ path: 'to', message: 'must be on or after from' }]);
    const start = lagosDayStart(from);
    const end = new Date(lagosDayStart(to).getTime() + 86_400_000);
    return this.db.inTenant(async (tx) => {
      const currency = await tenantCurrency(tx);
      const m = (v: bigint) => toMoney(v, currency);
      const rows = await tx.$queryRaw<Array<{ at: Date; number: number; method: string; items: bigint; discount: bigint; net: bigint }>>`
        SELECT t.posted_at AS at, o.number, o.payment_method::text AS method,
               (o.subtotal_kobo - o.item_refund_kobo)::bigint AS items, o.merchant_funded_discount_kobo AS discount,
               SUM(CASE WHEN e.direction = 'cr' THEN e.amount_kobo ELSE -e.amount_kobo END)::bigint AS net
        FROM ledger_transactions t
        JOIN ledger_entries e ON e.transaction_id = t.id
        JOIN ledger_accounts a ON a.id = e.account_id AND a.code = 'merchant_payable' AND a.owner_id = ${merchantId}::uuid
        JOIN orders o ON o.id = t.ref_id
        WHERE t.type = 'order.completed' AND t.posted_at >= ${start} AND t.posted_at < ${end}
        GROUP BY t.id, o.id ORDER BY t.posted_at`;
      const lines = rows.map((r) => ({
        date: r.at.toISOString(), orderNumber: r.number, paymentMethod: r.method,
        items: m(r.items), storeDiscount: m(r.discount), commission: m(r.items - r.discount - r.net), net: m(r.net),
      }));
      const sum = (f: (r: (typeof rows)[number]) => bigint) => rows.reduce((s, r) => s + f(r), 0n);
      const [bal] = await tx.$queryRaw<Array<{ owed: bigint }>>`
        SELECT COALESCE(SUM(CASE WHEN e.direction = 'cr' THEN e.amount_kobo ELSE -e.amount_kobo END), 0)::bigint AS owed
        FROM ledger_accounts a JOIN ledger_entries e ON e.account_id = a.id
        WHERE a.code = 'merchant_payable' AND a.owner_id = ${merchantId}::uuid`;
      return {
        from, to, currency, lines,
        totals: {
          orders: rows.length, items: m(sum((r) => r.items)), storeDiscount: m(sum((r) => r.discount)),
          commission: m(sum((r) => r.items - r.discount - r.net)), net: m(sum((r) => r.net)),
        },
        balance: m(bal?.owed ?? 0n),
      };
    });
  }

  // ───────────── CSV import ─────────────

  /**
   * Menu import. Rows with the same product name become one product with several variants (sizes).
   * Existing products (same name) get their variant prices updated and new variants added; nothing is deleted.
   * All rows are checked first; nothing is saved while any row has an error, or on a dry run.
   */
  async importCatalog(p: Principal, merchantId: string, csv: string, dryRun: boolean) {
    Policies.actsForMerchant(p, merchantId);
    const rows = parseCsv(csv.replace(/^﻿/, ''));
    const errors: Array<{ row: number; message: string }> = [];
    const header = (rows.shift() ?? []).map((h) => h.trim().toLowerCase());
    const col = (name: (typeof CSV_COLUMNS)[number]) => header.indexOf(name);
    for (const required of ['name', 'price'] as const) if (col(required) < 0) errors.push({ row: 1, message: `Missing column "${required}"` });
    const unknown = header.filter((h) => !(CSV_COLUMNS as readonly string[]).includes(h));
    if (unknown.length) errors.push({ row: 1, message: `Unknown column(s): ${unknown.join(', ')}. Allowed: ${CSV_COLUMNS.join(', ')}` });
    if (rows.length > 2000) errors.push({ row: 1, message: 'At most 2,000 rows per file' });

    const currency = await this.db.inTenant((tx) => tenantCurrency(tx));
    interface Item { category: string | null; name: string; description: string | null; soldBy: 'unit' | 'weight'; variants: Array<{ name: string; price: number; active: boolean }> }
    const products = new Map<string, Item>();
    rows.forEach((r, i) => {
      if (errors.length > 50) return;
      const line = i + 2;
      const get = (c: (typeof CSV_COLUMNS)[number]) => (col(c) >= 0 ? (r[col(c)] ?? '').trim() : '');
      const name = get('name');
      if (!name) return errors.push({ row: line, message: 'Name is empty' });
      if (name.length > 120) return errors.push({ row: line, message: 'Name is longer than 120 characters' });
      let price: number;
      try {
        price = parseMajor(get('price').replace(/[₦,\s]/g, ''), currency).amount;
        if (price <= 0) throw new Error();
      } catch {
        return errors.push({ row: line, message: `Price "${get('price')}" is not a positive amount` });
      }
      const soldBy = (get('sold_by') || 'unit').toLowerCase();
      if (soldBy !== 'unit' && soldBy !== 'weight') return errors.push({ row: line, message: 'sold_by must be unit or weight' });
      const avail = (get('available') || 'yes').toLowerCase();
      if (!['yes', 'no', 'true', 'false', '1', '0'].includes(avail)) return errors.push({ row: line, message: 'available must be yes or no' });
      const key = name.toLowerCase();
      const item = products.get(key) ?? { category: get('category') || null, name, description: get('description') || null, soldBy: soldBy as 'unit' | 'weight', variants: [] };
      const variant = get('variant') || 'Regular';
      if (item.variants.some((v) => v.name.toLowerCase() === variant.toLowerCase())) return errors.push({ row: line, message: `"${name}" already has a variant "${variant}" in this file` });
      if (item.variants.length >= 30) return errors.push({ row: line, message: `"${name}" has more than 30 variants` });
      item.variants.push({ name: variant, price, active: ['yes', 'true', '1'].includes(avail) });
      products.set(key, item);
    });

    const result = { dryRun, rows: rows.length, productsCreated: 0, productsUpdated: 0, categoriesCreated: 0, errors };
    const managed = await this.catalog.managed(p, merchantId);
    const existing = new Map(managed.products.map((x) => [x.name.toLowerCase(), x]));
    const categories = new Map(managed.categories.map((c) => [c.name.toLowerCase(), c.id]));
    const newCategories = new Set([...products.values()].map((x) => x.category).filter((c): c is string => !!c && !categories.has(c.toLowerCase())).map((c) => c.toLowerCase()));
    result.categoriesCreated = newCategories.size;
    for (const [key] of products) existing.has(key) ? result.productsUpdated++ : result.productsCreated++;
    if (errors.length || dryRun) return result;

    for (const name of newCategories) {
      const original = [...products.values()].find((x) => x.category?.toLowerCase() === name)!.category!;
      categories.set(name, (await this.catalog.createCategory(p, merchantId, { name: original, sort: 0 })).id);
    }
    for (const [key, item] of products) {
      const categoryId = item.category ? categories.get(item.category.toLowerCase()) ?? null : null;
      const current = existing.get(key);
      if (!current) {
        await this.catalog.createProduct(p, merchantId, { name: item.name, description: item.description, categoryId, soldBy: item.soldBy, variants: item.variants.map((v) => ({ ...v, sku: null, barcode: null })) });
      } else {
        // Keep variants not in the file as they are; update prices of matching names; add new ones.
        const merged = current.variants.map((v) => {
          const hit = item.variants.find((x) => x.name.toLowerCase() === v.name.toLowerCase());
          return { id: v.id, name: v.name, price: hit ? hit.price : v.price.amount, sku: v.sku, barcode: v.barcode, active: hit ? hit.active : v.active };
        });
        for (const v of item.variants) if (!current.variants.some((x) => x.name.toLowerCase() === v.name.toLowerCase())) merged.push({ id: undefined as unknown as string, name: v.name, price: v.price, sku: null, barcode: null, active: v.active });
        await this.catalog.updateProduct(p, current.id, {
          ...(categoryId ? { categoryId } : {}), ...(item.description ? { description: item.description } : {}),
          variants: merged.map(({ id, ...v }) => (id ? { id, ...v } : v)),
        });
      }
    }
    await this.audit.write(auditRecord({ action: 'catalog.imported', entityType: 'merchant', entityId: merchantId, after: { rows: result.rows, created: result.productsCreated, updated: result.productsUpdated } }));
    return result;
  }
}
