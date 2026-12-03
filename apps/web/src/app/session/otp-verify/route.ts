import { apiPost, assertSameOrigin, requestTenant, withSession } from '@/lib/server';

/** Browser → here → API /auth/otp/verify. The refresh token goes into an httpOnly cookie, never to JavaScript. */
export async function POST(req: Request) {
  const refused = await assertSameOrigin(req);
  if (refused) return refused;
  const tenant = requestTenant(req);
  return withSession(await apiPost('/auth/otp/verify', await req.json().catch(() => ({})), {}, tenant), tenant);
}
