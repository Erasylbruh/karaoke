import { getAdminDb } from '@/lib/firebase/admin';
import { audioErrorJson, requireAudioAccess } from '@/lib/audio/http';
import { registerAudioAsset } from '@/lib/audio/service';

export const maxDuration = 60;

/** POST /api/audio/register — server-side streaming SHA-256 verification, deduplication & asset registration. */
export async function POST(request: Request) {
  const access = await requireAudioAccess(request, 'L2', 'register');
  if (!access.ok) return access.response;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return audioErrorJson('Некорректный JSON в запросе', 'validation', 400);
  }

  try {
    const res = await registerAudioAsset(getAdminDb(), access.ctx.uid, body);
    if (!res.ok) return audioErrorJson(res.error, res.code, res.status);
    return Response.json({ assetId: res.assetId, url: res.url, deduplicated: res.deduplicated });
  } catch (e) {
    console.error('[api/audio/register] failed:', e);
    return audioErrorJson('Не удалось сохранить аудио. Попробуйте ещё раз.', 'server_error', 500);
  }
}
