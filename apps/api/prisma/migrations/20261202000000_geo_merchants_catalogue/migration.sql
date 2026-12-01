-- Phase 3: geography (PostGIS), merchants, catalogue. Generated part first, hand-written part at the end.
-- CreateExtension
CREATE EXTENSION IF NOT EXISTS "postgis";

-- CreateEnum
CREATE TYPE "MerchantCategory" AS ENUM ('food', 'grocery', 'pharmacy', 'retail');

-- CreateEnum
CREATE TYPE "MerchantStatus" AS ENUM ('draft', 'pending', 'approved', 'suspended');

-- CreateEnum
CREATE TYPE "SizeClass" AS ENUM ('small', 'medium', 'large', 'bulky');

-- CreateEnum
CREATE TYPE "SoldBy" AS ENUM ('unit', 'weight');

-- CreateTable
CREATE TABLE "cities" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "name" VARCHAR(80) NOT NULL,
    "country_code" CHAR(2) NOT NULL DEFAULT 'NG',
    "timezone" VARCHAR(40) NOT NULL DEFAULT 'Africa/Lagos',
    "center" geography(Point, 4326) NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "cities_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "delivery_zones" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "city_id" UUID NOT NULL,
    "name" VARCHAR(80) NOT NULL,
    "area" geography(MultiPolygon, 4326) NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "vehicle_rules" JSONB NOT NULL DEFAULT '{}',
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "delivery_zones_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "addresses" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "label" VARCHAR(40) NOT NULL,
    "location" geography(Point, 4326) NOT NULL,
    "formatted" VARCHAR(300) NOT NULL,
    "landmark" VARCHAR(200),
    "instructions" VARCHAR(500),
    "place_id" VARCHAR(300),
    "is_default" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "addresses_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "merchants" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "brand_name" VARCHAR(120) NOT NULL,
    "legal_name" VARCHAR(200),
    "category" "MerchantCategory" NOT NULL,
    "status" "MerchantStatus" NOT NULL DEFAULT 'draft',
    "description" VARCHAR(1000),
    "logo_url" VARCHAR(500),
    "cac_number" VARCHAR(20),
    "tin" VARCHAR(20),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "merchants_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "merchant_branches" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "merchant_id" UUID NOT NULL,
    "city_id" UUID NOT NULL,
    "name" VARCHAR(120) NOT NULL,
    "location" geography(Point, 4326) NOT NULL,
    "address" VARCHAR(300) NOT NULL,
    "phone_e164" VARCHAR(16),
    "delivery_radius_m" INTEGER NOT NULL DEFAULT 5000,
    "min_order_kobo" BIGINT NOT NULL DEFAULT 0,
    "prep_time_min" INTEGER NOT NULL DEFAULT 15,
    "is_open" BOOLEAN NOT NULL DEFAULT true,
    "paused_until" TIMESTAMPTZ(3),
    "accepts_cod" BOOLEAN NOT NULL DEFAULT true,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "merchant_branches_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "opening_hours" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "branch_id" UUID NOT NULL,
    "weekday" SMALLINT NOT NULL,
    "opens" CHAR(5) NOT NULL,
    "closes" CHAR(5) NOT NULL,

    CONSTRAINT "opening_hours_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "product_categories" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "merchant_id" UUID NOT NULL,
    "name" VARCHAR(80) NOT NULL,
    "sort" INTEGER NOT NULL DEFAULT 0,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "product_categories_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "products" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "merchant_id" UUID NOT NULL,
    "category_id" UUID,
    "name" VARCHAR(120) NOT NULL,
    "description" VARCHAR(1000),
    "images" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "dietary_tags" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "age_restricted" BOOLEAN NOT NULL DEFAULT false,
    "rx_required" BOOLEAN NOT NULL DEFAULT false,
    "size_class" "SizeClass" NOT NULL DEFAULT 'small',
    "sold_by" "SoldBy" NOT NULL DEFAULT 'unit',
    "sort" INTEGER NOT NULL DEFAULT 0,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deleted_at" TIMESTAMPTZ(3),

    CONSTRAINT "products_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "product_variants" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "product_id" UUID NOT NULL,
    "name" VARCHAR(80) NOT NULL,
    "price_kobo" BIGINT NOT NULL,
    "sku" VARCHAR(64),
    "barcode" VARCHAR(32),
    "sort" INTEGER NOT NULL DEFAULT 0,
    "active" BOOLEAN NOT NULL DEFAULT true,

    CONSTRAINT "product_variants_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "option_groups" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "merchant_id" UUID NOT NULL,
    "name" VARCHAR(80) NOT NULL,
    "min_select" INTEGER NOT NULL DEFAULT 0,
    "max_select" INTEGER NOT NULL DEFAULT 1,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "option_groups_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "product_options" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "group_id" UUID NOT NULL,
    "name" VARCHAR(80) NOT NULL,
    "price_delta_kobo" BIGINT NOT NULL DEFAULT 0,
    "sort" INTEGER NOT NULL DEFAULT 0,
    "active" BOOLEAN NOT NULL DEFAULT true,

    CONSTRAINT "product_options_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "product_option_groups" (
    "tenant_id" UUID NOT NULL,
    "product_id" UUID NOT NULL,
    "group_id" UUID NOT NULL,
    "sort" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "product_option_groups_pkey" PRIMARY KEY ("product_id","group_id")
);

