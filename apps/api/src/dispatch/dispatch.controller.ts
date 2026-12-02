import { Controller, Get, HttpCode, Inject, Injectable, Logger, Param, ParseUUIDPipe, Post, Put, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import type { z } from 'zod';
import type { Principal } from '../common/request-context';
import { ENV, type Env } from '../config/env';
import { Can, CurrentPrincipal } from '../identity/decorators';
import { Contract, ValidBody, ValidQuery } from '../openapi/contract';
import {
  AdminCourierListSchema, AdminCourierQuery, AvailabilityBody, CashRemittanceBody, CourierApplicationBody, CourierDecisionBody,
  CourierProfileSchema, CurrentOfferSchema, DispatchSettingsBody, DispatchSettingsSchema, EarningsSchema, JobListSchema, JobSchema,
  JobStepBody, JobStepResultSchema, LocationAckSchema, LocationBody, ManualAssignBody, OfferResponseBody, OfferResultSchema, UnassignedListSchema,
} from './couriers.contracts';
import { CouriersService } from './couriers.service';
import { DispatchService } from './dispatch.service';
import { OpsService } from '../ops/ops.service';

const uuid = () => new ParseUUIDPipe();
const COURIER_ERRORS = ['NOT_A_COURIER'] as const;

/** The courier app (docs/05 "Courier"). */
@Controller('courier')
export class CourierController {
  constructor(private readonly couriers: CouriersService, private readonly dispatch: DispatchService) {}

  @Post('application') @Can('me.update') @HttpCode(201)
  @Contract({
    operationId: 'applyAsCourier', tag: 'Courier', summary: 'Apply to deliver',
    description: 'Runs the identity check (sandbox in development). Ops approves verified applicants; the courier role is granted then.',
    body: CourierApplicationBody, response: { status: 201, schema: CourierProfileSchema }, errors: ['ALREADY_APPLIED', 'NIN_IN_USE', 'KYC_UNAVAILABLE'],
  })
  apply(@CurrentPrincipal() p: Principal, @ValidBody() b: z.infer<typeof CourierApplicationBody>) {
    return this.couriers.apply(p, b);
  }

  @Get('me') @Can('me.read')
  @Contract({ operationId: 'getCourierProfile', tag: 'Courier', summary: 'My courier profile and application status', response: { status: 200, schema: CourierProfileSchema } })
  me(@CurrentPrincipal() p: Principal) {
    return this.couriers.profile(p);
  }

  @Put('availability') @Can('courier.availability.own')
  @Contract({
    operationId: 'setCourierAvailability', tag: 'Courier', summary: 'Go online or offline',
    description: 'Online needs an approved account and your location. Offline is refused during a job and declines a live offer.',
    body: AvailabilityBody, response: { status: 200, schema: CourierProfileSchema }, errors: ['COURIER_NOT_APPROVED', 'COURIER_HAS_ACTIVE_JOB'],
  })
  availability(@CurrentPrincipal() p: Principal, @ValidBody() b: z.infer<typeof AvailabilityBody>) {
    return this.couriers.setAvailability(p, b.online, b.location);
  }

  @Post('location') @Can('courier.location.own') @HttpCode(200)
  @Contract({ operationId: 'sendCourierLocation', tag: 'Courier', summary: 'Send a batch of GPS points', body: LocationBody, response: { status: 200, schema: LocationAckSchema } })
  location(@CurrentPrincipal() p: Principal, @ValidBody() b: z.infer<typeof LocationBody>) {
    return this.couriers.location(p, b.points);
  }

  @Get('offers/current') @Can('delivery.offer.respond.own')
  @Contract({ operationId: 'getCurrentOffer', tag: 'Courier', summary: 'The job offered to me right now, if any', response: { status: 200, schema: CurrentOfferSchema }, errors: COURIER_ERRORS })
  currentOffer(@CurrentPrincipal() p: Principal) {
    return this.dispatch.currentOffer(p);
  }

  @Post('offers/:id/response') @Can('delivery.offer.respond.own') @HttpCode(200)
  @Contract({
    operationId: 'respondToOffer', tag: 'Courier', summary: 'Accept or decline an offer',
    description: 'Accept is atomic: the first valid accept wins; a late or second accept gets OFFER_EXPIRED.',
    body: OfferResponseBody, response: { status: 200, schema: OfferResultSchema }, errors: ['OFFER_EXPIRED', 'COURIER_HAS_ACTIVE_JOB', ...COURIER_ERRORS],
  })
  respond(@CurrentPrincipal() p: Principal, @Param('id', uuid()) id: string, @ValidBody() b: z.infer<typeof OfferResponseBody>) {
    return this.dispatch.respond(p, id, b.accept);
  }

  @Get('jobs') @Can('delivery.transition.own')
  @Contract({ operationId: 'listMyJobs', tag: 'Courier', summary: 'My jobs in progress', response: { status: 200, schema: JobListSchema }, errors: COURIER_ERRORS })
  jobs(@CurrentPrincipal() p: Principal) {
    return this.dispatch.activeJobs(p);
  }

  @Get('jobs/:id') @Can('delivery.transition.own')
  @Contract({ operationId: 'getMyJob', tag: 'Courier', summary: 'One of my jobs', response: { status: 200, schema: JobSchema }, errors: COURIER_ERRORS })
  job(@CurrentPrincipal() p: Principal, @Param('id', uuid()) id: string) {
    return this.dispatch.job(p, id);
  }

  @Post('jobs/:id/steps') @Can('delivery.transition.own') @HttpCode(200)
  @Contract({
    operationId: 'stepMyJob', tag: 'Courier', summary: 'Arrived, picked up (store code), arrived, delivered (customer code), failed, or release',
    body: JobStepBody, response: { status: 200, schema: JobStepResultSchema },
    errors: ['DELIVERY_INVALID_TRANSITION', 'PICKUP_CODE_INVALID', 'DROPOFF_CODE_INVALID', 'DELIVERY_CONFLICT', ...COURIER_ERRORS],
  })
  step(@CurrentPrincipal() p: Principal, @Param('id', uuid()) id: string, @ValidBody() b: z.infer<typeof JobStepBody>) {
    return this.dispatch.step(p, id, b.step, { code: b.code, reason: b.reason });
  }

  @Get('earnings') @Can('courier.earnings.read.own')
  @Contract({ operationId: 'getMyEarnings', tag: 'Courier', summary: 'Today, last 7 days, unpaid balance and cash held', response: { status: 200, schema: EarningsSchema } })
  earnings(@CurrentPrincipal() p: Principal) {
    return this.couriers.earnings(p);
  }
}

/** Ops: courier approvals, cash hand-ins, dispatch settings and the unassigned queue. */
@Controller('admin')
export class AdminDispatchController {
  constructor(private readonly couriers: CouriersService) {}

  @Get('couriers') @Can('courier.read.any')
  @Contract({ operationId: 'adminListCouriers', tag: 'Admin: couriers', summary: 'Couriers and applications', query: AdminCourierQuery, response: { status: 200, schema: AdminCourierListSchema } })
  list(@ValidQuery() q: z.infer<typeof AdminCourierQuery>) {
    return this.couriers.adminList(q.status);
  }

  @Post('couriers/:id/status') @Can('courier.approve') @HttpCode(200)
  @Contract({
    operationId: 'adminDecideCourier', tag: 'Admin: couriers', summary: 'Approve, reject or suspend a courier',
    body: CourierDecisionBody, response: { status: 200, schema: CourierProfileSchema }, errors: ['KYC_NOT_VERIFIED', 'COURIER_STATUS_INVALID', 'COURIER_HAS_ACTIVE_JOB'],
  })
  decide(@Param('id', uuid()) id: string, @ValidBody() b: z.infer<typeof CourierDecisionBody>) {
    return this.couriers.decide(id, b.status, b.reason);
  }

  @Post('couriers/:id/cash-remittances') @Can('settlement.run') @HttpCode(200)
  @Contract({
    operationId: 'adminRecordCashRemittance', tag: 'Admin: couriers', summary: 'Record cash a courier handed in',
    body: CashRemittanceBody, response: { status: 200, schema: CourierProfileSchema }, errors: ['REMITTANCE_EXCEEDS_CASH'],
  })
  remit(@Param('id', uuid()) id: string, @ValidBody() b: z.infer<typeof CashRemittanceBody>) {
    return this.couriers.remitCash(id, b.amount, b.method, b.reference);
  }

  @Get('dispatch/settings') @Can('config.manage')
  @Contract({ operationId: 'adminGetDispatchSettings', tag: 'Admin: dispatch', summary: 'Offer timeout, search radius, cash float cap, courier pay, commission', response: { status: 200, schema: DispatchSettingsSchema } })
  settings() {
    return this.couriers.settings();
  }

  @Put('dispatch/settings') @Can('config.manage')
  @Contract({ operationId: 'adminPutDispatchSettings', tag: 'Admin: dispatch', summary: 'Change dispatch and courier pay settings', body: DispatchSettingsBody, response: { status: 200, schema: DispatchSettingsSchema } })
  putSettings(@ValidBody() b: z.infer<typeof DispatchSettingsBody>) {
    return this.couriers.putSettings(b);
  }

  @Get('dispatch/unassigned') @Can('ops.live.read')
  @Contract({ operationId: 'adminUnassignedDeliveries', tag: 'Admin: dispatch', summary: 'Jobs waiting for a courier', response: { status: 200, schema: UnassignedListSchema } })
  unassigned() {
    return this.couriers.unassigned();
  }

  @Post('dispatch/deliveries/:id/assign') @Can('dispatch.assign') @HttpCode(200)
  @Contract({
    operationId: 'adminAssignCourier', tag: 'Admin: dispatch', summary: 'Assign a courier by hand',
    body: ManualAssignBody, response: { status: 200, schema: UnassignedListSchema }, errors: ['DELIVERY_NOT_PENDING', 'COURIER_NOT_APPROVED', 'COURIER_HAS_ACTIVE_JOB'],
  })
  assign(@Param('id', uuid()) id: string, @ValidBody() b: z.infer<typeof ManualAssignBody>) {
    return this.couriers.manualAssign(id, b.courierId, b.reason);
  }
}

/** Runs the dispatch engine on a timer when DISPATCH_TICK_MS > 0 (development; production uses the worker role). */
@Injectable()
export class DispatchTimer implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('DispatchTimer');
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(@Inject(ENV) private readonly env: Env, private readonly dispatch: DispatchService, private readonly ops: OpsService) {}

  onModuleInit() {
    if (!this.env.DISPATCH_TICK_MS) return;
    this.timer = setInterval(() => {
      if (this.running) return;
      this.running = true;
      // Dispatch every tick; maintenance (unpaid orders, refund retries) at most once a minute.
      this.dispatch.tick().then(() => this.ops.maintenance()).catch((e) => this.log.error((e as Error).message)).finally(() => { this.running = false; });
    }, this.env.DISPATCH_TICK_MS);
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }
}
