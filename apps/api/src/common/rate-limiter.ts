/**
 * Fixed-window counter. Production uses Redis (INCR + EXPIRE in one MULTI) so limits hold
 * across API pods. Rules are data so the tenant super admin can tune them later.
 */
export interface RateLimiter {
  hit(key: string, limit: number, windowSeconds: number, now?: Date): Promise<RateDecision>;
}

export interface RateDecision {
  allowed: boolean;
  remaining: number;
  retryAfterSeconds: number;
}

export interface RateRule {
  readonly name: string;
  readonly limit: number;
  readonly windowSeconds: number;
}

export const RATE_LIMITER = Symbol('RATE_LIMITER');

/** Docs 02 §9: OTP 3 per 10 min and 10 per day per phone, plus a per-IP ceiling against SMS pumping. */
export const OTP_RULES = {
  perPhoneShort: { name: 'otp:phone:10m', limit: 3, windowSeconds: 600 },
  perPhoneDay: { name: 'otp:phone:1d', limit: 10, windowSeconds: 86_400 },
  perIpHour: { name: 'otp:ip:1h', limit: 20, windowSeconds: 3_600 },
} as const satisfies Record<string, RateRule>;

/** Checks every rule and returns the most restrictive refusal, or null when all allow. */
export async function checkAll(
  limiter: RateLimiter,
  checks: ReadonlyArray<{ rule: RateRule; subject: string }>,
  now?: Date,
): Promise<RateDecision | null> {
  let worst: RateDecision | null = null;
  for (const { rule, subject } of checks) {
    const d = await limiter.hit(`${rule.name}:${subject}`, rule.limit, rule.windowSeconds, now);
    if (!d.allowed && (!worst || d.retryAfterSeconds > worst.retryAfterSeconds)) worst = d;
  }
  return worst;
}

/** Single-process implementation for tests and local development without Redis. */
export class MemoryRateLimiter implements RateLimiter {
  private readonly windows = new Map<string, { count: number; resetAt: number }>();

  async hit(key: string, limit: number, windowSeconds: number, now = new Date()): Promise<RateDecision> {
    const t = now.getTime();
    let w = this.windows.get(key);
    if (!w || w.resetAt <= t) {
      w = { count: 0, resetAt: t + windowSeconds * 1000 };
      this.windows.set(key, w);
    }
    w.count += 1;
    const allowed = w.count <= limit;
    return {
      allowed,
      remaining: Math.max(0, limit - w.count),
      retryAfterSeconds: allowed ? 0 : Math.ceil((w.resetAt - t) / 1000),
    };
  }
}
