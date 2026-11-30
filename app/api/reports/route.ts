import { getAdminDb } from '@/lib/firebase/admin';
import { authErrorResponse, authenticateRequest } from '@/lib/moderation/auth';
import { createReport } from '@/lib/moderation/reports-service';

/** POST /api/reports — creates a report (including copyright claims) from an authenticated, verified, active user. */
export async function POST(request: Request) {
  const auth = await authenticateRequest(request, { requireVerifiedEmail: true });
  if (!auth.ok) return authErrorResponse(auth);

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: 'Некорректный JSON в запросе' }, { status: 400 });
  }

  try {
    const result = await createReport(getAdminDb(), auth.ctx.uid, body);
    if (!result.ok) {
      return Response.json({ error: result.error, code: result.code }, { status: result.status });
    }
    return Response.json(result, { status: 201 });
  } catch (e) {
    console.error('[api/reports] create failed:', e);
    return Response.json({ error: 'Не удалось отправить жалобу, попробуйте позже' }, { status: 500 });
  }
}
