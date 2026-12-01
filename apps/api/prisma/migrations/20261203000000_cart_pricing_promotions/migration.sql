-- Phase 3 slice 2: pricing rules, carts, price quotes, promotions. Generated part first, hand-written part at the end.
-- CreateEnum
CREATE TYPE "CartStatus" AS ENUM ('active', 'checkout', 'converted', 'abandoned');

-- CreateEnum
CREATE TYPE "PromoType" AS ENUM ('percent', 'fixed', 'free_delivery');

-- CreateEnum
CREATE TYPE "PromoFunding" AS ENUM ('platform', 'merchant', 'split');

-- CreateTable
CREATE TABLE "pricing_rules" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "city_id" UUID,
    "zone_id" UUID,
    "base_fee_kobo" BIGINT NOT NULL,
    "per_km_kobo" BIGINT NOT NULL,
    "per_min_kobo" BIGINT NOT NULL DEFAULT 0,
    "min_fee_kobo" BIGINT NOT NULL,
    "max_fee_kobo" BIGINT,
    "round_to_kobo" INTEGER NOT NULL DEFAULT 5000,
    "service_fee_bps" INTEGER NOT NULL,
    "service_fee_min_kobo" BIGINT NOT NULL DEFAULT 0,
    "service_fee_max_kobo" BIGINT,
    "small_order_threshold_kobo" BIGINT NOT NULL DEFAULT 0,
    "small_order_fee_kobo" BIGINT NOT NULL DEFAULT 0,
    "fee_vat_bps" INTEGER NOT NULL DEFAULT 750,
    "surge" JSONB NOT NULL DEFAULT '[]',
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "pricing_rules_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "carts" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "branch_id" UUID NOT NULL,
    "status" "CartStatus" NOT NULL DEFAULT 'active',
    "promotion_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "carts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "cart_items" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "cart_id" UUID NOT NULL,
    "variant_id" UUID NOT NULL,
    "quantity" INTEGER NOT NULL,
    "weight_g" INTEGER,
    "option_ids" UUID[] DEFAULT ARRAY[]::UUID[],
    "note" VARCHAR(200),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "cart_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "price_quotes" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "cart_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "branch_id" UUID NOT NULL,
    "address_id" UUID NOT NULL,
    "promotion_id" UUID,
    "currency" CHAR(3) NOT NULL,
    "total_kobo" BIGINT NOT NULL,
    "breakdown" JSONB NOT NULL,
    "route_distance_m" INTEGER NOT NULL,
    "route_duration_s" INTEGER NOT NULL,
    "route_provider" VARCHAR(20) NOT NULL,
    "hash" BYTEA NOT NULL,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "price_quotes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "promotions" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "code" VARCHAR(32) NOT NULL,
    "name" VARCHAR(120) NOT NULL,
    "type" "PromoType" NOT NULL,
    "percent_bps" INTEGER,
    "amount_kobo" BIGINT,
    "max_discount_kobo" BIGINT,
    "min_subtotal_kobo" BIGINT NOT NULL DEFAULT 0,
    "funding" "PromoFunding" NOT NULL DEFAULT 'platform',
    "merchant_share_bps" INTEGER,
    "merchant_id" UUID,
    "starts_at" TIMESTAMPTZ(3),
    "ends_at" TIMESTAMPTZ(3),
    "budget_kobo" BIGINT,
    "per_user_limit" INTEGER,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "promotions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "promo_redemptions" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "promotion_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "order_id" UUID NOT NULL,
    "amount_kobo" BIGINT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "promo_redemptions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "pricing_rules_tenant_id_id_key" ON "pricing_rules"("tenant_id", "id");

-- CreateIndex
CREATE INDEX "carts_tenant_id_user_id_status_idx" ON "carts"("tenant_id", "user_id", "status");

-- CreateIndex
CREATE UNIQUE INDEX "carts_tenant_id_id_key" ON "carts"("tenant_id", "id");

-- CreateIndex
CREATE INDEX "cart_items_tenant_id_cart_id_idx" ON "cart_items"("tenant_id", "cart_id");

-- CreateIndex
CREATE UNIQUE INDEX "cart_items_tenant_id_id_key" ON "cart_items"("tenant_id", "id");

-- CreateIndex
CREATE INDEX "price_quotes_tenant_id_cart_id_idx" ON "price_quotes"("tenant_id", "cart_id");

