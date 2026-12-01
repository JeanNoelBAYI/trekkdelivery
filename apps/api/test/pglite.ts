import { PGlite } from '@electric-sql/pglite';
import { citext } from '@electric-sql/pglite/contrib/citext';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';
import { postgis } from '@electric-sql/pglite-postgis';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/** Every migration's SQL, in order. */
export function migrations(): string[] {
  const dir = join(__dirname, '..', 'prisma', 'migrations');
  return readdirSync(dir).filter((d) => /^\d{14}_/.test(d)).sort().map((m) => readFileSync(join(dir, m, 'migration.sql'), 'utf8'));
}

/** In-process Postgres with the extensions the schema uses. `snapshot`: a dumped data directory to start from. */
export function newPglite(snapshot?: Blob): Promise<PGlite> {
  return PGlite.create({ extensions: { citext, pgcrypto, postgis }, ...(snapshot ? { loadDataDir: snapshot } : {}) });
}
