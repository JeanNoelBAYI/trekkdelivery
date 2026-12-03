import { Controller, Get, Headers, HttpCode, Param, ParseUUIDPipe, Post, Put, Req, type RawBodyRequest } from '@nestjs/common';
import type { Request } from 'express';
import type { z } from 'zod';
import type { Principal } from '../common/request-context';
import { Idempotent } from '../idempotency/idempotency';
import { Can, CurrentPrincipal, Public } from '../identity/decorators';
import { Contract, ValidBody, ValidQuery } from '../openapi/contract';
import { PaymentsService } from '../payments/payments.service';
import {
  CancelOrderBody, MerchantTransitionBody, ItemUnavailableBody, OrderListSchema, OrderQuery, OrderSchema, PaymentSettingsBody, PaymentSettingsSchema,
  PaystackKeysBody, PlaceOrderBody, WebhookAckSchema,
} from './orders.contracts';
import { OrdersService } from './orders.service';

const uuid = () => new ParseUUIDPipe();

@Controller('orders')
export class OrdersController {
  constructor(private readonly orders: OrdersService) {}

  @Post() @Can('order.place') @HttpCode(201) @Idempotent()
  @Contract({
    operationId: 'placeOrder', tag: 'Orders', summary: 'Place an order from a quote',
    description: 'Idempotency-Key required. Card: the answer carries the Paystack authorization URL and access code; the order is sent to the store once Paystack confirms. Cash on delivery: the order goes to the store immediately.',
    body: PlaceOrderBody, response: { status: 201, schema: OrderSchema },
    errors: ['QUOTE_EXPIRED', 'QUOTE_USED', 'QUOTE_STALE', 'CART_NOT_ACTIVE', 'CART_HAS_ISSUES', 'BRANCH_CLOSED', 'PROMO_NO_LONGER_VALID', 'COD_NOT_AVAILABLE', 'PAYMENTS_NOT_CONFIGURED', 'IDEMPOTENCY_KEY_REQUIRED'],
  })
  place(@CurrentPrincipal() p: Principal, @ValidBody() b: z.infer<typeof PlaceOrderBody>) {
    return this.orders.place(p, b);
  }

  @Get() @Can('order.read.own')
  @Contract({ operationId: 'listMyOrders', tag: 'Orders', summary: 'My orders, newest first', query: OrderQuery, response: { status: 200, schema: OrderListSchema } })
  async mine(@CurrentPrincipal() p: Principal, @ValidQuery() q: z.infer<typeof OrderQuery>) {
    return { data: await this.orders.mine(p, q) };
  }

  @Get(':id') @Can('order.read.own')
  @Contract({ operationId: 'getMyOrder', tag: 'Orders', summary: 'One of my orders', response: { status: 200, schema: OrderSchema } })
  get(@CurrentPrincipal() p: Principal, @Param('id', uuid()) id: string) {
    return this.orders.get(p, id);
  }

  @Post(':id/cancel') @Can('order.cancel.own') @HttpCode(200)
  @Contract({
    operationId: 'cancelMyOrder', tag: 'Orders', summary: 'Cancel before the store accepts (full refund)',
    body: CancelOrderBody, response: { status: 200, schema: OrderSchema }, errors: ['ORDER_CANCEL_NOT_ALLOWED', 'ORDER_INVALID_TRANSITION'],
  })
  cancel(@CurrentPrincipal() p: Principal, @Param('id', uuid()) id: string, @ValidBody() b: z.infer<typeof CancelOrderBody>) {
    return this.orders.cancel(p, id, b.reason);
  }

  @Post(':id/payment/retry') @Can('order.place') @HttpCode(200)
  @Contract({
    operationId: 'retryPayment', tag: 'Orders', summary: 'Try paying again after a failed card payment (within 30 minutes)',
    response: { status: 200, schema: OrderSchema }, errors: ['PAYMENT_WINDOW_CLOSED', 'ORDER_INVALID_TRANSITION'],
  })
  retry(@CurrentPrincipal() p: Principal, @Param('id', uuid()) id: string) {
    return this.orders.retryPayment(p, id);
  }

  @Post(':id/payment/verify') @Can('order.read.own') @HttpCode(200)
  @Contract({
    operationId: 'verifyPayment', tag: 'Orders', summary: 'Check the card payment with Paystack now',
    description: 'Call when the customer returns from the payment page. Safe to repeat; the webhook does the same.',
    response: { status: 200, schema: OrderSchema },
  })
  verify(@CurrentPrincipal() p: Principal, @Param('id', uuid()) id: string) {
    return this.orders.verifyPayment(p, id);
  }
}

@Controller('merchant/orders')
export class MerchantOrdersController {
  constructor(private readonly orders: OrdersService) {}

  @Get() @Can('order.read.merchant')
  @Contract({ operationId: 'listMerchantOrders', tag: 'Merchant portal', summary: 'Orders for my stores (paid or cash)', query: OrderQuery, response: { status: 200, schema: OrderListSchema } })
  async list(@CurrentPrincipal() p: Principal, @ValidQuery() q: z.infer<typeof OrderQuery>) {
    return { data: await this.orders.merchantList(p, q) };
  }

