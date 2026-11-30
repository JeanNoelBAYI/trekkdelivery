import { AsyncLocalStorage } from 'node:async_hooks';

export type TenantStatus = 'onboarding' | 'active' | 'suspended';

export interface TenantRef {
  readonly id: string;
  readonly slug: string;
  readonly status: TenantStatus;
}

export interface Principal {
  readonly userId: string;
  readonly tenantId: string;
  readonly sessionId: string;
  readonly roles: readonly string[];
  /** Expanded from roles when the token is issued. Checked by the permission guard. */
  readonly permissions: ReadonlySet<string>;
  /** Merchants this user may act for (resource scoping). */
  readonly merchantIds: readonly string[];
  readonly courierId?: string;
}

export interface RequestContext {
  readonly requestId: string;
  /** Client IP (first hop after the trusted load balancer). */
  readonly ip?: string;
  readonly userAgent?: string;
  tenant?: TenantRef;
  principal?: Principal;
}

const storage = new AsyncLocalStorage<RequestContext>();

/**
 * Per-request context. The database layer reads `tenant.id` from here to set
 * `app.tenant_id` for Row-Level Security on every transaction.
 */
export const RequestContextStore = {
  run<T>(ctx: RequestContext, fn: () => T): T {
    return storage.run(ctx, fn);
  },
  get(): RequestContext | undefined {
    return storage.getStore();
  },
  require(): RequestContext {
    const ctx = storage.getStore();
    if (!ctx) throw new Error('No request context: called outside a request scope');
    return ctx;
  },
  requireTenant(): TenantRef {
    const tenant = storage.getStore()?.tenant;
    if (!tenant) throw new Error('No tenant in request context');
    return tenant;
  },
};
