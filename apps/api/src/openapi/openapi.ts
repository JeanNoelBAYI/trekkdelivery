import { RequestMethod } from '@nestjs/common';
import { HTTP_CODE_METADATA, METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { DiscoveryService, MetadataScanner, Reflector } from '@nestjs/core';
import { z, type ZodType } from 'zod';
import { IDEMPOTENT_KEY } from '../idempotency/idempotency';
import { CAN_KEY, PUBLIC_KEY, TENANT_OPTIONAL_KEY } from '../identity/decorators';
import { PERMISSIONS } from '../identity/permissions';
import { CONTRACT_KEY, namedSchemas, type RouteContract, type SchemaDirection } from './contract';
import { ProblemSchema } from './problem.schema';

type Json = Record<string, unknown>;

const GENERIC_ERRORS = [
  'VALIDATION_FAILED', 'UNAUTHENTICATED', 'FORBIDDEN', 'TENANT_REQUIRED', 'TENANT_UNKNOWN', 'TENANT_SUSPENDED',
  'TENANT_MISMATCH', 'NOT_FOUND', 'RATE_LIMITED', 'INTERNAL',
];

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });

/**
 * Builds the OpenAPI 3.1 document from the running app's routes and their @Contract metadata.
 * Deterministic output (sorted paths and components) so the committed file diffs cleanly.
 */