  @Get(':id') @Can('order.read.merchant')
  @Contract({ operationId: 'getMerchantOrder', tag: 'Merchant portal', summary: 'One order for my store', response: { status: 200, schema: OrderSchema } })
  get(@CurrentPrincipal() p: Principal, @Param('id', uuid()) id: string) {
    return this.orders.merchantGet(p, id);
  }

  @Post(':id/transition') @Can('order.transition.merchant') @HttpCode(200)
  @Contract({
    operationId: 'transitionMerchantOrder', tag: 'Merchant portal', summary: 'Accept, reject, start preparing, mark ready, or cancel',
    description: 'Rejecting or cancelling needs a reason and refunds the customer in full.',
    body: MerchantTransitionBody, response: { status: 200, schema: OrderSchema }, errors: ['ORDER_INVALID_TRANSITION'],
  })
  transition(@CurrentPrincipal() p: Principal, @Param('id', uuid()) id: string, @ValidBody() b: z.infer<typeof MerchantTransitionBody>) {
    return this.orders.merchantTransition(p, id, b.event, b.reason, b.prepTimeMin);
  }

  @Post(':id/items/:itemId/unavailable') @Can('order.transition.merchant') @HttpCode(200)
  @Contract({
    operationId: 'merchantItemUnavailable', tag: 'Merchant portal', summary: 'An item is out: refund it or send a same-or-cheaper substitute',
    description: 'After accepting, before pickup. Card payments are partly refunded; for cash on delivery the courier collects less.',
    body: ItemUnavailableBody, response: { status: 200, schema: OrderSchema },
    errors: ['ITEM_CHANGE_NOT_ALLOWED', 'ITEM_ALREADY_CHANGED', 'LAST_ITEM', 'SUBSTITUTE_INVALID', 'SUBSTITUTE_TOO_EXPENSIVE'],
  })
  itemUnavailable(@CurrentPrincipal() p: Principal, @Param('id', uuid()) id: string, @Param('itemId', uuid()) itemId: string, @ValidBody() b: z.infer<typeof ItemUnavailableBody>) {
    return this.orders.itemUnavailable(p, id, itemId, b.action, b.substituteVariantId);
  }
}

@Controller('admin')
export class AdminOrdersController {
  constructor(private readonly orders: OrdersService) {}

  @Get('orders') @Can('order.read.any')
  @Contract({ operationId: 'adminListOrders', tag: 'Admin: orders', summary: 'Orders by status and branch', query: OrderQuery, response: { status: 200, schema: OrderListSchema } })
  async list(@ValidQuery() q: z.infer<typeof OrderQuery>) {
    return { data: await this.orders.adminList(q) };
  }

  @Get('payments/settings') @Can('integration.manage')
  @Contract({ operationId: 'adminGetPaymentSettings', tag: 'Admin: payments', summary: 'Cash on delivery limits and Paystack status', response: { status: 200, schema: PaymentSettingsSchema } })
  settings() {
    return this.orders.settings();
  }

  @Put('payments/settings') @Can('integration.manage')
  @Contract({ operationId: 'adminPutPaymentSettings', tag: 'Admin: payments', summary: 'Cash on delivery on/off and the largest cash order', body: PaymentSettingsBody, response: { status: 200, schema: PaymentSettingsSchema } })
  putSettings(@ValidBody() b: z.infer<typeof PaymentSettingsBody>) {
    return this.orders.putSettings(b);
  }

  @Put('integrations/paystack') @Can('integration.manage')
  @Contract({
    operationId: 'adminPutPaystackKeys', tag: 'Admin: payments', summary: 'Set the Paystack keys (write-only)',
    description: 'Checked with Paystack first; stored encrypted; the secret key is never returned. Live keys only on a live organisation and a server that allows them.',
    body: PaystackKeysBody, response: { status: 200, schema: PaymentSettingsSchema }, errors: ['INTEGRATION_REJECTED', 'INTEGRATION_UNREACHABLE'],
  })
  putPaystack(@ValidBody() b: z.infer<typeof PaystackKeysBody>) {
    return this.orders.putPaystackKeys(b);
  }
}

/** Provider callbacks. The tenant comes from the path (each tenant has its own Paystack account and webhook URL). */
@Controller('webhooks')
export class WebhooksController {
  constructor(private readonly payments: PaymentsService) {}

  @Post('paystack/:tenant') @Public() @HttpCode(200)
  @Contract({
    operationId: 'paystackWebhook', tag: 'Webhooks', summary: 'Paystack events (signature-checked)',
    description: 'HMAC-SHA512 of the raw body with the tenant secret key in x-paystack-signature. Duplicates are acknowledged and ignored; payments are confirmed through the verify API, never from the body alone.',
    response: { status: 200, schema: WebhookAckSchema }, errors: ['WEBHOOK_SIGNATURE_INVALID'],
  })
  paystack(@Req() req: RawBodyRequest<Request>, @Headers('x-paystack-signature') signature: string | undefined) {
    return this.payments.paystackWebhook(req.rawBody, signature, req.body);
  }
}
