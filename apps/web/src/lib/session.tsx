'use client';

import { createTrekkClient, memoryTokenStore, type Schemas, type Tokens, type TrekkClient } from '@trekk/api-client';
import { createContext, useContext, useMemo, type ReactNode } from 'react';

const SESSION_HEADERS = { 'content-type': 'application/json', 'X-Trekk-Session': '1' };

type SessionBody = Schemas['TokenResponse'];

const toTokens = (b: SessionBody): Tokens => ({
  accessToken: b.accessToken,
  accessTokenExpiresAt: b.accessTokenExpiresAt,
  refreshToken: '', // lives only in the httpOnly cookie
  refreshTokenExpiresAt: b.refreshTokenExpiresAt,
});

export interface WebSession {
  client: TrekkClient;
  /** Sign-in through the web server so the refresh token lands in an httpOnly cookie. */
  verifyOtp(phone: string, code: string): Promise<SessionBody>;
  /** Staff: email + password (+ authenticator code). Throws SessionError with MFA_REQUIRED when a code is needed. */
  login(identifier: string, password: string, totp?: string): Promise<SessionBody>;
  /** After setting up an authenticator: the upgraded access token (staff roles). */
  useAccessToken(accessToken: string, expiresAt: string): Promise<void>;
  tenant: string;
  /** Restores a session after a reload. False when the visitor is not signed in. */
  restore(): Promise<boolean>;
  signOut(): Promise<void>;
}

/** Throws the API's problem body so pages can branch on `code`. */
async function sessionCall(path: string, tenant: string, body?: unknown, extra: Record<string, string> = {}): Promise<Response> {
  return fetch(path, { method: 'POST', headers: { ...SESSION_HEADERS, 'X-Trekk-Tenant': tenant, ...extra }, body: body === undefined ? undefined : JSON.stringify(body), credentials: 'same-origin' });
}

export class SessionError extends Error {
  constructor(readonly code: string, message: string, readonly fieldErrors: Array<{ path: string; message: string }> = []) {
    super(message);
  }
}

const Ctx = createContext<WebSession | null>(null);

export function SessionProvider({ tenant, children }: { tenant: string; children: ReactNode }) {
  const value = useMemo<WebSession>(() => {
    const tokens = memoryTokenStore();
    const renew = async (): Promise<Tokens | null> => {
      const r = await sessionCall('/session/refresh', tenant);
      return r.ok ? toTokens((await r.json()) as SessionBody) : null;
    };
    const client = createTrekkClient({
      baseUrl: typeof window === 'undefined' ? 'http://localhost' : window.location.origin,
      tenant,
      tokens,
      refresh: renew,
      onSessionExpired: () => {
        if (typeof window !== 'undefined' && !window.location.pathname.startsWith('/sign-in')) window.location.assign('/sign-in');
      },
    });
    return {
      client,
      async verifyOtp(phone, code) {
        const r = await sessionCall('/session/otp-verify', tenant, { phone, code, deviceId: 'web' });
        const body = await r.json();
        if (!r.ok) throw new SessionError(body.code ?? 'UNKNOWN', body.detail ?? body.title ?? 'Sign-in failed', body.errors);
        await tokens.set(toTokens(body as SessionBody));
        return body as SessionBody;
      },
      tenant,
      async login(identifier, password, totp) {
        const r = await sessionCall('/session/login', tenant, { identifier, password, ...(totp ? { totp } : {}), deviceId: 'web-console' });
        const body = await r.json();
        if (!r.ok) throw new SessionError(body.code ?? 'UNKNOWN', body.detail ?? body.title ?? 'Sign-in failed', body.errors);
        await tokens.set(toTokens(body as SessionBody));
        return body as SessionBody;
      },
      async useAccessToken(accessToken, accessTokenExpiresAt) {
        const t = await tokens.get();
        if (t) await tokens.set({ ...t, accessToken, accessTokenExpiresAt });
      },
      async restore() {
        if (await tokens.get()) return true;
        const t = await renew().catch(() => null);
        if (t) await tokens.set(t);
        return !!t;
      },
      async signOut() {
        const t = await tokens.get();
        await sessionCall('/session/logout', tenant, undefined, t ? { Authorization: `Bearer ${t.accessToken}` } : {}).catch(() => undefined);
        await tokens.clear();
      },
    };
  }, [tenant]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useSession(): WebSession {
  const s = useContext(Ctx);
  if (!s) throw new Error('useSession outside SessionProvider');
  return s;
}
