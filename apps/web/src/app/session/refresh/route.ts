import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';
import { apiPost, assertSameOrigin, clearSession, REFRESH_COOKIE, withSession } from '@/lib/server';

/** Restores the session on page load and renews it when the access token expires. */
export async function POST(req: Request) {
  const refused = await assertSameOrigin(req);
  if (refused) return refused;
  const rt = (await cookies()).get(REFRESH_COOKIE)?.value;
  if (!rt) return NextResponse.json({ code: 'REFRESH_INVALID', title: 'Not signed in', status: 401 }, { status: 401 });
  const res = await apiPost('/auth/refresh', { refreshToken: rt });
  if (res.status === 401 || res.status === 403) await clearSession();
  return withSession(res);
}
