import { Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Put } from '@nestjs/common';
import { z } from 'zod';
import type { Principal } from '../common/request-context';
import { FinanceService } from '../finance/finance.service';
import { Can, CurrentPrincipal } from '../identity/decorators';
import { apiSchema, Contract, ValidBody, ValidQuery } from '../openapi/contract';
import { MinorAmount, MoneySchema, Timestamp, Uuid } from '../openapi/common-schemas';
import { OrderSchema } from '../orders/orders.contracts';
import { OrdersService } from '../orders/orders.service';
import { PlatformService } from '../platform/platform.service';
import { OpsService } from './ops.service';

const uuid = () => new ParseUUIDPipe();
const Reason = z.string().trim().min(3).max(300);

// ───────────── Contracts ─────────────

const LiveSchema = apiSchema('OpsLive', 'response', z.object({
  at: Timestamp,
  delayedCount: z.number().int(),
  orders: z.array(z.object({
    id: z.string(), number: z.number().int(), status: z.string(), stage: z.string(), merchant: z.string(), branch: z.string(),
    ageMinutes: z.number().int(), paymentMethod: z.string(), total: MoneySchema,
    delivery: z.object({ id: z.string(), status: z.string(), courierId: z.string().nullable(), courierName: z.string().nullable(), failedOffers: z.number().int() }).nullable(),
    delayed: z.string().nullable().describe('Why the order is late, if it is'),
  })),
  couriers: z.array(z.object({
    id: z.string(), name: z.string(), vehicleType: z.string(), activeJobs: z.number().int(),
    location: z.object({ lat: z.number(), lng: z.number(), at: Timestamp, ageSeconds: z.number().int() }).nullable(),
  })),
}));
const OpsCancelBody = apiSchema('OpsCancelInput', 'request', z.object({ reason: Reason }));
const OpsRefundBody = apiSchema('OpsRefundInput', 'request', z.object({ reason: Reason, amount: MinorAmount.min(1).optional().describe('Required for delivered orders (partial goodwill refund); default: everything not yet refunded') }));
const ReassignBody = apiSchema('ReassignInput', 'request', z.object({ reason: Reason, courierId: Uuid.optional().describe('Give the job to this courier; omit to send it back to automatic dispatch') }));

const PayoutKind = z.enum(['merchant', 'courier']);
const BatchSummary = z.object({ id: z.string(), kind: PayoutKind, status: z.enum(['draft', 'processing', 'completed', 'cancelled']), total: MoneySchema, payouts: z.number().int(), createdAt: Timestamp, approvedAt: Timestamp.nullable() });
const BatchListSchema = apiSchema('PayoutBatchList', 'response', z.object({ data: z.array(BatchSummary) }));
const BatchSchema = apiSchema('PayoutBatch', 'response', z.object({
  id: z.string(), kind: PayoutKind, status: z.enum(['draft', 'processing', 'completed', 'cancelled']), total: MoneySchema,
  createdBy: z.string(), approvedBy: z.string().nullable(), createdAt: Timestamp, approvedAt: Timestamp.nullable(),
  payouts: z.array(z.object({
    id: z.string(), name: z.string(), beneficiaryId: z.string(), amount: MoneySchema, earnings: MoneySchema, tips: MoneySchema, cashNetted: MoneySchema,
    bank: z.object({ code: z.string(), accountLast4: z.string(), accountName: z.string() }).nullable(),
    status: z.enum(['pending', 'processing', 'success', 'failed', 'reversed', 'skipped']), reference: z.string(), failureReason: z.string().nullable(),
    sentAt: Timestamp.nullable(), settledAt: Timestamp.nullable(),
  })),
}));
const CreateBatchBody = apiSchema('CreatePayoutBatchInput', 'request', z.object({ kind: PayoutKind }));
const ReconQuery = apiSchema('ReconciliationQuery', 'request', z.object({ from: z.iso.date(), to: z.iso.date() }));
const ReconSchema = apiSchema('Reconciliation', 'response', z.object({
  from: Timestamp, to: Timestamp, allMatch: z.boolean(), pspClearingBalance: MoneySchema.describe('What should be in the tenant Paystack balance per the ledger'),
  lines: z.array(z.object({ name: z.string(), records: MoneySchema, ledger: MoneySchema, difference: MoneySchema, matches: z.boolean() })),
}));

