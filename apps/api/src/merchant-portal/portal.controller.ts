import { Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Put } from '@nestjs/common';
import type { z } from 'zod';
import type { Principal } from '../common/request-context';
import { Can, CurrentPrincipal } from '../identity/decorators';
import { Contract, ValidBody, ValidQuery } from '../openapi/contract';
import {
  CatalogImportBody, CatalogImportSchema, CommissionBody, CommissionSchema, DashboardQuery, DashboardSchema, MerchantApplicationBody, MerchantApplicationSchema,
  MerchantBankBody, MerchantBankSchema, StatementQuery, StatementSchema,
} from './portal.contracts';
import { PortalService } from './portal.service';

const uuid = () => new ParseUUIDPipe();

/** Store owners: application, bank account, dashboard, statements, menu import (docs/05 "Merchant portal"). */
@Controller('merchant')
export class PortalController {
  constructor(private readonly portal: PortalService) {}

  @Post('applications') @Can('me.update') @HttpCode(201)
  @Contract({
    operationId: 'applyAsMerchant', tag: 'Merchant portal', summary: 'Apply to sell: creates the store (in review), its first branch, and makes you its owner',
    description: 'Sign in again (or refresh) to act for the new store. Approval needs hours, a menu and a bank account.',
    body: MerchantApplicationBody, response: { status: 201, schema: MerchantApplicationSchema }, errors: ['ALREADY_APPLIED', 'BRANCH_OUTSIDE_CITY'],
  })
  apply(@CurrentPrincipal() p: Principal, @ValidBody() b: z.infer<typeof MerchantApplicationBody>) {
    return this.portal.apply(p, b);
  }

  @Get('merchants/:id/application') @Can('merchant.read.own')
  @Contract({ operationId: 'getMerchantApplication', tag: 'Merchant portal', summary: 'Review status and what is still needed', response: { status: 200, schema: MerchantApplicationSchema } })
  status(@CurrentPrincipal() p: Principal, @Param('id', uuid()) id: string) {
    return this.portal.status(p, id);
  }

  @Get('merchants/:id/bank') @Can('merchant.finance.read.own')
  @Contract({ operationId: 'getMerchantBank', tag: 'Merchant portal', summary: 'Settlement bank account (last 4 digits)', response: { status: 200, schema: MerchantBankSchema } })
  bank(@CurrentPrincipal() p: Principal, @Param('id', uuid()) id: string) {
    return this.portal.bank(p, id);
  }

  @Put('merchants/:id/bank') @Can('merchant.update.own')
  @Contract({ operationId: 'setMerchantBank', tag: 'Merchant portal', summary: 'Set the settlement bank account (stored encrypted)', body: MerchantBankBody, response: { status: 200, schema: MerchantBankSchema } })
  setBank(@CurrentPrincipal() p: Principal, @Param('id', uuid()) id: string, @ValidBody() b: z.infer<typeof MerchantBankBody>) {
    return this.portal.setBank(p, id, b);
  }

  @Get('merchants/:id/dashboard') @Can('merchant.read.own')
  @Contract({ operationId: 'getMerchantDashboard', tag: 'Merchant portal', summary: 'Orders, sales, prep time, cancellations, rating, top items', query: DashboardQuery, response: { status: 200, schema: DashboardSchema } })
  dashboard(@CurrentPrincipal() p: Principal, @Param('id', uuid()) id: string, @ValidQuery() q: z.infer<typeof DashboardQuery>) {
    return this.portal.dashboard(p, id, q.days);
  }

  @Get('merchants/:id/statement') @Can('merchant.finance.read.own')
  @Contract({ operationId: 'getMerchantStatement', tag: 'Merchant portal', summary: 'Delivered orders with commission and net, from the ledger', query: StatementQuery, response: { status: 200, schema: StatementSchema } })
  statement(@CurrentPrincipal() p: Principal, @Param('id', uuid()) id: string, @ValidQuery() q: z.infer<typeof StatementQuery>) {
    return this.portal.statement(p, id, q.from, q.to);
  }

  @Post('merchants/:id/catalog/import') @Can('catalog.manage.own') @HttpCode(200)
  @Contract({
    operationId: 'importMerchantCatalog', tag: 'Merchant portal', summary: 'Import products from CSV (check first with dryRun)',
    body: CatalogImportBody, response: { status: 200, schema: CatalogImportSchema },
  })
  importCatalog(@CurrentPrincipal() p: Principal, @Param('id', uuid()) id: string, @ValidBody() b: z.infer<typeof CatalogImportBody>) {
    return this.portal.importCatalog(p, id, b.csv, b.dryRun);
  }
}

@Controller('admin/merchants')
export class AdminCommissionController {
  constructor(private readonly portal: PortalService) {}

  @Put(':id/commission') @Can('commission.manage')
  @Contract({ operationId: 'adminSetMerchantCommission', tag: 'Admin: merchants', summary: 'Commission for one store (null: tenant default)', body: CommissionBody, response: { status: 200, schema: CommissionSchema } })
  set(@Param('id', uuid()) id: string, @ValidBody() b: z.infer<typeof CommissionBody>) {
    return this.portal.setCommission(id, b.commissionBps);
  }
}
