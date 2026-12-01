import { Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Put } from '@nestjs/common';
import type { z } from 'zod';
import type { Principal } from '../common/request-context';
import { Can, CurrentPrincipal, Public } from '../identity/decorators';
import { Contract, ValidBody, ValidQuery } from '../openapi/contract';
import {
  AdminMerchantListSchema, AdminMerchantQuery, AdminMerchantSchema, BranchCatalogSchema, CreateBranchBody, CreateCategoryBody,
  CreateMerchantBody, CreateProductBody, DiscoveryQuery, InventorySchema, ManagedCatalogSchema, ManagedCategorySchema,
  ManagedOptionGroupSchema, ManagedProductSchema, MerchantDetailQuery, MerchantDetailSchema, MerchantListSchema, MyBranchSchema,
  MyMerchantListSchema, OptionGroupBody, SetHoursBody, SetInventoryBody, SetMerchantStatusBody, UpdateBranchBody, UpdateCategoryBody,
  UpdateProductBody,
} from './catalog.contracts';
import { CatalogService } from './catalog.service';
import { MerchantService } from './merchant.service';

const uuid = () => new ParseUUIDPipe();

/** What customers browse. Public (no sign-in) so the app can show stores before login; tenant-scoped. */
@Controller()
export class DiscoveryController {
  constructor(private readonly merchants: MerchantService, private readonly catalog: CatalogService) {}

  @Get('merchants') @Public()
  @Contract({
    operationId: 'listMerchants', tag: 'Discovery', summary: 'Stores that deliver to a point',
    description: 'Approved stores with a branch whose delivery radius reaches the point inside an active zone. One card per store (nearest branch). Stores you can order from right now come first.',
    query: DiscoveryQuery, response: { status: 200, schema: MerchantListSchema },
  })
  list(@ValidQuery() q: z.infer<typeof DiscoveryQuery>) {
    return this.merchants.discover(q);
  }

  @Get('merchants/:id') @Public()
  @Contract({
    operationId: 'getMerchant', tag: 'Discovery', summary: 'A store and its branches',
    query: MerchantDetailQuery, response: { status: 200, schema: MerchantDetailSchema },
  })
  detail(@Param('id', uuid()) id: string, @ValidQuery() q: z.infer<typeof MerchantDetailQuery>) {
    return this.merchants.detail(id, q.lat !== undefined && q.lng !== undefined ? { lat: q.lat, lng: q.lng } : undefined);
  }

  @Get('branches/:id/catalog') @Public()
  @Contract({
    operationId: 'getBranchCatalog', tag: 'Discovery', summary: 'The menu of one branch, with availability',
    response: { status: 200, schema: BranchCatalogSchema },
  })
  branchCatalog(@Param('id', uuid()) id: string) {
    return this.catalog.branchCatalog(id);
  }
}

/** Merchant owners and staff, limited to the merchants they act for (404 for others). */
@Controller('merchant')
export class MerchantPortalController {
  constructor(private readonly merchants: MerchantService, private readonly catalog: CatalogService) {}

  @Get('merchants') @Can('merchant.read.own')
  @Contract({ operationId: 'listMyMerchants', tag: 'Merchant portal', summary: 'Stores I work for, with branches and hours', response: { status: 200, schema: MyMerchantListSchema } })
  async mine(@CurrentPrincipal() p: Principal) {
    return { data: await this.merchants.mine(p) };
  }

  @Patch('branches/:id') @Can('merchant.update.own')
  @Contract({
    operationId: 'updateMyBranch', tag: 'Merchant portal', summary: 'Open/close, pause, prep time, radius, minimum order, cash on delivery',
    body: UpdateBranchBody, response: { status: 200, schema: MyBranchSchema },
  })
  updateBranch(@CurrentPrincipal() p: Principal, @Param('id', uuid()) id: string, @ValidBody() b: z.infer<typeof UpdateBranchBody>) {
    return this.merchants.updateBranch(p, id, b);
  }