export function buildOpenApi(app: { get<T>(type: new (...args: never[]) => T): T }, info: { version: string }): Json {
  const discovery = app.get(DiscoveryService);
  const scanner = app.get(MetadataScanner);
  const reflector = app.get(Reflector);
  const paths: Record<string, Record<string, Json>> = {};
  const used: Record<SchemaDirection, Set<ZodType>> = { request: new Set(), response: new Set([ProblemSchema]) };
  const operationIds = new Set<string>();

  for (const wrapper of discovery.getControllers()) {
    const instance = wrapper.instance as object | undefined;
    if (!instance) continue;
    const cls = instance.constructor;
    const proto = Object.getPrototypeOf(instance) as Record<string, unknown>;
    const base = String(Reflect.getMetadata(PATH_METADATA, cls) ?? '');
    for (const name of scanner.getAllMethodNames(proto)) {
      const handler = proto[name] as object;
      const sub = Reflect.getMetadata(PATH_METADATA, handler) as string | undefined;
      if (sub === undefined) continue;
      const c = Reflect.getMetadata(CONTRACT_KEY, handler) as RouteContract | undefined;
      if (!c) throw new Error(`${cls.name}.${name} has no @Contract`);
      if (operationIds.has(c.operationId)) throw new Error(`Duplicate operationId ${c.operationId}`);
      operationIds.add(c.operationId);

      const method = RequestMethod[Reflect.getMetadata(METHOD_METADATA, handler) as RequestMethod].toLowerCase();
      const path = `/${[base, sub].filter(Boolean).join('/')}`.replace(/\/+/g, '/').replace(/\/$/, '') || '/';
      const oasPath = path.replace(/:(\w+)/g, '{$1}');
      const isPublic = reflector.getAllAndOverride<boolean>(PUBLIC_KEY, [handler as never, cls]);
      const permission = reflector.getAllAndOverride<string | undefined>(CAN_KEY, [handler as never, cls]);
      const tenantOptional = reflector.getAllAndOverride<boolean>(TENANT_OPTIONAL_KEY, [handler as never, cls]);
      const idem = Reflect.getMetadata(IDEMPOTENT_KEY, handler) as { required: boolean } | undefined;
      const status = (Reflect.getMetadata(HTTP_CODE_METADATA, handler) as number | undefined) ?? (method === 'post' ? 201 : 200);
      if (status !== c.response.status) {
        throw new Error(`${c.operationId}: @HttpCode ${status} but @Contract says ${c.response.status}`);
      }

      const parameters: Json[] = [];
      for (const p of oasPath.matchAll(/\{(\w+)\}/g)) {
        parameters.push({ name: p[1], in: 'path', required: true, schema: { type: 'string' } });
      }
      if (!tenantOptional) {
        parameters.push({
          name: 'X-Tenant', in: 'header', required: false,
          description: 'Tenant slug. Required on shared API hosts; white-label hosts resolve the tenant from the domain.',
          schema: { type: 'string', pattern: '^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$' },
        });
      }
      if (idem) {
        parameters.push({
          name: 'Idempotency-Key', in: 'header', required: idem.required,
          description: 'Retry-safe key (8–128 chars of [A-Za-z0-9_-]). Same key + same body replays the first response.',
          schema: { type: 'string', minLength: 8, maxLength: 128 },
        });
      }
      if (c.query) {
        const q = z.toJSONSchema(c.query, { target: 'draft-2020-12', io: 'input', unrepresentable: 'any' }) as Json;
        const props = (q.properties ?? {}) as Record<string, Json>;
        const required = new Set((q.required ?? []) as string[]);
        for (const [k, s] of Object.entries(props)) parameters.push({ name: k, in: 'query', required: required.has(k), schema: s });
      }

      const op: Json = {
        operationId: c.operationId,
        summary: c.summary,
        ...(c.description ? { description: c.description } : {}),
        tags: [c.tag],
        ...(parameters.length ? { parameters } : {}),
        security: isPublic ? [] : [{ bearerAuth: [] }],
        ...(permission ? { 'x-permission': permission, 'x-permission-description': PERMISSIONS[permission as keyof typeof PERMISSIONS] } : {}),
        'x-error-codes': [...(c.errors ?? []), ...GENERIC_ERRORS],
      };
      if (c.body) {
        op.requestBody = { required: true, content: { 'application/json': { schema: ref(nameOf(c.body, 'request', c.operationId)) } } };
        used.request.add(c.body);
      }
      const ok: Json = { description: c.response.schema ? 'OK' : 'No content' };
      if (c.response.schema) {
        ok.content = { 'application/json': { schema: ref(nameOf(c.response.schema, 'response', c.operationId)) } };
        used.response.add(c.response.schema);
      }
      const problem = { content: { 'application/problem+json': { schema: ref('Problem') } } };
      op.responses = {
        [String(c.response.status)]: ok,
        '4XX': { description: 'Client error. See `code` and x-error-codes.', ...problem },
        '5XX': { description: 'Server error', ...problem },
      };
      (paths[oasPath] ??= {})[method] = op;
    }
  }

  const components = { ...convert(used.request, 'request'), ...convert(used.response, 'response') };
  const sortedPaths = Object.fromEntries(Object.keys(paths).sort().map((p) => [p, sortKeys(paths[p]!)]));
  return {
    openapi: '3.1.0',
    info: {
      title: 'Trekk Delivery API',
      version: info.version,
      description: 'Multi-tenant delivery platform API. Errors are RFC 9457 problem+json with a stable `code`. Money is integer minor units.',
    },
    servers: [{ url: '/v1', description: 'Relative to the tenant API host, e.g. https://api.example.com/v1' }],
    paths: sortedPaths,
    components: {
      schemas: sortKeys(components),
      securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT', description: '10-minute access token from /auth/*' } },
    },
  };
}

function nameOf(schema: ZodType, direction: SchemaDirection, op: string): string {
  const n = namedSchemas().get(schema);
  if (!n) throw new Error(`${op}: ${direction} schema must be declared with apiSchema(name, '${direction}', …)`);
  if (n.direction !== direction) throw new Error(`${op}: schema ${n.name} is a ${n.direction} schema, used as ${direction}`);
  return n.name;
}

/** Converts used schemas (plus every named schema of that direction, so nested ones become $refs). */
function convert(used: Set<ZodType>, direction: SchemaDirection): Record<string, Json> {
  const reg = z.registry<{ id: string }>();
  for (const [schema, meta] of namedSchemas()) if (meta.direction === direction) reg.add(schema, { id: meta.name });
  if (!used.size) return {};
  const out = z.toJSONSchema(reg, {
    target: 'draft-2020-12',
    io: direction === 'request' ? 'input' : 'output',
    unrepresentable: 'any',
    uri: (id) => `#/components/schemas/${id}`,
  }) as { schemas: Record<string, Json> };
  return Object.fromEntries(Object.entries(out.schemas).map(([k, v]) => {
    const { $schema: _s, $id: _i, ...rest } = v;
    return [k, rest];
  }));
}

function sortKeys<T extends Record<string, unknown>>(o: T): T {
  return Object.fromEntries(Object.keys(o).sort().map((k) => [k, o[k]])) as T;
}
