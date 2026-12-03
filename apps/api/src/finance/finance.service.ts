import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { courierNetPayout, courierPayoutPostings, merchantPayoutPostings, reversePostings, type Posting } from '@trekk/domain';
import { auditRecord, AUDIT_WRITER, type AuditWriter } from '../audit/audit';
import { tenantCurrency } from '../catalog/branches';
import { CLOCK, type Clock } from '../common/clock';
import { CryptoBox } from '../common/crypto-box';
import { ProblemError, Problems } from '../common/problem';
import { RequestContextStore } from '../common/request-context';
import { ENV, type Env } from '../config/env';
import { DB, type Db, type Tx } from '../db/db';
import { LedgerService } from '../ledger/ledger.service';
import { toMoney } from '../openapi/common-schemas';
import { PAYSTACK_TRANSFERS, type TransferGateway } from '../payments/paystack';
import { TenantSecrets } from '../payments/tenant-secrets';

type Kind = 'merchant' | 'courier';

export const FinanceProblems = {
  nothingToPay: () => new ProblemError(422, 'NOTHING_TO_PAY', 'Nobody has a balance to pay out right now'),
  makerChecker: () => new ProblemError(409, 'MAKER_CHECKER', 'Another finance user must approve this batch', 'The person who created a payout batch cannot approve it'),
  notDraft: () => new ProblemError(409, 'BATCH_NOT_DRAFT', 'This batch was already approved or cancelled'),
};

interface Balance { id: string; name: string; earnings: bigint; tips: bigint; cash: bigint; bankCode: string | null; last4: string | null; accountName: string | null }

