import { Problems } from '../common/problem';
import type { Principal } from '../common/request-context';
import type { Permission } from './permissions';

/**
 * Resource-level checks that run inside services, after the route permission passed.
 * RLS already guarantees tenant isolation; these guarantee ownership within a tenant.
 * They throw NOT_FOUND rather than FORBIDDEN so callers cannot probe for other people's ids.
 */
export const Policies = {
  ownsUserResource(p: Principal, ownerUserId: string): void {
    if (ownerUserId !== p.userId) throw Problems.notFound();
  },

  actsForMerchant(p: Principal, merchantId: string, bypass?: Permission): void {
    if (bypass && p.permissions.has(bypass)) return;
    if (!p.merchantIds.includes(merchantId)) throw Problems.notFound();
  },

  isCourier(p: Principal, courierId: string): void {
    if (p.courierId !== courierId) throw Problems.notFound();
  },
};
