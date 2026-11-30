import { Controller, Get, Inject } from '@nestjs/common';
import { ENV, type Env } from '../config/env';
import { Public, TenantOptional } from '../identity/decorators';

/**
 * Liveness only: the process is up and configured. A readiness probe that checks
 * Postgres and Redis is added with the persistence layer (it cannot be honest before that).
 */
@Controller('health')
export class HealthController {
  constructor(@Inject(ENV) private readonly env: Env) {}

  @Get()
  @Public()
  @TenantOptional()
  live(): { status: 'ok'; role: string; version: string } {
    return { status: 'ok', role: this.env.ROLE, version: process.env.npm_package_version ?? '0.1.0' };
  }
}
