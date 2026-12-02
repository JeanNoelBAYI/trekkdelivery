import { ratingOf, ratingsFor } from '../engagement/ratings';
import { Inject, Injectable } from '@nestjs/common';
import { auditRecord, AUDIT_WRITER, type AuditWriter } from '../audit/audit';
import { CLOCK, type Clock } from '../common/clock';
import { isUniqueViolation } from '../common/db-errors';
import { ProblemError, Problems } from '../common/problem';
import type { Principal } from '../common/request-context';
import { DB, type Db, type Tx } from '../db/db';
import { Prisma } from '../generated/prisma/client';
import { Policies } from '../identity/policies';
import { toMoney } from '../openapi/common-schemas';
import { branchSummary, hoursFor, loadBranches, tenantCurrency } from './branches';

type SizeClass = 'small' | 'medium' | 'large' | 'bulky';
type SoldBy = 'unit' | 'weight';

interface VariantIn { id?: string; name: string; price: number; sku?: string | null; barcode?: string | null; active: boolean }
interface ProductIn {
  categoryId?: string | null; name?: string; description?: string | null; images?: string[]; dietaryTags?: string[];
  ageRestricted?: boolean; sizeClass?: SizeClass; soldBy?: SoldBy; sort?: number; active?: boolean; optionGroupIds?: string[];
  variants?: VariantIn[];
}
interface OptionGroupIn {
  name: string; minSelect: number; maxSelect: number;
  options: Array<{ id?: string; name: string; priceDelta: number; active: boolean }>;
}

export const CatalogProblems = {
  soldByWeight: () => new ProblemError(422, 'SOLD_BY_WEIGHT_NOT_ALLOWED', 'Only grocery stores can sell by weight'),
  unknownRef: (what: string) => new ProblemError(422, 'CATALOG_REFERENCE_INVALID', `${what} does not belong to this merchant`),
  duplicateName: () => new ProblemError(409, 'NAME_TAKEN', 'A category with this name already exists'),
};

const PRODUCT_INCLUDE = {
  variants: { orderBy: [{ sort: 'asc' }, { name: 'asc' }] },
  optionGroups: { orderBy: { sort: 'asc' }, select: { groupId: true } },
} as const satisfies Prisma.ProductInclude;

@Injectable()
export class CatalogService {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(AUDIT_WRITER) private readonly audit: AuditWriter,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  // ───────────── Customer: a branch's menu ─────────────

  /** Active products of an approved merchant with availability at this branch. */
  async branchCatalog(branchId: string) {
    const now = this.clock.now();
    return this.db.inTenant(async (tx) => {
      const [branch] = await loadBranches(tx, Prisma.sql`b.id = ${branchId}::uuid AND b.active`);
      if (!branch) throw Problems.notFound('Branch');
      const merchant = await tx.merchant.findFirst({
        where: { id: branch.merchantId, status: 'approved' },
        select: { id: true, brandName: true, category: true, logoUrl: true },
      });
      if (!merchant) throw Problems.notFound('Branch');
      const [hours, currency] = await Promise.all([hoursFor(tx, [branchId]), tenantCurrency(tx)]);

      const categories = await tx.productCategory.findMany({
        where: { merchantId: merchant.id, active: true }, orderBy: [{ sort: 'asc' }, { name: 'asc' }], select: { id: true, name: true },
      });
      const products = await tx.product.findMany({
        where: {
          merchantId: merchant.id, active: true, deletedAt: null,
          OR: [{ categoryId: null }, { category: { active: true } }],
          variants: { some: { active: true } },
        },
        orderBy: [{ sort: 'asc' }, { name: 'asc' }],
        include: {
          variants: { where: { active: true }, orderBy: [{ sort: 'asc' }, { name: 'asc' }] },
          optionGroups: {
            orderBy: { sort: 'asc' },
            include: { group: { include: { options: { where: { active: true }, orderBy: [{ sort: 'asc' }, { name: 'asc' }] } } } },
          },
        },
      });
      const variantIds = products.flatMap((p) => p.variants.map((v) => v.id));
      const stock = await tx.inventory.findMany({ where: { branchId, variantId: { in: variantIds } } });
      const unavailable = new Set(stock.filter((s) => !s.available || s.qty === 0).map((s) => s.variantId));

      const shaped = products.map((p) => {
        const variants = p.variants.map((v) => ({ id: v.id, name: v.name, price: toMoney(v.priceKobo, currency), available: !unavailable.has(v.id) }));
        return {
          categoryId: p.categoryId,
          product: {
            id: p.id, name: p.name, description: p.description, images: p.images, dietaryTags: p.dietaryTags,
            ageRestricted: p.ageRestricted, sizeClass: p.sizeClass, soldBy: p.soldBy,
            available: variants.some((v) => v.available),
            variants,
            optionGroups: p.optionGroups.map(({ group: g }) => ({
              id: g.id, name: g.name, minSelect: g.minSelect, maxSelect: g.maxSelect,
              options: g.options.map((o) => ({ id: o.id, name: o.name, priceDelta: toMoney(o.priceDeltaKobo, currency) })),
            })),
          },
        };
      });
      const sections = categories
        .map((c) => ({ id: c.id as string | null, name: c.name, products: shaped.filter((s) => s.categoryId === c.id).map((s) => s.product) }))
        .filter((c) => c.products.length);
      const loose = shaped.filter((s) => s.categoryId === null).map((s) => s.product);
      if (loose.length) sections.push({ id: null, name: 'More', products: loose });

      return {
        merchant: { id: merchant.id, brandName: merchant.brandName, category: merchant.category, logoUrl: merchant.logoUrl, rating: ratingOf(await ratingsFor(tx, [merchant.id]), merchant.id) },
        branch: branchSummary(branch, hours.get(branchId) ?? [], currency, now),
        categories: sections,
      };
    });
  }

