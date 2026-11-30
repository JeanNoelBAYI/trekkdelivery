import { createParamDecorator, ExecutionContext, SetMetadata } from '@nestjs/common';
import { Problems } from '../common/problem';
import { RequestContextStore, type Principal } from '../common/request-context';
import type { Permission } from './permissions';

export const CAN_KEY = 'trekk:can';
export const PUBLIC_KEY = 'trekk:public';
export const TENANT_OPTIONAL_KEY = 'trekk:tenant-optional';

/** The permission a caller needs. Every route needs exactly one of @Can or @Public (checked at boot and in CI). */
export const Can = (permission: Permission) => SetMetadata(CAN_KEY, permission);

/** No authentication. Use only for login, OTP, webhooks (which verify signatures) and health. */
export const Public = () => SetMetadata(PUBLIC_KEY, true);

/** Route works without a tenant (health, platform-level endpoints). */
export const TenantOptional = () => SetMetadata(TENANT_OPTIONAL_KEY, true);

export const CurrentPrincipal = createParamDecorator((_: unknown, _ctx: ExecutionContext): Principal => {
  const p = RequestContextStore.get()?.principal;
  if (!p) throw Problems.unauthenticated();
  return p;
});
