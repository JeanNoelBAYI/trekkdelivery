import { z } from 'zod';
import { apiSchema } from '../openapi/contract';
import { RatingSchema } from '../engagement/ratings';
import { LatLngQuery, MinorAmount, MoneySchema, PointBody, PointSchema, Timestamp } from '../openapi/common-schemas';

export const MERCHANT_CATEGORIES = ['food', 'grocery', 'pharmacy', 'retail'] as const;
export const SIZE_CLASSES = ['small', 'medium', 'large', 'bulky'] as const;
const Category = z.enum(MERCHANT_CATEGORIES);
const HhMm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$|^24:00$/, 'HH:MM, 00:00 to 24:00');
const Slug = z.string().trim().toLowerCase().regex(/^[a-z0-9][a-z0-9-]{0,29}$/, 'lowercase letters, digits and dashes');
const HttpsUrl = z.url({ protocol: /^https$/ }).max(500);
const Name = z.string().trim().min(1).max(120);

// ───────────── Shared shapes ─────────────

export const HoursSlotSchema = z.object({
  weekday: z.number().int().min(0).max(6).describe('0 = Sunday'),
  opens: HhMm,
  closes: HhMm.describe('Before `opens` = runs past midnight'),
}).refine((s) => s.opens !== s.closes, 'opens and closes cannot be equal');

export const OpenStateSchema = z.object({
  orderable: z.boolean().describe('Open now: switched on, not paused, inside opening hours'),
  closesAt: z.string().nullable().describe('Local HH:MM'),
  opensAt: z.object({ weekday: z.number(), time: z.string() }).nullable().describe('Next opening when closed'),
  pausedUntil: Timestamp.nullable(),
});

export const BranchSummarySchema = apiSchema('BranchSummary', 'response', z.object({
  id: z.string(),
  name: z.string(),
  address: z.string(),
  location: PointSchema,
  timezone: z.string(),
  prepTimeMin: z.number().int(),
  minOrder: MoneySchema,
  acceptsCod: z.boolean(),
  deliveryRadiusM: z.number().int(),
  distanceM: z.number().int().nullable().describe('From the requested point, when one was given'),
  status: OpenStateSchema,
}));

// ───────────── Discovery (customer, public) ─────────────

export const DiscoveryQuery = apiSchema('DiscoveryQuery', 'request', z.object({
  ...LatLngQuery,
  category: Category.optional(),
  q: z.string().trim().min(2).max(60).optional().describe('Matches store names and product names'),
  limit: z.coerce.number().int().min(1).max(100).default(50),
}));

export const MerchantCardSchema = apiSchema('MerchantCard', 'response', z.object({
  id: z.string(),
  brandName: z.string(),
  category: Category,
  description: z.string().nullable(),
  logoUrl: z.string().nullable(),
  rating: RatingSchema,
  branch: BranchSummarySchema.describe('Nearest branch that delivers to the point'),
}));

export const MerchantListSchema = apiSchema('MerchantList', 'response', z.object({
  serviceable: z.boolean().describe('False when no delivery zone covers the point: data is then empty'),
  data: z.array(MerchantCardSchema),
}));

export const MerchantDetailQuery = apiSchema('MerchantDetailQuery', 'request', z.object({
  lat: LatLngQuery.lat.optional(),
  lng: LatLngQuery.lng.optional(),
}));

export const MerchantDetailSchema = apiSchema('MerchantDetail', 'response', z.object({
  id: z.string(),
  brandName: z.string(),
  category: Category,
  description: z.string().nullable(),
  logoUrl: z.string().nullable(),
  rating: RatingSchema,
  branches: z.array(BranchSummarySchema.extend({
    deliversToPoint: z.boolean().nullable().describe('Null when no point was given'),
  })),
}));

const OptionSchema = z.object({ id: z.string(), name: z.string(), priceDelta: MoneySchema });
const OptionGroupPublicSchema = z.object({
  id: z.string(), name: z.string(), minSelect: z.number().int(), maxSelect: z.number().int(), options: z.array(OptionSchema),
});

export const CatalogProductSchema = apiSchema('CatalogProduct', 'response', z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  images: z.array(z.string()),
  dietaryTags: z.array(z.string()),
  ageRestricted: z.boolean(),
  sizeClass: z.enum(SIZE_CLASSES),
  soldBy: z.enum(['unit', 'weight']).describe('weight: price is per kg'),
  available: z.boolean(),
  variants: z.array(z.object({ id: z.string(), name: z.string(), price: MoneySchema, available: z.boolean() })),
  optionGroups: z.array(OptionGroupPublicSchema),
}));

