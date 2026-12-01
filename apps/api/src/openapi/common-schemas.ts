import { z } from 'zod';
import { apiSchema } from './contract';

/** Money: integer minor units (kobo for NGN) and ISO-4217 code. Never floating point. */
export const MoneySchema = apiSchema('Money', 'response', z.object({
  amount: z.number().int().describe('Minor units, e.g. kobo: 150000 = ₦1,500.00'),
  currency: z.string().length(3),
}));

/** Money amounts sent by clients: minor units, in the tenant currency. */
export const MinorAmount = z.number().int().min(0).max(1_000_000_000_00).describe('Minor units in the tenant currency (kobo for NGN)');

export const PointSchema = apiSchema('Point', 'response', z.object({ lat: z.number(), lng: z.number() }));

export const PointBody = apiSchema('PointInput', 'request', z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
}));

/** `?lat=&lng=` from a query string. */
export const LatLngQuery = {
  lat: z.coerce.number().min(-90).max(90),
  lng: z.coerce.number().min(-180).max(180),
};

export const Uuid = z.uuid();
export const Timestamp = z.string().describe('ISO-8601 UTC');

export const toMoney = (amount: bigint | number, currency: string) => ({ amount: Number(amount), currency });
