import { isPermission, STAFF_ROLES, type Permission } from './permissions';
import type { AuthLevel } from './session.service';
import type { RoleGrant } from './user-store';

/** Every signed-in user can manage their own profile and sessions, whatever their roles. */
export const SELF_PERMISSIONS: readonly Permission[] = ['me.read', 'me.update', 'me.delete', 'session.manage.own'];

export interface EffectiveAccess {
  roles: string[];
  permissions: Permission[];
  merchantIds: string[];
  /** The user holds roles that this session did not get because it lacks MFA. */
  withheldStaffRoles: string[];
}

/** Built-in staff roles and every tenant-custom role need a TOTP-verified session. */
export const requiresMfa = (g: RoleGrant): boolean => !g.isSystem || STAFF_ROLES.has(g.roleKey);

/**
 * Computes what a session may do from the user's role grants and how the session was proven.
 * Run at login and on every refresh, so role changes and revocations apply within one access-token TTL.
 */
export function effectiveAccess(grants: readonly RoleGrant[], level: AuthLevel): EffectiveAccess {
  const roles = new Set<string>();
  const perms = new Set<Permission>(SELF_PERMISSIONS);
  const merchantIds = new Set<string>();
  const withheld = new Set<string>();

  for (const g of grants) {
    if (requiresMfa(g) && level !== 'mfa') {
      withheld.add(g.roleKey);
      continue;
    }
    roles.add(g.roleKey);
    for (const p of g.permissions) if (isPermission(p)) perms.add(p);
    if (g.scopeType === 'merchant' && g.scopeId) merchantIds.add(g.scopeId);
  }
  return {
    roles: [...roles].sort(),
    permissions: [...perms].sort(),
    merchantIds: [...merchantIds].sort(),
    withheldStaffRoles: [...withheld].sort(),
  };
}

export const needsMfa = (grants: readonly RoleGrant[]): boolean => grants.some(requiresMfa);
