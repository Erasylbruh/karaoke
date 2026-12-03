import { getAdminDb } from '@/lib/firebase/admin';
import { authErrorResponse, requireStaff } from '@/lib/moderation/auth';
import { executeAdminAudioAction } from '@/lib/audio/admin-service';

/** POST /api/admin/audio/[id]/action — staff restrict, restore, or remove an audio asset. */
export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const auth = await requireStaff(request);
  if (!auth.ok) return authErrorResponse(auth);

  const { id } = await context.params;
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: 'Некорректный JSON', code: 'validation' }, { status: 400 });
  }

  try {
    const res = await executeAdminAudioAction(getAdminDb(), auth.ctx.uid, id, body);
    if (!res.ok) {
      return Response.json({ error: res.error, code: res.code }, { status: res.status });
    }
    return Response.json({ ok: true, status: res.status });
  } catch (e) {
    console.error('[api/admin/audio/action] failed:', e);
    return Response.json({ error: 'Не удалось выполнить действие с аудио', code: 'server_error' }, { status: 500 });
  }
}
