-- Phase 3 slice 3: orders, payments, refunds, webhooks. Generated part first, hand-written part at the end.
-- CreateEnum
CREATE TYPE "OrderStatus" AS ENUM ('PAYMENT_PENDING', 'PAYMENT_FAILED', 'PAYMENT_CONFIRMED', 'ORDER_PLACED', 'MERCHANT_ACCEPTED', 'MERCHANT_REJECTED', 'PREPARING', 'READY_FOR_PICKUP', 'ORDER_PICKED_UP', 'DELIVERED', 'DELIVERY_FAILED', 'CUSTOMER_CANCELLED', 'MERCHANT_CANCELLED', 'REFUND_PENDING', 'REFUNDED', 'DISPUTED');

-- CreateEnum
CREATE TYPE "PaymentMethod" AS ENUM ('card', 'cod');

-- CreateEnum
CREATE TYPE "PaymentStatus" AS ENUM ('pending', 'succeeded', 'failed', 'abandoned');

-- CreateEnum
CREATE TYPE "RefundStatus" AS ENUM ('pending', 'processed', 'failed');

-- CreateTable
CREATE TABLE "orders" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "number" INTEGER NOT NULL,
    "user_id" UUID NOT NULL,
    "merchant_id" UUID NOT NULL,
    "branch_id" UUID NOT NULL,
    "cart_id" UUID NOT NULL,
    "quote_id" UUID NOT NULL,
    "status" "OrderStatus" NOT NULL DEFAULT 'PAYMENT_PENDING',
    "version" INTEGER NOT NULL DEFAULT 1,
    "payment_method" "PaymentMethod" NOT NULL,
    "currency" CHAR(3) NOT NULL,
    "subtotal_kobo" BIGINT NOT NULL,
    "delivery_fee_kobo" BIGINT NOT NULL,
    "service_fee_kobo" BIGINT NOT NULL,
    "small_order_fee_kobo" BIGINT NOT NULL,
    "fee_vat_kobo" BIGINT NOT NULL,
    "tip_kobo" BIGINT NOT NULL,
    "item_discount_kobo" BIGINT NOT NULL,
    "delivery_discount_kobo" BIGINT NOT NULL,
    "merchant_funded_discount_kobo" BIGINT NOT NULL,
    "total_kobo" BIGINT NOT NULL,
    "promotion_id" UUID,
    "address" JSONB NOT NULL,
    "instructions" VARCHAR(500),
    "prep_time_min" INTEGER NOT NULL,
    "route_distance_m" INTEGER NOT NULL,
    "route_duration_s" INTEGER NOT NULL,
    "cancel_reason" VARCHAR(300),
    "placed_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "orders_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "order_items" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "order_id" UUID NOT NULL,
    "variant_id" UUID NOT NULL,
    "name" VARCHAR(220) NOT NULL,
    "quantity" INTEGER NOT NULL,
    "weight_g" INTEGER,
    "options" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "option_ids" UUID[] DEFAULT ARRAY[]::UUID[],
    "note" VARCHAR(200),
    "unit_price_kobo" BIGINT NOT NULL,
    "line_total_kobo" BIGINT NOT NULL,

    CONSTRAINT "order_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "order_status_history" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "order_id" UUID NOT NULL,
    "from_status" "OrderStatus",
    "to_status" "OrderStatus" NOT NULL,
    "event" VARCHAR(40) NOT NULL,
    "actor_type" VARCHAR(20) NOT NULL,
    "actor_id" UUID,
    "reason" VARCHAR(300),
    "version" INTEGER NOT NULL,
    "at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "order_status_history_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "payments" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "order_id" UUID NOT NULL,
    "provider" VARCHAR(20) NOT NULL,
    "method" "PaymentMethod" NOT NULL,
    "reference" VARCHAR(64) NOT NULL,
    "amount_kobo" BIGINT NOT NULL,
    "currency" CHAR(3) NOT NULL,
    "status" "PaymentStatus" NOT NULL DEFAULT 'pending',
    "authorization_url" VARCHAR(500),
    "access_code" VARCHAR(100),
    "channel" VARCHAR(30),
    "provider_tx_id" VARCHAR(40),
    "failure_reason" VARCHAR(300),
    "paid_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "payments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "refunds" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "order_id" UUID NOT NULL,
    "payment_id" UUID NOT NULL,
    "amount_kobo" BIGINT NOT NULL,
    "status" "RefundStatus" NOT NULL DEFAULT 'pending',
    "reason" VARCHAR(300) NOT NULL,
    "provider_ref" VARCHAR(64),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processed_at" TIMESTAMPTZ(3),

    CONSTRAINT "refunds_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "webhook_events" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "provider" VARCHAR(20) NOT NULL,
    "event_key" VARCHAR(160) NOT NULL,
    "type" VARCHAR(60) NOT NULL,
    "payload" JSONB NOT NULL,
    "outcome" VARCHAR(60),
    "received_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processed_at" TIMESTAMPTZ(3),

    CONSTRAINT "webhook_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "tenant_counters" (
    "tenant_id" UUID NOT NULL,
    "name" VARCHAR(40) NOT NULL,
    "value" BIGINT NOT NULL,

    CONSTRAINT "tenant_counters_pkey" PRIMARY KEY ("tenant_id","name")
);