  @Put('branches/:id/hours') @Can('merchant.update.own')
  @Contract({ operationId: 'setMyBranchHours', tag: 'Merchant portal', summary: 'Replace weekly opening hours', body: SetHoursBody, response: { status: 200, schema: MyBranchSchema } })
  setHours(@CurrentPrincipal() p: Principal, @Param('id', uuid()) id: string, @ValidBody() b: z.infer<typeof SetHoursBody>) {
    return this.merchants.setHours(p, id, b.slots);
  }

  @Put('branches/:id/inventory/:variantId') @Can('catalog.manage.own')
  @Contract({ operationId: 'setInventory', tag: 'Merchant portal', summary: 'Mark an item in or out of stock at a branch', body: SetInventoryBody, response: { status: 200, schema: InventorySchema } })
  setInventory(
    @CurrentPrincipal() p: Principal, @Param('id', uuid()) id: string, @Param('variantId', uuid()) variantId: string,
    @ValidBody() b: z.infer<typeof SetInventoryBody>,
  ) {
    return this.catalog.setInventory(p, id, variantId, b);
  }

  @Get('merchants/:id/catalog') @Can('catalog.manage.own')
  @Contract({ operationId: 'getManagedCatalog', tag: 'Merchant portal', summary: 'Full catalogue including hidden items', response: { status: 200, schema: ManagedCatalogSchema } })
  managed(@CurrentPrincipal() p: Principal, @Param('id', uuid()) id: string) {
    return this.catalog.managed(p, id);
  }

  @Post('merchants/:id/categories') @Can('catalog.manage.own') @HttpCode(201)
  @Contract({ operationId: 'createCategory', tag: 'Merchant portal', summary: 'Add a menu section', body: CreateCategoryBody, response: { status: 201, schema: ManagedCategorySchema }, errors: ['NAME_TAKEN'] })
  createCategory(@CurrentPrincipal() p: Principal, @Param('id', uuid()) id: string, @ValidBody() b: z.infer<typeof CreateCategoryBody>) {
    return this.catalog.createCategory(p, id, b);
  }

  @Patch('categories/:id') @Can('catalog.manage.own')
  @Contract({ operationId: 'updateCategory', tag: 'Merchant portal', summary: 'Rename, reorder or hide a menu section', body: UpdateCategoryBody, response: { status: 200, schema: ManagedCategorySchema }, errors: ['NAME_TAKEN'] })
  updateCategory(@CurrentPrincipal() p: Principal, @Param('id', uuid()) id: string, @ValidBody() b: z.infer<typeof UpdateCategoryBody>) {
    return this.catalog.updateCategory(p, id, b);
  }

  @Post('merchants/:id/option-groups') @Can('catalog.manage.own') @HttpCode(201)
  @Contract({ operationId: 'createOptionGroup', tag: 'Merchant portal', summary: 'Add a choice such as "Choose your protein"', body: OptionGroupBody, response: { status: 201, schema: ManagedOptionGroupSchema } })
  createOptionGroup(@CurrentPrincipal() p: Principal, @Param('id', uuid()) id: string, @ValidBody() b: z.infer<typeof OptionGroupBody>) {
    return this.catalog.createOptionGroup(p, id, b);
  }

  @Put('option-groups/:id') @Can('catalog.manage.own')
  @Contract({ operationId: 'updateOptionGroup', tag: 'Merchant portal', summary: 'Edit a choice and its options', body: OptionGroupBody, response: { status: 200, schema: ManagedOptionGroupSchema }, errors: ['CATALOG_REFERENCE_INVALID'] })
  updateOptionGroup(@CurrentPrincipal() p: Principal, @Param('id', uuid()) id: string, @ValidBody() b: z.infer<typeof OptionGroupBody>) {
    return this.catalog.updateOptionGroup(p, id, b);
  }

