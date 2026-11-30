import { Controller, Get, Inject } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { z } from 'zod';
import { ENV, type Env } from '../config/env';
import { Public, TenantOptional } from '../identity/decorators';
import { apiSchema, Contract } from '../openapi/contract';
import { buildOpenApi } from '../openapi/openapi';

export const API_VERSION = '0.1.0';

const HealthSchema = apiSchema('Health', 'response', z.object({
  status: z.literal('ok'),
  role: z.enum(['api', 'realtime', 'worker']),
  version: z.string(),
}));

const OpenApiDocumentSchema = apiSchema('OpenApiDocument', 'response', z.record(z.string(), z.unknown()));

@Controller()
export class HealthController {
  private openapi?: Record<string, unknown>;

  constructor(@Inject(ENV) private readonly env: Env, private readonly moduleRef: ModuleRef) {}

  /**
   * Liveness only: the process is up and configured. A readiness probe that checks
   * Postgres and Redis comes with the deployment work.
   */
  @Get('health') @Public() @TenantOptional()
  @Contract({ operationId: 'health', tag: 'System', summary: 'Liveness probe', response: { status: 200, schema: HealthSchema } })
  live() {
    return { status: 'ok' as const, role: this.env.ROLE, version: API_VERSION };
  }

  /** The machine-readable contract. Also committed at docs/api/openapi.json and turned into @trekk/api-client. */
  @Get('openapi.json') @Public() @TenantOptional()
  @Contract({ operationId: 'openApiDocument', tag: 'System', summary: 'OpenAPI 3.1 document', response: { status: 200, schema: OpenApiDocumentSchema } })
  document() {
    return (this.openapi ??= buildOpenApi({ get: (t) => this.moduleRef.get(t, { strict: false }) }, { version: API_VERSION }));
  }
}
