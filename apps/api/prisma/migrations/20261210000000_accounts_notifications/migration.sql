-- Phase 8: email links (staff invites, password reset) and the notification log (push, SMS, email).

CREATE TYPE "AuthTokenPurpose" AS ENUM ('invite', 'password_reset');
CREATE TYPE "NotificationChannel" AS ENUM ('push', 'sms', 'email');
CREATE TYPE "NotificationStatus" AS ENUM ('sent', 'failed', 'skipped');

CREATE TABLE "auth_tokens" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "purpose" "AuthTokenPurpose" NOT NULL,
    "token_hash" VARCHAR(64) NOT NULL,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "used_at" TIMESTAMPTZ(3),
    "created_by" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "auth_tokens_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "auth_tokens_token_hash_key" ON "auth_tokens"("token_hash");
CREATE INDEX "auth_tokens_tenant_id_user_id_purpose_idx" ON "auth_tokens"("tenant_id", "user_id", "purpose");
ALTER TABLE "auth_tokens" ADD CONSTRAINT "auth_tokens_tenant_id_user_id_fkey" FOREIGN KEY ("tenant_id", "user_id") REFERENCES "users"("tenant_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "notifications" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "event_id" UUID,
    "channel" "NotificationChannel" NOT NULL,
    "kind" VARCHAR(60) NOT NULL,
    "title" VARCHAR(120) NOT NULL,
    "body" VARCHAR(400) NOT NULL,
    "status" "NotificationStatus" NOT NULL,
    "error" VARCHAR(300),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "notifications_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "notifications_tenant_id_user_id_created_at_idx" ON "notifications"("tenant_id", "user_id", "created_at");
-- One notification per event, person and channel: a re-published outbox event never notifies twice.
CREATE UNIQUE INDEX "notifications_tenant_id_event_id_user_id_channel_key" ON "notifications"("tenant_id", "event_id", "user_id", "channel");
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_tenant_id_user_id_fkey" FOREIGN KEY ("tenant_id", "user_id") REFERENCES "users"("tenant_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- ═════════════ Hand-written ═════════════
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['auth_tokens', 'notifications'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = app_tenant_id()) WITH CHECK (tenant_id = app_tenant_id())', t);
  END LOOP;
END $$;

ALTER TABLE auth_tokens ADD CONSTRAINT auth_token_expiry CHECK (expires_at > created_at);
-- Tokens are spent, never deleted by the API (an audit trail of who was invited and when).
REVOKE DELETE, TRUNCATE ON auth_tokens, notifications FROM trekk_app;
