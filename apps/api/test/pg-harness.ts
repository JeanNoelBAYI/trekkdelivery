import { PGlite } from '@electric-sql/pglite';
import { citext } from '@electric-sql/pglite/contrib/citext';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomBytes } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';
import { PrismaPGlite } from 'pglite-prisma-adapter';
import { Db } from '../src/db/db';
import { PrismaClient } from '../src/generated/prisma/client';

export type Query = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<{ rows: T[]; affectedRows: number }>;

/** A freshly migrated database. Statements run as the owner (superuser) unless a test switches role. */
export interface TestDatabase {
  readonly engine: 'pglite' | 'postgres';
  exec(sql: string): Promise<void>;
  query: Query;
  /** One transaction on one connection (BEGIN … COMMIT, ROLLBACK on error). */
  transaction<T>(fn: (q: Query) => Promise<T>): Promise<T>;
  /** Prisma-backed Db on the same database. */
  db(): Db;
  close(): Promise<void>;
}

function migrations(): string[] {
  const dir = join(__dirname, '..', 'prisma', 'migrations');
  return readdirSync(dir).filter((d) => /^\d{14}_/.test(d)).sort().map((m) => readFileSync(join(dir, m, 'migration.sql'), 'utf8'));
}

/**
 * TEST_DATABASE_URL set (e.g. the local Docker Postgres): a new, uniquely named database is
 * created on that server for this test file and dropped afterwards. Real connections, real
 * concurrency. Otherwise: PGlite (Postgres 17 in WASM, single connection), so tests run anywhere.
 */
export async function testDatabase(): Promise<TestDatabase> {
  const url = process.env.TEST_DATABASE_URL;
  return url ? realPostgres(url) : pglite();
}

async function pglite(): Promise<TestDatabase> {
  const pgl = new PGlite({ extensions: { citext, pgcrypto } });
  for (const sql of migrations()) await pgl.exec(sql);
  let prisma: PrismaClient | undefined;
  const wrap = (q: Pick<PGlite, 'query'>): Query => async (sql, params) => {
    const r = await q.query(sql, params as unknown[]);
    return { rows: r.rows as never[], affectedRows: r.affectedRows ?? 0 };
  };
  return {
    engine: 'pglite',
    exec: async (sql) => { await pgl.exec(sql); },
    query: wrap(pgl),
    transaction: (fn) => pgl.transaction((tx) => fn(wrap(tx))),
    db: () => new Db((prisma ??= new PrismaClient({ adapter: new PrismaPGlite(pgl) }))),
    close: async () => { await prisma?.$disconnect(); await pgl.close(); },
  };
}

async function realPostgres(adminUrl: string): Promise<TestDatabase> {
  const name = `trekk_test_${randomBytes(5).toString('hex')}`;
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  const u = new URL(adminUrl);
  u.pathname = `/${name}`;
  const pool = new pg.Pool({ connectionString: u.toString(), max: 10 });
  for (const sql of migrations()) await pool.query(sql);
  let prisma: PrismaClient | undefined;
  const wrap = (c: pg.Pool | pg.PoolClient): Query => async (sql, params) => {
    const r = await c.query(sql, params as unknown[]);
    return { rows: r.rows as never[], affectedRows: r.rowCount ?? 0 };
  };
  return {
    engine: 'postgres',
    exec: async (sql) => { await pool.query(sql); },
    query: wrap(pool),
    transaction: async (fn) => {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        const out = await fn(wrap(c));
        await c.query('COMMIT');
        return out;
      } catch (e) {
        await c.query('ROLLBACK');
        throw e;
      } finally {
        c.release();
      }
    },
    db: () => new Db((prisma ??= new PrismaClient({ adapter: new PrismaPg({ connectionString: u.toString(), max: 10 }) }))),
    close: async () => {
      await prisma?.$disconnect();
      await pool.end();
      await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await admin.end();
    },
  };
}
