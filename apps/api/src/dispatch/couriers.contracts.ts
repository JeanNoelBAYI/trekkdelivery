import { z } from 'zod';
import { apiSchema } from '../openapi/contract';
import { MinorAmount, MoneySchema, Timestamp, Uuid } from '../openapi/common-schemas';

const Vehicle = z.enum(['bicycle', 'motorbike', 'car', 'van']);
const CourierStatus = z.enum(['applied', 'approved', 'rejected', 'suspended']);
const DeliveryStatus = z.enum([
  'COURIER_ASSIGNMENT_PENDING', 'COURIER_ASSIGNED', 'COURIER_ARRIVED_AT_PICKUP', 'ORDER_PICKED_UP', 'IN_TRANSIT',
  'COURIER_ARRIVED_AT_DESTINATION', 'DELIVERED', 'DELIVERY_FAILED', 'RETURNING_TO_MERCHANT', 'RETURNED', 'CANCELLED',
]);

// ───────────── Application and profile ─────────────

export const CourierApplicationBody = apiSchema('CourierApplicationInput', 'request', z.object({
  fullName: z.string().trim().min(2).max(120).describe('As on the ID'),
  cityId: Uuid,
  vehicleType: Vehicle,
  plateNumber: z.string().trim().toUpperCase().regex(/^[A-Z0-9-]{4,12}$/).optional().describe('Required for motorbikes, cars and vans'),
  nin: z.string().regex(/^\d{11}$/).describe('National Identification Number (11 digits). Only the last 4 digits are kept'),
  bankCode: z.string().regex(/^\d{3,6}$/).describe('CBN bank code, e.g. 058'),
  accountNumber: z.string().regex(/^\d{10}$/).describe('NUBAN'),
  accountName: z.string().trim().min(2).max(120),
}).refine((b) => b.vehicleType === 'bicycle' || !!b.plateNumber, { path: ['plateNumber'], message: 'Plate number is required for this vehicle' }));

export const CourierProfileSchema = apiSchema('CourierProfile', 'response', z.object({
  id: z.string(),
  status: CourierStatus,
  kycStatus: z.enum(['pending', 'verified', 'failed']),
  fullName: z.string(),
  city: z.object({ id: z.string(), name: z.string() }),
  vehicleType: Vehicle,
  plateNumber: z.string().nullable(),
  ninLast4: z.string(),
  bank: z.object({ code: z.string(), accountLast4: z.string(), accountName: z.string() }),
  online: z.boolean(),
  lastLocationAt: Timestamp.nullable(),
  decisionReason: z.string().nullable().describe('Why the application was rejected or the account suspended'),
  cashHeld: MoneySchema.describe('Cash on delivery money you are holding'),
  cashFloatCap: MoneySchema.describe('The most cash you may hold; above it you get no cash orders until you hand some in'),
  createdAt: Timestamp,
}));

export const AvailabilityBody = apiSchema('AvailabilityInput', 'request', z.object({
  online: z.boolean(),
  location: z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) }).optional().describe('Required to go online'),
}));

export const LocationBody = apiSchema('LocationBatchInput', 'request', z.object({
  points: z.array(z.object({
    lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180),
    accuracyM: z.number().min(0).max(10_000).optional(), heading: z.number().min(0).max(360).optional(),
    speedKmh: z.number().min(0).max(300).optional(), at: Timestamp,
  })).min(1).max(100).describe('Oldest first. Batched by the app (every 4 s on a job, 15 s when idle)'),
}));

export const LocationAckSchema = apiSchema('LocationAck', 'response', z.object({ accepted: z.number().int(), online: z.boolean() }));

// ───────────── Offers and jobs ─────────────

export const JobSchema = apiSchema('CourierJob', 'response', z.object({
  id: z.string(),
  status: DeliveryStatus,
  orderNumber: z.number().int(),
  orderStatus: z.string(),
  pickup: z.object({ name: z.string(), address: z.string(), lat: z.number(), lng: z.number(), phone: z.string().nullable() }),
  dropoff: z.object({
    area: z.string().nullable(), address: z.string().nullable(), landmark: z.string().nullable(), instructions: z.string().nullable(),
    lat: z.number(), lng: z.number(),
  }).describe('Before accepting: area and an approximate point only'),
  distanceM: z.number().int().describe('Store to customer by road'),
  earning: MoneySchema,
  tip: MoneySchema,
  collectCash: MoneySchema.nullable().describe('Cash to collect from the customer (cash on delivery)'),
  items: z.array(z.string()),
  assignedAt: Timestamp.nullable(),
  pickedUpAt: Timestamp.nullable(),
  deliveredAt: Timestamp.nullable(),
}));

