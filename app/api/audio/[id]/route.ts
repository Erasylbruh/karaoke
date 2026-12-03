import { getAdminDb } from '@/lib/firebase/admin';
import { audioErrorJson, requireAudioAccess } from '@/lib/audio/http';
import { patchAudioAsset } from '@/lib/audio/service';

/** PATCH /api/audio/[id] — lets the original uploader edit title, artist, or public library visibility. */
export async function PATCH(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const access = await requireAudioAccess(request, 'L2', 'patch');
  if (!access.ok) return access.response;

  const { id } = await context.params;
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return audioErrorJson('Некорректный JSON в запросе', 'validation', 400);
  }

  try {
    const res = await patchAudioAsset(getAdminDb(), access.ctx.uid, id, body);
    if (!res.ok) return audioErrorJson(res.error, res.code, res.status);
    return Response.json({ asset: res.asset });
  } catch (e) {
    console.error('[api/audio/patch] failed:', e);
    return audioErrorJson('Не удалось обновить данные аудио', 'server_error', 500);
  }
}
