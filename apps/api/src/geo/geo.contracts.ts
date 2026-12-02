import { z } from 'zod';
import { apiSchema } from '../openapi/contract';
import { LatLngQuery, PointBody, PointSchema, Timestamp } from '../openapi/common-schemas';

const Name = z.string().trim().min(1).max(80);

const isTimeZone = (tz: string) => {
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
};

// GeoJSON positions are [longitude, latitude].
const Position = z.tuple([z.number().min(-180).max(180), z.number().min(-90).max(90)]);
const Ring = z.array(Position).min(4).max(5000)
  .refine((r) => r[0]![0] === r.at(-1)![0] && r[0]![1] === r.at(-1)![1], 'ring must be closed (first position = last)');

export const ZoneAreaInput = z.discriminatedUnion('type', [
  z.object({ type: z.literal('Polygon'), coordinates: z.array(Ring).min(1).max(50) }),
  z.object({ type: z.literal('MultiPolygon'), coordinates: z.array(z.array(Ring).min(1).max(50)).min(1).max(50) }),
]).describe('GeoJSON Polygon or MultiPolygon, positions as [lng, lat]');

export const SimpleRef = z.object({ id: z.string(), name: z.string() });

// ───────────── Serviceability ─────────────

export const ServiceabilityQuery = apiSchema('ServiceabilityQuery', 'request', z.object(LatLngQuery));

export const ServiceabilitySchema = apiSchema('Serviceability', 'response', z.object({
  serviceable: z.boolean(),
  zone: SimpleRef.nullable(),
  city: SimpleRef.nullable(),
}));

export const DeliveryAreaListSchema = apiSchema('DeliveryAreaList', 'response', z.object({
  data: z.array(z.object({
    id: z.string(),
    name: z.string(),
    city: SimpleRef,
    center: PointSchema.describe('A point inside the area (not necessarily its centroid), to start a map or a fallback address'),
  })),
}));

// ───────────── Cities and zones (admin) ─────────────

export const CreateCityBody = apiSchema('CreateCityBody', 'request', z.object({
  name: Name,
  countryCode: z.string().regex(/^[A-Z]{2}$/).default('NG'),
  timezone: z.string().max(40).refine(isTimeZone, 'unknown IANA time zone').default('Africa/Lagos'),
  center: PointBody,
}));

export const CitySchema = apiSchema('City', 'response', z.object({
  id: z.string(),
  name: z.string(),
  countryCode: z.string(),
  timezone: z.string(),
  center: PointSchema,
  active: z.boolean(),
}));
export const CityListSchema = apiSchema('CityList', 'response', z.object({ data: z.array(CitySchema) }));

export const CreateZoneBody = apiSchema('CreateZoneBody', 'request', z.object({
  cityId: z.uuid(),
  name: Name,
  area: ZoneAreaInput,
  active: z.boolean().default(true),
}));

export const UpdateZoneBody = apiSchema('UpdateZoneBody', 'request', z.object({
  name: Name.optional(),
  area: ZoneAreaInput.optional(),
  active: z.boolean().optional(),
}));

export const ZoneSchema = apiSchema('Zone', 'response', z.object({
  id: z.string(),
  cityId: z.string(),
  name: z.string(),
  active: z.boolean(),
  area: z.object({ type: z.literal('MultiPolygon'), coordinates: z.array(z.array(z.array(z.array(z.number())))) }),
  areaKm2: z.number(),
  updatedAt: Timestamp,
}));
export const ZoneListSchema = apiSchema('ZoneList', 'response', z.object({ data: z.array(ZoneSchema) }));
export const ZoneListQuery = apiSchema('ZoneListQuery', 'request', z.object({ cityId: z.uuid().optional() }));

// ───────────── Customer addresses ─────────────

const AddressFields = {
  label: z.string().trim().min(1).max(40).describe('e.g. Home, Office'),
  formatted: z.string().trim().min(3).max(300),
  landmark: z.string().trim().max(200).nullable().optional().describe('"Opposite the Total filling station"'),
  instructions: z.string().trim().max(500).nullable().optional().describe('Gate code, floor, who to ask for'),
  placeId: z.string().max(300).nullable().optional(),
};

export const CreateAddressBody = apiSchema('CreateAddressBody', 'request', z.object({
  ...AddressFields,
  location: PointBody.describe('Map pin. Required: the courier navigates to it'),
  isDefault: z.boolean().default(false),
}));

export const UpdateAddressBody = apiSchema('UpdateAddressBody', 'request', z.object({
  label: AddressFields.label.optional(),
  formatted: AddressFields.formatted.optional(),
  landmark: AddressFields.landmark,
  instructions: AddressFields.instructions,
  placeId: AddressFields.placeId,
  location: PointBody.optional(),
  isDefault: z.literal(true).optional().describe('Make this the default (unset by choosing another default)'),
}));

export const AddressSchema = apiSchema('Address', 'response', z.object({
  id: z.string(),
  label: z.string(),
  formatted: z.string(),
  landmark: z.string().nullable(),
  instructions: z.string().nullable(),
  placeId: z.string().nullable(),
  location: PointSchema,
  isDefault: z.boolean(),
  serviceable: z.boolean().describe('Inside an active delivery zone right now'),
  zone: SimpleRef.nullable(),
}));
export const AddressListSchema = apiSchema('AddressList', 'response', z.object({ data: z.array(AddressSchema) }));

export type ZoneArea = z.infer<typeof ZoneAreaInput>;
