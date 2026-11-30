import createClient from 'openapi-fetch';
import type { components, paths } from './schema';

export type Schemas = components['schemas'];
export type Problem = Schemas['Problem'];
export type TokenResponse = Schemas['TokenResponse'];
export type PublicUser = Schemas['PublicUser'];

export interface Tokens {
  accessToken: string;
  accessTokenExpiresAt: string;
  refreshToken: string;
  refreshTokenExpiresAt: string;
}

/**
 * Where the app keeps tokens. Mobile: expo-secure-store. Web staff consoles: memory + refresh on load.
 * Never localStorage for refresh tokens.
 */
export interface TokenStore {
  get(): Tokens | null | Promise<Tokens | null>;
  set(tokens: Tokens): void | Promise<void>;
  clear(): void | Promise<void>;
}

export function memoryTokenStore(initial: Tokens | null = null): TokenStore {
  let t = initial;
  return { get: () => t, set: (n) => { t = n; }, clear: () => { t = null; } };
}

/** A problem+json answer from the API. Branch on `code`, never on the message. */
export class ApiError extends Error {
  constructor(readonly status: number, readonly problem: Problem) {
    super(problem.detail ?? problem.title);
    this.name = 'ApiError';
  }
  get code(): string {
    return this.problem.code;
  }
}

export const isApiError = (e: unknown, code?: string): e is ApiError =>
  e instanceof ApiError && (code === undefined || e.code === code);

export interface TrekkClientOptions {
  /** API origin, e.g. https://api.jinoexpress.com (the client adds /v1). */
  baseUrl: string;
  /** Tenant slug baked into the app build. Omit on white-label hosts that resolve the tenant by domain. */
  tenant?: string;
  tokens?: TokenStore;
  fetch?: (req: Request) => Promise<Response>;
  /** Called once when the refresh token is rejected: send the user to sign-in. */
  onSessionExpired?: () => void;
  newIdempotencyKey?: () => string;
  /**
   * Custom renewal. Web apps keep the refresh token in an httpOnly cookie on their own server and
   * renew through it, so JavaScript never sees a refresh token. Return null when the login is over.
   */
  refresh?: () => Promise<Tokens | null>;
}

const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

const defaultKey = () =>
  globalThis.crypto?.randomUUID?.() ?? `k${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;

const pickTokens = (r: Tokens): Tokens => ({
  accessToken: r.accessToken,
  accessTokenExpiresAt: r.accessTokenExpiresAt,
  refreshToken: r.refreshToken,
  refreshTokenExpiresAt: r.refreshTokenExpiresAt,
});

/**
 * Typed API client. Adds the tenant header, the bearer token and an Idempotency-Key on every
 * mutating call (kept identical across the automatic retry). When an access token has expired
 * it refreshes once (shared between concurrent calls) and retries the call.
 */
export function createTrekkClient(o: TrekkClientOptions) {
  const tokens = o.tokens ?? memoryTokenStore();
  const baseFetch = o.fetch ?? ((r: Request) => globalThis.fetch(r));
  const newKey = o.newIdempotencyKey ?? defaultKey;
  const apiBase = `${o.baseUrl.replace(/\/+$/, '')}/v1`;
  let refreshing: Promise<boolean> | null = null;

  async function doRefresh(): Promise<boolean> {
    if (o.refresh) {
      const next = await o.refresh().catch(() => null);
      if (next) {
        await tokens.set(next);
        return true;
      }
      await tokens.clear();
      o.onSessionExpired?.();
      return false;
    }
    const current = await tokens.get();
    if (!current) return false;
    const headers = new Headers({ 'content-type': 'application/json' });
    if (o.tenant) headers.set('X-Tenant', o.tenant);
    const res = await baseFetch(new Request(`${apiBase}/auth/refresh`, {
      method: 'POST', headers, body: JSON.stringify({ refreshToken: current.refreshToken }),
    }));
    if (res.ok) {
      await tokens.set(pickTokens((await res.json()) as Tokens));
      return true;
    }
    if (res.status === 409) {
      // Another process refreshed with this token a moment ago; use what it stored, if anything.
      const latest = await tokens.get();
      return !!latest && latest.refreshToken !== current.refreshToken;
    }
    await tokens.clear();
    o.onSessionExpired?.();
    return false;
  }

  const refreshOnce = (): Promise<boolean> => (refreshing ??= doRefresh().finally(() => { refreshing = null; }));

  async function clientFetch(req: Request): Promise<Response> {
    if (o.tenant && !req.headers.has('X-Tenant')) req.headers.set('X-Tenant', o.tenant);
    if (MUTATING.has(req.method) && !req.headers.has('Idempotency-Key')) req.headers.set('Idempotency-Key', newKey());
    const retry = req.clone();
    const t = await tokens.get();
    if (t && !req.headers.has('Authorization')) req.headers.set('Authorization', `Bearer ${t.accessToken}`);

    const res = await baseFetch(req);
    if (res.status !== 401 || !t || req.url.endsWith('/auth/refresh')) return res;
    const body = (await res.clone().json().catch(() => null)) as { code?: string } | null;
    if (body?.code !== 'UNAUTHENTICATED' || !(await refreshOnce())) return res;

    const fresh = await tokens.get();
    if (fresh) retry.headers.set('Authorization', `Bearer ${fresh.accessToken}`);
    return baseFetch(retry);
  }

  const api = createClient<paths>({ baseUrl: apiBase, fetch: clientFetch });

  /** Unwraps an openapi-fetch result: returns data or throws ApiError. */
  async function call<T>(p: Promise<{ data?: T; error?: unknown; response: Response }>): Promise<T> {
    const { data, error, response } = await p;
    if (error !== undefined || !response.ok) {
      const problem = (error ?? { type: 'about:blank', title: response.statusText, status: response.status, code: `HTTP_${response.status}` }) as Problem;
      throw new ApiError(response.status, problem);
    }
    return data as T;
  }

  const signedIn = async (p: Promise<TokenResponse>): Promise<TokenResponse> => {
    const r = await p;
    await tokens.set(pickTokens(r));
    return r;
  };

  const auth = {
    requestOtp: (phone: string) => call(api.POST('/auth/otp/request', { body: { phone } })),
    verifyOtp: (phone: string, code: string, deviceId?: string) =>
      signedIn(call(api.POST('/auth/otp/verify', { body: { phone, code, ...(deviceId ? { deviceId } : {}) } }))),
    login: (body: Schemas['LoginBody']) => signedIn(call(api.POST('/auth/login', { body }))),
    /** Ends the login on the server and forgets the tokens locally, even if the server call fails. */
    logout: async () => {
      try {
        if (await tokens.get()) await call(api.POST('/auth/logout'));
      } finally {
        await tokens.clear();
      }
    },
    isSignedIn: async () => !!(await tokens.get()),
  };

  return { api, call, auth, tokens, refresh: refreshOnce };
}

export type TrekkClient = ReturnType<typeof createTrekkClient>;
