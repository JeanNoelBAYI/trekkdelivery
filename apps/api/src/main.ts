import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import Redis from 'ioredis';
import { createApp } from './bootstrap';
import { RedisRateLimiter } from './common/redis-rate-limiter';
import { FailClosedRateLimiter } from './common/rate-limiter';
import { lifecycle } from './health/lifecycle';
import { parseEnv } from './config/env';
import { Db } from './db/db';
import { PgAuditWriter, PgUserStore } from './db/identity-stores';
import { PgIdempotencyStore, PgOtpStore, PgSessionStore, PgTenantDirectory } from './db/stores';
import { ConsoleSmsSender } from './identity/otp.service';
import { routingFromEnv } from './routing/routing';
import { dojahFromEnv, termiiFromEnv } from './integrations/integrations.service';
import { DojahIdentityCheck, SandboxIdentityCheck, type DojahKeys } from './integrations/kyc';
import { TermiiSmsSender, type TermiiKeys } from './integrations/sms';
import { TenantSecrets } from './payments/tenant-secrets';
import { createPlatformOwner } from './cli/create-platform-owner';

async function main(): Promise<void> {
  const env = parseEnv(process.env);
  // One-off commands (run as ECS tasks with a command override), then exit.
  if (process.argv[2] === 'create-platform-owner') process.exit(await createPlatformOwner(env, process.argv[3], process.argv[4]));
  const db = Db.connect(env.DATABASE_URL, env.DB_POOL_MAX);
  const redis = new Redis(env.REDIS_URL, { maxRetriesPerRequest: 2, enableOfflineQueue: false });
  // Without Redis, rate-limited endpoints (OTP, logins, search) fail closed with a 503; everything else keeps serving.
  let redisDown = false;
  redis.on('error', (e: Error) => {
    if (!redisDown) new Logger('Redis').error(`unavailable: ${e.message || e.name}`);
    redisDown = true;
  });
  redis.on('ready', () => {
    if (redisDown) new Logger('Redis').log('reconnected');
    redisDown = false;
  });

  const limiter = new FailClosedRateLimiter(new RedisRateLimiter(redis));
  const secrets = new TenantSecrets(db, env);
  // A tenant's own account when it has one, otherwise the platform's (decision T41).
  const smsSender = env.SMS_PROVIDER === 'termii'
    ? new TermiiSmsSender((t) => secrets.get<TermiiKeys>('termii', t), termiiFromEnv(env), limiter)
    : new ConsoleSmsSender(env.DEV_SMS_OUTBOX_FILE);
  const identityCheck = env.KYC_PROVIDER === 'dojah'
    ? new DojahIdentityCheck((t) => secrets.get<DojahKeys>('dojah', t), dojahFromEnv(env), limiter)
    : new SandboxIdentityCheck();

  const app = await createApp(env, {
    tenantDirectory: new PgTenantDirectory(db),
    idempotencyStore: new PgIdempotencyStore(db),
    sessionStore: new PgSessionStore(db),
    otpStore: new PgOtpStore(db),
    smsSender,
    identityCheck,
    rateLimiter: limiter,
    readinessChecks: { redis: async () => (await redis.ping()) === 'PONG' },
    userStore: new PgUserStore(db),
    auditWriter: new PgAuditWriter(db),
    db,
    routing: routingFromEnv(env),
  });

  // Graceful drain: readiness turns 503 so the load balancer stops sending traffic, in-flight requests
  // finish, then connections close. DRAIN_SECONDS defaults to 10 (0 in development).
  const drainMs = (Number(process.env.DRAIN_SECONDS ?? (env.NODE_ENV === 'development' ? 0 : 10)) || 0) * 1000;
  const close = async () => {
    lifecycle.draining = true;
    new Logger('Bootstrap').log(`draining for ${drainMs / 1000}s`);
    await new Promise((r) => setTimeout(r, drainMs));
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
