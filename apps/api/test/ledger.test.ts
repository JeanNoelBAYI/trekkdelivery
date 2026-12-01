/**
 * Ledger on a real Postgres engine: the database refuses unbalanced or malformed transactions at
 * COMMIT, entries are append-only, and a property test runs hundreds of random order lifecycles
 * (online capture → delivery or refund, cash orders) through LedgerService and checks every balance.
 */
import {
  computeQuote, orderCompletionPostings, paymentCapturePostings, refundPostings, splitOrder, type Quote,
} from '@trekk/domain';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Db } from '../src/db/db';
import { LedgerService } from '../src/ledger/ledger.service';
import { testDatabase, type Query, type TestDatabase } from './pg-harness';

const A = '00000000-0000-4000-8000-00000000000a';
const MERCHANTS = ['91000000-0000-4000-8000-000000000001', '91000000-0000-4000-8000-000000000002', '91000000-0000-4000-8000-000000000003'];
const COURIER = '92000000-0000-4000-8000-000000000001';

let t: TestDatabase;
let db: Db;
let ledger: LedgerService;

async function asApp<T>(fn: (q: Query) => Promise<T>): Promise<T> {
  return t.transaction(async (q) => {
    await q('SET LOCAL ROLE trekk_app');
    await q(`SELECT set_config('app.tenant_id', '${A}', true)`);
    return fn(q);
  });
}

beforeAll(async () => {
  t = await testDatabase();
  await t.exec(`INSERT INTO tenants (id, slug, name, status) VALUES ('${A}', 'demo-lagos', 'Demo Lagos', 'active')`);
  db = t.db();
  ledger = new LedgerService(db);
}, 120_000);

afterAll(() => t?.close());

const balance = async (code: string, ownerId: string | null = null) => {
  const r = await t.query<{ b: string }>(`
    SELECT COALESCE(SUM(CASE WHEN e.direction = a.normal THEN e.amount_kobo ELSE -e.amount_kobo END), 0)::text AS b
    FROM ledger_accounts a LEFT JOIN ledger_entries e ON e.account_id = a.id
    WHERE a.code = $1 AND a.owner_id IS NOT DISTINCT FROM $2::uuid`, [code, ownerId]);
  return Number(r.rows[0]?.b ?? 0);
};

