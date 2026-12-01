import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../generated/prisma/client';
import { RequestContextStore } from '../common/request-context';

/** Injection token for the shared Db (modules that query Postgres directly: geo, catalogue, orders). */
export const DB = Symbol('DB');

export type Tx = Parameters<Parameters<PrismaClient['$transaction']>[0]>[0];

/**
 * All tenant data goes through `inTenant`: one transaction that first sets `app.tenant_id`,
 * so Postgres RLS scopes every statement inside it. There is deliberately no other way to
 * reach tenant tables from module code.
 */
export class Db {
  constructor(readonly client: PrismaClient) {}

  static connect(databaseUrl: string): Db {
    return new Db(new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl, max: 10 }) }));
  }

  inTenant<T>(fn: (tx: Tx) => Promise<T>, tenantId: string = RequestContextStore.requireTenant().id): Promise<T> {
    return this.client.$transaction(async (tx) => {
      // Drop to the RLS-bound role even if the pool logged in as a privileged user (superusers bypass RLS).
      await tx.$executeRawUnsafe('SET LOCAL ROLE trekk_app');
      await tx.$queryRaw`SELECT set_config('app.tenant_id', ${tenantId}, true)`;
      return fn(tx);
    });
  }

  disconnect(): Promise<void> {
    return this.client.$disconnect();
  }
}
