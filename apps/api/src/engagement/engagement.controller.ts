import { Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Put } from '@nestjs/common';
import type { z } from 'zod';
import type { Principal } from '../common/request-context';
import { Can, CurrentPrincipal, Public } from '../identity/decorators';
import { Contract, ValidBody } from '../openapi/contract';
import {
  CreateTicketBody, DataExportSchema, DeleteAccountBody, MerchantReviewsSchema, PrivacyBody, PrivacySchema, ReviewBody, ReviewSchema,
  TicketListSchema, TicketMessageBody, TicketSchema,
} from './engagement.contracts';
import { EngagementService } from './engagement.service';

const uuid = () => new ParseUUIDPipe();

@Controller()
export class ReviewsController {
  constructor(private readonly engagement: EngagementService) {}

  @Post('orders/:id/review') @Can('review.create.own') @HttpCode(201)
  @Contract({
    operationId: 'reviewOrder', tag: 'Reviews', summary: 'Rate the store for a delivered order',
    description: 'Once per order. The rider rating is added with the courier app (Phase 5).',
    body: ReviewBody, response: { status: 201, schema: ReviewSchema }, errors: ['REVIEW_NOT_ALLOWED', 'ALREADY_REVIEWED'],
  })
  review(@CurrentPrincipal() p: Principal, @Param('id', uuid()) id: string, @ValidBody() b: z.infer<typeof ReviewBody>) {
    return this.engagement.review(p, id, b);
  }

  @Get('merchants/:id/reviews') @Public()
  @Contract({ operationId: 'listMerchantReviews', tag: 'Discovery', summary: 'A store rating and its recent reviews', response: { status: 200, schema: MerchantReviewsSchema } })
  merchantReviews(@Param('id', uuid()) id: string) {
    return this.engagement.merchantReviews(id);
  }
}

@Controller('support/tickets')
export class SupportController {
  constructor(private readonly engagement: EngagementService) {}

  @Post() @Can('ticket.create.own') @HttpCode(201)
  @Contract({
    operationId: 'openTicket', tag: 'Support', summary: 'Ask for help, optionally about one of your orders',
    body: CreateTicketBody, response: { status: 201, schema: TicketSchema }, errors: ['TICKET_LIMIT', 'RATE_LIMITED'],
  })
  open(@CurrentPrincipal() p: Principal, @ValidBody() b: z.infer<typeof CreateTicketBody>) {
    return this.engagement.openTicket(p, b);
  }

  @Get() @Can('ticket.create.own')
  @Contract({ operationId: 'listMyTickets', tag: 'Support', summary: 'My support requests, latest activity first', response: { status: 200, schema: TicketListSchema } })
  mine(@CurrentPrincipal() p: Principal) {
    return this.engagement.myTickets(p);
  }

  @Get(':id') @Can('ticket.create.own')
  @Contract({ operationId: 'getMyTicket', tag: 'Support', summary: 'One support request with its conversation', response: { status: 200, schema: TicketSchema } })
  get(@CurrentPrincipal() p: Principal, @Param('id', uuid()) id: string) {
    return this.engagement.ticket(p, id);
  }

  @Post(':id/messages') @Can('ticket.create.own') @HttpCode(201)
  @Contract({
    operationId: 'replyToTicket', tag: 'Support', summary: 'Add a message (reopens a resolved request)',
    body: TicketMessageBody, response: { status: 201, schema: TicketSchema }, errors: ['TICKET_CLOSED', 'RATE_LIMITED'],
  })
  reply(@CurrentPrincipal() p: Principal, @Param('id', uuid()) id: string, @ValidBody() b: z.infer<typeof TicketMessageBody>) {
    return this.engagement.reply(p, id, b.body);
  }
}

/** NDPA rights: consent, access (export) and erasure. */
@Controller('me')
export class PrivacyController {
  constructor(private readonly engagement: EngagementService) {}

  @Get('privacy') @Can('me.read')
  @Contract({ operationId: 'getPrivacy', tag: 'Privacy', summary: 'Marketing consent and what we keep for how long', response: { status: 200, schema: PrivacySchema } })
  get(@CurrentPrincipal() p: Principal) {
    return this.engagement.privacy(p);
  }

  @Put('privacy') @Can('me.update')
  @Contract({ operationId: 'setPrivacy', tag: 'Privacy', summary: 'Opt in or out of marketing messages', body: PrivacyBody, response: { status: 200, schema: PrivacySchema } })
  set(@CurrentPrincipal() p: Principal, @ValidBody() b: z.infer<typeof PrivacyBody>) {
    return this.engagement.setPrivacy(p, b.marketingOptIn);
  }

  @Get('export') @Can('me.read')
  @Contract({
    operationId: 'exportMyData', tag: 'Privacy', summary: 'Download everything we hold about you (JSON)',
    response: { status: 200, schema: DataExportSchema }, errors: ['RATE_LIMITED'],
  })
  exportData(@CurrentPrincipal() p: Principal) {
    return this.engagement.exportData(p);
  }

  @Post('delete') @Can('me.update') @HttpCode(204)
  @Contract({
    operationId: 'deleteMyAccount', tag: 'Privacy', summary: 'Delete my account',
    description: 'Signs you out everywhere and removes your name, phone, email, addresses and the delivery addresses on past orders. '
      + 'Order and payment records stay for 7 years without them (tax law). Refused while an order is in progress.',
    body: DeleteAccountBody, response: { status: 204 }, errors: ['ACCOUNT_HAS_ACTIVE_ORDERS', 'STAFF_ACCOUNT'],
  })
  async remove(@CurrentPrincipal() p: Principal, @ValidBody() b: z.infer<typeof DeleteAccountBody>) {
    await this.engagement.deleteAccount(p, b.reason);
  }
}
