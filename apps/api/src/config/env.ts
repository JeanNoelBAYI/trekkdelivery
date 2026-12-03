import { z } from 'zod';

/**
 * Environment is parsed once at boot. A bad or missing variable stops the process
 * with a readable message instead of failing later on the first request.
 */
const DEV_PLACEHOLDER = /change-me|dev_only|dev-only/i;
/** Committed in .env.example and tests: refused outside development. */
export const DEV_DATA_KEY = 'ZGV2LW9ubHktZGF0YS1rZXktMzItYnl0ZXMtbG9uZyE=';
const KNOWN_DEV_KEYS = new Set([DEV_DATA_KEY]);

const base = z.object({
  NODE_ENV: z.enum(['development', 'test', 'staging', 'production']).default('development'),
  ROLE: z.enum(['api', 'realtime', 'worker']).default('api'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  DATABASE_URL: z.string().url(),
  /** Refuse passwords found in breaches (Have I Been Pwned range API, k-anonymous). Default: on, except in tests. */
  PASSWORD_BREACH_CHECK: z.enum(['hibp', 'off']).optional(),
  /** Database connections per process. pods × DB_POOL_MAX must stay below Postgres max_connections. */
  DB_POOL_MAX: z.coerce.number().int().min(2).max(200).default(20),
  REDIS_URL: z.string().url(),
  JWT_ACCESS_SECRET: z.string().min(16),
  JWT_REFRESH_SECRET: z.string().min(16),
  /** Pepper mixed into OTP and refresh-token hashes, so a DB dump alone cannot verify them. */
  HASH_PEPPER: z.string().min(16),
  ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().int().positive().default(600),
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().positive().default(30),
  /** Hard cap on one login, however often it is refreshed. */
  SESSION_MAX_DAYS: z.coerce.number().int().positive().default(90),
  /** 32 bytes, base64. Encrypts sensitive columns (TOTP secrets). Production: data key unwrapped from KMS at boot. */
  DATA_ENCRYPTION_KEY: z.string().refine((v) => Buffer.from(v, 'base64').length === 32, 'must be 32 bytes, base64-encoded'),
  SMS_PROVIDER: z.enum(['console', 'termii']).default('console'),
  /** Public address of the web app, for links in emails (staff invites, password reset). */
  WEB_BASE_URL: z.string().url().default('http://localhost:3100'),
  /** SMTP for email: Mailpit locally (smtp://localhost:1025); Resend, Postmark or SES in production. */
  SMTP_URL: z.string().url().optional(),
  EMAIL_FROM: z.string().email().default('no-reply@trekk.test'),
  /** Platform Termii account, used by tenants without their own (docs/07 #4). */
  TERMII_API_KEY: z.string().optional(),
  TERMII_SENDER_ID: z.string().regex(/^[A-Za-z0-9 ]{3,11}$/).optional(),
  TERMII_BASE_URL: z.string().url().optional(),
  /** Platform Dojah app for courier identity checks, used by tenants without their own (docs/07 #10). */
  DOJAH_APP_ID: z.string().optional(),
  DOJAH_SECRET_KEY: z.string().optional(),
  DOJAH_SANDBOX: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
  /** Development only: the console SMS sink also appends messages here (used by end-to-end tests). */
  DEV_SMS_OUTBOX_FILE: z.string().optional(),
  /** Comma-separated hosts treated as the shared API host (tenant then comes from X-Tenant). */
  /** Road distance for delivery fees. `estimate` (straight line x detour) is for development and tests only. */
  MAPS_PROVIDER: z.enum(['estimate', 'google']).default('estimate'),
  GOOGLE_MAPS_SERVER_KEY: z.string().optional(),
  /** Courier identity checks. `sandbox` accepts any well-formed NIN except 00000000000 (always fails): development only. */
  KYC_PROVIDER: z.enum(['sandbox', 'dojah']).default('sandbox'),
  /** Accept Paystack live keys (production only; tenants must also be live). */
  PAYSTACK_LIVE_ALLOWED: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
  /** Push notifications: `log` keeps them in memory (development); `expo` sends through Expo's push service. */
  PUSH_PROVIDER: z.enum(['log', 'expo']).default('log'),
  /** Optional Expo access token (enhanced push security in the Expo project). */
  EXPO_ACCESS_TOKEN: z.string().optional(),
  /** Run the outbox publisher (notifications) in this process every N ms. 0 = off (a worker runs it). */
  OUTBOX_TICK_MS: z.coerce.number().int().min(0).default(0),
  /** Check every response against its contract. Default: on in development and tests, off elsewhere (load tests turn it off). */
  CONTRACT_CHECK: z.enum(['on', 'off']).optional(),
  /** Run the dispatch engine (offers, timeouts) in this process every N ms. 0 = off (a worker runs it). */
  DISPATCH_TICK_MS: z.coerce.number().int().min(0).default(0),
  SHARED_API_HOSTS: z.string().default('localhost,127.0.0.1'),
});

export type Env = z.infer<typeof base> & { sharedApiHosts: ReadonlySet<string> };

const schema = base.superRefine((e, ctx) => {
  if (e.MAPS_PROVIDER === 'google' && !e.GOOGLE_MAPS_SERVER_KEY) {
    ctx.addIssue({ code: 'custom', path: ['GOOGLE_MAPS_SERVER_KEY'], message: 'is required when MAPS_PROVIDER=google' });
  }
  if (e.PAYSTACK_LIVE_ALLOWED && e.NODE_ENV !== 'production') {
    ctx.addIssue({ code: 'custom', path: ['PAYSTACK_LIVE_ALLOWED'], message: 'live payments are for production only' });
  }
  if (e.NODE_ENV !== 'production' && e.NODE_ENV !== 'staging') return;
  for (const key of ['JWT_ACCESS_SECRET', 'JWT_REFRESH_SECRET', 'HASH_PEPPER'] as const) {
    if (DEV_PLACEHOLDER.test(e[key]) || e[key].length < 32) {
      ctx.addIssue({ code: 'custom', path: [key], message: 'must be a real secret of at least 32 characters outside development' });
    }
  }
  if (KNOWN_DEV_KEYS.has(e.DATA_ENCRYPTION_KEY)) {
    ctx.addIssue({ code: 'custom', path: ['DATA_ENCRYPTION_KEY'], message: 'is the public development key' });
  }
  if (e.JWT_ACCESS_SECRET === e.JWT_REFRESH_SECRET) {
    ctx.addIssue({ code: 'custom', path: ['JWT_REFRESH_SECRET'], message: 'must differ from JWT_ACCESS_SECRET' });
  }
  if (e.MAPS_PROVIDER === 'estimate') {
    ctx.addIssue({ code: 'custom', path: ['MAPS_PROVIDER'], message: 'delivery fees need road distance outside development (google)' });
  }
  if (e.KYC_PROVIDER === 'sandbox') {
    ctx.addIssue({ code: 'custom', path: ['KYC_PROVIDER'], message: 'the sandbox identity check is development-only' });
  }
  if (!e.SMTP_URL) {
    ctx.addIssue({ code: 'custom', path: ['SMTP_URL'], message: 'is required outside development (staff invites and password reset are emailed)' });
  }
  if (e.WEB_BASE_URL.startsWith('http://')) {
    ctx.addIssue({ code: 'custom', path: ['WEB_BASE_URL'], message: 'must be https outside development' });
  }
  if (e.PUSH_PROVIDER === 'log') {
    ctx.addIssue({ code: 'custom', path: ['PUSH_PROVIDER'], message: 'push notifications must be sent (expo) outside development' });
  }
  if (e.SMS_PROVIDER === 'console') {
    ctx.addIssue({ code: 'custom', path: ['SMS_PROVIDER'], message: 'the console SMS sink is development-only' });
  }
});

/**
 * On AWS the connection settings arrive in parts (host, user and password from the RDS-managed secret; the Redis
 * auth token from the app secret) so no password sits in a plain environment variable. Assembled here.
 */
export function withConnectionUrls(source: Record<string, string | undefined>): Record<string, string | undefined> {
  const s = { ...source };
  if (!s.DATABASE_URL && s.DB_HOST && s.DB_USER && s.DB_PASSWORD) {
    const ssl = s.DB_SSLMODE ? `?sslmode=${encodeURIComponent(s.DB_SSLMODE)}` : '';
    s.DATABASE_URL = `postgresql://${encodeURIComponent(s.DB_USER)}:${encodeURIComponent(s.DB_PASSWORD)}@${s.DB_HOST}:${s.DB_PORT ?? '5432'}/${s.DB_NAME ?? 'trekk'}${ssl}`;
  }
  if (!s.REDIS_URL && s.REDIS_HOST) {
    s.REDIS_URL = `rediss://${s.REDIS_AUTH_TOKEN ? `:${encodeURIComponent(s.REDIS_AUTH_TOKEN)}@` : ''}${s.REDIS_HOST}:${s.REDIS_PORT ?? '6379'}`;
  }
  return s;
}

export function parseEnv(source: Record<string, string | undefined>): Env {
  const result = schema.safeParse(withConnectionUrls(source));
  if (!result.success) {
    const lines = result.error.issues.map((i) => `  - ${i.path.join('.') || '(root)'}: ${i.message}`);
    throw new Error(`Invalid environment configuration:\n${lines.join('\n')}`);
  }
  const sharedApiHosts = new Set(
    result.data.SHARED_API_HOSTS.split(',').map((h) => h.trim().toLowerCase()).filter(Boolean),
  );
  return { ...result.data, sharedApiHosts };
}

export const ENV = Symbol('ENV');
