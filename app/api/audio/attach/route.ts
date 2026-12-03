import { getAdminDb } from '@/lib/firebase/admin';
import { audioErrorJson, requireAudioAccess } from '@/lib/audio/http';
import { attachAudioAsset } from '@/lib/audio/service';

/** POST /api/audio/attach — transactionally links an audioAsset to a track and updates usage counters. */
export async function POST(request: Request) {
  const access = await requireAudioAccess(request, 'L2', 'attach');
  if (!access.ok) return access.response;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return audioErrorJson('Некорректный JSON в запросе', 'validation', 400);
  }

  try {
    const res = await attachAudioAsset(getAdminDb(), access.ctx.uid, body);
    if (!res.ok) return audioErrorJson(res.error, res.code, res.status);
    return Response.json({ ok: true, audioUrl: res.audioUrl });
  } catch (e) {
    console.error('[api/audio/attach] failed:', e);
    return audioErrorJson('Не удалось сохранить аудио. Попробуйте ещё раз.', 'server_error', 500);
  }
}
