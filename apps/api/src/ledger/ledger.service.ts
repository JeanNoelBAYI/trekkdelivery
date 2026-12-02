import { Inject, Injectable } from '@nestjs/common';
import { assertBalanced, NORMAL_SIDE, type LedgerAccount, type Posting } from '@trekk/domain';
import { tenantCurrency } from '../catalog/branches';
import { DB, type Db, type Tx } from '../db/db';
import { toMoney } from '../openapi/common-schemas';

export interface PostInput {
  tenantId: string;
  type: string;
  /** What the money event is about: an order, or a courier (cash handed in). */
  refType: 'order' | 'courier' | 'merchant';
  refId: string;
  /** Unique per money event (e.g. `payment.captured:<paymentId>`), so retries and races post once. */
  idempotencyKey: string;
  currency: string;
  memo?: string;
  postings: readonly Posting[];
  /** Owner ids for merchant and courier accounts. Platform and customer accounts are pooled. */
  owners?: { merchant?: string; courier?: string };
  at: Date;
}

/**
 * Double-entry ledger (docs/02 §ledger). Postings come from `@trekk/domain` and are checked twice:
 * here before writing, and by a deferred constraint trigger at COMMIT. Entries are append-only;
 * corrections are new transactions.
 */
@Injectable()
export class LedgerService {
  constructor(@Inject(DB) private readonly db: Db) {}

  private async account(tx: Tx, tenantId: string, code: LedgerAccount, ownerType: string, ownerId: string | null, currency: string): Promise<string> {
    await tx.$executeRaw`
      INSERT INTO ledger_accounts (tenant_id, code, owner_type, owner_id, currency, normal)
      VALUES (${tenantId}::uuid, ${code}, ${ownerType}, ${ownerId}::uuid, ${currency}, ${NORMAL_SIDE[code]})
      ON CONFLICT DO NOTHING`;
    const a = await tx.ledgerAccount.findFirstOrThrow({ where: { code, ownerType, ownerId, currency }, select: { id: true } });
    return a.id;
  }

  /** Writes one balanced transaction inside the caller's database transaction. Returns false if already posted. */
  async post(tx: Tx, i: PostInput): Promise<boolean> {
    assertBalanced(i.postings);
    if (await tx.ledgerTransaction.findFirst({ where: { idempotencyKey: i.idempotencyKey }, select: { id: true } })) return false;
    const entries = [];
    for (const p of i.postings) {
      const ownerId = p.owner === 'merchant' ? i.owners?.merchant ?? null : p.owner === 'courier' ? i.owners?.courier ?? null : null;
      if ((p.owner === 'merchant' || p.owner === 'courier') && !ownerId) throw new Error(`ledger: ${p.account} needs a ${p.owner} id`);
      entries.push({ accountId: await this.account(tx, i.tenantId, p.account, p.owner, ownerId, i.currency), direction: p.direction, amountKobo: BigInt(p.amount) });
    }
    const t = await tx.ledgerTransaction.create({
      data: {
        tenantId: i.tenantId, type: i.type, refType: i.refType, refId: i.refId, idempotencyKey: i.idempotencyKey,
        currency: i.currency, memo: i.memo ?? null, postedAt: i.at,
      },
    });
    await tx.ledgerEntry.createMany({ data: entries.map((e) => ({ ...e, tenantId: i.tenantId, transactionId: t.id })) });
    return true;
  }

  /** Every account with its debits, credits and balance on its normal side. Σ debits = Σ credits always. */
  async trialBalance() {
    return this.db.inTenant(async (tx) => {
      const c = await tenantCurrency(tx);
      const rows = await tx.$queryRaw<Array<{ code: string; ownerType: string; ownerId: string | null; normal: string; dr: bigint; cr: bigint }>>`
        SELECT a.code, a.owner_type AS "ownerType", a.owner_id::text AS "ownerId", a.normal,
               COALESCE(SUM(e.amount_kobo) FILTER (WHERE e.direction = 'dr'), 0)::bigint AS dr,
               COALESCE(SUM(e.amount_kobo) FILTER (WHERE e.direction = 'cr'), 0)::bigint AS cr
        FROM ledger_accounts a LEFT JOIN ledger_entries e ON e.account_id = a.id
        WHERE a.currency = ${c}
        GROUP BY a.id ORDER BY a.code, a.owner_id NULLS FIRST`;
      const totalDr = rows.reduce((s, r) => s + r.dr, 0n);
      const totalCr = rows.reduce((s, r) => s + r.cr, 0n);
      return {
        currency: c,
        accounts: rows.map((r) => ({
          code: r.code, ownerType: r.ownerType, ownerId: r.ownerId,
          debit: toMoney(r.dr, c), credit: toMoney(r.cr, c),
          balance: toMoney(r.normal === 'dr' ? r.dr - r.cr : r.cr - r.dr, c),
        })),
        totalDebit: toMoney(totalDr, c),
        totalCredit: toMoney(totalCr, c),
        balanced: totalDr === totalCr,
      };
    });
  }

  async forOrder(orderId: string) {
    return this.db.inTenant(async (tx) => {
      const txs = await tx.ledgerTransaction.findMany({
        where: { refType: 'order', refId: orderId }, orderBy: { seq: 'asc' },
        include: { entries: { include: { account: { select: { code: true, ownerType: true, ownerId: true } } } } },
      });
      return txs.map((t) => ({
        id: t.id, type: t.type, postedAt: t.postedAt.toISOString(), memo: t.memo,
        entries: t.entries.map((e) => ({
          account: e.account.code, ownerType: e.account.ownerType, ownerId: e.account.ownerId,
          direction: e.direction as 'dr' | 'cr', amount: toMoney(e.amountKobo, t.currency),
        })),
      }));
    });
  }
}
