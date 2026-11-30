import { RequestContextStore } from '../common/request-context';
import { STAFF_ROLES } from '../identity/permissions';

export interface AuditEntry {
  action: string;
  entityType: string;
  entityId?: string | null;
  /** Defaults to the current principal (or the given user for pre-login events such as a failed login). */
  actorId?: string | null;
  actorType?: 'customer' | 'courier' | 'merchant' | 'staff' | 'system' | 'anonymous';
  before?: unknown;
  after?: unknown;
  reason?: string;
}

/** Row as stored. Tenant, IP, user agent and request id come from the request context. */
export interface AuditRecord extends AuditEntry {
  tenantId: string;
  ip: string | null;
  userAgent: string | null;
  requestId: string | null;
}

/** Append-only log (hash-chained in the database). Never put secrets, codes or full card/bank numbers in it. */
export interface AuditWriter {
  write(record: AuditRecord): Promise<void>;
}

export const AUDIT_WRITER = Symbol('AUDIT_WRITER');

export function actorTypeOf(roles: readonly string[] | undefined): NonNullable<AuditEntry['actorType']> {
  if (!roles) return 'anonymous';
  if (roles.some((r) => STAFF_ROLES.has(r))) return 'staff';
  if (roles.some((r) => r.startsWith('merchant_'))) return 'merchant';
  if (roles.includes('courier')) return 'courier';
  return 'customer';
}

export function auditRecord(e: AuditEntry): AuditRecord {
  const ctx = RequestContextStore.require();
  return {
    ...e,
    actorId: e.actorId ?? ctx.principal?.userId ?? null,
    actorType: e.actorType ?? actorTypeOf(ctx.principal?.roles),
    tenantId: RequestContextStore.requireTenant().id,
    ip: ctx.ip ?? null,
    userAgent: ctx.userAgent ?? null,
    requestId: ctx.requestId,
  };
}