const TenantSummary = z.object({
  id: z.string(), slug: z.string(), name: z.string(), status: z.enum(['onboarding', 'active', 'suspended']), createdAt: Timestamp,
  primaryColor: z.string().nullable(), approvedStores: z.number().int(), approvedCouriers: z.number().int(), orders30d: z.number().int(), admins: z.number().int(),
});
const TenantListSchema = apiSchema('PlatformTenantList', 'response', z.object({ data: z.array(TenantSummary) }));
const TenantSchema = apiSchema('PlatformTenant', 'response', TenantSummary);
const CreateTenantBody = apiSchema('CreateTenantInput', 'request', z.object({
  slug: z.string().trim().toLowerCase().regex(/^[a-z][a-z0-9-]{2,38}[a-z0-9]$/, 'lowercase letters, digits and dashes, 4 to 40 characters'),
  name: z.string().trim().min(2).max(120),
  primaryColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
  currency: z.enum(['NGN']).default('NGN'),
  admin: z.object({ email: z.email().max(200), name: z.string().trim().min(2).max(120) }),
}));
const CreatedTenantSchema = apiSchema('CreatedTenant', 'response', z.object({
  tenant: TenantSummary,
  admin: z.object({
    email: z.string(), inviteUrl: z.string().describe('Emailed to the admin; shown once here in case the email does not arrive'),
    emailed: z.boolean(), signInUrl: z.string(),
  }),
}));
const TenantStatusBody = apiSchema('TenantStatusInput', 'request', z.object({ status: z.enum(['onboarding', 'active', 'suspended']), reason: Reason }));
const BrandingBody = apiSchema('BrandingInput', 'request', z.object({
  name: z.string().trim().min(2).max(120).optional(),
  primaryColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).nullable().optional(),
  logoUrl: z.url({ protocol: /^https$/ }).max(500).nullable().optional(),
}));
const BrandingSchema = apiSchema('Branding', 'response', z.object({ slug: z.string(), name: z.string(), branding: z.object({ primaryColor: z.string().nullable(), logoUrl: z.string().nullable() }) }));

// ───────────── Controllers ─────────────

/** Operations (PRD J4): live board, order detail, interventions. */
@Controller('admin')
export class OpsController {
  constructor(private readonly ops: OpsService, private readonly orders: OrdersService) {}

  @Get('ops/live') @Can('ops.live.read')
  @Contract({ operationId: 'opsLive', tag: 'Admin: operations', summary: 'Active orders (with delays) and online couriers', response: { status: 200, schema: LiveSchema } })
  live() {
    return this.ops.live();
  }

  @Get('orders/:id') @Can('order.read.any')
  @Contract({ operationId: 'adminGetOrder', tag: 'Admin: orders', summary: 'One order with its courier job and codes', response: { status: 200, schema: OrderSchema } })
  get(@Param('id', uuid()) id: string) {
    return this.orders.adminGet(id);
  }

  @Post('orders/:id/cancel') @Can('order.intervene') @HttpCode(200)
  @Contract({
    operationId: 'opsCancelOrder', tag: 'Admin: operations', summary: 'Cancel for either party before pickup (full refund, courier job withdrawn)',
    body: OpsCancelBody, response: { status: 200, schema: OrderSchema }, errors: ['ORDER_INVALID_TRANSITION'],
  })
  cancel(@CurrentPrincipal() p: Principal, @Param('id', uuid()) id: string, @ValidBody() b: z.infer<typeof OpsCancelBody>) {
    return this.orders.opsCancel(p, id, b.reason);
  }

  @Post('orders/:id/refund') @Can('refund.issue') @HttpCode(200)
  @Contract({
    operationId: 'opsRefundOrder', tag: 'Admin: operations', summary: 'Refund a failed delivery in full, or part of a delivered order (goodwill)',
    body: OpsRefundBody, response: { status: 200, schema: OrderSchema }, errors: ['NOT_REFUNDABLE'],
  })
  refund(@CurrentPrincipal() p: Principal, @Param('id', uuid()) id: string, @ValidBody() b: z.infer<typeof OpsRefundBody>) {
    return this.orders.opsRefund(p, id, b.reason, b.amount);
  }

  @Post('dispatch/deliveries/:id/reassign') @Can('dispatch.assign') @HttpCode(200)
  @Contract({
    operationId: 'opsReassignDelivery', tag: 'Admin: dispatch', summary: 'Take a job from its courier before pickup; give it to another or back to dispatch',
    body: ReassignBody, response: { status: 200, schema: LiveSchema }, errors: ['GOODS_ON_BOARD', 'SAME_COURIER', 'COURIER_NOT_APPROVED', 'COURIER_HAS_ACTIVE_JOB'],
  })
  reassign(@Param('id', uuid()) id: string, @ValidBody() b: z.infer<typeof ReassignBody>) {
    return this.ops.reassign(id, b.reason, b.courierId);
  }
}

/** Finance (PRD J5): payout batches with maker-checker, reconciliation. */
@Controller('admin/finance')
export class FinanceController {
  constructor(private readonly finance: FinanceService) {}

  @Get('payout-batches') @Can('finance.read')
  @Contract({ operationId: 'listPayoutBatches', tag: 'Admin: finance', summary: 'Payout batches, newest first', response: { status: 200, schema: BatchListSchema } })
  list() {
    return this.finance.batches();
  }

  @Post('payout-batches') @Can('settlement.run') @HttpCode(201)
  @Contract({
    operationId: 'createPayoutBatch', tag: 'Admin: finance', summary: 'Freeze what stores or couriers are owed into a draft batch',
    body: CreateBatchBody, response: { status: 201, schema: BatchSchema }, errors: ['NOTHING_TO_PAY'],
  })
  create(@ValidBody() b: z.infer<typeof CreateBatchBody>) {
    return this.finance.createBatch(b.kind);
  }

