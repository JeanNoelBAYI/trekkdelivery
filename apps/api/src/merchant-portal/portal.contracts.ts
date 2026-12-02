import { z } from 'zod';
import { apiSchema } from '../openapi/contract';
import { MinorAmount, MoneySchema, PointBody, Timestamp } from '../openapi/common-schemas';

const Category = z.enum(['food', 'grocery', 'pharmacy', 'retail']);

export const MerchantApplicationBody = apiSchema('MerchantApplicationInput', 'request', z.object({
  brandName: z.string().trim().min(2).max(120),
  legalName: z.string().trim().min(2).max(200),
  category: Category,
  description: z.string().trim().max(1000).optional(),
  cacNumber: z.string().trim().regex(/^((RC|BN|IT) ?)?\d{5,8}$/i, 'RC, BN or IT number, e.g. RC1234567'),
  tin: z.string().trim().regex(/^\d{8,12}(-\d{4})?$/).optional(),
  branch: z.object({
    name: z.string().trim().min(2).max(80),
    address: z.string().trim().min(5).max(300),
    location: PointBody,
    phone: z.string().trim().min(7).max(20),
    prepTimeMin: z.number().int().min(5).max(120).default(20),
    minOrder: MinorAmount.default(0),
    deliveryRadiusM: z.number().int().min(500).max(30_000).default(5000),
  }),
}));

export const MerchantApplicationSchema = apiSchema('MerchantApplication', 'response', z.object({
  merchantId: z.string(),
  branchId: z.string(),
  status: z.enum(['draft', 'pending', 'approved', 'suspended']),
  nextSteps: z.array(z.string()).describe('What is still needed before approval'),
}));

export const MerchantBankBody = apiSchema('MerchantBankInput', 'request', z.object({
  bankCode: z.string().regex(/^\d{3,6}$/),
  accountNumber: z.string().regex(/^\d{10}$/),
  accountName: z.string().trim().min(2).max(120),
}));
export const MerchantBankSchema = apiSchema('MerchantBank', 'response', z.object({
  bankCode: z.string().nullable(), accountLast4: z.string().nullable(), accountName: z.string().nullable(),
}));

export const CommissionBody = apiSchema('MerchantCommissionInput', 'request', z.object({
  commissionBps: z.number().int().min(0).max(10_000).nullable().describe('Null: the tenant default'),
}));

export const CommissionSchema = apiSchema('MerchantCommission', 'response', z.object({ commissionBps: z.number().int().nullable() }));

export const DashboardQuery = apiSchema('MerchantDashboardQuery', 'request', z.object({ days: z.coerce.number().int().min(1).max(90).default(7) }));
export const DashboardSchema = apiSchema('MerchantDashboard', 'response', z.object({
  days: z.number().int(),
  orders: z.number().int().describe('Orders received (paid or cash), any outcome'),
  delivered: z.number().int(),
  cancelled: z.number().int().describe('Rejected or cancelled by the store or the customer'),
  cancellationRate: z.number().describe('0..1'),
  pendingNow: z.number().int().describe('Waiting for you to accept right now'),
  inProgressNow: z.number().int(),
  gross: MoneySchema.describe('Item sales of delivered orders, after item refunds'),
  avgPrepMinutes: z.number().nullable().describe('Accepted → picked up'),
  rating: z.object({ average: z.number().nullable(), count: z.number().int() }),
  topItems: z.array(z.object({ name: z.string(), quantity: z.number().int(), sales: MoneySchema })),
}));

export const StatementQuery = apiSchema('MerchantStatementQuery', 'request', z.object({
  from: z.iso.date().describe('YYYY-MM-DD, Lagos time'),
  to: z.iso.date().describe('YYYY-MM-DD inclusive'),
}));
export const StatementSchema = apiSchema('MerchantStatement', 'response', z.object({
  from: z.string(), to: z.string(), currency: z.string(),
  lines: z.array(z.object({
    date: Timestamp, orderNumber: z.number().int(), paymentMethod: z.string(),
    items: MoneySchema.describe('Item sales after item refunds'),
    storeDiscount: MoneySchema.describe('Promotions funded by the store'),
    commission: MoneySchema.describe('Platform commission including its VAT'),
    net: MoneySchema.describe('Owed to the store for this order (negative: the store owes the platform)'),
  })),
  totals: z.object({ orders: z.number().int(), items: MoneySchema, storeDiscount: MoneySchema, commission: MoneySchema, net: MoneySchema }),
  balance: MoneySchema.describe('All-time amount owed to the store and not yet settled'),
}).describe('From the ledger: one line per delivered order'));

export const CatalogImportBody = apiSchema('CatalogImportInput', 'request', z.object({
  csv: z.string().min(1).max(500_000).describe('Header row: category,name,variant,price,description,sold_by,available. Price in naira (e.g. 2500 or 2500.50)'),
  dryRun: z.boolean().default(true).describe('Check only; nothing is saved'),
}));
export const CatalogImportSchema = apiSchema('CatalogImportResult', 'response', z.object({
  dryRun: z.boolean(),
  rows: z.number().int(),
  productsCreated: z.number().int(),
  productsUpdated: z.number().int(),
  categoriesCreated: z.number().int(),
  errors: z.array(z.object({ row: z.number().int(), message: z.string() })).describe('Nothing is saved while there are errors'),
}));
