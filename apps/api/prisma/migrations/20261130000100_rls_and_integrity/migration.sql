-- Phase 2a: tenant isolation, append-only audit, constraints Prisma cannot express.
-- Executed against real Postgres in test/rls.test.ts (PGlite) until Docker is available.

-- ───────────── Database roles ─────────────
-- trekk_app:      what the API connects as. Subject to RLS. Cannot alter or delete audit rows.
-- trekk_platform: Platform Console and cross-tenant jobs (settlement runs, billing). BYPASSRLS, audited in app.
-- Passwords are set by infrastructure (Secrets Manager), never in migrations.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'trekk_app') THEN
    CREATE ROLE trekk_app NOLOGIN NOBYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'trekk_platform') THEN
    CREATE ROLE trekk_platform NOLOGIN BYPASSRLS;
  END IF;
END $$;

GRANT USAGE ON SCHEMA public TO trekk_app, trekk_platform;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO trekk_app, trekk_platform;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO trekk_app, trekk_platform;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO trekk_app, trekk_platform;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO trekk_app, trekk_platform;

-- Platform-level tables: tenants may read reference data but never change it.
REVOKE INSERT, UPDATE, DELETE ON tenants, tenant_domains, permissions FROM trekk_app;

-- ───────────── Tenant context ─────────────
-- The API runs `SELECT set_config('app.tenant_id', $1, true)` at the start of every transaction.
-- Unset → NULL → every policy below matches nothing (fail closed).
CREATE OR REPLACE FUNCTION app_tenant_id() RETURNS uuid
  LANGUAGE sql STABLE
  AS $$ SELECT nullif(current_setting('app.tenant_id', true), '')::uuid $$;

-- ───────────── Row-Level Security ─────────────
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'tenant_secrets', 'users', 'staff_profiles', 'sessions', 'otp_challenges', 'devices',
    'role_assignments', 'outbox_events', 'idempotency_keys'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (tenant_id = app_tenant_id()) WITH CHECK (tenant_id = app_tenant_id())', t);
  END LOOP;
END $$;

-- Secrets: the API may write them and see metadata, but the ciphertext is readable only through the
-- platform role (KMS decrypt path), so a SQL injection in tenant code cannot exfiltrate provider keys.
REVOKE SELECT ON tenant_secrets FROM trekk_app;
GRANT SELECT (id, tenant_id, provider, key_version, last_verified_at, updated_at) ON tenant_secrets TO trekk_app;

-- Roles: system roles (tenant_id NULL) are visible to everyone and writable by no tenant.
ALTER TABLE roles ENABLE ROW LEVEL SECURITY;
ALTER TABLE roles FORCE ROW LEVEL SECURITY;
CREATE POLICY roles_read ON roles FOR SELECT USING (tenant_id IS NULL OR tenant_id = app_tenant_id());
CREATE POLICY roles_write ON roles FOR ALL USING (tenant_id = app_tenant_id()) WITH CHECK (tenant_id = app_tenant_id());

ALTER TABLE role_permissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE role_permissions FORCE ROW LEVEL SECURITY;
CREATE POLICY rp_read ON role_permissions FOR SELECT
  USING (EXISTS (SELECT 1 FROM roles r WHERE r.id = role_id));
CREATE POLICY rp_write ON role_permissions FOR ALL
  USING (EXISTS (SELECT 1 FROM roles r WHERE r.id = role_id AND r.tenant_id = app_tenant_id()))
  WITH CHECK (EXISTS (SELECT 1 FROM roles r WHERE r.id = role_id AND r.tenant_id = app_tenant_id()));

-- A tenant can only assign roles that are its own or built-in.
CREATE OR REPLACE FUNCTION check_role_assignment() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM roles r WHERE r.id = NEW.role_id AND (r.tenant_id IS NULL OR r.tenant_id = NEW.tenant_id)) THEN
    RAISE EXCEPTION 'role % does not belong to tenant %', NEW.role_id, NEW.tenant_id USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER role_assignment_tenant BEFORE INSERT OR UPDATE ON role_assignments
  FOR EACH ROW EXECUTE FUNCTION check_role_assignment();

