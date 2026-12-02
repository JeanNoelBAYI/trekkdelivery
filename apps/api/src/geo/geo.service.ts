import { Inject, Injectable } from '@nestjs/common';
import { auditRecord, AUDIT_WRITER, type AuditWriter } from '../audit/audit';
import { isCheckViolation, isUniqueViolation } from '../common/db-errors';
import { ProblemError, Problems } from '../common/problem';
import { RequestContextStore, type Principal } from '../common/request-context';
import { DB, type Db, type Tx } from '../db/db';
import { Prisma } from '../generated/prisma/client';
import type { ZoneArea } from './geo.contracts';

export const MAX_ADDRESSES = 20;

export interface ZoneHit { id: string; name: string; cityId: string; cityName: string }

const point = (lat: number, lng: number) => Prisma.sql`ST_SetSRID(ST_MakePoint(${lng}, ${lat}), 4326)::geography`;

/** Smallest active zone covering the point (zones may overlap; the most specific wins). Runs inside a tenant transaction. */
export async function zoneAt(tx: Tx, lat: number, lng: number): Promise<ZoneHit | null> {
  const rows = await tx.$queryRaw<ZoneHit[]>`
    SELECT z.id::text AS id, z.name, c.id::text AS "cityId", c.name AS "cityName"
    FROM delivery_zones z JOIN cities c ON c.id = z.city_id
    WHERE z.active AND c.active AND ST_Covers(z.area, ${point(lat, lng)})
    ORDER BY ST_Area(z.area) ASC LIMIT 1`;
  return rows[0] ?? null;
}

export const Problems3 = {
  zoneAreaInvalid: (detail: string) => new ProblemError(422, 'ZONE_AREA_INVALID', 'Zone shape is not a valid area', detail),
  nameTaken: (what: string) => new ProblemError(409, 'NAME_TAKEN', `A ${what} with this name already exists`),
  addressLimit: () => new ProblemError(422, 'ADDRESS_LIMIT', `You can save up to ${MAX_ADDRESSES} addresses. Delete one first`),
};

interface ZoneRow { id: string; cityId: string; name: string; active: boolean; area: string; areaM2: number; updatedAt: Date }
interface AddressRow {
  id: string; label: string; formatted: string; landmark: string | null; instructions: string | null; placeId: string | null;
  lat: number; lng: number; isDefault: boolean;
}

