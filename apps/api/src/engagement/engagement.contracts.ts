import { z } from 'zod';
import { apiSchema } from '../openapi/contract';
import { Timestamp, Uuid } from '../openapi/common-schemas';
import { RatingSchema } from './ratings';

// ───────────── Reviews ─────────────

export const ReviewBody = apiSchema('ReviewInput', 'request', z.object({
  rating: z.number().int().min(1).max(5),
  comment: z.string().trim().min(1).max(1000).optional(),
}));

export const ReviewSchema = apiSchema('Review', 'response', z.object({
  rating: z.number().int(),
  comment: z.string().nullable(),
  createdAt: Timestamp,
}));

export const MerchantReviewsSchema = apiSchema('MerchantReviews', 'response', z.object({
  rating: RatingSchema,
  data: z.array(ReviewSchema).describe('Most recent first. Reviews carry no customer details'),
}));

// ───────────── Support ─────────────

export const TICKET_CATEGORIES = ['order_issue', 'missing_or_wrong_item', 'payment', 'refund', 'account', 'other'] as const;
const Category = z.enum(TICKET_CATEGORIES);
const TicketStatus = z.enum(['open', 'waiting_on_customer', 'resolved', 'closed']);

export const CreateTicketBody = apiSchema('CreateTicketInput', 'request', z.object({
  category: Category,
  orderId: Uuid.optional().describe('The order this is about (must be yours)'),
  subject: z.string().trim().min(3).max(120),
  message: z.string().trim().min(1).max(4000),
}));

export const TicketMessageBody = apiSchema('TicketMessageInput', 'request', z.object({ body: z.string().trim().min(1).max(4000) }));

const TicketMessageSchema = z.object({
  id: z.string(),
  from: z.enum(['you', 'support']),
  body: z.string(),
  createdAt: Timestamp,
});

export const TicketSummarySchema = apiSchema('TicketSummary', 'response', z.object({
  id: z.string(),
  category: Category,
  status: TicketStatus,
  subject: z.string(),
  order: z.object({ id: z.string(), number: z.number().int() }).nullable(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
}));

export const TicketSchema = apiSchema('Ticket', 'response', TicketSummarySchema.extend({
  messages: z.array(TicketMessageSchema).describe('Oldest first. Internal staff notes are never included'),
}));

export const TicketListSchema = apiSchema('TicketList', 'response', z.object({ data: z.array(TicketSummarySchema) }));

// ───────────── Privacy ─────────────

export const PrivacySchema = apiSchema('PrivacySettings', 'response', z.object({
  marketingOptIn: z.boolean().describe('Offers and news by SMS, email and push. Order updates are always sent'),
  marketingOptInAt: Timestamp.nullable(),
  retention: z.array(z.object({ data: z.string(), kept: z.string() })).describe('What we keep and for how long (NDPA notice)'),
}));

export const PrivacyBody = apiSchema('PrivacyInput', 'request', z.object({ marketingOptIn: z.boolean() }));

export const DeleteAccountBody = apiSchema('DeleteAccountInput', 'request', z.object({
  confirm: z.literal('DELETE').describe('Type DELETE to confirm'),
  reason: z.string().trim().max(300).optional(),
}));

export const DataExportSchema = apiSchema('DataExport', 'response', z.object({
  generatedAt: Timestamp,
  profile: z.record(z.string(), z.unknown()),
  addresses: z.array(z.record(z.string(), z.unknown())),
  orders: z.array(z.record(z.string(), z.unknown())),
  reviews: z.array(z.record(z.string(), z.unknown())),
  supportTickets: z.array(z.record(z.string(), z.unknown())),
  devices: z.array(z.record(z.string(), z.unknown())),
}).describe('Everything we hold about you, as JSON (NDPA right of access)'));