/** Settlements and payouts (PRD J5): batches computed from the ledger, approved by a second person, paid by Paystack transfer. */
@Injectable()
export class FinanceService {
  private readonly log = new Logger('Finance');
  private readonly box: CryptoBox;

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(AUDIT_WRITER) private readonly audit: AuditWriter,
    @Inject(PAYSTACK_TRANSFERS) private readonly transfers: TransferGateway,
    @Inject(ENV) env: Env,
    private readonly ledger: LedgerService,
    private readonly secrets: TenantSecrets,
  ) {
    this.box = new CryptoBox(env.DATA_ENCRYPTION_KEY);
  }

  /** Current balances owed to stores (merchant_payable) or couriers (earnings, tips, cash held). */
  private async balances(tx: Tx, kind: Kind): Promise<Balance[]> {
    const sum = (code: string, side: 'cr' | 'dr') => `COALESCE((SELECT SUM(CASE WHEN e.direction = '${side}' THEN e.amount_kobo ELSE -e.amount_kobo END)
      FROM ledger_accounts a JOIN ledger_entries e ON e.account_id = a.id WHERE a.code = '${code}' AND a.owner_id = x.id), 0)::bigint`;
    if (kind === 'merchant') {
      return tx.$queryRawUnsafe<Balance[]>(`
        SELECT x.id::text, x.brand_name AS name, ${sum('merchant_payable', 'cr')} AS earnings, 0::bigint AS tips, 0::bigint AS cash,
               x.bank_code AS "bankCode", x.bank_account_last4 AS last4, x.bank_account_name AS "accountName"
        FROM merchants x ORDER BY x.brand_name`);
    }
    return tx.$queryRawUnsafe<Balance[]>(`
      SELECT x.id::text, x.full_name AS name, ${sum('courier_payable', 'cr')} AS earnings, ${sum('courier_tips_payable', 'cr')} AS tips,
             ${sum('courier_cash_held', 'dr')} AS cash, x.bank_code AS "bankCode", x.bank_account_last4 AS last4, x.bank_account_name AS "accountName"
      FROM couriers x ORDER BY x.full_name`);
  }

  private net(kind: Kind, b: Balance): bigint {
    return kind === 'merchant' ? b.earnings : BigInt(courierNetPayout({ earnings: Number(b.earnings), tips: Number(b.tips), cashHeld: Number(b.cash) }));
  }

  /** Freezes what each store or courier is owed into a draft batch. Those with an unsettled payout are left out. */
  async createBatch(kind: Kind) {
    const p = RequestContextStore.require().principal!;
    const id = await this.db.inTenant(async (tx) => {
      const open = new Set((await tx.payout.findMany({ where: { beneficiaryType: kind, status: { in: ['pending', 'processing'] } }, select: { beneficiaryId: true } })).map((x) => x.beneficiaryId));
      const owed = (await this.balances(tx, kind)).filter((b) => !open.has(b.id) && this.net(kind, b) > 0n);
      if (!owed.length) throw FinanceProblems.nothingToPay();
      const currency = await tenantCurrency(tx);
      const batch = await tx.payoutBatch.create({
        data: { tenantId: p.tenantId, kind, currency, totalKobo: owed.reduce((s, b) => s + this.net(kind, b), 0n), createdBy: p.userId },
      });
      await tx.payout.createMany({
        data: owed.map((b) => ({
          tenantId: p.tenantId, batchId: batch.id, beneficiaryType: kind, beneficiaryId: b.id, name: b.name,
          amountKobo: this.net(kind, b), earningsKobo: b.earnings, tipsKobo: b.tips, cashNettedKobo: kind === 'courier' ? (b.cash > 0n ? b.cash : 0n) : 0n,
          bankCode: b.bankCode, accountLast4: b.last4, accountName: b.accountName,
          // Without a bank account the line is kept for visibility but skipped.
          status: b.bankCode ? 'pending' : 'skipped', failureReason: b.bankCode ? null : 'No bank account on file',
          reference: `po_${randomUUID().replace(/-/g, '').slice(0, 24)}`,
        })),
      });
      return batch.id;
    });
    await this.audit.write(auditRecord({ action: 'payout_batch.created', entityType: 'payout_batch', entityId: id, after: { kind } }));
    return this.batch(id);
  }

  async batches() {
    return this.db.inTenant(async (tx) => {
      const rows = await tx.payoutBatch.findMany({ orderBy: { createdAt: 'desc' }, take: 50, include: { _count: { select: { payouts: true } } } });
      return { data: rows.map((b) => ({ id: b.id, kind: b.kind, status: b.status, total: toMoney(b.totalKobo, b.currency), payouts: b._count.payouts, createdAt: b.createdAt.toISOString(), approvedAt: b.approvedAt?.toISOString() ?? null })) };
    });
  }

  async batch(id: string) {
    return this.db.inTenant(async (tx) => {
      const b = await tx.payoutBatch.findUnique({ where: { id }, include: { payouts: { orderBy: { name: 'asc' } } } });
      if (!b) throw Problems.notFound('Payout batch');
      const m = (v: bigint) => toMoney(v, b.currency);
      return {
        id: b.id, kind: b.kind, status: b.status, total: m(b.totalKobo), createdBy: b.createdBy, approvedBy: b.approvedBy,
        createdAt: b.createdAt.toISOString(), approvedAt: b.approvedAt?.toISOString() ?? null,
        payouts: b.payouts.map((x) => ({
          id: x.id, name: x.name, beneficiaryId: x.beneficiaryId, amount: m(x.amountKobo), earnings: m(x.earningsKobo), tips: m(x.tipsKobo), cashNetted: m(x.cashNettedKobo),
          bank: x.bankCode ? { code: x.bankCode, accountLast4: x.accountLast4!, accountName: x.accountName! } : null,
          status: x.status, reference: x.reference, failureReason: x.failureReason, sentAt: x.sentAt?.toISOString() ?? null, settledAt: x.settledAt?.toISOString() ?? null,
        })),
      };
    });
  }

  async cancelBatch(id: string) {
    await this.db.inTenant(async (tx) => {
      const b = await tx.payoutBatch.findUnique({ where: { id } });
      if (!b) throw Problems.notFound('Payout batch');
      if (b.status !== 'draft') throw FinanceProblems.notDraft();
      await tx.payoutBatch.update({ where: { id }, data: { status: 'cancelled' } });
      await tx.payout.updateMany({ where: { batchId: id, status: 'pending' }, data: { status: 'skipped', failureReason: 'Batch cancelled' } });
    });
    await this.audit.write(auditRecord({ action: 'payout_batch.cancelled', entityType: 'payout_batch', entityId: id }));
    return this.batch(id);
  }

  private postings(kind: Kind, x: { amountKobo: bigint; earningsKobo: bigint; tipsKobo: bigint; cashNettedKobo: bigint }): Posting[] {
    return kind === 'merchant'
      ? merchantPayoutPostings(Number(x.amountKobo))
      : courierPayoutPostings({ earnings: Number(x.earningsKobo), tips: Number(x.tipsKobo), cashHeld: Number(x.cashNettedKobo) });
  }

  /**
   * Second person approves: each payout is re-checked against the current balance, then sent by Paystack transfer.
   * The ledger records the payout when the transfer is accepted; a failed or reversed transfer is reversed in the ledger.
   */
  async approveBatch(id: string) {
    const p = RequestContextStore.require().principal!;
    const now = this.clock.now();
    const batch = await this.db.inTenant(async (tx) => {
      const rows = await tx.$queryRaw<Array<{ status: string }>>`SELECT status::text FROM payout_batches WHERE id = ${id}::uuid FOR UPDATE`;
      if (!rows[0]) throw Problems.notFound('Payout batch');
      const b = await tx.payoutBatch.findUniqueOrThrow({ where: { id } });
      if (b.status !== 'draft') throw FinanceProblems.notDraft();
      if (b.createdBy === p.userId) throw FinanceProblems.makerChecker();
      await tx.payoutBatch.update({ where: { id }, data: { status: 'processing', approvedBy: p.userId, approvedAt: now } });
      return b;
    });
    await this.audit.write(auditRecord({ action: 'payout_batch.approved', entityType: 'payout_batch', entityId: id, after: { total: Number(batch.totalKobo) } }));
    const keys = await this.secrets.paystack();
    const payouts = await this.db.inTenant((tx) => tx.payout.findMany({ where: { batchId: id, status: 'pending' } }));
    for (const x of payouts) {
      try {
        // Balance still covers the frozen amount? (A refund or adjustment may have reduced it since the batch was made.)
        const ok = await this.db.inTenant(async (tx) => {
          const current = (await this.balances(tx, batch.kind)).find((b) => b.id === x.beneficiaryId);
          return !!current && this.net(batch.kind, current) >= x.amountKobo;
        });
        if (!ok) {
          await this.db.inTenant((tx) => tx.payout.update({ where: { id: x.id }, data: { status: 'skipped', failureReason: 'Balance changed since the batch was made: run a new batch' } }));
          continue;
        }
        const account = await this.db.inTenant(async (tx) => {
          const sealed = batch.kind === 'merchant'
            ? (await tx.merchant.findUniqueOrThrow({ where: { id: x.beneficiaryId }, select: { bankAccountSealed: true } })).bankAccountSealed
            : (await tx.courier.findUniqueOrThrow({ where: { id: x.beneficiaryId }, select: { bankAccountSealed: true } })).bankAccountSealed;
          return this.box.open(sealed!, `${batch.kind}-bank:${x.beneficiaryId}`);
        });
        const { recipientCode } = await this.transfers.createRecipient(keys.secretKey, { name: x.accountName!, accountNumber: account, bankCode: x.bankCode! });
        const t = await this.transfers.transfer(keys.secretKey, { amountKobo: Number(x.amountKobo), recipientCode, reference: x.reference, reason: `Payout ${batch.kind === 'merchant' ? 'store' : 'rider'} ${x.name}` });
        if (t.status === 'otp') {
          // The Paystack account confirms each transfer with an OTP: nothing was sent. Automated payouts need it off.
          await this.db.inTenant((tx) => tx.payout.update({ where: { id: x.id }, data: { status: 'failed', recipientCode, transferCode: t.transferCode, failureReason: 'Paystack asks for an OTP on every transfer: turn off transfer OTP in the Paystack dashboard, then run a new batch' } }));
          continue;
        }
        await this.db.inTenant(async (tx) => {
          await tx.payout.update({
            where: { id: x.id },
            data: { status: t.status === 'success' ? 'success' : 'processing', recipientCode, transferCode: t.transferCode, sentAt: now, ...(t.status === 'success' ? { settledAt: now } : {}) },
          });
          await this.ledger.post(tx, {
            tenantId: x.tenantId, type: 'payout.sent', refType: batch.kind === 'merchant' ? 'merchant' : 'courier', refId: x.beneficiaryId,
            idempotencyKey: `payout.sent:${x.id}`, currency: batch.currency, postings: this.postings(batch.kind, x),
            owners: batch.kind === 'merchant' ? { merchant: x.beneficiaryId } : { courier: x.beneficiaryId }, at: now, memo: `Payout ${x.reference}`,
          });
        });
      } catch (e) {
        const reason = (e instanceof Error ? e.message : String(e)).slice(0, 300);
        this.log.error(`payout ${x.reference} failed: ${reason}`);
        await this.db.inTenant((tx) => tx.payout.update({ where: { id: x.id }, data: { status: 'failed', failureReason: reason } }));
      }
    }
    await this.db.inTenant((tx) => this.closeIfDone(tx, id));
    return this.batch(id);
  }

  private async closeIfDone(tx: Tx, batchId: string) {
    const open = await tx.payout.count({ where: { batchId, status: { in: ['pending', 'processing'] } } });
    if (!open) await tx.payoutBatch.updateMany({ where: { id: batchId, status: 'processing' }, data: { status: 'completed' } });
  }

  /** transfer.success / transfer.failed / transfer.reversed: confirmed with Paystack, then applied once. */
  async applyTransferEvent(reference: string): Promise<string> {
    const payout = await this.db.inTenant((tx) => tx.payout.findUnique({ where: { reference }, include: { batch: true } }));
    if (!payout) return 'unknown_reference';
    const keys = await this.secrets.paystack();
    const v = await this.transfers.verifyTransfer(keys.secretKey, reference);
    const now = this.clock.now();
    return this.db.inTenant(async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM payouts WHERE id = ${payout.id}::uuid FOR UPDATE`;
      const current = await tx.payout.findUniqueOrThrow({ where: { id: payout.id } });
      if (v.status === 'success') {
        if (current.status === 'processing') await tx.payout.update({ where: { id: payout.id }, data: { status: 'success', settledAt: now } });
      } else if ((v.status === 'failed' || v.status === 'reversed') && (current.status === 'processing' || current.status === 'success')) {
        await tx.payout.update({ where: { id: payout.id }, data: { status: v.status, failureReason: v.reason ?? v.status } });
        await this.ledger.post(tx, {
          tenantId: payout.tenantId, type: 'payout.reversed', refType: payout.beneficiaryType === 'merchant' ? 'merchant' : 'courier', refId: payout.beneficiaryId,
          idempotencyKey: `payout.reversed:${payout.id}`, currency: payout.batch.currency, postings: reversePostings(this.postings(payout.beneficiaryType, current)),
          owners: payout.beneficiaryType === 'merchant' ? { merchant: payout.beneficiaryId } : { courier: payout.beneficiaryId }, at: now, memo: `Payout ${reference} ${v.status}`,
        });
      } else {
        return `transfer_${v.status}`;
      }
      await this.closeIfDone(tx, payout.batchId);
      return `transfer_${v.status}`;
    });
  }

  /**
   * Reconciliation for a period: what the payment, refund and payout records say against what the ledger posted,
   * plus the PSP clearing balance (what should be in the tenant's Paystack balance). Differences point at money events
   * that were recorded but not posted (or the reverse).
   */
  async reconciliation(from: Date, to: Date) {
    return this.db.inTenant(async (tx) => {
      const currency = await tenantCurrency(tx);
      const one = async (sql: TemplateStringsArray, ...v: unknown[]) => BigInt(((await tx.$queryRaw<Array<{ v: bigint | null }>>(sql, ...v))[0]?.v) ?? 0n);
      const captured = await one`SELECT SUM(amount_kobo)::bigint AS v FROM payments WHERE status IN ('succeeded') AND method = 'card' AND paid_at >= ${from} AND paid_at < ${to}`;
      const capturedLedger = await one`SELECT SUM(e.amount_kobo)::bigint AS v FROM ledger_transactions t JOIN ledger_entries e ON e.transaction_id = t.id JOIN ledger_accounts a ON a.id = e.account_id
        WHERE t.type = 'payment.captured' AND a.code = 'psp_clearing' AND e.direction = 'dr' AND t.posted_at >= ${from} AND t.posted_at < ${to}`;
      const refunded = await one`SELECT SUM(amount_kobo)::bigint AS v FROM refunds WHERE status = 'processed' AND processed_at >= ${from} AND processed_at < ${to}`;
      const refundedLedger = await one`SELECT SUM(e.amount_kobo)::bigint AS v FROM ledger_transactions t JOIN ledger_entries e ON e.transaction_id = t.id JOIN ledger_accounts a ON a.id = e.account_id
        WHERE t.type = 'refund.processed' AND a.code = 'psp_clearing' AND e.direction = 'cr' AND t.posted_at >= ${from} AND t.posted_at < ${to}`;
      const paidOut = await one`SELECT SUM(amount_kobo)::bigint AS v FROM payouts WHERE status IN ('processing', 'success') AND sent_at >= ${from} AND sent_at < ${to}`;
      const paidOutLedger = await one`SELECT SUM(CASE WHEN t.type = 'payout.sent' THEN e.amount_kobo ELSE -e.amount_kobo END)::bigint AS v
        FROM ledger_transactions t JOIN ledger_entries e ON e.transaction_id = t.id JOIN ledger_accounts a ON a.id = e.account_id
        WHERE t.type IN ('payout.sent', 'payout.reversed') AND a.code = 'psp_clearing' AND t.posted_at >= ${from} AND t.posted_at < ${to}
          AND ((t.type = 'payout.sent' AND e.direction = 'cr') OR (t.type = 'payout.reversed' AND e.direction = 'dr'))`;
      const clearing = await one`SELECT SUM(CASE WHEN e.direction = 'dr' THEN e.amount_kobo ELSE -e.amount_kobo END)::bigint AS v
        FROM ledger_entries e JOIN ledger_accounts a ON a.id = e.account_id WHERE a.code = 'psp_clearing'`;
      const m = (v: bigint) => toMoney(v, currency);
      const line = (name: string, records: bigint, ledger: bigint) => ({ name, records: m(records), ledger: m(ledger), difference: m(records - ledger), matches: records === ledger });
      const lines = [line('Card payments captured', captured, capturedLedger), line('Refunds processed', refunded, refundedLedger), line('Payouts sent', paidOut, paidOutLedger)];
      return { from: from.toISOString(), to: to.toISOString(), lines, allMatch: lines.every((l) => l.matches), pspClearingBalance: m(clearing) };
    });
  }
}
