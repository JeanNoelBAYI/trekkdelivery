-- Phase 3 slice 4: double-entry ledger. Generated part first, hand-written part at the end.
-- CreateTable
CREATE TABLE "ledger_accounts" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "code" VARCHAR(40) NOT NULL,
    "owner_type" VARCHAR(20) NOT NULL,
    "owner_id" UUID,
    "currency" CHAR(3) NOT NULL,
    "normal" CHAR(2) NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ledger_accounts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ledger_transactions" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "seq" BIGSERIAL NOT NULL,
    "tenant_id" UUID NOT NULL,
    "type" VARCHAR(40) NOT NULL,
    "ref_type" VARCHAR(30) NOT NULL,
    "ref_id" UUID NOT NULL,
    "idempotency_key" VARCHAR(120) NOT NULL,
    "currency" CHAR(3) NOT NULL,
    "memo" VARCHAR(300),
    "posted_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ledger_transactions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ledger_entries" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "transaction_id" UUID NOT NULL,
    "account_id" UUID NOT NULL,
    "direction" CHAR(2) NOT NULL,
    "amount_kobo" BIGINT NOT NULL,

    CONSTRAINT "ledger_entries_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ledger_accounts_tenant_id_id_key" ON "ledger_accounts"("tenant_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "ledger_transactions_seq_key" ON "ledger_transactions"("seq");

-- CreateIndex
CREATE INDEX "ledger_transactions_tenant_id_ref_type_ref_id_idx" ON "ledger_transactions"("tenant_id", "ref_type", "ref_id");

-- CreateIndex
CREATE UNIQUE INDEX "ledger_transactions_tenant_id_idempotency_key_key" ON "ledger_transactions"("tenant_id", "idempotency_key");

-- CreateIndex
CREATE UNIQUE INDEX "ledger_transactions_tenant_id_id_key" ON "ledger_transactions"("tenant_id", "id");

-- CreateIndex
CREATE INDEX "ledger_entries_tenant_id_transaction_id_idx" ON "ledger_entries"("tenant_id", "transaction_id");

-- CreateIndex
CREATE INDEX "ledger_entries_tenant_id_account_id_idx" ON "ledger_entries"("tenant_id", "account_id");

-- AddForeignKey
ALTER TABLE "ledger_entries" ADD CONSTRAINT "ledger_entries_tenant_id_transaction_id_fkey" FOREIGN KEY ("tenant_id", "transaction_id") REFERENCES "ledger_transactions"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ledger_entries" ADD CONSTRAINT "ledger_entries_tenant_id_account_id_fkey" FOREIGN KEY ("tenant_id", "account_id") REFERENCES "ledger_accounts"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- ═════════════ Hand-written: isolation, balance and immutability ═════════════

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['ledger_accounts', 'ledger_transactions', 'ledger_entries'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (tenant_id = app_tenant_id()) WITH CHECK (tenant_id = app_tenant_id())', t);
  END LOOP;
END $$;

ALTER TABLE ledger_accounts
  ADD CONSTRAINT ledger_account_normal CHECK (normal IN ('dr', 'cr')),
  ADD CONSTRAINT ledger_account_owner CHECK (owner_type IN ('platform', 'merchant', 'courier', 'customer'));
-- NULL owner ids (platform accounts) count as equal, so each account exists once.
CREATE UNIQUE INDEX ledger_accounts_identity ON ledger_accounts (tenant_id, code, owner_type, owner_id, currency) NULLS NOT DISTINCT;
ALTER TABLE ledger_entries
  ADD CONSTRAINT ledger_entry_direction CHECK (direction IN ('dr', 'cr')),
  ADD CONSTRAINT ledger_entry_positive CHECK (amount_kobo > 0);

-- ───────────── Every transaction balances (checked at COMMIT, after all its entries are in) ─────────────
CREATE OR REPLACE FUNCTION ledger_check_balanced() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE tx uuid; dr bigint; cr bigint; n int; cur_bad int;
BEGIN
  IF TG_TABLE_NAME = 'ledger_transactions' THEN tx := NEW.id; ELSE tx := NEW.transaction_id; END IF;
  SELECT COALESCE(SUM(amount_kobo) FILTER (WHERE direction = 'dr'), 0),
         COALESCE(SUM(amount_kobo) FILTER (WHERE direction = 'cr'), 0),
         count(*)
    INTO dr, cr, n
    FROM ledger_entries WHERE transaction_id = tx;
  IF n < 2 THEN
    RAISE EXCEPTION 'ledger transaction % has % entries (needs at least 2)', tx, n USING ERRCODE = 'check_violation';
  END IF;
  IF dr <> cr THEN
    RAISE EXCEPTION 'ledger transaction % is unbalanced: debits % <> credits %', tx, dr, cr USING ERRCODE = 'check_violation';
  END IF;
  -- One currency per transaction: every entry's account matches the transaction currency.
  SELECT count(*) INTO cur_bad FROM ledger_entries e JOIN ledger_accounts a ON a.id = e.account_id
    JOIN ledger_transactions t ON t.id = e.transaction_id
    WHERE e.transaction_id = tx AND a.currency <> t.currency;
  IF cur_bad > 0 THEN
    RAISE EXCEPTION 'ledger transaction % mixes currencies', tx USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER ledger_transaction_balanced AFTER INSERT ON ledger_transactions
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ledger_check_balanced();
CREATE CONSTRAINT TRIGGER ledger_entry_balanced AFTER INSERT ON ledger_entries
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ledger_check_balanced();

-- ───────────── Append-only: corrections are new, reversing transactions ─────────────
REVOKE UPDATE, DELETE, TRUNCATE ON ledger_transactions, ledger_entries FROM trekk_app, trekk_platform;
REVOKE DELETE, TRUNCATE ON ledger_accounts FROM trekk_app, trekk_platform;
CREATE TRIGGER ledger_transactions_no_update BEFORE UPDATE OR DELETE ON ledger_transactions FOR EACH ROW EXECUTE FUNCTION history_immutable();
CREATE TRIGGER ledger_entries_no_update BEFORE UPDATE OR DELETE ON ledger_entries FOR EACH ROW EXECUTE FUNCTION history_immutable();
