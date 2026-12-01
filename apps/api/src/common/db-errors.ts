/**
 * Postgres SQLSTATE of a failed statement, wherever the driver adapter nested it
 * (pg error `code`, Prisma `meta.code`, driver adapter `cause.originalCode`).
 */
export function sqlState(err: unknown, depth = 0): string | undefined {
  if (!err || typeof err !== 'object' || depth > 5) return undefined;
  const o = err as Record<string, unknown>;
  for (const k of ['originalCode', 'code']) {
    const v = o[k];
    if (typeof v === 'string' && /^[0-9A-Z]{5}$/.test(v) && !v.startsWith('P')) return v;
  }
  for (const k of ['meta', 'cause', 'driverAdapterError']) {
    const found = sqlState(o[k], depth + 1);
    if (found) return found;
  }
  return undefined;
}

export const isUniqueViolation = (e: unknown) => sqlState(e) === '23505' || (e as { code?: string })?.code === 'P2002';
export const isCheckViolation = (e: unknown) => sqlState(e) === '23514';
