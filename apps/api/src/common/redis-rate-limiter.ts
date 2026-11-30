import type Redis from 'ioredis';
import type { RateDecision, RateLimiter } from './rate-limiter';

/**
 * Fixed-window limiter shared by all API pods. One Lua call (INCR, set the expiry on the
 * first hit, read the TTL) so the count and the window can never drift apart.
 */
const SCRIPT = `
local n = redis.call('INCR', KEYS[1])
if n == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end
local ttl = redis.call('PTTL', KEYS[1])
if ttl < 0 then redis.call('PEXPIRE', KEYS[1], ARGV[1]); ttl = tonumber(ARGV[1]) end
return {n, ttl}
`;

export class RedisRateLimiter implements RateLimiter {
  constructor(private readonly redis: Redis, private readonly prefix = 'rl:') {}

  async hit(key: string, limit: number, windowSeconds: number): Promise<RateDecision> {
    const [count, ttlMs] = (await this.redis.eval(SCRIPT, 1, this.prefix + key, String(windowSeconds * 1000))) as [number, number];
    const allowed = count <= limit;
    return { allowed, remaining: Math.max(0, limit - count), retryAfterSeconds: allowed ? 0 : Math.ceil(ttlMs / 1000) };
  }
}
