-- Phase 6: item substitutions and partial refunds, merchant bank account and commission. Generated part first.
-- AlterTable
ALTER TABLE "merchants" ADD COLUMN     "bank_account_last4" CHAR(4),
ADD COLUMN     "bank_account_name" VARCHAR(120),
ADD COLUMN     "bank_account_sealed" BYTEA,
ADD COLUMN     "bank_code" VARCHAR(10),
ADD COLUMN     "commission_bps" INTEGER;

-- AlterTable
ALTER TABLE "orders" ADD COLUMN     "item_refund_kobo" BIGINT NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "order_items" ADD COLUMN     "refund_kobo" BIGINT NOT NULL DEFAULT 0,
ADD COLUMN     "status" VARCHAR(12) NOT NULL DEFAULT 'ok',
ADD COLUMN     "substitute_name" VARCHAR(220),
ADD COLUMN     "substitute_variant_id" UUID;


-- ═════════════ Hand-written: integrity ═════════════
ALTER TABLE order_items
  ADD CONSTRAINT order_item_status CHECK (status IN ('ok', 'removed', 'substituted')),
  ADD CONSTRAINT order_item_refund CHECK (refund_kobo >= 0 AND refund_kobo <= line_total_kobo),
  ADD CONSTRAINT order_item_removed_refunds_all CHECK (status <> 'removed' OR refund_kobo = line_total_kobo),
  ADD CONSTRAINT order_item_substitute CHECK ((status = 'substituted') = (substitute_variant_id IS NOT NULL AND substitute_name IS NOT NULL)),
  ADD CONSTRAINT order_item_substitute_variant_fkey FOREIGN KEY (tenant_id, substitute_variant_id) REFERENCES product_variants (tenant_id, id) ON DELETE RESTRICT;
ALTER TABLE orders
  ADD CONSTRAINT order_item_refund_range CHECK (item_refund_kobo >= 0 AND item_refund_kobo <= subtotal_kobo);
ALTER TABLE merchants
  ADD CONSTRAINT merchant_commission CHECK (commission_bps IS NULL OR commission_bps BETWEEN 0 AND 10000),
  ADD CONSTRAINT merchant_bank_complete CHECK (
    (bank_code IS NULL AND bank_account_sealed IS NULL AND bank_account_last4 IS NULL AND bank_account_name IS NULL)
    OR (bank_code IS NOT NULL AND bank_account_sealed IS NOT NULL AND bank_account_last4 ~ '^[0-9]{4}$' AND bank_account_name IS NOT NULL));
