import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import Redis from 'ioredis';
import { createApp } from './bootstrap';
import { RedisRateLimiter } from './common/redis-rate-limiter';
import { parseEnv } from './config/env';
import { Db } from './db/db';
import { PgAuditWriter, PgUserStore } from './db/identity-stores';
import { PgIdempotencyStore, PgOtpStore, PgSessionStore, PgTenantDirectory } from './db/stores';
import { ConsoleSmsSender } from './identity/otp.service';
import { routingFromEnv } from './routing/routing';

async function main(): Promise<void> {
  const env = parseEnv(process.env);
  const db = Db.connect(env.DATABASE_URL);
  const redis = new Redis(env.REDIS_URL, { maxRetriesPerRequest: 2, enableOfflineQueue: false });
  // Without Redis, rate-limited endpoints (OTP) fail closed with a 500; everything else keeps serving.
  let redisDown = false;
  redis.on('error', (e: Error) => {
    if (!redisDown) new Logger('Redis').error(`unavailable: ${e.message || e.name}`);
    redisDown = true;
  });
  redis.on('ready', () => {
    if (redisDown) new Logger('Redis').log('reconnected');
    redisDown = false;
  });

  if (env.SMS_PROVIDER !== 'console') {
    // The Termii adapter arrives with per-tenant secrets (Phase 8). Refuse to start rather than drop OTPs.
    throw new Error(`SMS_PROVIDER=${env.SMS_PROVIDER} is not implemented yet`);
  }

  const app = await createApp(env, {
    tenantDirectory: new PgTenantDirectory(db),
    idempotencyStore: new PgIdempotencyStore(db),
    sessionStore: new PgSessionStore(db),
    otpStore: new PgOtpStore(db),
    smsSender: new ConsoleSmsSender(env.DEV_SMS_OUTBOX_FILE),
    rateLimiter: new RedisRateLimiter(redis),
    userStore: new PgUserStore(db),
    auditWriter: new PgAuditWriter(db),
    db,
    routing: routingFromEnv(env),
  });

  const close = async () => {
    await app.close();
    await db.disconnect();
    redis.disconnect();
  };
  process.once('SIGTERM', () => void close().then(() => process.exit(0)));
  process.once('SIGINT', () => void close().then(() => process.exit(0)));

  await app.listen(env.PORT);
  new Logger('Bootstrap').log(`Trekk API (${env.ROLE}) listening on :${env.PORT}`);
}

main().catch((err: unknown) => {
  // eslint-disable-next-line no-console
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