export const BranchCatalogSchema = apiSchema('BranchCatalog', 'response', z.object({
  merchant: z.object({ id: z.string(), brandName: z.string(), category: Category, logoUrl: z.string().nullable(), rating: RatingSchema }),
  branch: BranchSummarySchema,
  categories: z.array(z.object({
    id: z.string().nullable().describe('Null: products without a category'),
    name: z.string(),
    products: z.array(CatalogProductSchema),
  })),
}));

// ───────────── Merchant portal ─────────────

export const MyBranchSchema = apiSchema('MyBranch', 'response', BranchSummarySchema.extend({
  isOpen: z.boolean(),
  active: z.boolean(),
  phone: z.string().nullable(),
  hours: z.array(HoursSlotSchema),
}));

export const MyMerchantSchema = apiSchema('MyMerchant', 'response', z.object({
  id: z.string(),
  brandName: z.string(),
  category: Category,
  status: z.enum(['draft', 'pending', 'approved', 'suspended']),
  branches: z.array(MyBranchSchema),
}));
export const MyMerchantListSchema = apiSchema('MyMerchantList', 'response', z.object({ data: z.array(MyMerchantSchema) }));

export const UpdateBranchBody = apiSchema('UpdateBranchBody', 'request', z.object({
  isOpen: z.boolean().optional().describe('Store switch'),
  pausedUntil: z.iso.datetime().nullable().optional().describe('Busy pause; null resumes'),
  prepTimeMin: z.number().int().min(0).max(240).optional(),
  deliveryRadiusM: z.number().int().min(100).max(50_000).optional(),
  minOrder: MinorAmount.optional(),
  acceptsCod: z.boolean().optional(),
}));

export const SetHoursBody = apiSchema('SetHoursBody', 'request', z.object({
  slots: z.array(HoursSlotSchema).max(21).describe('Replaces the whole week. Empty = always closed'),
}));

export const CreateCategoryBody = apiSchema('CreateCategoryBody', 'request', z.object({
  name: z.string().trim().min(1).max(80),
  sort: z.number().int().min(0).max(10_000).default(0),
}));
export const UpdateCategoryBody = apiSchema('UpdateCategoryBody', 'request', z.object({
  name: z.string().trim().min(1).max(80).optional(),
  sort: z.number().int().min(0).max(10_000).optional(),
  active: z.boolean().optional(),
}));

const VariantInput = z.object({
  id: z.uuid().optional().describe('Existing variant to update. Omit to add one'),
  name: z.string().trim().min(1).max(80),
  price: MinorAmount,
  sku: z.string().trim().max(64).nullable().optional(),
  barcode: z.string().trim().regex(/^\d{8,14}$/, 'EAN/UPC digits').nullable().optional(),
  active: z.boolean().default(true),
});

const ProductFields = {
  categoryId: z.uuid().nullable().optional(),
  name: Name,
  description: z.string().trim().max(1000).nullable().optional(),
  images: z.array(HttpsUrl).max(8).optional(),
  dietaryTags: z.array(Slug).max(10).optional(),
  ageRestricted: z.boolean().optional(),
  sizeClass: z.enum(SIZE_CLASSES).optional(),
  soldBy: z.enum(['unit', 'weight']).optional().describe('weight is for grocery stores only'),
  sort: z.number().int().min(0).max(10_000).optional(),
  active: z.boolean().optional(),
  optionGroupIds: z.array(z.uuid()).max(10).optional().describe('Replaces the attached option groups, in order'),
};

export const CreateProductBody = apiSchema('CreateProductBody', 'request', z.object({
  ...ProductFields,
  variants: z.array(VariantInput.omit({ id: true })).min(1).max(30),
}));

export const UpdateProductBody = apiSchema('UpdateProductBody', 'request', z.object({
  ...ProductFields,
  name: Name.optional(),
  variants: z.array(VariantInput).min(1).max(30).optional()
    .describe('The full list. Variants left out are switched off (kept for order history), not deleted'),
}));

const OptionInput = z.object({
  id: z.uuid().optional(),
  name: z.string().trim().min(1).max(80),
  priceDelta: MinorAmount.default(0),
  active: z.boolean().default(true),
});

export const OptionGroupBody = apiSchema('OptionGroupBody', 'request', z.object({
  name: z.string().trim().min(1).max(80),
  minSelect: z.number().int().min(0).max(20).default(0),
  maxSelect: z.number().int().min(1).max(20).default(1),
  options: z.array(OptionInput).min(1).max(50).describe('The full list. Options left out are switched off'),
}).refine((g) => g.minSelect <= g.maxSelect, { message: 'minSelect cannot exceed maxSelect', path: ['minSelect'] })
  .refine((g) => g.minSelect <= g.options.filter((o) => o.active).length, { message: 'not enough active options to satisfy minSelect', path: ['options'] }));

