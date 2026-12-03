import { defineConfig } from 'prisma/config';

/**
 * Prisma 7: the connection URL lives here, not in schema.prisma. `generate` and `migrate diff` need no database,
 * so a placeholder keeps them working when nothing is set. On AWS the migration task receives the connection in
 * parts (host, user and password from the RDS-managed secret) and verifies the server with the RDS CA bundle
 * baked into the image (infra/docker/api.Dockerfile).
 */
function databaseUrl(): string {
  const e = process.env;
  if (e.DATABASE_URL) return e.DATABASE_URL;
  if (e.DB_HOST && e.DB_USER && e.DB_PASSWORD) {
    const tls = e.RDS_CA_FILE ? `?sslmode=require&sslaccept=strict&sslcert=${encodeURIComponent(e.RDS_CA_FILE)}` : '?sslmode=require';
    return `postgresql://${encodeURIComponent(e.DB_USER)}:${encodeURIComponent(e.DB_PASSWORD)}@${e.DB_HOST}:${e.DB_PORT ?? '5432'}/${e.DB_NAME ?? 'trekk'}${tls}`;
  }
  return 'postgresql://unset:unset@localhost:5432/unset';
}

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: { path: 'prisma/migrations' },
  datasource: {
    url: databaseUrl(),
    // Drift check (scripts/check-migration-drift.mjs): migrations replayed here, compared with schema.prisma.
    ...(process.env.SHADOW_DATABASE_URL ? { shadowDatabaseUrl: process.env.SHADOW_DATABASE_URL } : {}),
  },
});
