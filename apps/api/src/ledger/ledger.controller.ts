import { Controller, Get, Param, ParseUUIDPipe } from '@nestjs/common';
import { z } from 'zod';
import { Can } from '../identity/decorators';
import { apiSchema, Contract } from '../openapi/contract';
import { MoneySchema, Timestamp } from '../openapi/common-schemas';
import { LedgerService } from './ledger.service';

const TrialBalanceSchema = apiSchema('TrialBalance', 'response', z.object({
  currency: z.string(),
  accounts: z.array(z.object({
    code: z.string(), ownerType: z.string(), ownerId: z.string().nullable(),
    debit: MoneySchema, credit: MoneySchema, balance: MoneySchema.describe('On the account\'s normal side'),
  })),
  totalDebit: MoneySchema,
  totalCredit: MoneySchema,
  balanced: z.boolean(),
}));

const OrderLedgerSchema = apiSchema('OrderLedger', 'response', z.object({
  data: z.array(z.object({
    id: z.string(), type: z.string(), postedAt: Timestamp, memo: z.string().nullable(),
    entries: z.array(z.object({
      account: z.string(), ownerType: z.string(), ownerId: z.string().nullable(), direction: z.enum(['dr', 'cr']), amount: MoneySchema,
    })),
  })),
}));

@Controller('admin/ledger')
export class AdminLedgerController {
  constructor(private readonly ledger: LedgerService) {}

  @Get('trial-balance') @Can('finance.read')
  @Contract({ operationId: 'adminTrialBalance', tag: 'Admin: finance', summary: 'Every ledger account with debits, credits and balance', response: { status: 200, schema: TrialBalanceSchema } })
  trialBalance() {
    return this.ledger.trialBalance();
  }

  @Get('orders/:id') @Can('finance.read')
  @Contract({ operationId: 'adminOrderLedger', tag: 'Admin: finance', summary: 'Ledger transactions for one order', response: { status: 200, schema: OrderLedgerSchema } })
  async forOrder(@Param('id', new ParseUUIDPipe()) id: string) {
    return { data: await this.ledger.forOrder(id) };
  }
}
