import { apiPost, assertSameOrigin, requestTenant, withSession } from '@/lib/server';

/** Email/phone + password (+ authenticator code for staff). */
export async function POST(req: Request) {
  const refused = await assertSameOrigin(req);
  if (refused) return refused;
  const tenant = requestTenant(req);
  return withSession(await apiPost('/auth/login', await req.json().catch(() => ({})), {}, tenant), tenant);
}
