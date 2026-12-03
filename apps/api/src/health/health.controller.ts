import { Controller, Get, Inject, Optional } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { z } from 'zod';
import { ENV, type Env } from '../config/env';
import { ProblemError } from '../common/problem';
import { DB, type Db } from '../db/db';
import { lifecycle, READINESS_CHECKS, type ReadinessCheck } from './lifecycle';
import { Public, TenantOptional } from '../identity/decorators';
import { apiSchema, Contract } from '../openapi/contract';
import { buildOpenApi } from '../openapi/openapi';

export const API_VERSION = '0.1.0';

const HealthSchema = apiSchema('Health', 'response', z.object({
  status: z.literal('ok'),
  role: z.enum(['api', 'realtime', 'worker']),
  version: z.string(),
}));

const ReadySchema = apiSchema('Readiness', 'response', z.object({
  status: z.literal('ready'),
  checks: z.record(z.string(), z.literal('up')),
}));

const OpenApiDocumentSchema = apiSchema('OpenApiDocument', 'response', z.record(z.string(), z.unknown()));

@Controller()
export class HealthController {
  private openapi?: Record<string, unknown>;

  constructor(
    @Inject(ENV) private readonly env: Env,
    private readonly moduleRef: ModuleRef,
    @Inject(DB) private readonly db: Db,
    @Optional() @Inject(READINESS_CHECKS) private readonly checks?: Record<string, ReadinessCheck>,
  ) {}

  /** Liveness: the process is up and configured. Restart the container if this fails. */
  @Get('health') @Public() @TenantOptional()
  @Contract({ operationId: 'health', tag: 'System', summary: 'Liveness probe', response: { status: 200, schema: HealthSchema } })
  live() {
    return { status: 'ok' as const, role: this.env.ROLE, version: API_VERSION };
  }

  /**
   * Readiness: send traffic here only when the database and Redis answer, and not while the process is
   * draining for shutdown (load balancers stop routing before connections close).
   */
  @Get('health/ready') @Public() @TenantOptional()
  @Contract({ operationId: 'ready', tag: 'System', summary: 'Readiness probe (database, Redis, not draining)', response: { status: 200, schema: ReadySchema }, errors: ['NOT_READY'] })
  async ready() {
    if (lifecycle.draining) throw new ProblemError(503, 'NOT_READY', 'Shutting down', 'draining');
    const timed = (p: Promise<boolean>) => Promise.race([p.catch(() => false), new Promise<boolean>((r) => setTimeout(() => r(false), 2000))]);
    const results: Record<string, boolean> = {
      database: await timed(this.db.client.$queryRaw`SELECT 1`.then(() => true)),
    };
    for (const [name, check] of Object.entries(this.checks ?? {})) results[name] = await timed(check());
    const down = Object.entries(results).filter(([, ok]) => !ok).map(([n]) => n);
    if (down.length) throw new ProblemError(503, 'NOT_READY', 'Not ready', `down: ${down.join(', ')}`);
    return { status: 'ready' as const, checks: Object.fromEntries(Object.keys(results).map((k) => [k, 'up' as const])) };
  }

  /** The machine-readable contract. Also committed at docs/api/openapi.json and turned into @trekk/api-client. */
  @Get('openapi.json') @Public() @TenantOptional()
  @Contract({ operationId: 'openApiDocument', tag: 'System', summary: 'OpenAPI 3.1 document', response: { status: 200, schema: OpenApiDocumentSchema } })
  document() {
    return (this.openapi ??= buildOpenApi({ get: (t) => this.moduleRef.get(t, { strict: false }) }, { version: API_VERSION }));
  }
}