describe('database guarantees', () => {
  let acctDr: string;
  let acctCr: string;
  beforeAll(async () => {
    const at = new Date();
    await db.inTenant((tx) => ledger.post(tx, {
      tenantId: A, type: 'seed', refType: 'order', refId: '93000000-0000-4000-8000-000000000001', idempotencyKey: 'seed-1',
      currency: 'NGN', postings: paymentCapturePostings(100), at,
    }), A);
    const a = await t.query<{ id: string; code: string }>(`SELECT id::text, code FROM ledger_accounts`);
    acctDr = a.rows.find((r) => r.code === 'psp_clearing')!.id;
    acctCr = a.rows.find((r) => r.code === 'customer_prepayment')!.id;
  });

  const tx = (key: string) => `INSERT INTO ledger_transactions (id, tenant_id, type, ref_type, ref_id, idempotency_key, currency)
    VALUES ('94000000-0000-4000-8000-${key.padStart(12, '0')}', '${A}', 'test', 'order', gen_random_uuid(), 'k-${key}', 'NGN')`;
  const entry = (key: string, account: string, dir: string, amount: number) =>
    `INSERT INTO ledger_entries (tenant_id, transaction_id, account_id, direction, amount_kobo)
     VALUES ('${A}', '94000000-0000-4000-8000-${key.padStart(12, '0')}', '${account}', '${dir}', ${amount})`;

  it('refuses an unbalanced transaction at commit', async () => {
    await expect(asApp(async (q) => {
      await q(tx('1')); await q(entry('1', acctDr, 'dr', 500)); await q(entry('1', acctCr, 'cr', 499));
    })).rejects.toThrow(/unbalanced: debits 500 <> credits 499/);
  });

  it('refuses a transaction with fewer than two entries, and zero or negative amounts', async () => {
    await expect(asApp(async (q) => { await q(tx('2')); })).rejects.toThrow(/has 0 entries/);
    await expect(asApp(async (q) => { await q(tx('3')); await q(entry('3', acctDr, 'dr', 0)); })).rejects.toThrow(/ledger_entry_positive/);
  });

  it('refuses mixing currencies in one transaction', async () => {
    const usd = await t.query<{ id: string }>(`INSERT INTO ledger_accounts (tenant_id, code, owner_type, currency, normal)
      VALUES ('${A}', 'psp_clearing', 'platform', 'USD', 'dr') RETURNING id::text`);
    await expect(asApp(async (q) => {
      await q(tx('4')); await q(entry('4', usd.rows[0]!.id, 'dr', 100)); await q(entry('4', acctCr, 'cr', 100));
    })).rejects.toThrow(/mixes currencies/);
  });

  it('a balanced transaction commits; entries can never be changed or deleted', async () => {
    await asApp(async (q) => { await q(tx('5')); await q(entry('5', acctDr, 'dr', 700)); await q(entry('5', acctCr, 'cr', 700)); });
    await expect(asApp((q) => q('UPDATE ledger_entries SET amount_kobo = 1'))).rejects.toThrow(/permission denied/);
    await expect(asApp((q) => q('DELETE FROM ledger_transactions'))).rejects.toThrow(/permission denied/);
    await expect(t.exec('UPDATE ledger_entries SET amount_kobo = 1')).rejects.toThrow(/append-only/);
    await expect(t.exec('DELETE FROM ledger_entries')).rejects.toThrow(/append-only/);
  });

  it('the same money event is posted once, whatever the retries', async () => {
    const post = () => db.inTenant((q) => ledger.post(q, {
      tenantId: A, type: 'payment.captured', refType: 'order', refId: '93000000-0000-4000-8000-000000000002',
      idempotencyKey: 'payment.captured:retry-me', currency: 'NGN', postings: paymentCapturePostings(250), at: new Date(),
    }), A);
    expect(await post()).toBe(true);
    expect(await post()).toBe(false);
    expect(await post()).toBe(false);
    const n = await t.query(`SELECT 1 FROM ledger_transactions WHERE idempotency_key = 'payment.captured:retry-me'`);
    expect(n.rows).toHaveLength(1);
  });

  it('merchant and courier accounts need their owner', async () => {
    await expect(db.inTenant((q) => ledger.post(q, {
      tenantId: A, type: 'bad', refType: 'order', refId: '93000000-0000-4000-8000-000000000003', idempotencyKey: 'no-owner',
      currency: 'NGN', at: new Date(),
      postings: [{ account: 'psp_clearing', owner: 'platform', direction: 'dr', amount: 10 }, { account: 'merchant_payable', owner: 'merchant', direction: 'cr', amount: 10 }],
    }), A)).rejects.toThrow(/needs a merchant id/);
  });
});

