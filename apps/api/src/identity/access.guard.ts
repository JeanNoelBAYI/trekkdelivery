import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { Problems } from '../common/problem';
import { RequestContextStore } from '../common/request-context';
import { CAN_KEY, PUBLIC_KEY, TENANT_OPTIONAL_KEY } from './decorators';
import type { Permission } from './permissions';
import { TokenService } from './token.service';

/**
 * One global guard, fail-closed, in a fixed order:
 *  1. tenant present (unless @TenantOptional)
 *  2. @Public → allow
 *  3. valid bearer token whose tenant matches the request tenant
 *  4. route has @Can and the principal holds that permission
 * A route with neither @Public nor @Can is refused even if the boot-time audit was skipped.
 */
@Injectable()
export class AccessGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly tokens: TokenService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const targets = [context.getHandler(), context.getClass()];
    const ctx = RequestContextStore.require();

    const tenantOptional = this.reflector.getAllAndOverride<boolean>(TENANT_OPTIONAL_KEY, targets);
    if (!ctx.tenant && !tenantOptional) throw Problems.tenantRequired();

    if (this.reflector.getAllAndOverride<boolean>(PUBLIC_KEY, targets)) return true;

    const auth = context.switchToHttp().getRequest<Request>().header('authorization');
    const match = auth ? /^Bearer\s+([A-Za-z0-9._~+/-]+=*)$/.exec(auth) : null;
    if (!match?.[1]) throw Problems.unauthenticated();
    const principal = await this.tokens.verifyAccess(match[1]);
    if (!ctx.tenant || principal.tenantId !== ctx.tenant.id) throw Problems.tenantMismatch();
    ctx.principal = principal;

    const needed = this.reflector.getAllAndOverride<Permission | undefined>(CAN_KEY, targets);
    if (!needed) throw Problems.forbidden('Route does not declare a permission');
    if (!principal.permissions.has(needed)) throw Problems.forbidden();
    return true;
  }
}
