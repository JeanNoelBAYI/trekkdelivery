import { Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post } from '@nestjs/common';
import type { z } from 'zod';
import type { Principal } from '../common/request-context';
import { Can, CurrentPrincipal } from '../identity/decorators';
import { Contract, ValidBody } from '../openapi/contract';
import {
  AddCartItemBody, ApplyPromoBody, CartListSchema, CartSchema, OpenCartBody, QuoteBody, QuoteSchema, UpdateCartItemBody,
} from './cart.contracts';
import { CartService } from './cart.service';

const uuid = () => new ParseUUIDPipe();

/** Customer carts. Each customer sees only their own (404 for anyone else's). */
@Controller('carts')
export class CartController {
  constructor(private readonly carts: CartService) {}

  @Get() @Can('cart.manage.own')
  @Contract({ operationId: 'listCarts', tag: 'Cart', summary: 'My active carts, one per store branch', response: { status: 200, schema: CartListSchema } })
  async list(@CurrentPrincipal() p: Principal) {
    return { data: await this.carts.list(p) };
  }

  @Post() @Can('cart.manage.own') @HttpCode(200)
  @Contract({
    operationId: 'openCart', tag: 'Cart', summary: 'Get or start my cart for a branch',
    description: 'Idempotent: returns the existing active cart for this branch when there is one.',
    body: OpenCartBody, response: { status: 200, schema: CartSchema },
  })
  open(@CurrentPrincipal() p: Principal, @ValidBody() b: z.infer<typeof OpenCartBody>) {
    return this.carts.open(p, b.branchId);
  }

  @Get(':id') @Can('cart.manage.own')
  @Contract({ operationId: 'getCart', tag: 'Cart', summary: 'A cart priced at current prices, with any problems per line', response: { status: 200, schema: CartSchema } })
  get(@CurrentPrincipal() p: Principal, @Param('id', uuid()) id: string) {
    return this.carts.get(p, id);
  }

  @Delete(':id') @Can('cart.manage.own') @HttpCode(204)
  @Contract({ operationId: 'abandonCart', tag: 'Cart', summary: 'Empty and close a cart', response: { status: 204 }, errors: ['CART_NOT_ACTIVE'] })
  async abandon(@CurrentPrincipal() p: Principal, @Param('id', uuid()) id: string) {
    await this.carts.abandon(p, id);
  }

  @Post(':id/items') @Can('cart.manage.own') @HttpCode(200)
  @Contract({
    operationId: 'addCartItem', tag: 'Cart', summary: 'Add an item with its options',
    description: 'The same item with the same options and note is merged into one line.',
    body: AddCartItemBody, response: { status: 200, schema: CartSchema }, errors: ['CART_ITEM_INVALID', 'CART_FULL', 'CART_NOT_ACTIVE'],
  })
  add(@CurrentPrincipal() p: Principal, @Param('id', uuid()) id: string, @ValidBody() b: z.infer<typeof AddCartItemBody>) {
    return this.carts.addItem(p, id, b);
  }

  @Patch(':id/items/:itemId') @Can('cart.manage.own')
  @Contract({
    operationId: 'updateCartItem', tag: 'Cart', summary: 'Change quantity, weight, options or note',
    body: UpdateCartItemBody, response: { status: 200, schema: CartSchema }, errors: ['CART_ITEM_INVALID', 'CART_NOT_ACTIVE'],
  })
  update(
    @CurrentPrincipal() p: Principal, @Param('id', uuid()) id: string, @Param('itemId', uuid()) itemId: string,
    @ValidBody() b: z.infer<typeof UpdateCartItemBody>,
  ) {
    return this.carts.updateItem(p, id, itemId, b);
  }

  @Delete(':id/items/:itemId') @Can('cart.manage.own') @HttpCode(200)
  @Contract({ operationId: 'removeCartItem', tag: 'Cart', summary: 'Remove a line', response: { status: 200, schema: CartSchema }, errors: ['CART_NOT_ACTIVE'] })
  remove(@CurrentPrincipal() p: Principal, @Param('id', uuid()) id: string, @Param('itemId', uuid()) itemId: string) {
    return this.carts.removeItem(p, id, itemId);
  }

  @Post(':id/promo') @Can('cart.manage.own') @HttpCode(200)
  @Contract({
    operationId: 'applyPromo', tag: 'Cart', summary: 'Apply a promo code',
    description: 'Checks the code exists, is live, is for this store and is within your limit. The minimum spend is checked by the quote.',
    body: ApplyPromoBody, response: { status: 200, schema: CartSchema }, errors: ['PROMO_INVALID', 'RATE_LIMITED'],
  })
  applyPromo(@CurrentPrincipal() p: Principal, @Param('id', uuid()) id: string, @ValidBody() b: z.infer<typeof ApplyPromoBody>) {
    return this.carts.applyPromo(p, id, b.code);
  }

  @Delete(':id/promo') @Can('cart.manage.own') @HttpCode(200)
  @Contract({ operationId: 'removePromo', tag: 'Cart', summary: 'Remove the promo code', response: { status: 200, schema: CartSchema } })
  removePromo(@CurrentPrincipal() p: Principal, @Param('id', uuid()) id: string) {
    return this.carts.removePromo(p, id);
  }

  @Post(':id/quote') @Can('cart.manage.own') @HttpCode(201)
  @Contract({
    operationId: 'quoteCart', tag: 'Cart', summary: 'Price the cart for delivery to a saved address',
    description: 'Returns an immutable quote valid for 10 minutes: items, delivery fee (road distance, surge), service fee, small-order fee, VAT on fees, tip and discount. Orders reference the quote id; clients never send prices.',
    body: QuoteBody, response: { status: 201, schema: QuoteSchema },
    errors: ['CART_EMPTY', 'CART_HAS_ISSUES', 'BRANCH_CLOSED', 'OUT_OF_ZONE', 'OUT_OF_DELIVERY_RANGE', 'BELOW_MINIMUM_ORDER', 'PRICING_NOT_CONFIGURED', 'ROUTE_UNAVAILABLE', 'RATE_LIMITED'],
  })
  quote(@CurrentPrincipal() p: Principal, @Param('id', uuid()) id: string, @ValidBody() b: z.infer<typeof QuoteBody>) {
    return this.carts.quote(p, id, b);
  }
}