-- CreateTable
CREATE TABLE "inventory" (
    "tenant_id" UUID NOT NULL,
    "branch_id" UUID NOT NULL,
    "variant_id" UUID NOT NULL,
    "available" BOOLEAN NOT NULL DEFAULT true,
    "qty" INTEGER,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "inventory_pkey" PRIMARY KEY ("branch_id","variant_id")
);

-- CreateIndex
CREATE UNIQUE INDEX "cities_tenant_id_name_key" ON "cities"("tenant_id", "name");

-- CreateIndex
CREATE UNIQUE INDEX "cities_tenant_id_id_key" ON "cities"("tenant_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "delivery_zones_tenant_id_city_id_name_key" ON "delivery_zones"("tenant_id", "city_id", "name");

-- CreateIndex
CREATE UNIQUE INDEX "delivery_zones_tenant_id_id_key" ON "delivery_zones"("tenant_id", "id");

-- CreateIndex
CREATE INDEX "addresses_tenant_id_user_id_idx" ON "addresses"("tenant_id", "user_id");

-- CreateIndex
CREATE UNIQUE INDEX "addresses_tenant_id_id_key" ON "addresses"("tenant_id", "id");

-- CreateIndex
CREATE INDEX "merchants_tenant_id_status_idx" ON "merchants"("tenant_id", "status");

-- CreateIndex
CREATE UNIQUE INDEX "merchants_tenant_id_id_key" ON "merchants"("tenant_id", "id");

-- CreateIndex
CREATE INDEX "merchant_branches_tenant_id_merchant_id_idx" ON "merchant_branches"("tenant_id", "merchant_id");

-- CreateIndex
CREATE UNIQUE INDEX "merchant_branches_tenant_id_id_key" ON "merchant_branches"("tenant_id", "id");

-- CreateIndex
CREATE INDEX "opening_hours_tenant_id_branch_id_idx" ON "opening_hours"("tenant_id", "branch_id");

-- CreateIndex
CREATE UNIQUE INDEX "product_categories_tenant_id_merchant_id_name_key" ON "product_categories"("tenant_id", "merchant_id", "name");

-- CreateIndex
CREATE UNIQUE INDEX "product_categories_tenant_id_id_key" ON "product_categories"("tenant_id", "id");

-- CreateIndex
CREATE INDEX "products_tenant_id_merchant_id_idx" ON "products"("tenant_id", "merchant_id");

-- CreateIndex
CREATE UNIQUE INDEX "products_tenant_id_id_key" ON "products"("tenant_id", "id");

-- CreateIndex
CREATE INDEX "product_variants_tenant_id_product_id_idx" ON "product_variants"("tenant_id", "product_id");

-- CreateIndex
CREATE UNIQUE INDEX "product_variants_tenant_id_id_key" ON "product_variants"("tenant_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "option_groups_tenant_id_id_key" ON "option_groups"("tenant_id", "id");

-- CreateIndex
CREATE INDEX "product_options_tenant_id_group_id_idx" ON "product_options"("tenant_id", "group_id");

-- CreateIndex
CREATE UNIQUE INDEX "product_options_tenant_id_id_key" ON "product_options"("tenant_id", "id");

-- AddForeignKey
ALTER TABLE "cities" ADD CONSTRAINT "cities_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "delivery_zones" ADD CONSTRAINT "delivery_zones_tenant_id_city_id_fkey" FOREIGN KEY ("tenant_id", "city_id") REFERENCES "cities"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "addresses" ADD CONSTRAINT "addresses_tenant_id_user_id_fkey" FOREIGN KEY ("tenant_id", "user_id") REFERENCES "users"("tenant_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "merchants" ADD CONSTRAINT "merchants_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "merchant_branches" ADD CONSTRAINT "merchant_branches_tenant_id_merchant_id_fkey" FOREIGN KEY ("tenant_id", "merchant_id") REFERENCES "merchants"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "merchant_branches" ADD CONSTRAINT "merchant_branches_tenant_id_city_id_fkey" FOREIGN KEY ("tenant_id", "city_id") REFERENCES "cities"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "opening_hours" ADD CONSTRAINT "opening_hours_tenant_id_branch_id_fkey" FOREIGN KEY ("tenant_id", "branch_id") REFERENCES "merchant_branches"("tenant_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "product_categories" ADD CONSTRAINT "product_categories_tenant_id_merchant_id_fkey" FOREIGN KEY ("tenant_id", "merchant_id") REFERENCES "merchants"("tenant_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "products" ADD CONSTRAINT "products_tenant_id_merchant_id_fkey" FOREIGN KEY ("tenant_id", "merchant_id") REFERENCES "merchants"("tenant_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "products" ADD CONSTRAINT "products_tenant_id_category_id_fkey" FOREIGN KEY ("tenant_id", "category_id") REFERENCES "product_categories"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "product_variants" ADD CONSTRAINT "product_variants_tenant_id_product_id_fkey" FOREIGN KEY ("tenant_id", "product_id") REFERENCES "products"("tenant_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "option_groups" ADD CONSTRAINT "option_groups_tenant_id_merchant_id_fkey" FOREIGN KEY ("tenant_id", "merchant_id") REFERENCES "merchants"("tenant_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "product_options" ADD CONSTRAINT "product_options_tenant_id_group_id_fkey" FOREIGN KEY ("tenant_id", "group_id") REFERENCES "option_groups"("tenant_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "product_option_groups" ADD CONSTRAINT "product_option_groups_tenant_id_product_id_fkey" FOREIGN KEY ("tenant_id", "product_id") REFERENCES "products"("tenant_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "product_option_groups" ADD CONSTRAINT "product_option_groups_tenant_id_group_id_fkey" FOREIGN KEY ("tenant_id", "group_id") REFERENCES "option_groups"("tenant_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "inventory" ADD CONSTRAINT "inventory_tenant_id_branch_id_fkey" FOREIGN KEY ("tenant_id", "branch_id") REFERENCES "merchant_branches"("tenant_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "inventory" ADD CONSTRAINT "inventory_tenant_id_variant_id_fkey" FOREIGN KEY ("tenant_id", "variant_id") REFERENCES "product_variants"("tenant_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;


-- ═════════════ Hand-written: isolation, spatial indexes and rules Prisma cannot express ═════════════

-- PostGIS reference table: readable (SRID lookups), never writable by the API.
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON spatial_ref_sys FROM trekk_app, trekk_platform;
GRANT SELECT ON spatial_ref_sys TO trekk_app, trekk_platform;

-- ───────────── Row-Level Security (same fail-closed policy as Phase 2a) ─────────────
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'cities', 'delivery_zones', 'addresses', 'merchants', 'merchant_branches', 'opening_hours',
    'product_categories', 'products', 'product_variants', 'option_groups', 'product_options',
    'product_option_groups', 'inventory'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (tenant_id = app_tenant_id()) WITH CHECK (tenant_id = app_tenant_id())', t);
  END LOOP;
END $$;

-- ───────────── Spatial indexes ─────────────
CREATE INDEX cities_center_gist ON cities USING GIST (center);
CREATE INDEX delivery_zones_area_gist ON delivery_zones USING GIST (area) WHERE active;
CREATE INDEX addresses_location_gist ON addresses USING GIST (location);
CREATE INDEX merchant_branches_location_gist ON merchant_branches USING GIST (location) WHERE active;

-- ───────────── Shapes and ranges ─────────────
ALTER TABLE delivery_zones ADD CONSTRAINT zone_area_valid CHECK (ST_IsValid(area::geometry) AND NOT ST_IsEmpty(area::geometry));
ALTER TABLE cities ADD CONSTRAINT city_country_iso2 CHECK (country_code ~ '^[A-Z]{2}$');

ALTER TABLE merchant_branches
  ADD CONSTRAINT branch_radius_range CHECK (delivery_radius_m BETWEEN 100 AND 50000),
  ADD CONSTRAINT branch_min_order_nonneg CHECK (min_order_kobo >= 0),
  ADD CONSTRAINT branch_prep_range CHECK (prep_time_min BETWEEN 0 AND 240),
  ADD CONSTRAINT branch_phone_e164 CHECK (phone_e164 IS NULL OR phone_e164 ~ '^\+[1-9][0-9]{7,14}$');

ALTER TABLE opening_hours
  ADD CONSTRAINT hours_weekday CHECK (weekday BETWEEN 0 AND 6),
  ADD CONSTRAINT hours_opens_format CHECK (opens ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  ADD CONSTRAINT hours_closes_format CHECK (closes ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$|^24:00$'),
  ADD CONSTRAINT hours_not_empty CHECK (opens <> closes);

-- OTC pharmacy only at launch (decision Q4). Lifting this is a deliberate migration plus a prescription flow.
ALTER TABLE products ADD CONSTRAINT products_otc_only CHECK (NOT rx_required);
ALTER TABLE product_variants ADD CONSTRAINT variant_price_nonneg CHECK (price_kobo >= 0);
ALTER TABLE product_options ADD CONSTRAINT option_delta_nonneg CHECK (price_delta_kobo >= 0);
ALTER TABLE option_groups ADD CONSTRAINT option_group_bounds CHECK (min_select >= 0 AND max_select >= 1 AND min_select <= max_select);
ALTER TABLE inventory ADD CONSTRAINT inventory_qty_nonneg CHECK (qty IS NULL OR qty >= 0);

-- At most one default address per customer.
CREATE UNIQUE INDEX addresses_one_default ON addresses (tenant_id, user_id) WHERE is_default;
-- Barcode lookup (grocery scanning in the merchant app).
CREATE INDEX product_variants_barcode ON product_variants (tenant_id, barcode) WHERE barcode IS NOT NULL;

-- ───────────── Same-merchant integrity ─────────────
-- Composite FKs keep rows inside one tenant; these keep them inside one merchant, so a merchant can
-- never attach another merchant's category, option group or stock row to its own catalogue.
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
  END IF;
  IF a IS DISTINCT FROM b THEN
    RAISE EXCEPTION '% row links two different merchants', TG_TABLE_NAME USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER products_same_merchant BEFORE INSERT OR UPDATE OF category_id, merchant_id ON products
  FOR EACH ROW EXECUTE FUNCTION check_same_merchant();
CREATE TRIGGER pog_same_merchant BEFORE INSERT OR UPDATE ON product_option_groups
  FOR EACH ROW EXECUTE FUNCTION check_same_merchant();
CREATE TRIGGER inventory_same_merchant BEFORE INSERT OR UPDATE OF branch_id, variant_id ON inventory
  FOR EACH ROW EXECUTE FUNCTION check_same_merchant();
