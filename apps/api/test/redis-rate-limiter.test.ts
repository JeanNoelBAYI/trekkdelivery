/**
 * Runs only when TEST_REDIS_URL points at a real Redis (local Docker or a CI service).
 * The in-memory limiter used elsewhere cannot prove cross-process behaviour.
 */
import Redis from 'ioredis';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RedisRateLimiter } from '../src/common/redis-rate-limiter';

const url = process.env.TEST_REDIS_URL;

describe.skipIf(!url)('RedisRateLimiter (real Redis)', () => {
  let redis: Redis;
  let other: Redis;
  const prefix = `rltest:${randomBytes(4).toString('hex')}:`;

  beforeAll(() => {
    redis = new Redis(url!);
    other = new Redis(url!); // a second "API pod"
  });
  afterAll(async () => {
    const keys = await redis.keys(`${prefix}*`);
    if (keys.length) await redis.del(...keys);
    redis.disconnect();
    other.disconnect();
  });

  it('allows up to the limit, then refuses with a retry time inside the window', async () => {
    const rl = new RedisRateLimiter(redis, prefix);
    const results = [];
    for (let i = 0; i < 4; i++) results.push(await rl.hit('phone:a', 3, 600));
    expect(results.map((r) => r.allowed)).toEqual([true, true, true, false]);
    expect(results[2]!.remaining).toBe(0);
    expect(results[3]!.retryAfterSeconds).toBeGreaterThan(590);
    expect(results[3]!.retryAfterSeconds).toBeLessThanOrEqual(600);
  });

  it('shares the count across processes, including under a concurrent burst', async () => {
    const a = new RedisRateLimiter(redis, prefix);
    const b = new RedisRateLimiter(other, prefix);
    const burst = await Promise.all(Array.from({ length: 20 }, (_, i) => (i % 2 ? a : b).hit('ip:pump', 10, 60)));
    expect(burst.filter((r) => r.allowed)).toHaveLength(10);
  });

  it('opens a fresh window after expiry', async () => {
    const rl = new RedisRateLimiter(redis, prefix);
    expect((await rl.hit('short', 1, 1)).allowed).toBe(true);
    expect((await rl.hit('short', 1, 1)).allowed).toBe(false);
    await new Promise((r) => setTimeout(r, 1100));
    expect((await rl.hit('short', 1, 1)).allowed).toBe(true);
  });

  it('keys are independent', async () => {
    const rl = new RedisRateLimiter(redis, prefix);
    await rl.hit('k1', 1, 60);
    expect((await rl.hit('k2', 1, 60)).allowed).toBe(true);
  });
});
