import { apiPost, assertSameOrigin, withSession } from '@/lib/server';

export async function POST(req: Request) {
  const refused = await assertSameOrigin(req);
  if (refused) return refused;
  return withSession(await apiPost('/auth/login', await req.json().catch(() => ({}))));
}
