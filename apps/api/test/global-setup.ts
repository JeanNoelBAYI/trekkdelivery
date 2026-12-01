/**
 * Builds one migrated PGlite data directory (Postgres + PostGIS in WASM) and hands its path to every
 * test file, which then starts from a copy in ~2 s instead of loading PostGIS and replaying every
 * migration itself (~15 s each). The snapshot is cached under node_modules/.cache, keyed by the
 * migrations and the engine versions, so it is rebuilt only when one of them changes.
 * Not used when TEST_DATABASE_URL points at a real server.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TestProject } from 'vitest/node';
import { migrations, newPglite } from './pglite';

declare module 'vitest' {
  export interface ProvidedContext {
    pgliteSnapshot: string | null;
  }
}

export default async function setup(project: TestProject) {
  if (process.env.TEST_DATABASE_URL) {
    project.provide('pgliteSnapshot', null);
    return;
  }
  const root = join(__dirname, '..');
  const versions = ['@electric-sql/pglite', '@electric-sql/pglite-postgis']
    .map((p) => (JSON.parse(readFileSync(join(root, 'node_modules', p, 'package.json'), 'utf8')) as { version: string }).version);
  const key = createHash('sha256').update(versions.join('|')).update(migrations().join('\n--\n')).digest('hex').slice(0, 16);
  const dir = join(root, 'node_modules', '.cache', 'trekk-pglite');
  const file = join(dir, `${key}.tar.gz`);
  if (!existsSync(file)) {
    mkdirSync(dir, { recursive: true });
    const pgl = await newPglite();
    for (const sql of migrations()) await pgl.exec(sql);
    const dump = await pgl.dumpDataDir('gzip');
    await pgl.close();
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, Buffer.from(await dump.arrayBuffer()));
    renameSync(tmp, file);
  }
  project.provide('pgliteSnapshot', file);
}