-- CreateIndex
CREATE UNIQUE INDEX "price_quotes_tenant_id_id_key" ON "price_quotes"("tenant_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "promotions_tenant_id_code_key" ON "promotions"("tenant_id", "code");

-- CreateIndex
CREATE UNIQUE INDEX "promotions_tenant_id_id_key" ON "promotions"("tenant_id", "id");

-- CreateIndex
CREATE INDEX "promo_redemptions_tenant_id_promotion_id_user_id_idx" ON "promo_redemptions"("tenant_id", "promotion_id", "user_id");

-- CreateIndex
CREATE UNIQUE INDEX "promo_redemptions_promotion_id_order_id_key" ON "promo_redemptions"("promotion_id", "order_id");

-- AddForeignKey
ALTER TABLE "pricing_rules" ADD CONSTRAINT "pricing_rules_tenant_id_city_id_fkey" FOREIGN KEY ("tenant_id", "city_id") REFERENCES "cities"("tenant_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pricing_rules" ADD CONSTRAINT "pricing_rules_tenant_id_zone_id_fkey" FOREIGN KEY ("tenant_id", "zone_id") REFERENCES "delivery_zones"("tenant_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "carts" ADD CONSTRAINT "carts_tenant_id_user_id_fkey" FOREIGN KEY ("tenant_id", "user_id") REFERENCES "users"("tenant_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "carts" ADD CONSTRAINT "carts_tenant_id_branch_id_fkey" FOREIGN KEY ("tenant_id", "branch_id") REFERENCES "merchant_branches"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "carts" ADD CONSTRAINT "carts_tenant_id_promotion_id_fkey" FOREIGN KEY ("tenant_id", "promotion_id") REFERENCES "promotions"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "cart_items" ADD CONSTRAINT "cart_items_tenant_id_cart_id_fkey" FOREIGN KEY ("tenant_id", "cart_id") REFERENCES "carts"("tenant_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "cart_items" ADD CONSTRAINT "cart_items_tenant_id_variant_id_fkey" FOREIGN KEY ("tenant_id", "variant_id") REFERENCES "product_variants"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "price_quotes" ADD CONSTRAINT "price_quotes_tenant_id_cart_id_fkey" FOREIGN KEY ("tenant_id", "cart_id") REFERENCES "carts"("tenant_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "promotions" ADD CONSTRAINT "promotions_tenant_id_merchant_id_fkey" FOREIGN KEY ("tenant_id", "merchant_id") REFERENCES "merchants"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "promo_redemptions" ADD CONSTRAINT "promo_redemptions_tenant_id_promotion_id_fkey" FOREIGN KEY ("tenant_id", "promotion_id") REFERENCES "promotions"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "promo_redemptions" ADD CONSTRAINT "promo_redemptions_tenant_id_user_id_fkey" FOREIGN KEY ("tenant_id", "user_id") REFERENCES "users"("tenant_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;


-- ═════════════ Hand-written: isolation and rules Prisma cannot express ═════════════

-- ───────────── Row-Level Security (same fail-closed policy as every tenant table) ─────────────
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['pricing_rules', 'carts', 'cart_items', 'price_quotes', 'promotions', 'promo_redemptions'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (tenant_id = app_tenant_id()) WITH CHECK (tenant_id = app_tenant_id())', t);
  END LOOP;
END $$;

-- ───────────── Pricing rules ─────────────
-- One rule per scope: tenant default (no city, no zone), a city, or a zone.
ALTER TABLE pricing_rules ADD CONSTRAINT pricing_rule_one_scope CHECK (city_id IS NULL OR zone_id IS NULL);
CREATE UNIQUE INDEX pricing_rules_scope ON pricing_rules (
  tenant_id,
  COALESCE(city_id, '00000000-0000-0000-0000-000000000000'::uuid),
  COALESCE(zone_id, '00000000-0000-0000-0000-000000000000'::uuid)
);
ALTER TABLE pricing_rules
  ADD CONSTRAINT pricing_fees_nonneg CHECK (
    base_fee_kobo >= 0 AND per_km_kobo >= 0 AND per_min_kobo >= 0 AND min_fee_kobo >= 0
    AND service_fee_min_kobo >= 0 AND small_order_threshold_kobo >= 0 AND small_order_fee_kobo >= 0),
  ADD CONSTRAINT pricing_fee_bounds CHECK (max_fee_kobo IS NULL OR max_fee_kobo >= min_fee_kobo),
  ADD CONSTRAINT pricing_service_bounds CHECK (service_fee_max_kobo IS NULL OR service_fee_max_kobo >= service_fee_min_kobo),
  ADD CONSTRAINT pricing_round_to CHECK (round_to_kobo BETWEEN 1 AND 100000),
  ADD CONSTRAINT pricing_bps_range CHECK (service_fee_bps BETWEEN 0 AND 5000 AND fee_vat_bps BETWEEN 0 AND 5000),
  ADD CONSTRAINT pricing_surge_array CHECK (jsonb_typeof(surge) = 'array');

-- ───────────── Carts ─────────────
-- One active cart per customer per branch (docs/03 §cart). Older carts stay for history.
CREATE UNIQUE INDEX carts_one_active ON carts (tenant_id, user_id, branch_id) WHERE status = 'active';
ALTER TABLE cart_items
  ADD CONSTRAINT cart_item_qty CHECK (quantity BETWEEN 1 AND 99),
  ADD CONSTRAINT cart_item_weight CHECK (weight_g IS NULL OR weight_g BETWEEN 50 AND 50000),
  ADD CONSTRAINT cart_item_options CHECK (cardinality(option_ids) <= 30);

-- A cart line must come from the merchant that owns the cart's branch.
CREATE OR REPLACE FUNCTION check_same_merchant() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE a uuid; b uuid;
BEGIN
  IF TG_TABLE_NAME = 'products' THEN
    IF NEW.category_id IS NULL THEN RETURN NEW; END IF;
    a := NEW.merchant_id;
    SELECT merchant_id INTO b FROM product_categories WHERE id = NEW.category_id;
  ELSIF TG_TABLE_NAME = 'product_option_groups' THEN
    SELECT merchant_id INTO a FROM products WHERE id = NEW.product_id;
    SELECT merchant_id INTO b FROM option_groups WHERE id = NEW.group_id;
  ELSIF TG_TABLE_NAME = 'inventory' THEN
    SELECT merchant_id INTO a FROM merchant_branches WHERE id = NEW.branch_id;
    SELECT p.merchant_id INTO b FROM product_variants v JOIN products p ON p.id = v.product_id WHERE v.id = NEW.variant_id;
  ELSIF TG_TABLE_NAME = 'cart_items' THEN
    SELECT br.merchant_id INTO a FROM carts c JOIN merchant_branches br ON br.id = c.branch_id WHERE c.id = NEW.cart_id;
    SELECT p.merchant_id INTO b FROM product_variants v JOIN products p ON p.id = v.product_id WHERE v.id = NEW.variant_id;
  END IF;
  IF a IS DISTINCT FROM b THEN
    RAISE EXCEPTION '% row links two different merchants', TG_TABLE_NAME USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER cart_items_same_merchant BEFORE INSERT OR UPDATE OF cart_id, variant_id ON cart_items
  FOR EACH ROW EXECUTE FUNCTION check_same_merchant();

-- ───────────── Price quotes: immutable ─────────────
ALTER TABLE price_quotes
  ADD CONSTRAINT quote_total_nonneg CHECK (total_kobo >= 0),
  ADD CONSTRAINT quote_route_nonneg CHECK (route_distance_m >= 0 AND route_duration_s >= 0),
  ADD CONSTRAINT quote_hash_len CHECK (octet_length(hash) = 32),
  ADD CONSTRAINT quote_expiry CHECK (expires_at > created_at);
REVOKE UPDATE, DELETE, TRUNCATE ON price_quotes FROM trekk_app, trekk_platform;
CREATE OR REPLACE FUNCTION quote_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'price_quotes rows are immutable' USING ERRCODE = 'insufficient_privilege';
END $$;
CREATE TRIGGER price_quotes_no_update BEFORE UPDATE ON price_quotes FOR EACH ROW EXECUTE FUNCTION quote_immutable();

-- ───────────── Promotions ─────────────
ALTER TABLE promotions
  ADD CONSTRAINT promo_code_format CHECK (code ~ '^[A-Z0-9]{3,32}$'),
  ADD CONSTRAINT promo_type_fields CHECK (
    (type = 'percent' AND percent_bps BETWEEN 1 AND 10000 AND amount_kobo IS NULL)
    OR (type = 'fixed' AND amount_kobo > 0 AND percent_bps IS NULL)
    OR (type = 'free_delivery' AND percent_bps IS NULL AND amount_kobo IS NULL)),
  ADD CONSTRAINT promo_amounts_nonneg CHECK (
    min_subtotal_kobo >= 0 AND (max_discount_kobo IS NULL OR max_discount_kobo > 0) AND (budget_kobo IS NULL OR budget_kobo > 0)),
  ADD CONSTRAINT promo_funding_fields CHECK (
    (funding = 'platform' AND merchant_share_bps IS NULL)
    OR (funding = 'merchant' AND merchant_id IS NOT NULL AND merchant_share_bps IS NULL)
    OR (funding = 'split' AND merchant_id IS NOT NULL AND merchant_share_bps BETWEEN 1 AND 9999)),
  ADD CONSTRAINT promo_per_user CHECK (per_user_limit IS NULL OR per_user_limit >= 1),
  ADD CONSTRAINT promo_window CHECK (starts_at IS NULL OR ends_at IS NULL OR ends_at > starts_at);
ALTER TABLE promo_redemptions ADD CONSTRAINT redemption_amount_nonneg CHECK (amount_kobo >= 0);
