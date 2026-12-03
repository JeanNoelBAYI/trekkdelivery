import { Logger } from '@nestjs/common';
import type { RateLimiter } from './rate-limiter';

/**
 * One way to call every outside provider (Paystack, Google, Termii, Dojah, Expo, email):
 * a timeout on every call, retries with jittered back-off only where repeating is safe, a circuit
 * breaker so a dead provider fails fast instead of holding requests for seconds, and per-provider
 * counters for the platform health page. Provider-specific meaning (status codes, envelopes) stays
 * in each adapter.
 */

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal: AbortSignal }) =>
  Promise<{ ok: boolean; status: number; text?(): Promise<string>; json?(): Promise<unknown> }>;

export class ProviderUnavailable extends Error {
  constructor(readonly provider: string, readonly reason: string, readonly circuitOpen = false) {
    super(`${provider} unavailable: ${reason}`);
  }
}

export interface ProviderResponse { status: number; ok: boolean; body: unknown; text: string }

interface Stats { calls: number; failures: number; retries: number; shortCircuited: number; lastError: string | null; lastErrorAt: string | null; totalMs: number }

/** Process-wide registry, read by `GET /platform/health/providers`. */
export const providerStats = new Map<string, Stats & { breaker: () => BreakerState }>();

export type BreakerState = 'closed' | 'open' | 'half-open';

export class CircuitBreaker {
  private failures = 0;
  private openedAt = 0;
  private probing = false;

  constructor(
    private readonly threshold = 5,
    private readonly coolDownMs = 30_000,
    private readonly now: () => number = Date.now,
  ) {}

  get state(): BreakerState {
    if (this.failures < this.threshold) return 'closed';
    return this.now() - this.openedAt >= this.coolDownMs ? 'half-open' : 'open';
  }

  /** False when the call must not be attempted. In half-open, one probe at a time goes through. */
  allow(): boolean {
    const s = this.state;
    if (s === 'closed') return true;
    if (s === 'open' || this.probing) return false;
    this.probing = true;
    return true;
  }

  success(): void { this.failures = 0; this.probing = false; }

  failure(): void {
    this.probing = false;
    this.failures += 1;
    if (this.failures >= this.threshold) this.openedAt = this.now();
  }
}

export interface ProviderHttpOptions {
  fetchFn?: FetchLike;
  timeoutMs?: number;
  /** Extra attempts for calls marked safe to repeat. */
  retries?: number;
  backoffMs?: number;
  breaker?: CircuitBreaker;
  sleep?: (ms: number) => Promise<void>;
}

export interface RequestOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: unknown;
  /** Repeating the call cannot cause a second side effect (reads, or writes with an idempotency key). */
  safeToRetry?: boolean;
  timeoutMs?: number;
}

export class ProviderHttp {
  private readonly log: Logger;
  private readonly fetchFn: FetchLike;
  private readonly timeoutMs: number;
  private readonly retries: number;
  private readonly backoffMs: number;
  readonly breaker: CircuitBreaker;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly stats: Stats;

  constructor(readonly name: string, o: ProviderHttpOptions = {}) {
    this.log = new Logger(`Provider:${name}`);
    this.fetchFn = o.fetchFn ?? (fetch as unknown as FetchLike);
    this.timeoutMs = o.timeoutMs ?? 8000;
    this.retries = o.retries ?? 2;
    this.backoffMs = o.backoffMs ?? 250;
    this.breaker = o.breaker ?? new CircuitBreaker();
    this.sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.stats = { calls: 0, failures: 0, retries: 0, shortCircuited: 0, lastError: null, lastErrorAt: null, totalMs: 0 };
    const breaker = this.breaker;
    // Several adapters can share a provider name (tests build many); the latest registration wins.
    providerStats.set(name, Object.assign(this.stats, { breaker: () => breaker.state }));
  }

  /**
   * Network errors, timeouts, 429 and 5xx count as provider failures (retried when safe, and fed to the
   * breaker). Other 4xx are answers, returned to the adapter to interpret.
   */
  async request(url: string, o: RequestOptions = {}): Promise<ProviderResponse> {
    const attempts = o.safeToRetry ? this.retries + 1 : 1;
    let last = 'unknown error';
    for (let i = 0; i < attempts; i++) {
      if (!this.breaker.allow()) {
        this.stats.shortCircuited += 1;
        throw new ProviderUnavailable(this.name, `circuit open after repeated failures (${last})`, true);
      }
      if (i > 0) {
        this.stats.retries += 1;
        await this.sleep(this.backoffMs * 2 ** (i - 1) * (0.5 + Math.random()));
      }
      const started = Date.now();
      this.stats.calls += 1;
      try {
        const res = await this.fetchFn(url, {
          method: o.method ?? 'GET',
          headers: { Accept: 'application/json', ...(o.body === undefined ? {} : { 'Content-Type': 'application/json' }), ...o.headers },
          ...(o.body === undefined ? {} : { body: typeof o.body === 'string' ? o.body : JSON.stringify(o.body) }),
          signal: AbortSignal.timeout(o.timeoutMs ?? this.timeoutMs),
        });
        const text = res.text ? await res.text().catch(() => '') : JSON.stringify(await res.json!().catch(() => null));
        this.stats.totalMs += Date.now() - started;
        if (res.status === 429 || res.status >= 500) {
          last = `HTTP ${res.status}`;
          this.fail(last);
          continue;
        }
        this.breaker.success();
        let body: unknown = null;
        try { body = text ? JSON.parse(text) : null; } catch { body = null; }
        return { status: res.status, ok: res.ok, body, text };
      } catch (e) {
        this.stats.totalMs += Date.now() - started;
        last = e instanceof Error ? (e.name === 'TimeoutError' ? 'timed out' : e.message) : String(e);
        this.fail(last);
      }
    }
    throw new ProviderUnavailable(this.name, last);
  }

  private fail(reason: string): void {
    this.stats.failures += 1;
    this.stats.lastError = reason;
    this.stats.lastErrorAt = new Date().toISOString();
    this.breaker.failure();
    this.log.warn(reason);
  }
}

/**
 * Daily cost ceilings per tenant and provider, counted in Redis so they hold across pods. A runaway
 * client or an SMS-pumping attack stops at the ceiling instead of running up the bill.
 */
export const PROVIDER_DAILY_CAPS = {
  sms: 5000,
  places: 3000,
  geocode: 2000,
  kyc: 300,
  email: 3000,
  push: 50_000,
} as const;
export type MeteredProvider = keyof typeof PROVIDER_DAILY_CAPS;

export async function withinBudget(limiter: RateLimiter, tenantId: string, provider: MeteredProvider, now?: Date): Promise<boolean> {
  const d = await limiter.hit(`budget:${provider}:${tenantId}`, PROVIDER_DAILY_CAPS[provider], 86_400, now);
  return d.allowed;
}
