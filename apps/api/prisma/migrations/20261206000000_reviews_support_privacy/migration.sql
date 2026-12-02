-- Phase 4: reviews, support tickets, marketing consent, account erasure. Generated part first, hand-written part at the end.

-- CreateEnum
CREATE TYPE "ReviewTarget" AS ENUM ('merchant', 'courier');

-- CreateEnum
CREATE TYPE "TicketCategory" AS ENUM ('order_issue', 'missing_or_wrong_item', 'payment', 'refund', 'account', 'other');

-- CreateEnum
CREATE TYPE "TicketStatus" AS ENUM ('open', 'waiting_on_customer', 'resolved', 'closed');

-- AlterTable
ALTER TABLE "users" ADD COLUMN     "marketing_opt_in" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "marketing_opt_in_at" TIMESTAMPTZ(3);

-- CreateTable
CREATE TABLE "reviews" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "order_id" UUID NOT NULL,
    "author_id" UUID NOT NULL,
    "target_type" "ReviewTarget" NOT NULL,
    "target_id" UUID NOT NULL,
    "rating" SMALLINT NOT NULL,
    "comment" VARCHAR(1000),
    "hidden" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "reviews_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "support_tickets" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "requester_id" UUID NOT NULL,
    "order_id" UUID,
    "category" "TicketCategory" NOT NULL,
    "status" "TicketStatus" NOT NULL DEFAULT 'open',
    "subject" VARCHAR(120) NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "support_tickets_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ticket_messages" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "ticket_id" UUID NOT NULL,
    "author_id" UUID NOT NULL,
    "author_role" VARCHAR(20) NOT NULL,
    "body" VARCHAR(4000) NOT NULL,
    "internal" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ticket_messages_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "reviews_tenant_id_target_type_target_id_created_at_idx" ON "reviews"("tenant_id", "target_type", "target_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "reviews_tenant_id_order_id_target_type_key" ON "reviews"("tenant_id", "order_id", "target_type");

-- CreateIndex
CREATE INDEX "support_tickets_tenant_id_requester_id_created_at_idx" ON "support_tickets"("tenant_id", "requester_id", "created_at");

-- CreateIndex
CREATE INDEX "support_tickets_tenant_id_status_created_at_idx" ON "support_tickets"("tenant_id", "status", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "support_tickets_tenant_id_id_key" ON "support_tickets"("tenant_id", "id");

-- CreateIndex
CREATE INDEX "ticket_messages_tenant_id_ticket_id_created_at_idx" ON "ticket_messages"("tenant_id", "ticket_id", "created_at");

-- AddForeignKey
ALTER TABLE "reviews" ADD CONSTRAINT "reviews_tenant_id_order_id_fkey" FOREIGN KEY ("tenant_id", "order_id") REFERENCES "orders"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "reviews" ADD CONSTRAINT "reviews_tenant_id_author_id_fkey" FOREIGN KEY ("tenant_id", "author_id") REFERENCES "users"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "support_tickets" ADD CONSTRAINT "support_tickets_tenant_id_requester_id_fkey" FOREIGN KEY ("tenant_id", "requester_id") REFERENCES "users"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "support_tickets" ADD CONSTRAINT "support_tickets_tenant_id_order_id_fkey" FOREIGN KEY ("tenant_id", "order_id") REFERENCES "orders"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ticket_messages" ADD CONSTRAINT "ticket_messages_tenant_id_ticket_id_fkey" FOREIGN KEY ("tenant_id", "ticket_id") REFERENCES "support_tickets"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- ═════════════ Hand-written: isolation, integrity, append-only, erasure ═════════════

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['reviews', 'support_tickets', 'ticket_messages'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (tenant_id = app_tenant_id()) WITH CHECK (tenant_id = app_tenant_id())', t);
  END LOOP;
END $$;

ALTER TABLE reviews
  ADD CONSTRAINT review_rating CHECK (rating BETWEEN 1 AND 5),
  ADD CONSTRAINT review_comment_not_blank CHECK (comment IS NULL OR length(btrim(comment)) > 0);
ALTER TABLE support_tickets
  ADD CONSTRAINT ticket_subject_not_blank CHECK (length(btrim(subject)) > 0);
ALTER TABLE ticket_messages
  ADD CONSTRAINT ticket_message_role CHECK (author_role IN ('customer', 'merchant', 'courier', 'staff')),
  ADD CONSTRAINT ticket_message_not_blank CHECK (length(btrim(body)) > 0),
  ADD CONSTRAINT ticket_message_internal_staff CHECK (NOT internal OR author_role = 'staff'),
  ADD CONSTRAINT ticket_messages_author_fkey FOREIGN KEY (tenant_id, author_id) REFERENCES users (tenant_id, id) ON DELETE RESTRICT;

-- Support history is evidence: messages are never edited or deleted; tickets are never deleted.
REVOKE UPDATE, DELETE, TRUNCATE ON ticket_messages FROM trekk_app, trekk_platform;
REVOKE DELETE, TRUNCATE ON support_tickets, reviews FROM trekk_app, trekk_platform;

-- ───────────── Account erasure (NDPA right to erasure) ─────────────
-- An erased account keeps its row (orders point at it) but has no phone or email any more.
ALTER TABLE users DROP CONSTRAINT users_has_identifier;
ALTER TABLE users ADD CONSTRAINT users_has_identifier CHECK (phone_e164 IS NOT NULL OR email IS NOT NULL OR status = 'deleted');

-- Orders, payments and the ledger are kept 7 years for tax and accounting (docs/03 §3), so the
-- account is pseudonymised instead of deleted: identity columns cleared, saved addresses and
-- logins removed, and the delivery address inside orders and quotes reduced to its zone and a
-- ~1 km grid point. Quotes are otherwise immutable; the trigger lets this function (and only
-- while it runs) replace the address inside the breakdown.

CREATE OR REPLACE FUNCTION quote_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('app.erasing', true) = 'on'
     AND (to_jsonb(NEW) - 'breakdown') = (to_jsonb(OLD) - 'breakdown') THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'price_quotes rows are immutable' USING ERRCODE = 'insufficient_privilege';
END $$;

CREATE OR REPLACE FUNCTION erased_address(a jsonb) RETURNS jsonb LANGUAGE sql IMMUTABLE AS $$
  SELECT jsonb_strip_nulls(jsonb_build_object(
    'id', a->'id',
    'label', 'Deleted',
    'formatted', 'Address removed (account deleted)',
    'landmark', NULL, 'instructions', NULL,
    'lat', round((a->>'lat')::numeric, 2), 'lng', round((a->>'lng')::numeric, 2),
    'zone', a->'zone',
    'erased', true))
$$;

CREATE OR REPLACE FUNCTION erase_customer(p_user uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE tid uuid := app_tenant_id();
BEGIN
  IF tid IS NULL OR NOT EXISTS (SELECT 1 FROM users WHERE id = p_user AND tenant_id = tid) THEN
    RAISE EXCEPTION 'erase_customer: no such user in this tenant' USING ERRCODE = 'no_data_found';
  END IF;
  PERFORM set_config('app.erasing', 'on', true);

  UPDATE users SET phone_e164 = NULL, email = NULL, password_hash = NULL, display_name = NULL,
         phone_verified_at = NULL, email_verified_at = NULL, marketing_opt_in = false, marketing_opt_in_at = NULL,
         status = 'deleted', deleted_at = now()
   WHERE id = p_user AND tenant_id = tid;
  DELETE FROM sessions WHERE user_id = p_user AND tenant_id = tid;
  DELETE FROM devices WHERE user_id = p_user AND tenant_id = tid;
  DELETE FROM role_assignments WHERE user_id = p_user AND tenant_id = tid;
  DELETE FROM addresses WHERE user_id = p_user AND tenant_id = tid;
  UPDATE carts SET status = 'abandoned' WHERE user_id = p_user AND tenant_id = tid AND status IN ('active', 'checkout');

  UPDATE orders SET address = erased_address(address), instructions = NULL
   WHERE user_id = p_user AND tenant_id = tid AND NOT (address ? 'erased');
  UPDATE price_quotes SET breakdown = jsonb_set(breakdown, '{address}', erased_address(breakdown->'address'))
   WHERE user_id = p_user AND tenant_id = tid AND NOT (breakdown->'address' ? 'erased');
  UPDATE reviews SET comment = NULL WHERE author_id = p_user AND tenant_id = tid;

  PERFORM set_config('app.erasing', 'off', true);
END $$;

REVOKE ALL ON FUNCTION erase_customer(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION erase_customer(uuid) TO trekk_app;
