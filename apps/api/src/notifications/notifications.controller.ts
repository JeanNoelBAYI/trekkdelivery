import { Controller, Delete, Get, HttpCode, Inject, Injectable, Logger, Put, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { z } from 'zod';
import type { Principal } from '../common/request-context';
import { ENV, type Env } from '../config/env';
import { DB, type Db } from '../db/db';
import { Can, CurrentPrincipal } from '../identity/decorators';
import { apiSchema, Contract, ValidBody } from '../openapi/contract';
import { Timestamp } from '../openapi/common-schemas';
import { NotificationsService } from './notifications.service';
import { isExpoToken } from './push';

const PushTokenBody = apiSchema('PushTokenInput', 'request', z.object({
  pushToken: z.string().max(300).refine(isExpoToken, 'Not an Expo push token'),
  platform: z.enum(['ios', 'android', 'web']),
  appVersion: z.string().max(30).optional(),
}));
const PushTokenRemoveBody = apiSchema('PushTokenRemove', 'request', z.object({ pushToken: z.string().max(300) }));
const PushTokenSchema = apiSchema('PushTokenResult', 'response', z.object({ registered: z.boolean() }));
const NotificationListSchema = apiSchema('NotificationList', 'response', z.object({
  data: z.array(z.object({ id: z.string(), kind: z.string(), title: z.string(), body: z.string(), status: z.enum(['sent', 'failed', 'skipped']), createdAt: Timestamp })),
}));

@Controller('me')
export class NotificationsController {
  constructor(@Inject(DB) private readonly db: Db, private readonly notifications: NotificationsService) {}

  @Put('push-token') @Can('me.update')
  @Contract({
    operationId: 'registerPushToken', tag: 'Me', summary: 'Receive push notifications on this device',
    description: 'A token moves to whoever signed in last on the device.', body: PushTokenBody, response: { status: 200, schema: PushTokenSchema },
  })
  async register(@CurrentPrincipal() p: Principal, @ValidBody() b: z.infer<typeof PushTokenBody>) {
    await this.db.inTenant(async (tx) => {
      const now = new Date();
      const n = await tx.device.updateMany({ where: { pushToken: b.pushToken }, data: { userId: p.userId, platform: b.platform, appVersion: b.appVersion ?? null, lastSeenAt: now } });
      if (!n.count) await tx.device.create({ data: { tenantId: p.tenantId, userId: p.userId, platform: b.platform, pushToken: b.pushToken, appVersion: b.appVersion ?? null, lastSeenAt: now } });
    });
    return { registered: true };
  }

  @Delete('push-token') @Can('me.update') @HttpCode(200)
  @Contract({ operationId: 'removePushToken', tag: 'Me', summary: 'Stop push notifications on this device (sign-out)', body: PushTokenRemoveBody, response: { status: 200, schema: PushTokenSchema } })
  async remove(@CurrentPrincipal() p: Principal, @ValidBody() b: z.infer<typeof PushTokenRemoveBody>) {
    await this.db.inTenant((tx) => tx.device.updateMany({ where: { pushToken: b.pushToken, userId: p.userId }, data: { pushToken: null } }));
    return { registered: false };
  }

  @Get('notifications') @Can('me.read')
  @Contract({ operationId: 'listMyNotifications', tag: 'Me', summary: 'The last 50 messages sent to me', response: { status: 200, schema: NotificationListSchema } })
  list(@CurrentPrincipal() p: Principal) {
    return this.notifications.recent(p.userId);
  }
}

/** Runs the outbox publisher every OUTBOX_TICK_MS (0 = off; the worker process runs it). */
@Injectable()
export class OutboxTimer implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('OutboxTimer');
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(@Inject(ENV) private readonly env: Env, private readonly notifications: NotificationsService) {}

  onModuleInit() {
    if (!this.env.OUTBOX_TICK_MS) return;
    this.timer = setInterval(() => {
      if (this.running) return;
      this.running = true;
      this.notifications.publish().catch((e) => this.log.error((e as Error).message)).finally(() => { this.running = false; });
    }, this.env.OUTBOX_TICK_MS);
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }
}