describe('property: random order lifecycles always leave a consistent ledger', () => {
  it('300 orders: online paid then delivered or refunded, and cash orders delivered', async () => {
    // Start from a clean slate for the balances below (the guarantees suite posted some test rows).
    const before = {
      clearing: await balance('psp_clearing'), prepay: await balance('customer_prepayment'),
    };
    let seed = 2026;
    const rnd = (n: number) => { seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648; return seed % n; };
    const expected = { clearing: 0, prepay: 0, courierCash: 0, tips: 0, courier: 0, merchant: new Map<string, number>() };
    let n = 0;

    for (let i = 0; i < 300; i++) {
      const orderId = `95000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
      const merchant = MERCHANTS[rnd(3)]!;
      const q: Quote = computeQuote({
        currency: 'NGN',
        lines: Array.from({ length: 1 + rnd(4) }, (_, k) => ({ variantId: `v${k}`, unitPrice: 10_000 + rnd(1_000_000), quantity: 1 + rnd(3) })),
        route: { distanceMeters: rnd(12_000), durationSeconds: rnd(2_400) },
        deliveryFee: { baseFee: 50_000, perKm: 10_000, perMinute: 0, minFee: 50_000, maxFee: 300_000, surgeBps: 10_000 + rnd(5_000), roundTo: 5_000 },
        fees: { serviceFeeBps: 500, serviceFeeMin: 10_000, serviceFeeMax: 100_000, smallOrderThreshold: 300_000, smallOrderFee: 20_000, feeVatBps: 750 },
        tip: rnd(3) ? 0 : rnd(100_000),
        promotion: rnd(3) ? null : { id: 'p', type: (['percent', 'fixed', 'free_delivery'] as const)[rnd(3)]!, percentBps: 1_000, amount: 50_000, maxDiscount: 100_000, funding: (['platform', 'merchant', 'split'] as const)[rnd(3)]!, merchantShareBps: 5_000 },
      });
      const courierEarning = 40_000 + rnd(120_000);
      const split = splitOrder(q, { rateBps: 1_500 + rnd(1_000), fixed: 0, vatBps: 750 }, courierEarning);
      const cod = rnd(4) === 0;
      const post = (type: string, key: string, postings: ReturnType<typeof paymentCapturePostings>) => db.inTenant((tx) => ledger.post(tx, {
        tenantId: A, type, refType: 'order', refId: orderId, idempotencyKey: key, currency: 'NGN', postings,
        owners: { merchant, courier: COURIER }, at: new Date(),
      }), A);

      if (cod) {
        await post('order.completed', `order.completed:${orderId}`, orderCompletionPostings(q, split, 'cod'));
        expected.courierCash += q.total;
      } else {
        await post('payment.captured', `payment.captured:${orderId}`, paymentCapturePostings(q.total));
        // A retried webhook must not double-count.
        if (rnd(5) === 0) await post('payment.captured', `payment.captured:${orderId}`, paymentCapturePostings(q.total));
        expected.clearing += q.total;
        expected.prepay += q.total;
        if (rnd(4) === 0) {
          await post('refund.processed', `refund.processed:${orderId}`, refundPostings(q.total));
          expected.clearing -= q.total;
          expected.prepay -= q.total;
          n++;
          continue;
        }
        await post('order.completed', `order.completed:${orderId}`, orderCompletionPostings(q, split, 'online'));
        expected.prepay -= q.total;
      }
      expected.merchant.set(merchant, (expected.merchant.get(merchant) ?? 0) + split.merchantNet);
      expected.tips += split.tips;
      expected.courier += split.courierEarning;
      n++;
    }
    expect(n).toBe(300);

    // Every transaction balances, and so does the whole book.
    const bad = await t.query(`SELECT transaction_id FROM ledger_entries GROUP BY transaction_id
      HAVING SUM(CASE WHEN direction = 'dr' THEN amount_kobo ELSE -amount_kobo END) <> 0`);
    expect(bad.rows).toEqual([]);
    const tb = await t.query<{ dr: string; cr: string }>(`SELECT
      SUM(amount_kobo) FILTER (WHERE direction = 'dr')::text AS dr, SUM(amount_kobo) FILTER (WHERE direction = 'cr')::text AS cr FROM ledger_entries`);
    expect(tb.rows[0]!.dr).toBe(tb.rows[0]!.cr);

    // Account balances match what the business events say they should be.
    expect(await balance('psp_clearing') - before.clearing).toBe(expected.clearing);
    expect(await balance('customer_prepayment') - before.prepay).toBe(expected.prepay);
    expect(expected.prepay).toBe(0); // every online order was either delivered or refunded
    expect(await balance('courier_cash_held', COURIER)).toBe(expected.courierCash);
    expect(await balance('courier_tips_payable', COURIER)).toBe(expected.tips);
    expect(await balance('courier_payable', COURIER)).toBe(expected.courier);
    for (const [m, v] of expected.merchant) expect(await balance('merchant_payable', m)).toBe(v);
    // One captured transaction per online order despite retries.
    const dup = await t.query(`SELECT idempotency_key FROM ledger_transactions GROUP BY idempotency_key HAVING count(*) > 1`);
    expect(dup.rows).toEqual([]);
  }, 120_000);
});
