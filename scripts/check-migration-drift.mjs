#!/usr/bin/env node
/**
 * Drift check: replays every migration into a scratch database and compares the result with schema.prisma.
 * Only DROP CONSTRAINT / DROP INDEX lines are expected (hand-written RLS-era objects Prisma cannot express:
 * composite foreign keys, GIST and partial indexes). Anything else means the Prisma schema and the
 * migrations disagree. Needs Docker Postgres: SHADOW_DATABASE_URL points at an empty database.
 */
import { execFileSync } from 'node:child_process';

const out = execFileSync('npx', ['prisma', 'migrate', 'diff', '--from-migrations', 'prisma/migrations', '--to-schema', 'prisma/schema.prisma', '--script'],
  { cwd: new URL('../apps/api/', import.meta.url), encoding: 'utf8', shell: true, stdio: ['ignore', 'pipe', 'inherit'] });
const lines = out.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('--'));
const unexpected = lines.filter((l) => !/^ALTER TABLE "[a-z_]+" DROP CONSTRAINT "[a-z_]+";$/.test(l) && !/^DROP INDEX "[a-z_]+";$/.test(l));
console.log(`migration drift: ${lines.length} hand-written objects outside Prisma's model, ${unexpected.length} unexpected differences`);
if (unexpected.length) { console.log(unexpected.join('\n')); process.exit(1); }
