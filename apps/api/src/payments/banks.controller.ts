import { Controller, Get, HttpCode, Inject, Post } from '@nestjs/common';
import { z } from 'zod';
import { ProblemError, Problems } from '../common/problem';
import { RATE_LIMITER, type RateLimiter } from '../common/rate-limiter';
import type { Principal } from '../common/request-context';
import { Can, CurrentPrincipal } from '../identity/decorators';
import { apiSchema, Contract, ValidBody } from '../openapi/contract';
import { PAYSTACK, type PaystackGateway } from './paystack';
import { TenantSecrets } from './tenant-secrets';

const BankListSchema = apiSchema('BankList', 'response', z.object({ data: z.array(z.object({ name: z.string(), code: z.string() })) }));
const ResolveBody = apiSchema('ResolveAccountRequest', 'request', z.object({
  bankCode: z.string().regex(/^[0-9A-Z]{3,10}$/), accountNumber: z.string().regex(/^\d{10}$/, '10-digit account number (NUBAN)'),
}));
const ResolvedSchema = apiSchema('ResolvedAccount', 'response', z.object({ accountName: z.string() }));

const unavailable = () => new ProblemError(503, 'BANKS_UNAVAILABLE', 'Bank details cannot be checked right now. Try again shortly');
const notResolved = () => new ProblemError(422, 'ACCOUNT_NOT_RESOLVED', 'The bank did not recognise that account number. Check the number and the bank');

/**
 * Bank list and account-name lookup (Paystack, with the tenant's key), so stores and riders see the
 * name on the account before saving it, and payouts go to the right person.
 */
@Controller('banks')
export class BanksController {
  constructor(
    @Inject(PAYSTACK) private readonly paystack: PaystackGateway,
    private readonly secrets: TenantSecrets,
    @Inject(RATE_LIMITER) private readonly limiter: RateLimiter,
  ) {}

  @Get() @Can('me.read')
  @Contract({ operationId: 'listBanks', tag: 'Payments', summary: 'Nigerian banks (name and code)', response: { status: 200, schema: BankListSchema }, errors: ['BANKS_UNAVAILABLE', 'PAYMENTS_NOT_CONFIGURED'] })
  async list() {
    if (!this.paystack.banks) throw unavailable();
    const keys = await this.secrets.paystack();
    try {
      return { data: await this.paystack.banks(keys.secretKey) };
    } catch {
      throw unavailable();
    }
  }

  @Post('resolve') @Can('me.update') @HttpCode(200)
  @Contract({
    operationId: 'resolveBankAccount', tag: 'Payments', summary: 'Name on a bank account (10 lookups per 10 minutes)',
    body: ResolveBody, response: { status: 200, schema: ResolvedSchema }, errors: ['ACCOUNT_NOT_RESOLVED', 'BANKS_UNAVAILABLE', 'RATE_LIMITED'],
  })
  async resolve(@CurrentPrincipal() p: Principal, @ValidBody() b: z.infer<typeof ResolveBody>) {
    const d = await this.limiter.hit(`bank-resolve:${p.userId}`, 10, 600);
    if (!d.allowed) throw Problems.rateLimited(d.retryAfterSeconds);
    if (!this.paystack.resolveAccount) throw unavailable();
    const keys = await this.secrets.paystack();
    let r;
    try {
      r = await this.paystack.resolveAccount(keys.secretKey, b.accountNumber, b.bankCode);
    } catch {
      throw unavailable();
    }
    if (!r) throw notResolved();
    return r;
  }
}
