import { getAdminDb } from '@/lib/firebase/admin';
import { authErrorResponse, requireStaff } from '@/lib/moderation/auth';
import { executeModerationAction } from '@/lib/moderation/actions-service';

/** POST /api/admin/moderation/action — staff moderation command endpoint. */
export async function POST(request: Request) {
  const auth = await requireStaff(request);
  if (!auth.ok) return authErrorResponse(auth);

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: 'Некорректный JSON в запросе' }, { status: 400 });
  }

  const res = await executeModerationAction(getAdminDb(), { uid: auth.ctx.uid, role: auth.ctx.role }, body);
  if (!res.ok) {
    return Response.json({ error: res.error, code: res.code }, { status: res.status });
  }
  return Response.json(res);
}
