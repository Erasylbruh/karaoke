import { getAdminDb } from '@/lib/firebase/admin';
import { authErrorResponse, authenticateRequest } from '@/lib/moderation/auth';
import { createCounterNotice } from '@/lib/moderation/counter-notices-service';

/** POST /api/counter-notices — allows a track author to dispute an active copyright claim within 14 days. */
export async function POST(request: Request) {
  const auth = await authenticateRequest(request);
  if (!auth.ok) return authErrorResponse(auth);

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: 'Некорректный JSON' }, { status: 400 });
  }

  const res = await createCounterNotice(getAdminDb(), auth.ctx.uid, body);
  if (!res.ok) {
    return Response.json({ error: res.error, code: res.code }, { status: res.status });
  }
  return Response.json(res, { status: 201 });
}
