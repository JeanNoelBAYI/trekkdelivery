import { openState, type HoursSlot } from '@trekk/domain';
import { toMoney } from '../openapi/common-schemas';
import type { Tx } from '../db/db';
import { Prisma } from '../generated/prisma/client';

/** Raw branch row as loaded by `loadBranches`. */
export interface BranchRow {
  id: string;
  merchantId: string;
  name: string;
  address: string;
  phone: string | null;
  lat: number;
  lng: number;
  timezone: string;
  prepTimeMin: number;
  minOrderKobo: bigint;
  acceptsCod: boolean;
  deliveryRadiusM: number;
  isOpen: boolean;
  pausedUntil: Date | null;
  active: boolean;
  distanceM: number | null;
}

export const geoPoint = (lat: number, lng: number) => Prisma.sql`ST_SetSRID(ST_MakePoint(${lng}, ${lat}), 4326)::geography`;

/** The tenant's currency (all money in a tenant shares it). */
export async function tenantCurrency(tx: Tx): Promise<string> {
  const r = await tx.$queryRaw<Array<{ c: string }>>`SELECT default_currency AS c FROM tenants WHERE id = app_tenant_id()`;
  return r[0]?.c ?? 'NGN';
}

/**
 * Branches matching `where` (SQL over alias b), with distance from `from` when given.
 * Runs inside a tenant transaction, so RLS applies.
 */
export async function loadBranches(tx: Tx, where: Prisma.Sql, from?: { lat: number; lng: number }): Promise<BranchRow[]> {
  const dist = from ? Prisma.sql`ST_Distance(b.location, ${geoPoint(from.lat, from.lng)})` : Prisma.sql`NULL::float8`;
  return tx.$queryRaw<BranchRow[]>`
    SELECT b.id::text, b.merchant_id::text AS "merchantId", b.name, b.address, b.phone_e164 AS phone,
           ST_Y(b.location::geometry) AS lat, ST_X(b.location::geometry) AS lng, c.timezone,
           b.prep_time_min AS "prepTimeMin", b.min_order_kobo AS "minOrderKobo", b.accepts_cod AS "acceptsCod",
           b.delivery_radius_m AS "deliveryRadiusM", b.is_open AS "isOpen", b.paused_until AS "pausedUntil",
           b.active, ${dist} AS "distanceM"
    FROM merchant_branches b JOIN cities c ON c.id = b.city_id
    WHERE ${where}`;
}

export async function hoursFor(tx: Tx, branchIds: string[]): Promise<Map<string, HoursSlot[]>> {
  const out = new Map<string, HoursSlot[]>();
  if (!branchIds.length) return out;
  const rows = await tx.openingHours.findMany({
    where: { branchId: { in: branchIds } },
    select: { branchId: true, weekday: true, opens: true, closes: true },
    orderBy: [{ weekday: 'asc' }, { opens: 'asc' }],
  });
  for (const r of rows) {
    const list = out.get(r.branchId) ?? [];
    list.push({ weekday: r.weekday, opens: r.opens, closes: r.closes });
    out.set(r.branchId, list);
  }
  return out;
}

/** Whether customers can order from the branch right now, and when that changes. */
export function branchStatus(b: Pick<BranchRow, 'isOpen' | 'pausedUntil' | 'active' | 'timezone'>, hours: readonly HoursSlot[], now: Date) {
  const s = openState(hours, now, b.timezone);
  const paused = !!b.pausedUntil && b.pausedUntil > now;
  return {
    orderable: b.active && b.isOpen && !paused && s.open,
    closesAt: s.open ? (s.closesAt ?? null) : null,
    opensAt: s.open ? null : (s.opensAt ?? null),
    pausedUntil: paused ? b.pausedUntil!.toISOString() : null,
  };
}

export function branchSummary(b: BranchRow, hours: readonly HoursSlot[], currency: string, now: Date) {
  return {
    id: b.id,
    name: b.name,
    address: b.address,
    location: { lat: b.lat, lng: b.lng },
    timezone: b.timezone,
    prepTimeMin: b.prepTimeMin,
    minOrder: toMoney(b.minOrderKobo, currency),
    acceptsCod: b.acceptsCod,
    deliveryRadiusM: b.deliveryRadiusM,
    distanceM: b.distanceM === null ? null : Math.round(Number(b.distanceM)),
    status: branchStatus(b, hours, now),
  };
}

/** `%` and `_` in user search text are literals, not wildcards. */
export const likePattern = (q: string) => `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
