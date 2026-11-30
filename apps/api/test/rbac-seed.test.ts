/** The seeded permission catalogue and built-in roles must match src/identity/permissions.ts exactly. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { effectiveAccess, needsMfa } from '../src/identity/access';
import { PERMISSIONS, SYSTEM_ROLES } from '../src/identity/permissions';
import type { RoleGrant } from '../src/identity/user-store';
import { testDatabase, type TestDatabase } from './pg-harness';

let t: TestDatabase;
beforeAll(async () => { t = await testDatabase(); }, 60_000);
afterAll(() => t?.close());

describe('RBAC seed', () => {
  it('permissions table equals the code catalogue', async () => {
    const r = await t.query<{ key: string; description: string }>('SELECT key, description FROM permissions ORDER BY key');
    expect(Object.fromEntries(r.rows.map((x) => [x.key, x.description]))).toEqual({ ...PERMISSIONS });
  });

  it('built-in roles grant exactly the permissions in code', async () => {
    const r = await t.query<{ key: string; perms: string[] }>(`
      SELECT r.key, coalesce(array_agg(rp.permission_key ORDER BY rp.permission_key) FILTER (WHERE rp.permission_key IS NOT NULL), '{}') AS perms
      FROM roles r LEFT JOIN role_permissions rp ON rp.role_id = r.id
      WHERE r.tenant_id IS NULL GROUP BY r.key ORDER BY r.key`);
    const expected = Object.fromEntries(Object.entries(SYSTEM_ROLES).map(([k, ps]) => [k, [...new Set(ps)].sort()]));
    // Sort in JS: SQL ORDER BY follows the server's collation, which differs between engines.
    expect(Object.fromEntries(r.rows.map((x) => [x.key, [...x.perms].sort()]))).toEqual(expected);
  });

  it('system roles stay read-only for tenants after seeding', async () => {
    const forced = await t.query<{ relname: string; relforcerowsecurity: boolean }>(
      `SELECT relname, relforcerowsecurity FROM pg_class WHERE relname IN ('roles', 'role_permissions') ORDER BY relname`);
    expect(forced.rows.every((x) => x.relforcerowsecurity)).toBe(true);
  });
});

describe('effectiveAccess', () => {
  const grant = (roleKey: string, extra: Partial<RoleGrant> = {}): RoleGrant => ({
    roleKey, isSystem: true, scopeType: 'tenant', scopeId: null,
    permissions: [...((SYSTEM_ROLES as Record<string, readonly string[]>)[roleKey] ?? [])], ...extra,
  });

  it('staff and custom roles need an MFA session; customer and merchant roles do not', () => {
    const grants = [grant('customer'), grant('finance_agent'), grant('night_ops', { isSystem: false, permissions: ['dispatch.assign'] })];
    expect(needsMfa(grants)).toBe(true);
    const otp = effectiveAccess(grants, 'otp');
    expect(otp.roles).toEqual(['customer']);
    expect(otp.withheldStaffRoles).toEqual(['finance_agent', 'night_ops']);
    expect(otp.permissions).not.toContain('refund.issue');
    const mfa = effectiveAccess(grants, 'mfa');
    expect(mfa.permissions).toEqual(expect.arrayContaining(['refund.issue', 'dispatch.assign']));
  });

  it('everyone can manage themselves; unknown permission strings are ignored', () => {
    const a = effectiveAccess([grant('x', { permissions: ['root.everything'] })], 'otp');
    expect(a.permissions).toEqual(['me.delete', 'me.read', 'me.update', 'session.manage.own']);
  });

  it('collects merchant scopes', () => {
    const a = effectiveAccess([grant('merchant_staff', { scopeType: 'merchant', scopeId: 'm2' }), grant('merchant_owner', { scopeType: 'merchant', scopeId: 'm1' })], 'otp');
    expect(a.merchantIds).toEqual(['m1', 'm2']);
  });
});
