import { Controller, Delete, Get, HttpCode, Param, Post, Put } from '@nestjs/common';
import { z } from 'zod';
import { Problems } from '../common/problem';
import { Can } from '../identity/decorators';
import { apiSchema, Contract, ValidBody } from '../openapi/contract';
import { Timestamp } from '../openapi/common-schemas';
import { IntegrationsService } from './integrations.service';

const Account = z.enum(['tenant', 'platform', 'none', 'development']).describe('Whose account is used: this tenant\'s own, the platform\'s, none, or the development stand-in');

const IntegrationStatusSchema = apiSchema('IntegrationStatus', 'response', z.object({
  sms: z.object({ provider: z.string(), account: Account, senderId: z.string().nullable(), updatedAt: Timestamp.nullable(), lastVerifiedAt: Timestamp.nullable() }),
  identity: z.object({ provider: z.string(), account: Account, updatedAt: Timestamp.nullable(), lastVerifiedAt: Timestamp.nullable() }),
  paystack: z.object({ configured: z.boolean(), mode: z.enum(['test', 'live']).nullable(), updatedAt: Timestamp.nullable(), lastVerifiedAt: Timestamp.nullable() }),
  maps: z.object({ provider: z.string(), places: z.boolean() }),
}));

const TermiiBody = apiSchema('TermiiKeys', 'request', z.object({
  apiKey: z.string().trim().min(10).max(200),
  senderId: z.string().trim().regex(/^[A-Za-z0-9 ]{3,11}$/, 'Sender ID: 3 to 11 letters or digits, as registered with Termii'),
  baseUrl: z.string().trim().url().regex(/^https:\/\/[a-z0-9.-]+\.termii\.com\/?$/i, 'The base URL from your Termii dashboard, e.g. https://v3.api.termii.com').optional(),
}));

const DojahBody = apiSchema('DojahKeys', 'request', z.object({
  appId: z.string().trim().min(6).max(100),
  secretKey: z.string().trim().min(10).max(200),
  sandbox: z.boolean().default(false),
}));

const TestSmsBody = apiSchema('TestSmsRequest', 'request', z.object({ phone: z.string().min(7).max(20) }));
const TestSmsSchema = apiSchema('TestSmsResult', 'response', z.object({ sent: z.boolean(), to: z.string() }));

/** Tenant-owned provider accounts: SMS (Termii) and identity checks (Dojah). Paystack keys live under payments. */
@Controller('admin/integrations')
export class IntegrationsController {
  constructor(private readonly integrations: IntegrationsService) {}

  @Get() @Can('integration.manage')
  @Contract({ operationId: 'adminIntegrationStatus', tag: 'Admin: integrations', summary: 'Which provider accounts this tenant uses, and when they were last checked', response: { status: 200, schema: IntegrationStatusSchema } })
  status() {
    return this.integrations.status();
  }

  @Put('termii') @Can('integration.manage')
  @Contract({
    operationId: 'adminPutTermiiKeys', tag: 'Admin: integrations', summary: 'Use this tenant\'s own Termii account (write-only)',
    description: 'The key is checked with Termii (balance call) before it is saved. Stored encrypted, never returned or audited.',
    body: TermiiBody, response: { status: 200, schema: IntegrationStatusSchema }, errors: ['INTEGRATION_REJECTED', 'INTEGRATION_UNREACHABLE'],
  })
  putTermii(@ValidBody() b: z.infer<typeof TermiiBody>) {
    return this.integrations.putTermii(b);
  }

  @Put('dojah') @Can('integration.manage')
  @Contract({
    operationId: 'adminPutDojahKeys', tag: 'Admin: integrations', summary: 'Use this tenant\'s own Dojah app for identity checks (write-only)',
    description: 'Checked with Dojah (balance call) before saving. Stored encrypted, never returned or audited.',
    body: DojahBody, response: { status: 200, schema: IntegrationStatusSchema }, errors: ['INTEGRATION_REJECTED', 'INTEGRATION_UNREACHABLE'],
  })
  putDojah(@ValidBody() b: z.infer<typeof DojahBody>) {
    return this.integrations.putDojah(b);
  }

  @Delete(':provider') @Can('integration.manage')
  @Contract({ operationId: 'adminRemoveIntegration', tag: 'Admin: integrations', summary: 'Stop using this tenant\'s own account (termii or dojah); the platform account is used again', response: { status: 200, schema: IntegrationStatusSchema } })
  remove(@Param('provider') provider: string) {
    if (provider !== 'termii' && provider !== 'dojah') throw Problems.notFound('Integration');
    return this.integrations.remove(provider);
  }

  @Post('sms/test') @Can('integration.manage') @HttpCode(200)
  @Contract({
    operationId: 'adminTestSms', tag: 'Admin: integrations', summary: 'Send one test text message (5 per hour)',
    body: TestSmsBody, response: { status: 200, schema: TestSmsSchema }, errors: ['SMS_UNAVAILABLE', 'SMS_NOT_CONFIGURED', 'SMS_DAILY_LIMIT'],
  })
  testSms(@ValidBody() b: z.infer<typeof TestSmsBody>) {
    return this.integrations.testSms(b.phone);
  }
}
