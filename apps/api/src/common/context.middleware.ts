import { Inject, Injectable, NestMiddleware } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import { randomUUID } from 'node:crypto';
import { ENV, type Env } from '../config/env';
import { TENANT_DIRECTORY, TENANT_SLUG, type TenantDirectory } from '../tenancy/tenant-directory';
import { Problems } from './problem';
import { RequestContextStore, type RequestContext } from './request-context';

const SAFE_REQUEST_ID = /^[A-Za-z0-9._-]{8,64}$/;

/**
 * Opens the request context and resolves the tenant:
 *  - `X-Tenant: <slug>` (mobile builds, shared API host), else
 *  - the Host header looked up in tenant_domains (web).
 * A request on a shared host without X-Tenant gets no tenant. The access guard then
 * rejects it unless the route is marked @TenantOptional().
 */
@Injectable()
export class ContextMiddleware implements NestMiddleware {
  constructor(
    @Inject(TENANT_DIRECTORY) private readonly tenants: TenantDirectory,
    @Inject(ENV) private readonly env: Env,
  ) {}

  async use(req: Request, res: Response, next: NextFunction): Promise<void> {
    const incoming = req.header('x-request-id');
    const requestId = incoming && SAFE_REQUEST_ID.test(incoming) ? incoming : randomUUID();
    res.setHeader('X-Request-Id', requestId);
    const ctx: RequestContext = {
      requestId,
      ip: req.ip,
      userAgent: req.header('user-agent')?.slice(0, 300),
    };

    try {
      // Provider webhooks cannot send headers: their URL carries the tenant (/v1/webhooks/<provider>/<slug>).
      const pathSlug = /^\/v1\/webhooks\/[a-z]+\/([^/?]+)/.exec(req.originalUrl)?.[1];
      const slug = (req.header('x-tenant') ?? pathSlug)?.trim().toLowerCase();
      const host = (req.hostname ?? '').toLowerCase();
      if (slug) {
        if (!TENANT_SLUG.test(slug)) throw Problems.tenantUnknown();
        const t = await this.tenants.findBySlug(slug);
        if (!t) throw Problems.tenantUnknown();
        ctx.tenant = t;
      } else if (host && !this.env.sharedApiHosts.has(host)) {
        const t = await this.tenants.findByHost(host);
        if (!t) throw Problems.tenantUnknown();
        ctx.tenant = t;
      }
      if (ctx.tenant?.status === 'suspended') throw Problems.tenantSuspended();
    } catch (err) {
      // Errors still need the context (request id) when the filter renders them.
      RequestContextStore.run(ctx, () => next(err));
      return;
    }
    RequestContextStore.run(ctx, () => next());
  }
}