-- Settings and flags: platform rows (scope_id NULL) readable by all; tenant-scoped rows filtered in the
-- config service by scope chain. Writes go through the platform role or the tenant config module.
-- (Scope rows below tenant level reference cities/zones/merchants added in later phases.)

-- ───────────── Uniqueness Prisma cannot express ─────────────
CREATE UNIQUE INDEX roles_tenant_key ON roles (tenant_id, key) NULLS NOT DISTINCT;
CREATE UNIQUE INDEX settings_scope_key ON settings (key, scope, scope_id) NULLS NOT DISTINCT;
CREATE UNIQUE INDEX feature_flags_scope_key ON feature_flags (key, scope, scope_id) NULLS NOT DISTINCT;
CREATE UNIQUE INDEX role_assignments_unique ON role_assignments (tenant_id, user_id, role_id, scope_id) NULLS NOT DISTINCT;

-- Users need at least one way to sign in; emails and phones have sane shapes.
ALTER TABLE users ADD CONSTRAINT users_has_identifier CHECK (phone_e164 IS NOT NULL OR email IS NOT NULL);
ALTER TABLE users ADD CONSTRAINT users_phone_e164 CHECK (phone_e164 IS NULL OR phone_e164 ~ '^\+[1-9][0-9]{7,14}$');
ALTER TABLE tenants ADD CONSTRAINT tenants_slug_format CHECK (slug ~ '^[a-z0-9]([a-z0-9-]{0,38}[a-z0-9])?$');
ALTER TABLE otp_challenges ADD CONSTRAINT otp_attempts_range CHECK (attempts BETWEEN 0 AND 10);
ALTER TABLE outbox_events ADD CONSTRAINT outbox_version_positive CHECK (version > 0);

-- Hot paths.
CREATE INDEX outbox_unpublished ON outbox_events (occurred_at) WHERE published_at IS NULL;
CREATE INDEX sessions_live_family ON sessions (family_id) WHERE revoked_at IS NULL;

-- ───────────── Append-only, hash-chained audit log ─────────────
ALTER TABLE audit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_logs FORCE ROW LEVEL SECURITY;
CREATE POLICY audit_read ON audit_logs FOR SELECT USING (tenant_id = app_tenant_id());
CREATE POLICY audit_insert ON audit_logs FOR INSERT WITH CHECK (tenant_id = app_tenant_id());
REVOKE UPDATE, DELETE, TRUNCATE ON audit_logs FROM trekk_app, trekk_platform;

-- Each row's hash covers its content and the previous row's hash for the same tenant, so editing or
-- removing any row (even by a superuser bypassing the trigger) breaks the chain from that point on.
CREATE OR REPLACE FUNCTION audit_chain() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE prev bytea;
BEGIN
  -- Serialise inserts per tenant so two concurrent rows cannot share a predecessor.
  PERFORM pg_advisory_xact_lock(hashtextextended('audit:' || coalesce(NEW.tenant_id::text, 'platform'), 0));
  SELECT a.hash INTO prev FROM audit_logs a
    WHERE a.tenant_id IS NOT DISTINCT FROM NEW.tenant_id ORDER BY a.id DESC LIMIT 1;
  NEW.created_at := coalesce(NEW.created_at, now());
  NEW.prev_hash := prev;
  NEW.hash := digest(
    coalesce(encode(prev, 'hex'), '') || '|' || coalesce(NEW.tenant_id::text, '') || '|' ||
    coalesce(NEW.actor_id::text, '') || '|' || NEW.actor_type || '|' || NEW.action || '|' ||
    NEW.entity_type || '|' || coalesce(NEW.entity_id, '') || '|' ||
    coalesce(NEW.before::text, '') || '|' || coalesce(NEW.after::text, '') || '|' ||
    coalesce(NEW.reason, '') || '|' || to_char(NEW.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS'),
    'sha256');
  RETURN NEW;
END $$;
CREATE TRIGGER audit_chain BEFORE INSERT ON audit_logs FOR EACH ROW EXECUTE FUNCTION audit_chain();

CREATE OR REPLACE FUNCTION audit_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit_logs is append-only' USING ERRCODE = 'insufficient_privilege';
END $$;
CREATE TRIGGER audit_no_update BEFORE UPDATE OR DELETE ON audit_logs FOR EACH ROW EXECUTE FUNCTION audit_immutable();
