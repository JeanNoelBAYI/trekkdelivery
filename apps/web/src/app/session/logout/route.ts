import { NextResponse } from 'next/server';
import { apiPost, assertSameOrigin, clearSession } from '@/lib/server';

/** Ends the login on the API (if the access token is still valid) and always clears the cookie. */
export async function POST(req: Request) {
  const refused = await assertSameOrigin(req);
  if (refused) return refused;
  const auth = req.headers.get('authorization');
  if (auth) await apiPost('/auth/logout', undefined, { Authorization: auth }).catch(() => undefined);
  await clearSession();
  return new NextResponse(null, { status: 204 });
}