  // ───────────── Merchant: manage the catalogue ─────────────

  async managed(p: Principal, merchantId: string) {
    Policies.actsForMerchant(p, merchantId);
    return this.db.inTenant(async (tx) => {
      await this.merchantExists(tx, merchantId);
      const currency = await tenantCurrency(tx);
      const [categories, products, groups] = await Promise.all([
        tx.productCategory.findMany({ where: { merchantId }, orderBy: [{ sort: 'asc' }, { name: 'asc' }] }),
        tx.product.findMany({ where: { merchantId, deletedAt: null }, orderBy: [{ sort: 'asc' }, { name: 'asc' }], include: PRODUCT_INCLUDE }),
        tx.optionGroup.findMany({ where: { merchantId }, orderBy: { name: 'asc' }, include: { options: { orderBy: [{ sort: 'asc' }] } } }),
      ]);
      return {
        categories: categories.map((c) => ({ id: c.id, name: c.name, sort: c.sort, active: c.active })),
        products: products.map((x) => managedProduct(x, currency)),
        optionGroups: groups.map((g) => managedGroup(g, currency)),
      };
    });
  }

  async createCategory(p: Principal, merchantId: string, b: { name: string; sort: number }) {
    Policies.actsForMerchant(p, merchantId);
    const c = await this.db.inTenant(async (tx) => {
      await this.merchantExists(tx, merchantId);
      try {
        return await tx.productCategory.create({ data: { tenantId: p.tenantId, merchantId, name: b.name, sort: b.sort } });
      } catch (e) {
        if (isUniqueViolation(e)) throw CatalogProblems.duplicateName();
        throw e;
      }
    });
    return { id: c.id, name: c.name, sort: c.sort, active: c.active };
  }

  async updateCategory(p: Principal, id: string, b: { name?: string; sort?: number; active?: boolean }) {
    const c = await this.db.inTenant(async (tx) => {
      const row = await tx.productCategory.findUnique({ where: { id } });
      if (!row) throw Problems.notFound('Category');
      Policies.actsForMerchant(p, row.merchantId);
      try {
        return await tx.productCategory.update({ where: { id }, data: b });
      } catch (e) {
        if (isUniqueViolation(e)) throw CatalogProblems.duplicateName();
        throw e;
      }
    });
    return { id: c.id, name: c.name, sort: c.sort, active: c.active };
  }

  async createOptionGroup(p: Principal, merchantId: string, b: OptionGroupIn) {
    Policies.actsForMerchant(p, merchantId);
    const out = await this.db.inTenant(async (tx) => {
      await this.merchantExists(tx, merchantId);
      // Nested rows take tenant_id from the parent (it is part of the composite relation).
      const g = await tx.optionGroup.create({
        data: {
          tenantId: p.tenantId, merchantId, name: b.name, minSelect: b.minSelect, maxSelect: b.maxSelect,
          options: { create: b.options.map((o, i) => ({ name: o.name, priceDeltaKobo: BigInt(o.priceDelta), active: o.active, sort: i })) },
        },
        include: { options: { orderBy: { sort: 'asc' } } },
      });
      return managedGroup(g, await tenantCurrency(tx));
    });
    await this.audit.write(auditRecord({ action: 'catalog.option_group.created', entityType: 'option_group', entityId: out.id, after: b }));
    return out;
  }