  @Get('payout-batches/:id') @Can('finance.read')
  @Contract({ operationId: 'getPayoutBatch', tag: 'Admin: finance', summary: 'A batch with its payouts', response: { status: 200, schema: BatchSchema } })
  get(@Param('id', uuid()) id: string) {
    return this.finance.batch(id);
  }

  @Post('payout-batches/:id/approve') @Can('settlement.run') @HttpCode(200)
  @Contract({
    operationId: 'approvePayoutBatch', tag: 'Admin: finance', summary: 'Second person approves: transfers are sent through Paystack',
    response: { status: 200, schema: BatchSchema }, errors: ['MAKER_CHECKER', 'BATCH_NOT_DRAFT', 'PAYMENTS_NOT_CONFIGURED'],
  })
  approve(@Param('id', uuid()) id: string) {
    return this.finance.approveBatch(id);
  }

  @Post('payout-batches/:id/cancel') @Can('settlement.run') @HttpCode(200)
  @Contract({ operationId: 'cancelPayoutBatch', tag: 'Admin: finance', summary: 'Cancel a draft batch', response: { status: 200, schema: BatchSchema }, errors: ['BATCH_NOT_DRAFT'] })
  cancel(@Param('id', uuid()) id: string) {
    return this.finance.cancelBatch(id);
  }

  @Get('reconciliation') @Can('finance.read')
  @Contract({ operationId: 'getReconciliation', tag: 'Admin: finance', summary: 'Payments, refunds and payouts against the ledger for a period', query: ReconQuery, response: { status: 200, schema: ReconSchema } })
  recon(@ValidQuery() q: z.infer<typeof ReconQuery>) {
    const lagos = (d: string) => new Date(Date.parse(`${d}T00:00:00Z`) - 3_600_000);
    return this.finance.reconciliation(lagos(q.from), new Date(lagos(q.to).getTime() + 86_400_000));
  }
}

/** Tenant branding (super admin). */
@Controller('admin')
export class BrandingController {
  constructor(private readonly platform: PlatformService) {}

  @Put('branding') @Can('config.manage')
  @Contract({ operationId: 'setBranding', tag: 'Admin: setup', summary: 'Name, brand colour and logo', body: BrandingBody, response: { status: 200, schema: BrandingSchema } })
  set(@ValidBody() b: z.infer<typeof BrandingBody>) {
    return this.platform.setBranding(b);
  }
}

const ProvidersSchema = apiSchema('ProviderHealth', 'response', z.object({
  at: Timestamp,
  providers: z.array(z.object({
    name: z.string(), circuit: z.enum(['closed', 'open', 'half-open']), calls: z.number().int(), failures: z.number().int(),
    retries: z.number().int(), shortCircuited: z.number().int(), averageMs: z.number().int().nullable(),
    lastError: z.string().nullable(), lastErrorAt: Timestamp.nullable(),
  })),
}));

@Controller('platform/health')
export class PlatformHealthController {
  constructor(private readonly platform: PlatformService) {}

  @Get('providers') @Can('platform.read')
  @Contract({ operationId: 'platformProviderHealth', tag: 'Platform', summary: 'Outside providers seen by this API process: calls, failures, circuit state', response: { status: 200, schema: ProvidersSchema } })
  providers() {
    return this.platform.providers();
  }
}

/** Platform console (SaaS owner): only on the platform tenant. */
@Controller('platform/tenants')
export class PlatformController {
  constructor(private readonly platform: PlatformService) {}

  @Get() @Can('platform.read')
  @Contract({ operationId: 'platformListTenants', tag: 'Platform', summary: 'Tenants with stores, couriers and recent orders', response: { status: 200, schema: TenantListSchema } })
  list() {
    return this.platform.list();
  }

  @Post() @Can('platform.tenants.manage') @HttpCode(201)
  @Contract({
    operationId: 'platformCreateTenant', tag: 'Platform', summary: 'Create a tenant and its first super admin',
    body: CreateTenantBody, response: { status: 201, schema: CreatedTenantSchema }, errors: ['SLUG_TAKEN'],
  })
  create(@ValidBody() b: z.infer<typeof CreateTenantBody>) {
    return this.platform.create(b);
  }

  @Post(':id/status') @Can('platform.tenants.manage') @HttpCode(200)
  @Contract({ operationId: 'platformSetTenantStatus', tag: 'Platform', summary: 'Activate (go live) or suspend a tenant', body: TenantStatusBody, response: { status: 200, schema: TenantSchema }, errors: ['PLATFORM_TENANT'] })
  status(@Param('id', uuid()) id: string, @ValidBody() b: z.infer<typeof TenantStatusBody>) {
    return this.platform.setStatus(id, b.status, b.reason);
  }
}
