import { z } from 'zod';
import type { Tx } from '../db/db';
import { Prisma } from '../generated/prisma/client';

export const RatingSchema = z.object({
  average: z.number().nullable().describe('1.0 to 5.0, one decimal. Null until the first review'),
  count: z.number().int(),
}).describe('Store rating from customers of delivered orders (hidden reviews excluded)');

export type Rating = z.infer<typeof RatingSchema>;
const NONE: Rating = { average: null, count: 0 };

/** Store ratings for several merchants in one query. */
export async function ratingsFor(tx: Tx, merchantIds: readonly string[]): Promise<Map<string, Rating>> {
  const out = new Map<string, Rating>();
  if (!merchantIds.length) return out;
  const rows = await tx.$queryRaw<Array<{ id: string; avg: number; n: number }>>`
    SELECT target_id::text AS id, avg(rating)::float8 AS avg, count(*)::int AS n
    FROM reviews
    WHERE target_type = 'merchant' AND NOT hidden
      AND target_id IN (${Prisma.join(merchantIds.map((id) => Prisma.sql`${id}::uuid`))})
    GROUP BY target_id`;
  for (const r of rows) out.set(r.id, { average: Math.round(r.avg * 10) / 10, count: r.n });
  return out;
}

export const ratingOf = (m: Map<string, Rating>, id: string): Rating => m.get(id) ?? NONE;
