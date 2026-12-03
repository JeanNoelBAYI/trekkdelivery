import { defineConfig } from 'prisma/config';

// Prisma 7: the connection URL lives here, not in schema.prisma. `generate` and `migrate diff`
// do not need a database, so a placeholder keeps them working when DATABASE_URL is unset.
export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: { path: 'prisma/migrations' },
  datasource: {
    url: process.env.DATABASE_URL ?? 'postgresql://unset:unset@localhost:5432/unset',
    // Drift check (scripts/check-migration-drift): migrations replayed here, compared with schema.prisma.
    ...(process.env.SHADOW_DATABASE_URL ? { shadowDatabaseUrl: process.env.SHADOW_DATABASE_URL } : {}),
  },
});
