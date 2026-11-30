-- Sessions: absolute lifetime per login and the authentication level it was established with.
ALTER TABLE sessions
  ADD COLUMN family_expires_at TIMESTAMPTZ(3),
  ADD COLUMN auth_level VARCHAR(10) NOT NULL DEFAULT 'otp';
UPDATE sessions SET family_expires_at = expires_at WHERE family_expires_at IS NULL;
ALTER TABLE sessions ALTER COLUMN family_expires_at SET NOT NULL;
ALTER TABLE sessions ADD CONSTRAINT sessions_auth_level CHECK (auth_level IN ('otp', 'password', 'mfa'));
ALTER TABLE sessions ADD CONSTRAINT sessions_expiry_within_family CHECK (expires_at <= family_expires_at);
