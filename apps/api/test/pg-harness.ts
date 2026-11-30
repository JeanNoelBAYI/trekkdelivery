import { PGlite } from '@electric-sql/pglite';
import { citext } from '@electric-sql/pglite/contrib/citext';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PrismaPGlite } from 'pglite-prisma-adapter';
import { Db } from '../src/db/db';
import { PrismaClient } from '../src/generated/prisma/client';

/** A fresh in-process Postgres 17 with every migration applied. */
export async function migratedPglite(): Promise<PGlite> {
  const pg = new PGlite({ extensions: { citext, pgcrypto } });
  const dir = join(__dirname, '..', 'prisma', 'migrations');
  for (const m of readdirSync(dir).filter((d) => /^\d{14}_/.test(d)).sort()) {
    await pg.exec(readFileSync(join(dir, m, 'migration.sql'), 'utf8'));
  }
  return pg;
}

/**
 * Prisma over PGlite. The connection stays superuser, as the local Docker database does, so
 * these tests prove that `Db.inTenant` itself enforces RLS (SET LOCAL ROLE trekk_app).
 */
export async function dbAsApp(pg: PGlite): Promise<Db> {
  return new Db(new PrismaClient({ adapter: new PrismaPGlite(pg) }));
}