-- CreateTable
CREATE TABLE "payment_settings" (
    "tenant_id" UUID NOT NULL,
    "cod_enabled" BOOLEAN NOT NULL DEFAULT true,
    "cod_max_order_kobo" BIGINT NOT NULL DEFAULT 2000000,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "payment_settings_pkey" PRIMARY KEY ("tenant_id")
);

-- CreateIndex
CREATE INDEX "orders_tenant_id_status_created_at_idx" ON "orders"("tenant_id", "status", "created_at");

-- CreateIndex
CREATE INDEX "orders_tenant_id_branch_id_status_idx" ON "orders"("tenant_id", "branch_id", "status");

-- CreateIndex
CREATE INDEX "orders_tenant_id_user_id_created_at_idx" ON "orders"("tenant_id", "user_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "orders_tenant_id_id_key" ON "orders"("tenant_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "orders_tenant_id_number_key" ON "orders"("tenant_id", "number");

-- CreateIndex
CREATE UNIQUE INDEX "orders_tenant_id_quote_id_key" ON "orders"("tenant_id", "quote_id");

-- CreateIndex
CREATE INDEX "order_items_tenant_id_order_id_idx" ON "order_items"("tenant_id", "order_id");

-- CreateIndex
CREATE UNIQUE INDEX "order_items_tenant_id_id_key" ON "order_items"("tenant_id", "id");

-- CreateIndex
CREATE INDEX "order_status_history_tenant_id_order_id_idx" ON "order_status_history"("tenant_id", "order_id");

-- CreateIndex
CREATE UNIQUE INDEX "order_status_history_order_id_version_key" ON "order_status_history"("order_id", "version");

-- CreateIndex
CREATE UNIQUE INDEX "payments_reference_key" ON "payments"("reference");

-- CreateIndex
CREATE INDEX "payments_tenant_id_order_id_idx" ON "payments"("tenant_id", "order_id");

-- CreateIndex
CREATE UNIQUE INDEX "payments_tenant_id_id_key" ON "payments"("tenant_id", "id");

-- CreateIndex
CREATE INDEX "refunds_tenant_id_order_id_idx" ON "refunds"("tenant_id", "order_id");

-- CreateIndex
CREATE UNIQUE INDEX "refunds_tenant_id_id_key" ON "refunds"("tenant_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "webhook_events_tenant_id_provider_event_key_key" ON "webhook_events"("tenant_id", "provider", "event_key");

-- AddForeignKey
ALTER TABLE "order_items" ADD CONSTRAINT "order_items_tenant_id_order_id_fkey" FOREIGN KEY ("tenant_id", "order_id") REFERENCES "orders"("tenant_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "order_status_history" ADD CONSTRAINT "order_status_history_tenant_id_order_id_fkey" FOREIGN KEY ("tenant_id", "order_id") REFERENCES "orders"("tenant_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payments" ADD CONSTRAINT "payments_tenant_id_order_id_fkey" FOREIGN KEY ("tenant_id", "order_id") REFERENCES "orders"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "refunds" ADD CONSTRAINT "refunds_tenant_id_order_id_fkey" FOREIGN KEY ("tenant_id", "order_id") REFERENCES "orders"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "refunds" ADD CONSTRAINT "refunds_tenant_id_payment_id_fkey" FOREIGN KEY ("tenant_id", "payment_id") REFERENCES "payments"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- ═════════════ Hand-written: isolation, cross-module keys and money rules ═════════════

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['orders', 'order_items', 'order_status_history', 'payments', 'refunds', 'webhook_events',
                           'tenant_counters', 'payment_settings'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (tenant_id = app_tenant_id()) WITH CHECK (tenant_id = app_tenant_id())', t);
  END LOOP;
END $$;

-- ───────────── Keys into earlier modules (same tenant enforced by the composite keys) ─────────────
ALTER TABLE orders
  ADD CONSTRAINT orders_user_fkey FOREIGN KEY (tenant_id, user_id) REFERENCES users (tenant_id, id) ON DELETE RESTRICT,
  ADD CONSTRAINT orders_merchant_fkey FOREIGN KEY (tenant_id, merchant_id) REFERENCES merchants (tenant_id, id) ON DELETE RESTRICT,
  ADD CONSTRAINT orders_branch_fkey FOREIGN KEY (tenant_id, branch_id) REFERENCES merchant_branches (tenant_id, id) ON DELETE RESTRICT,
  ADD CONSTRAINT orders_cart_fkey FOREIGN KEY (tenant_id, cart_id) REFERENCES carts (tenant_id, id) ON DELETE RESTRICT,
  ADD CONSTRAINT orders_quote_fkey FOREIGN KEY (tenant_id, quote_id) REFERENCES price_quotes (tenant_id, id) ON DELETE RESTRICT,
  ADD CONSTRAINT orders_promotion_fkey FOREIGN KEY (tenant_id, promotion_id) REFERENCES promotions (tenant_id, id) ON DELETE RESTRICT;
ALTER TABLE order_items
  ADD CONSTRAINT order_items_variant_fkey FOREIGN KEY (tenant_id, variant_id) REFERENCES product_variants (tenant_id, id) ON DELETE RESTRICT;
-- Redemptions were created before orders existed (slice 2); now they must point at a real order.
ALTER TABLE promo_redemptions
  ADD CONSTRAINT promo_redemptions_order_fkey FOREIGN KEY (tenant_id, order_id) REFERENCES orders (tenant_id, id) ON DELETE RESTRICT NOT VALID;

-- ───────────── Money ─────────────
ALTER TABLE orders
  ADD CONSTRAINT order_amounts_nonneg CHECK (
    subtotal_kobo >= 0 AND delivery_fee_kobo >= 0 AND service_fee_kobo >= 0 AND small_order_fee_kobo >= 0 AND fee_vat_kobo >= 0
    AND tip_kobo >= 0 AND item_discount_kobo >= 0 AND delivery_discount_kobo >= 0 AND merchant_funded_discount_kobo >= 0 AND total_kobo >= 0),
  -- The total is always the sum of its parts: no code path can store a total that disagrees with the breakdown.
  ADD CONSTRAINT order_total_adds_up CHECK (
    total_kobo = subtotal_kobo + delivery_fee_kobo + service_fee_kobo + small_order_fee_kobo + fee_vat_kobo + tip_kobo
                 - item_discount_kobo - delivery_discount_kobo),
  ADD CONSTRAINT order_merchant_discount_bounded CHECK (merchant_funded_discount_kobo <= item_discount_kobo + delivery_discount_kobo),
  ADD CONSTRAINT order_number_positive CHECK (number > 0),
  ADD CONSTRAINT order_version_positive CHECK (version >= 1);
ALTER TABLE order_items
  ADD CONSTRAINT order_item_qty CHECK (quantity BETWEEN 1 AND 99),
  ADD CONSTRAINT order_item_amounts CHECK (unit_price_kobo >= 0 AND line_total_kobo = unit_price_kobo * quantity);
ALTER TABLE payments
  ADD CONSTRAINT payment_amount_nonneg CHECK (amount_kobo >= 0),
  ADD CONSTRAINT payment_provider CHECK (provider IN ('paystack', 'cod')),
  ADD CONSTRAINT payment_paid_at CHECK ((status = 'succeeded') = (paid_at IS NOT NULL));
-- At most one payment attempt in flight per order.
CREATE UNIQUE INDEX payments_one_pending ON payments (order_id) WHERE status = 'pending';
ALTER TABLE refunds ADD CONSTRAINT refund_amount_positive CHECK (amount_kobo > 0);
ALTER TABLE payment_settings ADD CONSTRAINT cod_max_nonneg CHECK (cod_max_order_kobo >= 0);
ALTER TABLE tenant_counters ADD CONSTRAINT counter_nonneg CHECK (value >= 0);

-- ───────────── Append-only history ─────────────
REVOKE UPDATE, DELETE, TRUNCATE ON order_status_history FROM trekk_app, trekk_platform;
CREATE OR REPLACE FUNCTION history_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% rows are append-only', TG_TABLE_NAME USING ERRCODE = 'insufficient_privilege';
END $$;
CREATE TRIGGER order_status_history_no_update BEFORE UPDATE ON order_status_history FOR EACH ROW EXECUTE FUNCTION history_immutable();
-- Orders, items and payments are never deleted by the API (financial records).
REVOKE DELETE, TRUNCATE ON orders, order_items, payments, refunds, webhook_events FROM trekk_app;
