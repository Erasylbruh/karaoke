import { getAdminDb } from '@/lib/firebase/admin';
import { authErrorResponse, authenticateRequest } from '@/lib/moderation/auth';
import { createAppeal } from '@/lib/moderation/appeals-service';

/** POST /api/appeals — allows a user (including a banned user) to submit an appeal within 30 days. */
export async function POST(request: Request) {
  const auth = await authenticateRequest(request, { allowBanned: true });
  if (!auth.ok) return authErrorResponse(auth);

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: 'Некорректный JSON' }, { status: 400 });
  }

  const res = await createAppeal(getAdminDb(), auth.ctx.uid, body);
  if (!res.ok) {
    return Response.json({ error: res.error, code: res.code }, { status: res.status });
  }
  return Response.json(res, { status: 201 });
}