  async updateOptionGroup(p: Principal, id: string, b: OptionGroupIn) {
    const out = await this.db.inTenant(async (tx) => {
      const g = await tx.optionGroup.findUnique({ where: { id }, include: { options: true } });
      if (!g) throw Problems.notFound('Option group');
      Policies.actsForMerchant(p, g.merchantId);
      const known = new Set(g.options.map((o) => o.id));
      for (const o of b.options) if (o.id && !known.has(o.id)) throw CatalogProblems.unknownRef(`Option ${o.id}`);
      await tx.optionGroup.update({ where: { id }, data: { name: b.name, minSelect: b.minSelect, maxSelect: b.maxSelect } });
      const kept = new Set<string>();
      for (const [i, o] of b.options.entries()) {
        const data = { name: o.name, priceDeltaKobo: BigInt(o.priceDelta), active: o.active, sort: i };
        if (o.id) {
          kept.add(o.id);
          await tx.productOption.update({ where: { id: o.id }, data });
        } else {
          await tx.productOption.create({ data: { ...data, tenantId: p.tenantId, groupId: id } });
        }
      }
      // Left-out options are switched off, not deleted: past orders and open carts still name them.
      await tx.productOption.updateMany({ where: { groupId: id, id: { in: [...known].filter((k) => !kept.has(k)) } }, data: { active: false } });
      const fresh = await tx.optionGroup.findUniqueOrThrow({ where: { id }, include: { options: { orderBy: { sort: 'asc' } } } });
      return managedGroup(fresh, await tenantCurrency(tx));
    });
    await this.audit.write(auditRecord({ action: 'catalog.option_group.updated', entityType: 'option_group', entityId: id, after: b }));
    return out;
  }

  async createProduct(p: Principal, merchantId: string, b: ProductIn & { name: string; variants: VariantIn[] }) {
    Policies.actsForMerchant(p, merchantId);
    const out = await this.db.inTenant(async (tx) => {
      const m = await this.merchantExists(tx, merchantId);
      await this.checkProductRules(tx, merchantId, m.category, b);
      const created = await tx.product.create({
        data: {
          tenantId: p.tenantId, merchantId, categoryId: b.categoryId ?? null, name: b.name, description: b.description ?? null,
          images: b.images ?? [], dietaryTags: b.dietaryTags ?? [], ageRestricted: b.ageRestricted ?? false,
          sizeClass: b.sizeClass ?? 'small', soldBy: b.soldBy ?? 'unit', sort: b.sort ?? 0, active: b.active ?? true,
          variants: { create: b.variants.map((v, i) => ({ name: v.name, priceKobo: BigInt(v.price), sku: v.sku ?? null, barcode: v.barcode ?? null, active: v.active, sort: i })) },
          optionGroups: { create: (b.optionGroupIds ?? []).map((groupId, i) => ({ groupId, sort: i })) },
        },
        include: PRODUCT_INCLUDE,
      });
      return managedProduct(created, await tenantCurrency(tx));
    });
    await this.audit.write(auditRecord({
      action: 'catalog.product.created', entityType: 'product', entityId: out.id,
      after: { name: out.name, prices: out.variants.map((v) => [v.name, v.price.amount]) },
    }));
    return out;
  }

  async updateProduct(p: Principal, id: string, b: ProductIn) {
    const { before, after } = await this.db.inTenant(async (tx) => {
      const current = await tx.product.findFirst({ where: { id, deletedAt: null }, include: { ...PRODUCT_INCLUDE, merchant: { select: { category: true } } } });
      if (!current) throw Problems.notFound('Product');
      Policies.actsForMerchant(p, current.merchantId);
      await this.checkProductRules(tx, current.merchantId, current.merchant.category, b);
      const currency = await tenantCurrency(tx);
      const beforeShape = managedProduct(current, currency);

      await tx.product.update({
        where: { id },
        data: {
          categoryId: b.categoryId, name: b.name, description: b.description, images: b.images, dietaryTags: b.dietaryTags,
          ageRestricted: b.ageRestricted, sizeClass: b.sizeClass, soldBy: b.soldBy, sort: b.sort, active: b.active,
        },
      });
      if (b.variants) {
        const known = new Set(current.variants.map((v) => v.id));
        for (const v of b.variants) if (v.id && !known.has(v.id)) throw CatalogProblems.unknownRef(`Variant ${v.id}`);
        const kept = new Set<string>();
        for (const [i, v] of b.variants.entries()) {
          const data = { name: v.name, priceKobo: BigInt(v.price), sku: v.sku ?? null, barcode: v.barcode ?? null, active: v.active, sort: i };
          if (v.id) {
            kept.add(v.id);
            await tx.productVariant.update({ where: { id: v.id }, data });
          } else {
            await tx.productVariant.create({ data: { ...data, tenantId: p.tenantId, productId: id } });
          }
        }
        await tx.productVariant.updateMany({ where: { productId: id, id: { in: [...known].filter((k) => !kept.has(k)) } }, data: { active: false } });
      }
      if (b.optionGroupIds) {
        await tx.productOptionGroup.deleteMany({ where: { productId: id } });
        await tx.productOptionGroup.createMany({ data: b.optionGroupIds.map((groupId, i) => ({ tenantId: p.tenantId, productId: id, groupId, sort: i })) });
      }
      const fresh = await tx.product.findUniqueOrThrow({ where: { id }, include: PRODUCT_INCLUDE });
      return { before: beforeShape, after: managedProduct(fresh, currency) };
    });
    await this.audit.write(auditRecord({
      action: 'catalog.product.updated', entityType: 'product', entityId: id,
      before: { name: before.name, active: before.active, prices: before.variants.map((v) => [v.id, v.price.amount, v.active]) },
      after: { name: after.name, active: after.active, prices: after.variants.map((v) => [v.id, v.price.amount, v.active]) },
    }));
    return after;
  }

