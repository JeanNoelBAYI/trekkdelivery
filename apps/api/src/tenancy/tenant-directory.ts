import type { TenantRef } from '../common/request-context';

/**
 * Looks tenants up by slug (mobile builds send X-Tenant) or by host (web domains).
 * The Postgres implementation caches in Redis with invalidation on tenant updates.
 */
export interface TenantDirectory {
  findBySlug(slug: string): Promise<TenantRef | null>;
  findByHost(host: string): Promise<TenantRef | null>;
  /** Display data for the public tenant profile. */
  profile(tenantId: string): Promise<{ name: string; branding: unknown } | null>;
}

export const TENANT_DIRECTORY = Symbol('TENANT_DIRECTORY');

export const TENANT_SLUG = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;
