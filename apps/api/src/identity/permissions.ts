/**
 * Permission catalogue. Keys are seeded into the `permissions` table and are the only
 * strings accepted by @Can(). Adding an endpoint means picking (or adding) a key here.
 *
 * Naming: `<resource>.<action>[.<scope>]`. `.own` means the resource policy limits the
 * caller to rows they own (their orders, their merchant's branches, their deliveries).
 */
export const PERMISSIONS = {
  // Self-service (any signed-in user)
  'me.read': 'Read own profile',
  'me.update': 'Update own profile, addresses and devices',
  'me.delete': 'Request account deletion and data export (NDPA)',
  'session.manage.own': 'List and revoke own sessions',

  // Customer
  'cart.manage.own': 'Create and edit own carts, request quotes',
  'order.place': 'Check out and pay',
  'order.read.own': 'Read own orders and tracking',
  'order.cancel.own': 'Cancel own order within policy',
  'review.create.own': 'Review own delivered orders',
  'ticket.create.own': 'Open support tickets about own orders',

  // Courier
  'courier.availability.own': 'Go online or offline, choose zones',
  'courier.location.own': 'Send GPS updates',
  'delivery.offer.respond.own': 'Accept or decline delivery offers',
  'delivery.transition.own': 'Advance own deliveries (arrived, picked up, delivered)',
  'courier.earnings.read.own': 'Read own earnings, wallet and payouts',
  'courier.payout.request.own': 'Request a withdrawal',

  // Merchant
  'merchant.read.own': 'Read own merchant, branches and dashboard',
  'merchant.update.own': 'Edit store settings, hours, delivery radius',
  'catalog.manage.own': 'Manage categories, products, variants, options, stock',
  'order.read.merchant': 'Read orders for own branches',
  'order.transition.merchant': 'Accept, reject, prepare, mark ready',
  'merchant.finance.read.own': 'Read own sales, commissions and settlements',
  'merchant.staff.manage.own': 'Invite and remove own staff',

  // Tenant operations
  'order.read.any': 'Read any order in the tenant',
  'order.intervene': 'Cancel orders and force transitions with a reason',
  'dispatch.assign': 'Manually assign or reassign couriers',
  'ops.live.read': 'Live operations map and queues',
  'courier.read.any': 'Read courier profiles and performance',
  'courier.approve': 'Approve, reject, suspend and reactivate couriers',
  'merchant.read.any': 'Read any merchant',
  'merchant.approve': 'Approve, suspend and reactivate merchants',
  'ticket.manage': 'Work support tickets and disputes',
  'customer.read.any': 'Read customer accounts (PII access is audited)',

  // Tenant finance
  'refund.issue': 'Issue refunds (amount limit from role constraints)',
  'finance.read': 'Ledger, settlements, payouts and reconciliation reports',
  'settlement.run': 'Approve merchant settlements and courier payouts',
  'commission.manage': 'Set commission rules',

  // Tenant marketing
  'promotion.manage': 'Promo codes, campaigns, referrals',
  'notification.campaign.send': 'Send push, SMS and email campaigns',

  // Tenant super admin
  'staff.manage': 'Create staff accounts and assign roles',
  'role.manage': 'Create custom roles',
  'config.manage': 'Zones, pricing rules, fees, taxes, feature flags, settings',
  'integration.manage': 'Payment, SMS and map provider credentials',
  'audit.read': 'Read audit logs',

  // Platform console (SaaS owner; only on the platform tenant)
  'platform.tenants.manage': 'Create tenants, their first admin, suspend and reactivate them',
  'platform.read': 'Read tenants and platform-wide health',
} as const;

export type Permission = keyof typeof PERMISSIONS;

export const isPermission = (s: string): s is Permission => Object.hasOwn(PERMISSIONS, s);

const SELF: Permission[] = ['me.read', 'me.update', 'me.delete', 'session.manage.own'];
const OPS: Permission[] = [
  'order.read.any', 'order.intervene', 'dispatch.assign', 'ops.live.read',
  'courier.read.any', 'merchant.read.any', 'customer.read.any', 'ticket.manage',
];

/**
 * Built-in roles every tenant gets. Tenants can add custom roles from these permissions.
 * Staff roles (everything except customer/courier/merchant_*) require TOTP 2FA.
 */
export const SYSTEM_ROLES = {
  customer: [...SELF, 'cart.manage.own', 'order.place', 'order.read.own', 'order.cancel.own', 'review.create.own', 'ticket.create.own'],
  courier: [...SELF, 'courier.availability.own', 'courier.location.own', 'delivery.offer.respond.own',
    'delivery.transition.own', 'courier.earnings.read.own', 'courier.payout.request.own', 'ticket.create.own'],
  merchant_owner: [...SELF, 'merchant.read.own', 'merchant.update.own', 'catalog.manage.own', 'order.read.merchant',
    'order.transition.merchant', 'merchant.finance.read.own', 'merchant.staff.manage.own', 'ticket.create.own'],
  merchant_staff: [...SELF, 'merchant.read.own', 'catalog.manage.own', 'order.read.merchant', 'order.transition.merchant'],
  ops_agent: [...SELF, ...OPS],
  support_agent: [...SELF, 'order.read.any', 'customer.read.any', 'courier.read.any', 'merchant.read.any', 'ticket.manage', 'refund.issue'],
  finance_agent: [...SELF, 'order.read.any', 'merchant.read.any', 'courier.read.any', 'refund.issue', 'finance.read', 'settlement.run', 'commission.manage'],
  marketing_agent: [...SELF, 'promotion.manage', 'notification.campaign.send', 'merchant.read.any'],
  // Everything a tenant can do; platform permissions belong to the SaaS owner only.
  tenant_super_admin: (Object.keys(PERMISSIONS) as Permission[]).filter((p) => !p.startsWith('platform.')),
  platform_owner: [...SELF, 'platform.tenants.manage', 'platform.read'],
} as const satisfies Record<string, readonly Permission[]>;

export type SystemRole = keyof typeof SYSTEM_ROLES;

export const STAFF_ROLES: ReadonlySet<string> = new Set<SystemRole>([
  'ops_agent', 'support_agent', 'finance_agent', 'marketing_agent', 'tenant_super_admin', 'platform_owner',
]);

export function permissionsForRoles(roles: readonly string[]): Set<Permission> {
  const out = new Set<Permission>();
  for (const r of roles) {
    const perms = (SYSTEM_ROLES as Record<string, readonly Permission[] | undefined>)[r];
    if (perms) for (const p of perms) out.add(p);
  }
  return out;
}