@Injectable()
export class GeoService {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(AUDIT_WRITER) private readonly audit: AuditWriter,
  ) {}

  async serviceability(lat: number, lng: number) {
    const z = await this.db.inTenant((tx) => zoneAt(tx, lat, lng));
    return {
      serviceable: !!z,
      zone: z ? { id: z.id, name: z.name } : null,
      city: z ? { id: z.cityId, name: z.cityName } : null,
    };
  }

  /** Active zones in active cities: the "we deliver to" list in the customer app. No polygons (they stay server-side). */
  async deliveryAreas() {
    const rows = await this.db.inTenant((tx) => tx.$queryRaw<Array<{ id: string; name: string; cityId: string; cityName: string; lat: number; lng: number }>>`
      SELECT z.id::text, z.name, c.id::text AS "cityId", c.name AS "cityName",
             ST_Y(ST_PointOnSurface(z.area::geometry)) AS lat, ST_X(ST_PointOnSurface(z.area::geometry)) AS lng
      FROM delivery_zones z JOIN cities c ON c.id = z.city_id
      WHERE z.active AND c.active
      ORDER BY c.name, z.name`);
    return { data: rows.map((r) => ({ id: r.id, name: r.name, city: { id: r.cityId, name: r.cityName }, center: { lat: r.lat, lng: r.lng } })) };
  }

  // ───────────── Cities ─────────────

  async listCities() {
    const rows = await this.db.inTenant((tx) => tx.$queryRaw<Array<{ id: string; name: string; countryCode: string; timezone: string; active: boolean; lat: number; lng: number }>>`
      SELECT id::text, name, country_code AS "countryCode", timezone, active,
             ST_Y(center::geometry) AS lat, ST_X(center::geometry) AS lng
      FROM cities ORDER BY name`);
    return rows.map(({ lat, lng, ...c }) => ({ ...c, center: { lat, lng } }));
  }

  async createCity(b: { name: string; countryCode: string; timezone: string; center: { lat: number; lng: number } }) {
    const tenantId = this.tenantId();
    const id = await this.db.inTenant(async (tx) => {
      try {
        const r = await tx.$queryRaw<Array<{ id: string }>>`
          INSERT INTO cities (tenant_id, name, country_code, timezone, center)
          VALUES (${tenantId}::uuid, ${b.name}, ${b.countryCode}, ${b.timezone}, ${point(b.center.lat, b.center.lng)})
          RETURNING id::text`;
        return r[0]!.id;
      } catch (e) {
        if (isUniqueViolation(e)) throw Problems3.nameTaken('city');
        throw e;
      }
    });
    await this.audit.write(auditRecord({ action: 'city.created', entityType: 'city', entityId: id, after: b }));
    const city = (await this.listCities()).find((c) => c.id === id)!;
    return city;
  }

  // ───────────── Zones ─────────────

  async listZones(cityId?: string) {
    const rows = await this.db.inTenant((tx) => tx.$queryRaw<ZoneRow[]>`
      SELECT id::text, city_id::text AS "cityId", name, active, ST_AsGeoJSON(area, 7) AS area,
             ST_Area(area) AS "areaM2", updated_at AS "updatedAt"
      FROM delivery_zones
      WHERE (${cityId ?? null}::uuid IS NULL OR city_id = ${cityId ?? null}::uuid)
      ORDER BY name`);
    return rows.map(toZone);
  }

  async createZone(b: { cityId: string; name: string; area: ZoneArea; active: boolean }) {
    const tenantId = this.tenantId();
    const id = await this.db.inTenant(async (tx) => {
      await this.assertValidArea(tx, b.area);
      const city = await tx.city.findUnique({ where: { id: b.cityId }, select: { id: true } });
      if (!city) throw Problems.notFound('City');
      try {
        const r = await tx.$queryRaw<Array<{ id: string }>>`
          INSERT INTO delivery_zones (tenant_id, city_id, name, area, active)
          VALUES (${tenantId}::uuid, ${b.cityId}::uuid, ${b.name}, ${multi(b.area)}, ${b.active})
          RETURNING id::text`;
        return r[0]!.id;
      } catch (e) {
        if (isUniqueViolation(e)) throw Problems3.nameTaken('zone in this city');
        if (isCheckViolation(e)) throw Problems3.zoneAreaInvalid('The shape is not a valid polygon');
        throw e;
      }
    });
    await this.audit.write(auditRecord({ action: 'zone.created', entityType: 'delivery_zone', entityId: id, after: { name: b.name, cityId: b.cityId, active: b.active } }));
    return (await this.listZones()).find((z) => z.id === id)!;
  }

  async updateZone(id: string, b: { name?: string; area?: ZoneArea; active?: boolean }) {
    const before = (await this.listZones()).find((z) => z.id === id);
    if (!before) throw Problems.notFound('Zone');
    await this.db.inTenant(async (tx) => {
      if (b.area) await this.assertValidArea(tx, b.area);
      try {
        await tx.$executeRaw`
          UPDATE delivery_zones SET
            name = coalesce(${b.name ?? null}, name),
            active = coalesce(${b.active ?? null}::boolean, active),
            area = ${b.area ? multi(b.area) : Prisma.sql`area`},
            updated_at = now()
          WHERE id = ${id}::uuid`;
      } catch (e) {
        if (isUniqueViolation(e)) throw Problems3.nameTaken('zone in this city');
        throw e;
      }
    });
    await this.audit.write(auditRecord({
      action: 'zone.updated', entityType: 'delivery_zone', entityId: id,
      before: { name: before.name, active: before.active, areaKm2: before.areaKm2 },
      after: { name: b.name, active: b.active, areaChanged: !!b.area },
    }));
    return (await this.listZones()).find((z) => z.id === id)!;
  }

  private async assertValidArea(tx: Tx, area: ZoneArea) {
    const r = await tx.$queryRaw<Array<{ valid: boolean; reason: string }>>`
      SELECT ST_IsValid(g) AS valid, ST_IsValidReason(g) AS reason FROM (SELECT ST_GeomFromGeoJSON(${JSON.stringify(area)}) AS g) s`;
    if (!r[0]?.valid) throw Problems3.zoneAreaInvalid(r[0]?.reason ?? 'invalid geometry');
  }

  // ───────────── Customer addresses ─────────────

  async listAddresses(p: Principal) {
    return this.db.inTenant(async (tx) => {
      const rows = await tx.$queryRaw<AddressRow[]>`${ADDRESS_SELECT} WHERE user_id = ${p.userId}::uuid ORDER BY is_default DESC, created_at`;
      return Promise.all(rows.map((r) => withZone(tx, r)));
    });
  }

  async createAddress(p: Principal, b: {
    label: string; formatted: string; landmark?: string | null; instructions?: string | null; placeId?: string | null;
    location: { lat: number; lng: number }; isDefault: boolean;
  }) {
    return this.db.inTenant(async (tx) => {
      // Lock the user's rows so two concurrent creates cannot both pass the limit or both become default.
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${p.userId}::uuid FOR UPDATE`;
      const count = await tx.address.count({ where: { userId: p.userId } });
      if (count >= MAX_ADDRESSES) throw Problems3.addressLimit();
      const makeDefault = b.isDefault || count === 0;
      if (makeDefault) await tx.address.updateMany({ where: { userId: p.userId, isDefault: true }, data: { isDefault: false } });
      const r = await tx.$queryRaw<Array<{ id: string }>>`
        INSERT INTO addresses (tenant_id, user_id, label, location, formatted, landmark, instructions, place_id, is_default)
        VALUES (${p.tenantId}::uuid, ${p.userId}::uuid, ${b.label}, ${point(b.location.lat, b.location.lng)}, ${b.formatted},
                ${b.landmark ?? null}, ${b.instructions ?? null}, ${b.placeId ?? null}, ${makeDefault})
        RETURNING id::text`;
      return this.addressIn(tx, p, r[0]!.id);
    });
  }

  async updateAddress(p: Principal, id: string, b: {
    label?: string; formatted?: string; landmark?: string | null; instructions?: string | null; placeId?: string | null;
    location?: { lat: number; lng: number }; isDefault?: true;
  }) {
    return this.db.inTenant(async (tx) => {
      await this.addressIn(tx, p, id); // 404 unless it is the caller's
      if (b.isDefault) await tx.address.updateMany({ where: { userId: p.userId, isDefault: true, NOT: { id } }, data: { isDefault: false } });
      // undefined = leave as is; null = clear.
      const keep = (v: string | null | undefined, column: Prisma.Sql) => (v === undefined ? column : Prisma.sql`${v}`);
      await tx.$executeRaw`
        UPDATE addresses SET
          label = coalesce(${b.label ?? null}, label),
          formatted = coalesce(${b.formatted ?? null}, formatted),
          landmark = ${keep(b.landmark, Prisma.sql`landmark`)},
          instructions = ${keep(b.instructions, Prisma.sql`instructions`)},
          place_id = ${keep(b.placeId, Prisma.sql`place_id`)},
          location = ${b.location ? point(b.location.lat, b.location.lng) : Prisma.sql`location`},
          is_default = ${b.isDefault ? Prisma.sql`true` : Prisma.sql`is_default`},
          updated_at = now()
        WHERE id = ${id}::uuid AND user_id = ${p.userId}::uuid`;
      return this.addressIn(tx, p, id);
    });
  }

  async deleteAddress(p: Principal, id: string) {
    await this.db.inTenant(async (tx) => {
      const gone = await tx.address.deleteMany({ where: { id, userId: p.userId } });
      if (gone.count === 0) throw Problems.notFound('Address');
      // Keep exactly one default while any address remains.
      const hasDefault = await tx.address.count({ where: { userId: p.userId, isDefault: true } });
      if (!hasDefault) {
        const next = await tx.address.findFirst({ where: { userId: p.userId }, orderBy: { createdAt: 'asc' }, select: { id: true } });
        if (next) await tx.address.update({ where: { id: next.id }, data: { isDefault: true } });
      }
    });
  }

  private async addressIn(tx: Tx, p: Principal, id: string) {
    const rows = await tx.$queryRaw<AddressRow[]>`${ADDRESS_SELECT} WHERE id = ${id}::uuid AND user_id = ${p.userId}::uuid`;
    if (!rows[0]) throw Problems.notFound('Address');
    return withZone(tx, rows[0]);
  }

  private tenantId() {
    return RequestContextStore.requireTenant().id;
  }
}

const ADDRESS_SELECT = Prisma.sql`
  SELECT id::text, label, formatted, landmark, instructions, place_id AS "placeId", is_default AS "isDefault",
         ST_Y(location::geometry) AS lat, ST_X(location::geometry) AS lng
  FROM addresses`;

async function withZone(tx: Tx, r: AddressRow) {
  const z = await zoneAt(tx, r.lat, r.lng);
  const { lat, lng, ...rest } = r;
  return { ...rest, location: { lat, lng }, serviceable: !!z, zone: z ? { id: z.id, name: z.name } : null };
}

const multi = (area: ZoneArea) => Prisma.sql`ST_Multi(ST_GeomFromGeoJSON(${JSON.stringify(area)}))::geography`;

function toZone(r: ZoneRow) {
  return {
    id: r.id, cityId: r.cityId, name: r.name, active: r.active,
    area: JSON.parse(r.area) as { type: 'MultiPolygon'; coordinates: number[][][][] },
    areaKm2: Math.round(Number(r.areaM2) / 10_000) / 100,
    updatedAt: r.updatedAt.toISOString(),
  };
}