export const SetInventoryBody = apiSchema('SetInventoryBody', 'request', z.object({
  available: z.boolean(),
  qty: z.number().int().min(0).max(1_000_000).nullable().default(null).describe('Null = not counted'),
}));

export const InventorySchema = apiSchema('Inventory', 'response', z.object({
  branchId: z.string(), variantId: z.string(), available: z.boolean(), qty: z.number().int().nullable(),
}));

const ManagedVariant = z.object({
  id: z.string(), name: z.string(), price: MoneySchema, sku: z.string().nullable(), barcode: z.string().nullable(), active: z.boolean(),
});

export const ManagedProductSchema = apiSchema('ManagedProduct', 'response', z.object({
  id: z.string(),
  categoryId: z.string().nullable(),
  name: z.string(),
  description: z.string().nullable(),
  images: z.array(z.string()),
  dietaryTags: z.array(z.string()),
  ageRestricted: z.boolean(),
  sizeClass: z.enum(SIZE_CLASSES),
  soldBy: z.enum(['unit', 'weight']),
  sort: z.number().int(),
  active: z.boolean(),
  variants: z.array(ManagedVariant),
  optionGroupIds: z.array(z.string()),
}));

export const ManagedCategorySchema = apiSchema('ManagedCategory', 'response', z.object({
  id: z.string(), name: z.string(), sort: z.number().int(), active: z.boolean(),
}));

export const ManagedOptionGroupSchema = apiSchema('ManagedOptionGroup', 'response', z.object({
  id: z.string(), name: z.string(), minSelect: z.number().int(), maxSelect: z.number().int(),
  options: z.array(z.object({ id: z.string(), name: z.string(), priceDelta: MoneySchema, active: z.boolean() })),
}));

export const ManagedCatalogSchema = apiSchema('ManagedCatalog', 'response', z.object({
  categories: z.array(ManagedCategorySchema),
  products: z.array(ManagedProductSchema),
  optionGroups: z.array(ManagedOptionGroupSchema),
}));

// ───────────── Admin ─────────────

export const MERCHANT_STATUSES = ['draft', 'pending', 'approved', 'suspended'] as const;

export const AdminMerchantSchema = apiSchema('AdminMerchant', 'response', z.object({
  id: z.string(),
  brandName: z.string(),
  legalName: z.string().nullable(),
  category: Category,
  status: z.enum(MERCHANT_STATUSES),
  description: z.string().nullable(),
  logoUrl: z.string().nullable(),
  cacNumber: z.string().nullable(),
  tin: z.string().nullable(),
  branchCount: z.number().int(),
  createdAt: Timestamp,
}));
export const AdminMerchantListSchema = apiSchema('AdminMerchantList', 'response', z.object({ data: z.array(AdminMerchantSchema) }));
export const AdminMerchantQuery = apiSchema('AdminMerchantQuery', 'request', z.object({
  status: z.enum(MERCHANT_STATUSES).optional(),
  category: Category.optional(),
}));

export const CreateMerchantBody = apiSchema('CreateMerchantBody', 'request', z.object({
  brandName: Name,
  legalName: z.string().trim().max(200).nullable().optional(),
  category: Category,
  description: z.string().trim().max(1000).nullable().optional(),
  logoUrl: HttpsUrl.nullable().optional(),
  cacNumber: z.string().trim().regex(/^(RC|BN|IT)?\s?\d{4,8}$/i, 'CAC number like RC 123456 or BN 1234567').nullable().optional(),
  tin: z.string().trim().regex(/^\d{8}-?\d{4}$|^\d{10,13}$/, 'Nigerian TIN').nullable().optional(),
  owner: z.object({
    phone: z.string().trim().min(7).max(25).describe('Signs in with an SMS code; becomes merchant owner'),
    displayName: z.string().trim().min(1).max(120).optional(),
  }),
}));

export const CreateBranchBody = apiSchema('CreateBranchBody', 'request', z.object({
  cityId: z.uuid(),
  name: Name,
  location: PointBody,
  address: z.string().trim().min(3).max(300),
  phone: z.string().trim().min(7).max(25).nullable().optional(),
  deliveryRadiusM: z.number().int().min(100).max(50_000).default(5000),
  minOrder: MinorAmount.default(0),
  prepTimeMin: z.number().int().min(0).max(240).default(15),
  acceptsCod: z.boolean().default(true),
  hours: z.array(HoursSlotSchema).max(21).default([]),
}));

export const SetMerchantStatusBody = apiSchema('SetMerchantStatusBody', 'request', z.object({
  status: z.enum(['pending', 'approved', 'suspended']),
  reason: z.string().trim().min(3).max(500),
}));

export type HoursSlotInput = z.infer<typeof HoursSlotSchema>;
