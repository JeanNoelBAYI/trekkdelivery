import { createParamDecorator, ExecutionContext, SetMetadata } from '@nestjs/common';
import type { Request } from 'express';
import type { ZodType } from 'zod';
import { Problems } from '../common/problem';

/**
 * One declaration per route drives three things:
 *  1. request validation (@ValidBody / @ValidQuery read the schema from here),
 *  2. the generated OpenAPI document (docs/api/openapi.json → @trekk/api-client),
 *  3. a response check in development and tests, so the document cannot lie.
 * Every route must have one (enforced by the route audit, with @Can/@Public).
 */
export interface RouteContract {
  /** Stable, camelCase operation id. Becomes the client method name. */
  operationId: string;
  summary: string;
  description?: string;
  tag: string;
  body?: ZodType;
  query?: ZodType;
  /** Success status and body schema. Omit `schema` for empty responses (204). */
  response: { status: number; schema?: ZodType };
  /** Stable error codes this route can return beyond the generic ones. */
  errors?: readonly string[];
}

export const CONTRACT_KEY = 'trekk:contract';
export const Contract = (c: RouteContract) => SetMetadata(CONTRACT_KEY, c);

// ───────────── Named schemas (become components in the OpenAPI document) ─────────────

export type SchemaDirection = 'request' | 'response';
const named = new Map<ZodType, { name: string; direction: SchemaDirection }>();

/** Names a schema so it appears once under components.schemas and is referenced elsewhere. */
export function apiSchema<T extends ZodType>(name: string, direction: SchemaDirection, schema: T): T {
  for (const v of named.values()) {
    if (v.name === name && v.direction === direction) throw new Error(`Duplicate API schema name ${name}`);
  }
  named.set(schema, { name, direction });
  return schema;
}

export const namedSchemas = (): ReadonlyMap<ZodType, { name: string; direction: SchemaDirection }> => named;

// ───────────── Validation from the contract ─────────────

function contractOf(ctx: ExecutionContext): RouteContract {
  const c = Reflect.getMetadata(CONTRACT_KEY, ctx.getHandler()) as RouteContract | undefined;
  if (!c) throw new Error(`Route ${ctx.getClass().name}.${ctx.getHandler().name} has no @Contract`);
  return c;
}

function parse(schema: ZodType | undefined, value: unknown, where: string): unknown {
  if (!schema) throw new Error(`@Valid${where} used on a route whose @Contract declares no ${where.toLowerCase()} schema`);
  const r = schema.safeParse(value ?? {});
  if (!r.success) throw Problems.validation(r.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })));
  return r.data;
}

/** The request body, validated and stripped by the route's contract. */
export const ValidBody = createParamDecorator((_: unknown, ctx: ExecutionContext) =>
  parse(contractOf(ctx).body, ctx.switchToHttp().getRequest<Request>().body, 'Body'));

/** The query string, validated by the route's contract. */
export const ValidQuery = createParamDecorator((_: unknown, ctx: ExecutionContext) =>
  parse(contractOf(ctx).query, ctx.switchToHttp().getRequest<Request>().query, 'Query'));
