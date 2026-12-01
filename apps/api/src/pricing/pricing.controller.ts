import { Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Put } from '@nestjs/common';
import type { z } from 'zod';
import { Can } from '../identity/decorators';
import { Contract, ValidBody } from '../openapi/contract';
import {
  CreatePromotionBody, PricingRuleBody, PricingRuleListSchema, PricingRuleSchema, PromotionListSchema, PromotionSchema,
  UpdatePromotionBody,
} from './pricing.contracts';
import { PricingService } from './pricing.service';

const uuid = () => new ParseUUIDPipe();

@Controller('admin/pricing-rules')
export class AdminPricingController {
  constructor(private readonly pricing: PricingService) {}

  @Get() @Can('config.manage')
  @Contract({ operationId: 'adminListPricingRules', tag: 'Admin: pricing', summary: 'Delivery and service fee rules', response: { status: 200, schema: PricingRuleListSchema } })
  async list() {
    return { data: await this.pricing.listRules() };
  }

  @Put() @Can('config.manage')
  @Contract({
    operationId: 'adminPutPricingRule', tag: 'Admin: pricing', summary: 'Create or replace the rule for a scope',
    description: 'Scope is the tenant default (no city, no zone), a city or a zone. The most specific rule applies to a delivery address.',
    body: PricingRuleBody, response: { status: 200, schema: PricingRuleSchema }, errors: ['PRICING_SCOPE_INVALID'],
  })
  put(@ValidBody() b: z.infer<typeof PricingRuleBody>) {
    return this.pricing.putRule(b);
  }

  @Delete(':id') @Can('config.manage') @HttpCode(204)
  @Contract({ operationId: 'adminDeletePricingRule', tag: 'Admin: pricing', summary: 'Remove a city or zone rule', response: { status: 204 }, errors: ['PRICING_DEFAULT_REQUIRED'] })
  async remove(@Param('id', uuid()) id: string) {
    await this.pricing.deleteRule(id);
  }
}

@Controller('admin/promotions')
export class AdminPromotionsController {
  constructor(private readonly pricing: PricingService) {}

  @Get() @Can('promotion.manage')
  @Contract({ operationId: 'adminListPromotions', tag: 'Admin: promotions', summary: 'Promo codes with spend so far', response: { status: 200, schema: PromotionListSchema } })
  async list() {
    return { data: await this.pricing.listPromotions() };
  }

  @Post() @Can('promotion.manage') @HttpCode(201)
  @Contract({
    operationId: 'adminCreatePromotion', tag: 'Admin: promotions', summary: 'Create a promo code',
    description: 'Platform-, merchant- or split-funded. The funding source decides who pays for the discount in the ledger.',
    body: CreatePromotionBody, response: { status: 201, schema: PromotionSchema }, errors: ['PROMO_CODE_TAKEN'],
  })
  create(@ValidBody() b: z.infer<typeof CreatePromotionBody>) {
    return this.pricing.createPromotion(b);
  }

  @Patch(':id') @Can('promotion.manage')
  @Contract({ operationId: 'adminUpdatePromotion', tag: 'Admin: promotions', summary: 'Switch off, extend, or change limits', body: UpdatePromotionBody, response: { status: 200, schema: PromotionSchema } })
  update(@Param('id', uuid()) id: string, @ValidBody() b: z.infer<typeof UpdatePromotionBody>) {
    return this.pricing.updatePromotion(id, b);
  }
}