  async deleteProduct(p: Principal, id: string) {
    await this.db.inTenant(async (tx) => {
      const row = await tx.product.findFirst({ where: { id, deletedAt: null }, select: { merchantId: true } });
      if (!row) throw Problems.notFound('Product');
      Policies.actsForMerchant(p, row.merchantId);
      // Soft delete: order history keeps pointing at it.
      await tx.product.update({ where: { id }, data: { deletedAt: this.clock.now(), active: false } });
    });
    await this.audit.write(auditRecord({ action: 'catalog.product.deleted', entityType: 'product', entityId: id }));
  }

  async setInventory(p: Principal, branchId: string, variantId: string, b: { available: boolean; qty: number | null }) {
    return this.db.inTenant(async (tx) => {
      const branch = await tx.merchantBranch.findUnique({ where: { id: branchId }, select: { merchantId: true } });
      if (!branch) throw Problems.notFound('Branch');
      Policies.actsForMerchant(p, branch.merchantId);
      const variant = await tx.productVariant.findUnique({ where: { id: variantId }, select: { product: { select: { merchantId: true } } } });
      if (!variant || variant.product.merchantId !== branch.merchantId) throw Problems.notFound('Variant');
      const row = await tx.inventory.upsert({
        where: { branchId_variantId: { branchId, variantId } },
        create: { tenantId: p.tenantId, branchId, variantId, available: b.available, qty: b.qty },
        update: { available: b.available, qty: b.qty },
      });
      return { branchId: row.branchId, variantId: row.variantId, available: row.available, qty: row.qty };
    });
  }

  // ───────────── Rules ─────────────

  private async merchantExists(tx: Tx, merchantId: string) {
    const m = await tx.merchant.findUnique({ where: { id: merchantId }, select: { id: true, category: true } });
    if (!m) throw Problems.notFound('Merchant');
    return m;
  }

  /** Category features: weight pricing is a grocery feature; references must stay inside the merchant. */
  private async checkProductRules(tx: Tx, merchantId: string, category: string, b: ProductIn) {
    if (b.soldBy === 'weight' && category !== 'grocery') throw CatalogProblems.soldByWeight();
    if (b.categoryId) {
      const c = await tx.productCategory.findFirst({ where: { id: b.categoryId, merchantId }, select: { id: true } });
      if (!c) throw CatalogProblems.unknownRef('Category');
    }
    if (b.optionGroupIds?.length) {
      const unique = new Set(b.optionGroupIds);
      const n = await tx.optionGroup.count({ where: { id: { in: [...unique] }, merchantId } });
      if (n !== unique.size || unique.size !== b.optionGroupIds.length) throw CatalogProblems.unknownRef('Option group');
    }
  }
}

function managedProduct(
  p: Prisma.ProductGetPayload<{ include: typeof PRODUCT_INCLUDE }>,
  currency: string,
) {
  return {
    id: p.id, categoryId: p.categoryId, name: p.name, description: p.description, images: p.images, dietaryTags: p.dietaryTags,
    ageRestricted: p.ageRestricted, sizeClass: p.sizeClass, soldBy: p.soldBy, sort: p.sort, active: p.active,
    variants: p.variants.map((v) => ({ id: v.id, name: v.name, price: toMoney(v.priceKobo, currency), sku: v.sku, barcode: v.barcode, active: v.active })),
    optionGroupIds: p.optionGroups.map((g) => g.groupId),
  };
}

function managedGroup(
  g: { id: string; name: string; minSelect: number; maxSelect: number; options: Array<{ id: string; name: string; priceDeltaKobo: bigint; active: boolean }> },
  currency: string,
) {
  return {
    id: g.id, name: g.name, minSelect: g.minSelect, maxSelect: g.maxSelect,
    options: g.options.map((o) => ({ id: o.id, name: o.name, priceDelta: toMoney(o.priceDeltaKobo, currency), active: o.active })),
  };
}
