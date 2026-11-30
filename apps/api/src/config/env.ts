import { z } from 'zod';

/**
 * Environment is parsed once at boot. A bad or missing variable stops the process
 * with a readable message instead of failing later on the first request.
 */
const DEV_PLACEHOLDER = /change-me|dev_only|dev-only/i;

const base = z.object({
  NODE_ENV: z.enum(['development', 'test', 'staging', 'production']).default('development'),
  ROLE: z.enum(['api', 'realtime', 'worker']).default('api'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  DATABASE_URL: z.string().url(),
  REDIS_URL: z.string().url(),
  JWT_ACCESS_SECRET: z.string().min(16),
  JWT_REFRESH_SECRET: z.string().min(16),
  /** Pepper mixed into OTP and refresh-token hashes, so a DB dump alone cannot verify them. */
  HASH_PEPPER: z.string().min(16),
  ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().int().positive().default(600),
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().positive().default(30),
  SMS_PROVIDER: z.enum(['console', 'termii']).default('console'),
  /** Comma-separated hosts treated as the shared API host (tenant then comes from X-Tenant). */
  SHARED_API_HOSTS: z.string().default('localhost,127.0.0.1'),
});

export type Env = z.infer<typeof base> & { sharedApiHosts: ReadonlySet<string> };

const schema = base.superRefine((e, ctx) => {
  if (e.NODE_ENV !== 'production' && e.NODE_ENV !== 'staging') return;
  for (const key of ['JWT_ACCESS_SECRET', 'JWT_REFRESH_SECRET', 'HASH_PEPPER'] as const) {
    if (DEV_PLACEHOLDER.test(e[key]) || e[key].length < 32) {
      ctx.addIssue({ code: 'custom', path: [key], message: 'must be a real secret of at least 32 characters outside development' });
    }
  }
  if (e.JWT_ACCESS_SECRET === e.JWT_REFRESH_SECRET) {
    ctx.addIssue({ code: 'custom', path: ['JWT_REFRESH_SECRET'], message: 'must differ from JWT_ACCESS_SECRET' });
  }
  if (e.SMS_PROVIDER === 'console') {
    ctx.addIssue({ code: 'custom', path: ['SMS_PROVIDER'], message: 'the console SMS sink is development-only' });
  }
});

export function parseEnv(source: Record<string, string | undefined>): Env {
  const result = schema.safeParse(source);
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