  @Post('merchants/:id/products') @Can('catalog.manage.own') @HttpCode(201)
  @Contract({
    operationId: 'createProduct', tag: 'Merchant portal', summary: 'Add a product with its variants and choices',
    body: CreateProductBody, response: { status: 201, schema: ManagedProductSchema }, errors: ['SOLD_BY_WEIGHT_NOT_ALLOWED', 'CATALOG_REFERENCE_INVALID'],
  })
  createProduct(@CurrentPrincipal() p: Principal, @Param('id', uuid()) id: string, @ValidBody() b: z.infer<typeof CreateProductBody>) {
    return this.catalog.createProduct(p, id, b);
  }

  @Patch('products/:id') @Can('catalog.manage.own')
  @Contract({
    operationId: 'updateProduct', tag: 'Merchant portal', summary: 'Edit a product, its prices and choices',
    body: UpdateProductBody, response: { status: 200, schema: ManagedProductSchema }, errors: ['SOLD_BY_WEIGHT_NOT_ALLOWED', 'CATALOG_REFERENCE_INVALID'],
  })
  updateProduct(@CurrentPrincipal() p: Principal, @Param('id', uuid()) id: string, @ValidBody() b: z.infer<typeof UpdateProductBody>) {
    return this.catalog.updateProduct(p, id, b);
  }

  @Delete('products/:id') @Can('catalog.manage.own') @HttpCode(204)
  @Contract({ operationId: 'deleteProduct', tag: 'Merchant portal', summary: 'Remove a product (kept for order history)', response: { status: 204 } })
  async deleteProduct(@CurrentPrincipal() p: Principal, @Param('id', uuid()) id: string) {
    await this.catalog.deleteProduct(p, id);
  }
}

/** Tenant staff onboarding and governing merchants. */
@Controller('admin/merchants')
export class AdminMerchantsController {
  constructor(private readonly merchants: MerchantService) {}

  @Get() @Can('merchant.read.any')
  @Contract({ operationId: 'adminListMerchants', tag: 'Admin: merchants', summary: 'Merchants by status and category', query: AdminMerchantQuery, response: { status: 200, schema: AdminMerchantListSchema } })
  async list(@ValidQuery() q: z.infer<typeof AdminMerchantQuery>) {
    return { data: await this.merchants.adminList(q) };
  }

  @Post() @Can('merchant.approve') @HttpCode(201)
  @Contract({
    operationId: 'adminCreateMerchant', tag: 'Admin: merchants', summary: 'Onboard a merchant (draft) and its owner',
    description: 'The owner signs in with an SMS code to the given phone. An existing account keeps its other roles.',
    body: CreateMerchantBody, response: { status: 201, schema: AdminMerchantSchema },
  })
  create(@ValidBody() b: z.infer<typeof CreateMerchantBody>) {
    return this.merchants.adminCreate(b);
  }

  @Post(':id/branches') @Can('merchant.approve') @HttpCode(201)
  @Contract({
    operationId: 'adminCreateBranch', tag: 'Admin: merchants', summary: 'Add a branch (pin must be inside a zone of the city)',
    body: CreateBranchBody, response: { status: 201, schema: MyBranchSchema }, errors: ['BRANCH_OUTSIDE_CITY'],
  })
  createBranch(@Param('id', uuid()) id: string, @ValidBody() b: z.infer<typeof CreateBranchBody>) {
    return this.merchants.adminCreateBranch(id, b);
  }

  @Post(':id/status') @Can('merchant.approve') @HttpCode(200)
  @Contract({
    operationId: 'adminSetMerchantStatus', tag: 'Admin: merchants', summary: 'Approve, suspend or send back a merchant',
    description: 'Approval needs a CAC number, an active branch with opening hours and a priced product. A reason is always recorded.',
    body: SetMerchantStatusBody, response: { status: 200, schema: AdminMerchantSchema }, errors: ['MERCHANT_STATUS_INVALID', 'MERCHANT_NOT_READY'],
  })
  setStatus(@Param('id', uuid()) id: string, @ValidBody() b: z.infer<typeof SetMerchantStatusBody>) {
    return this.merchants.adminSetStatus(id, b.status, b.reason);
  }
}