export const CurrentOfferSchema = apiSchema('CurrentOffer', 'response', z.object({
  offer: z.object({
    id: z.string(), expiresAt: Timestamp, secondsLeft: z.number().int(),
    distanceToPickupM: z.number().int(), etaToPickupMin: z.number().int(),
    job: JobSchema,
  }).nullable(),
}));

export const OfferResponseBody = apiSchema('OfferResponseInput', 'request', z.object({ accept: z.boolean() }));
export const OfferResultSchema = apiSchema('OfferResult', 'response', z.union([JobSchema, z.object({ declined: z.literal(true) })]));

export const JobListSchema = apiSchema('CourierJobList', 'response', z.object({ data: z.array(JobSchema) }));

export const JOB_STEPS = ['arrived_pickup', 'picked_up', 'arrived_dropoff', 'delivered', 'failed', 'release'] as const;
export const JobStepBody = apiSchema('JobStepInput', 'request', z.object({
  step: z.enum(JOB_STEPS),
  code: z.string().regex(/^\d{4}$/).optional().describe('picked_up: the store\'s order code; delivered: the customer\'s code'),
  reason: z.string().trim().min(3).max(300).optional().describe('failed and release: what happened'),
}));
export const JobStepResultSchema = apiSchema('JobStepResult', 'response', z.union([JobSchema, z.object({ released: z.literal(true) })]));

export const EarningsSchema = apiSchema('CourierEarnings', 'response', z.object({
  today: z.object({ jobs: z.number().int(), earnings: MoneySchema, tips: MoneySchema }),
  last7Days: z.object({ jobs: z.number().int(), earnings: MoneySchema, tips: MoneySchema }),
  balance: MoneySchema.describe('Earnings and tips not yet paid out'),
  cashHeld: MoneySchema,
  recent: z.array(z.object({ orderNumber: z.number().int(), deliveredAt: Timestamp, earning: MoneySchema, tip: MoneySchema, cashCollected: MoneySchema.nullable() })),
}));

// ───────────── Ops ─────────────

export const AdminCourierQuery = apiSchema('AdminCourierQuery', 'request', z.object({ status: CourierStatus.optional() }));
export const AdminCourierListSchema = apiSchema('AdminCourierList', 'response', z.object({ data: z.array(CourierProfileSchema) }));
export const CourierDecisionBody = apiSchema('CourierDecisionInput', 'request', z.object({
  status: z.enum(['approved', 'rejected', 'suspended']),
  reason: z.string().trim().min(3).max(300).optional().describe('Required to reject or suspend'),
}));
export const CashRemittanceBody = apiSchema('CashRemittanceInput', 'request', z.object({
  amount: MinorAmount.min(1),
  method: z.enum(['bank_transfer', 'cash_office', 'pos']),
  reference: z.string().trim().max(100).optional(),
}));

export const DispatchSettingsSchema = apiSchema('DispatchSettings', 'response', z.object({
  offerTimeoutS: z.number().int(), baseRadiusM: z.number().int(), maxActiveJobs: z.number().int(), locationFreshS: z.number().int(),
  alertAfterOffers: z.number().int(), cashFloatCap: MoneySchema, courierBase: MoneySchema, courierPerKm: MoneySchema,
  courierPerMinute: MoneySchema, courierMinimum: MoneySchema, commissionBps: z.number().int(), commissionVatBps: z.number().int(),
}));
export const DispatchSettingsBody = apiSchema('DispatchSettingsInput', 'request', z.object({
  offerTimeoutS: z.number().int().min(10).max(300), baseRadiusM: z.number().int().min(500).max(50_000), maxActiveJobs: z.number().int().min(1).max(5),
  locationFreshS: z.number().int().min(15).max(900), alertAfterOffers: z.number().int().min(1).max(100),
  cashFloatCap: MinorAmount, courierBase: MinorAmount, courierPerKm: MinorAmount, courierPerMinute: MinorAmount, courierMinimum: MinorAmount,
  commissionBps: z.number().int().min(0).max(10_000), commissionVatBps: z.number().int().min(0).max(10_000),
}));

export const UnassignedListSchema = apiSchema('UnassignedDeliveries', 'response', z.object({
  data: z.array(z.object({
    id: z.string(), orderId: z.string(), orderNumber: z.number().int(), status: DeliveryStatus, failedOffers: z.number().int(),
    alert: z.boolean(), dispatchAfter: Timestamp, createdAt: Timestamp,
  })),
}));
export const ManualAssignBody = apiSchema('ManualAssignInput', 'request', z.object({ courierId: Uuid, reason: z.string().trim().min(3).max(300) }));
