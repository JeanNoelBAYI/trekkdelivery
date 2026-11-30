import { Controller, Get, Inject } from '@nestjs/common';
import { z } from 'zod';
import { RequestContextStore } from '../common/request-context';
import { Public } from '../identity/decorators';
import { apiSchema, Contract } from '../openapi/contract';
import { TENANT_DIRECTORY, type TenantDirectory } from './tenant-directory';

const HEX = /^#[0-9a-fA-F]{6}$/;

export const TenantProfileSchema = apiSchema('TenantProfile', 'response', z.object({
  slug: z.string(),
  name: z.string(),
  branding: z.object({
    primaryColor: z.string().nullable().describe('Hex. Apps derive their accessible theme from it (@trekk/tokens)'),
    logoUrl: z.string().nullable(),
  }),
}));

/** What an app needs before sign-in to brand itself. Public, but only for the resolved tenant. */
@Controller('tenant')
export class TenantController {
  constructor(@Inject(TENANT_DIRECTORY) private readonly tenants: TenantDirectory) {}

  @Get() @Public()
  @Contract({ operationId: 'getTenantProfile', tag: 'Tenant', summary: 'Public profile and branding of the current tenant', response: { status: 200, schema: TenantProfileSchema } })
  async profile() {
    const ref = RequestContextStore.requireTenant();
    const p = await this.tenants.profile(ref.id);
    const b = (p?.branding ?? {}) as Record<string, unknown>;
    return {
      slug: ref.slug,
      name: p?.name ?? ref.slug,
      branding: {
        // Stored branding is operator input: pass through only well-formed values.
        primaryColor: typeof b.primaryColor === 'string' && HEX.test(b.primaryColor) ? b.primaryColor : null,
        logoUrl: typeof b.logoUrl === 'string' && /^https:\/\//.test(b.logoUrl) ? b.logoUrl : null,
      },
    };
  }
}
