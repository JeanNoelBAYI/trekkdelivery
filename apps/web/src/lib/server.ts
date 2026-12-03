import 'server-only';
import type { Schemas } from '@trekk/api-client';
import { cookies, headers } from 'next/headers';
import { NextResponse } from 'next/server';

/** Server-side settings. Phase 2a: one tenant per web deployment; host-based resolution comes with tenant domains. */
export const API_URL = process.env.API_URL ?? 'http://localhost:3000';
export const TENANT_SLUG = process.env.TENANT_SLUG ?? 'demo-lagos';
const SECURE = process.env.NODE_ENV === 'production';

const REFRESH_COOKIE = 'trekk_rt';

/**
 * Which tenant a session call is for. The web app serves its own tenant (TENANT_SLUG) to customers and stores; the staff
 * consoles can sign in to another tenant (the platform, or a tenant being set up), named by the X-Trekk-Tenant header.
 * The API still checks that every token belongs to the tenant it is used with.
 */
export function requestTenant(req: Request): string {
  const t = req.headers.get('x-trekk-tenant');
  return t && /^[a-z][a-z0-9-]{1,39}$/.test(t) ? t : TENANT_SLUG;
}
/** One refresh cookie per tenant, so a console session never replaces the customer or store session. */
export const refreshCookie = (tenant: string) => (tenant === TENANT_SLUG ? REFRESH_COOKIE : `${REFRESH_COOKIE}.${tenant}`);

export async function tenantProfile(): Promise<Schemas['TenantProfile']> {
  try {
    const res = await fetch(`${API_URL}/v1/tenant`, { headers: { 'X-Tenant': TENANT_SLUG }, next: { revalidate: 60 } });
    if (res.ok) return (await res.json()) as Schemas['TenantProfile'];
  } catch {
    // API down: render with default branding rather than failing the whole page.
  }
  return { slug: TENANT_SLUG, name: 'Trekk Delivery', branding: { primaryColor: null, logoUrl: null } };
}

/** Calls the API from the web server, forwarding the browser's IP so per-IP rate limits still apply per person. */
export async function apiPost(path: string, body: unknown, extra: Record<string, string> = {}, tenant = TENANT_SLUG): Promise<Response> {
  const h = await headers();
  const clientIp = h.get('x-forwarded-for')?.split(',')[0]?.trim() ?? h.get('x-real-ip') ?? '';
  return fetch(`${API_URL}/v1${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'X-Tenant': tenant,
      ...(clientIp ? { 'X-Forwarded-For': clientIp } : {}),
      ...(h.get('user-agent') ? { 'User-Agent': h.get('user-agent')! } : {}),
      ...extra,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    cache: 'no-store',
  });
}

/**
 * CSRF defence for the /session routes: the refresh cookie is SameSite=Strict, and every call must be
 * same-origin and carry a custom header (which cross-site forms cannot send without a CORS preflight).
 */
export async function assertSameOrigin(req: Request): Promise<NextResponse | null> {
  const origin = req.headers.get('origin');
  const host = req.headers.get('host');
  if (req.headers.get('x-trekk-session') !== '1' || !origin || !host || new URL(origin).host !== host) {
    return NextResponse.json({ code: 'FORBIDDEN', title: 'Cross-site request refused', status: 403 }, { status: 403 });
  }
  return null;
}

/** Keeps the refresh token server-side in an httpOnly cookie and returns everything else to the browser. */
export async function withSession(apiRes: Response, tenant = TENANT_SLUG): Promise<NextResponse> {
  const body = (await apiRes.json().catch(() => ({}))) as Record<string, unknown>;
  if (!apiRes.ok) return NextResponse.json(body, { status: apiRes.status, headers: { 'content-type': 'application/problem+json' } });
  const { refreshToken, refreshTokenExpiresAt, ...rest } = body as Schemas['TokenResponse'];
  (await cookies()).set(refreshCookie(tenant), refreshToken, {
    httpOnly: true, secure: SECURE, sameSite: 'strict', path: '/session', expires: new Date(refreshTokenExpiresAt),
  });
  return NextResponse.json({ ...rest, refreshToken: '', refreshTokenExpiresAt });
}

export async function clearSession(tenant = TENANT_SLUG): Promise<void> {
  (await cookies()).delete({ name: refreshCookie(tenant), path: '/session' });
}
