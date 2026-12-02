-- Phase 5: couriers, deliveries, dispatch offers, GPS history, dispatch settings, cash remittances. Generated part first.
-- CreateEnum
CREATE TYPE "CourierStatus" AS ENUM ('applied', 'approved', 'rejected', 'suspended');

-- CreateEnum
CREATE TYPE "KycStatus" AS ENUM ('pending', 'verified', 'failed');

-- CreateEnum
CREATE TYPE "VehicleType" AS ENUM ('bicycle', 'motorbike', 'car', 'van');

-- CreateEnum
CREATE TYPE "DeliveryStatus" AS ENUM ('COURIER_ASSIGNMENT_PENDING', 'COURIER_ASSIGNED', 'COURIER_ARRIVED_AT_PICKUP', 'ORDER_PICKED_UP', 'IN_TRANSIT', 'COURIER_ARRIVED_AT_DESTINATION', 'DELIVERED', 'DELIVERY_FAILED', 'RETURNING_TO_MERCHANT', 'RETURNED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "OfferStatus" AS ENUM ('pending', 'accepted', 'declined', 'expired', 'withdrawn');

-- CreateTable
CREATE TABLE "couriers" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "city_id" UUID NOT NULL,
    "status" "CourierStatus" NOT NULL DEFAULT 'applied',
    "full_name" VARCHAR(120) NOT NULL,
    "vehicle_type" "VehicleType" NOT NULL,
    "plate_number" VARCHAR(20),
    "nin_last4" CHAR(4) NOT NULL,
    "nin_hash" VARCHAR(64) NOT NULL,
    "kyc_status" "KycStatus" NOT NULL DEFAULT 'pending',
    "kyc_provider" VARCHAR(20),
    "kyc_reference" VARCHAR(100),
    "kyc_checked_at" TIMESTAMPTZ(3),
    "bank_code" VARCHAR(10) NOT NULL,
    "bank_account_sealed" BYTEA NOT NULL,
    "bank_account_last4" CHAR(4) NOT NULL,
    "bank_account_name" VARCHAR(120) NOT NULL,
    "cash_float_cap_kobo" BIGINT,
    "online" BOOLEAN NOT NULL DEFAULT false,
    "online_since" TIMESTAMPTZ(3),
    "last_location" geography(Point, 4326),
    "last_location_at" TIMESTAMPTZ(3),
    "last_job_ended_at" TIMESTAMPTZ(3),
    "decision_reason" VARCHAR(300),
    "approved_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "couriers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "deliveries" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "order_id" UUID NOT NULL,
    "branch_id" UUID NOT NULL,
    "status" "DeliveryStatus" NOT NULL DEFAULT 'COURIER_ASSIGNMENT_PENDING',
    "version" INTEGER NOT NULL DEFAULT 1,
    "courier_id" UUID,
    "dispatch_after" TIMESTAMPTZ(3) NOT NULL,
    "failed_offers" INTEGER NOT NULL DEFAULT 0,
    "unassigned_alert" BOOLEAN NOT NULL DEFAULT false,
    "pickup_code" CHAR(4) NOT NULL,
    "dropoff_code" CHAR(4) NOT NULL,
    "cod_amount_kobo" BIGINT NOT NULL,
    "earning_kobo" BIGINT NOT NULL,
    "tip_kobo" BIGINT NOT NULL,
    "failure_reason" VARCHAR(300),
    "assigned_at" TIMESTAMPTZ(3),
    "picked_up_at" TIMESTAMPTZ(3),
    "delivered_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "deliveries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "delivery_offers" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "delivery_id" UUID NOT NULL,
    "courier_id" UUID NOT NULL,
    "status" "OfferStatus" NOT NULL DEFAULT 'pending',
    "score" DOUBLE PRECISION NOT NULL,
    "eta_s" INTEGER NOT NULL,
    "distance_m" INTEGER NOT NULL,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "responded_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "delivery_offers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "delivery_status_history" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "delivery_id" UUID NOT NULL,
    "from_status" "DeliveryStatus",
    "to_status" "DeliveryStatus" NOT NULL,
    "event" VARCHAR(40) NOT NULL,
    "actor_type" VARCHAR(20) NOT NULL,
    "actor_id" UUID,
    "courier_id" UUID,
    "version" INTEGER NOT NULL,
    "meta" JSONB NOT NULL DEFAULT '{}',
    "at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "delivery_status_history_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "courier_locations" (
    "id" BIGSERIAL NOT NULL,
    "tenant_id" UUID NOT NULL,
    "courier_id" UUID NOT NULL,
    "delivery_id" UUID,
    "location" geography(Point, 4326) NOT NULL,
    "accuracy_m" INTEGER,
    "heading" INTEGER,
    "speed_kmh" INTEGER,
    "recorded_at" TIMESTAMPTZ(3) NOT NULL,
    "received_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "courier_locations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "dispatch_settings" (
    "tenant_id" UUID NOT NULL,
    "offer_timeout_s" INTEGER NOT NULL DEFAULT 30,
    "base_radius_m" INTEGER NOT NULL DEFAULT 5000,
    "max_active_jobs" INTEGER NOT NULL DEFAULT 1,
    "location_fresh_s" INTEGER NOT NULL DEFAULT 120,
    "alert_after_offers" INTEGER NOT NULL DEFAULT 8,
    "cash_float_cap_kobo" BIGINT NOT NULL DEFAULT 2000000,
    "courier_base_kobo" BIGINT NOT NULL DEFAULT 50000,
    "courier_per_km_kobo" BIGINT NOT NULL DEFAULT 10000,
    "courier_per_min_kobo" BIGINT NOT NULL DEFAULT 0,
    "courier_min_kobo" BIGINT NOT NULL DEFAULT 60000,
    "commission_bps" INTEGER NOT NULL DEFAULT 1500,
    "commission_vat_bps" INTEGER NOT NULL DEFAULT 750,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "dispatch_settings_pkey" PRIMARY KEY ("tenant_id")
);

-- CreateTable
CREATE TABLE "cash_remittances" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "courier_id" UUID NOT NULL,
    "amount_kobo" BIGINT NOT NULL,
    "method" VARCHAR(20) NOT NULL,
    "reference" VARCHAR(100),
    "recorded_by" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "cash_remittances_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "couriers_tenant_id_status_online_idx" ON "couriers"("tenant_id", "status", "online");

-- CreateIndex
CREATE UNIQUE INDEX "couriers_tenant_id_user_id_key" ON "couriers"("tenant_id", "user_id");

-- CreateIndex
CREATE UNIQUE INDEX "couriers_tenant_id_nin_hash_key" ON "couriers"("tenant_id", "nin_hash");

-- CreateIndex
CREATE UNIQUE INDEX "couriers_tenant_id_id_key" ON "couriers"("tenant_id", "id");

-- CreateIndex
CREATE INDEX "deliveries_tenant_id_status_dispatch_after_idx" ON "deliveries"("tenant_id", "status", "dispatch_after");

-- CreateIndex
CREATE INDEX "deliveries_tenant_id_courier_id_status_idx" ON "deliveries"("tenant_id", "courier_id", "status");

-- CreateIndex
CREATE UNIQUE INDEX "deliveries_tenant_id_order_id_key" ON "deliveries"("tenant_id", "order_id");

-- CreateIndex
CREATE UNIQUE INDEX "deliveries_tenant_id_id_key" ON "deliveries"("tenant_id", "id");

-- CreateIndex
CREATE INDEX "delivery_offers_tenant_id_delivery_id_idx" ON "delivery_offers"("tenant_id", "delivery_id");

-- CreateIndex
CREATE INDEX "delivery_offers_tenant_id_courier_id_created_at_idx" ON "delivery_offers"("tenant_id", "courier_id", "created_at");

-- CreateIndex
CREATE INDEX "delivery_status_history_tenant_id_delivery_id_version_idx" ON "delivery_status_history"("tenant_id", "delivery_id", "version");

-- CreateIndex
CREATE INDEX "courier_locations_tenant_id_courier_id_recorded_at_idx" ON "courier_locations"("tenant_id", "courier_id", "recorded_at");

-- CreateIndex
CREATE INDEX "courier_locations_tenant_id_delivery_id_recorded_at_idx" ON "courier_locations"("tenant_id", "delivery_id", "recorded_at");

-- CreateIndex
CREATE INDEX "cash_remittances_tenant_id_courier_id_created_at_idx" ON "cash_remittances"("tenant_id", "courier_id", "created_at");

-- AddForeignKey
ALTER TABLE "deliveries" ADD CONSTRAINT "deliveries_tenant_id_courier_id_fkey" FOREIGN KEY ("tenant_id", "courier_id") REFERENCES "couriers"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "delivery_offers" ADD CONSTRAINT "delivery_offers_tenant_id_delivery_id_fkey" FOREIGN KEY ("tenant_id", "delivery_id") REFERENCES "deliveries"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "delivery_offers" ADD CONSTRAINT "delivery_offers_tenant_id_courier_id_fkey" FOREIGN KEY ("tenant_id", "courier_id") REFERENCES "couriers"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "delivery_status_history" ADD CONSTRAINT "delivery_status_history_tenant_id_delivery_id_fkey" FOREIGN KEY ("tenant_id", "delivery_id") REFERENCES "deliveries"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- ═════════════ Hand-written: isolation, integrity, dispatch invariants ═════════════

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['couriers', 'deliveries', 'delivery_offers', 'delivery_status_history', 'courier_locations',
                            'dispatch_settings', 'cash_remittances'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (tenant_id = app_tenant_id()) WITH CHECK (tenant_id = app_tenant_id())', t);
  END LOOP;
END $$;

ALTER TABLE couriers
  ADD CONSTRAINT couriers_user_fkey FOREIGN KEY (tenant_id, user_id) REFERENCES users (tenant_id, id) ON DELETE RESTRICT,
  ADD CONSTRAINT couriers_city_fkey FOREIGN KEY (tenant_id, city_id) REFERENCES cities (tenant_id, id) ON DELETE RESTRICT,
  ADD CONSTRAINT courier_nin_last4 CHECK (nin_last4 ~ '^[0-9]{4}$'),
  ADD CONSTRAINT courier_bank_last4 CHECK (bank_account_last4 ~ '^[0-9]{4}$'),
  ADD CONSTRAINT courier_float_cap CHECK (cash_float_cap_kobo IS NULL OR cash_float_cap_kobo >= 0),
  ADD CONSTRAINT courier_online_needs_approval CHECK (NOT online OR status = 'approved'),
  ADD CONSTRAINT courier_name_not_blank CHECK (length(btrim(full_name)) > 1);
CREATE INDEX couriers_last_location_gist ON couriers USING GIST (last_location);

ALTER TABLE deliveries
  ADD CONSTRAINT deliveries_order_fkey FOREIGN KEY (tenant_id, order_id) REFERENCES orders (tenant_id, id) ON DELETE RESTRICT,
  ADD CONSTRAINT deliveries_branch_fkey FOREIGN KEY (tenant_id, branch_id) REFERENCES merchant_branches (tenant_id, id) ON DELETE RESTRICT,
  ADD CONSTRAINT delivery_codes CHECK (pickup_code ~ '^[0-9]{4}$' AND dropoff_code ~ '^[0-9]{4}$'),
  ADD CONSTRAINT delivery_amounts CHECK (cod_amount_kobo >= 0 AND earning_kobo >= 0 AND tip_kobo >= 0 AND failed_offers >= 0),
  -- A courier is attached exactly while the job is theirs.
  ADD CONSTRAINT delivery_courier_matches_status CHECK (
    (status IN ('COURIER_ASSIGNMENT_PENDING', 'CANCELLED') AND courier_id IS NULL)
    OR (status NOT IN ('COURIER_ASSIGNMENT_PENDING', 'CANCELLED') AND courier_id IS NOT NULL));

ALTER TABLE delivery_offers
  ADD CONSTRAINT offer_numbers CHECK (eta_s >= 0 AND distance_m >= 0 AND expires_at > created_at);
-- Sequential dispatch: at most one live offer per delivery, and a courier sees one offer at a time.
CREATE UNIQUE INDEX delivery_offers_one_pending_per_delivery ON delivery_offers (tenant_id, delivery_id) WHERE status = 'pending';
CREATE UNIQUE INDEX delivery_offers_one_pending_per_courier ON delivery_offers (tenant_id, courier_id) WHERE status = 'pending';
-- At most one accepted offer per delivery assignment round is enforced by the delivery row lock; this
-- stops two accepted offers for the same courier and delivery.
CREATE UNIQUE INDEX delivery_offers_one_accept ON delivery_offers (tenant_id, delivery_id, courier_id) WHERE status = 'accepted';

ALTER TABLE courier_locations
  ADD CONSTRAINT courier_locations_courier_fkey FOREIGN KEY (tenant_id, courier_id) REFERENCES couriers (tenant_id, id) ON DELETE RESTRICT,
  ADD CONSTRAINT courier_location_values CHECK ((accuracy_m IS NULL OR accuracy_m >= 0) AND (heading IS NULL OR heading BETWEEN 0 AND 359) AND (speed_kmh IS NULL OR speed_kmh >= 0));

ALTER TABLE dispatch_settings
  ADD CONSTRAINT dispatch_settings_tenant_fkey FOREIGN KEY (tenant_id) REFERENCES tenants (id) ON DELETE RESTRICT,
  ADD CONSTRAINT dispatch_settings_values CHECK (
    offer_timeout_s BETWEEN 10 AND 300 AND base_radius_m BETWEEN 500 AND 50000 AND max_active_jobs BETWEEN 1 AND 5
    AND location_fresh_s BETWEEN 15 AND 900 AND alert_after_offers BETWEEN 1 AND 100 AND cash_float_cap_kobo >= 0
    AND courier_base_kobo >= 0 AND courier_per_km_kobo >= 0 AND courier_per_min_kobo >= 0 AND courier_min_kobo >= 0
    AND commission_bps BETWEEN 0 AND 10000 AND commission_vat_bps BETWEEN 0 AND 10000);

ALTER TABLE cash_remittances
  ADD CONSTRAINT cash_remittances_courier_fkey FOREIGN KEY (tenant_id, courier_id) REFERENCES couriers (tenant_id, id) ON DELETE RESTRICT,
  ADD CONSTRAINT cash_remittance_amount CHECK (amount_kobo > 0),
  ADD CONSTRAINT cash_remittance_method CHECK (method IN ('bank_transfer', 'cash_office', 'pos'));

-- Evidence: delivery history and remittances are append-only; offers and deliveries are never deleted.
REVOKE UPDATE, DELETE, TRUNCATE ON delivery_status_history, cash_remittances FROM trekk_app, trekk_platform;
REVOKE DELETE, TRUNCATE ON deliveries, delivery_offers, couriers FROM trekk_app, trekk_platform;
