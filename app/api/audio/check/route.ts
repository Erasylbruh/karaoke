import { getAdminDb } from '@/lib/firebase/admin';
import { audioErrorJson, requireAudioAccess } from '@/lib/audio/http';
import { checkAudioAsset } from '@/lib/audio/service';

/** POST /api/audio/check — checks whether an exact SHA-256 audio file is blocked, restricted, or already registered. */
export async function POST(request: Request) {
  const access = await requireAudioAccess(request, 'L1', 'check');
  if (!access.ok) return access.response;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return audioErrorJson('Некорректный JSON в запросе', 'validation', 400);
  }

  try {
    const res = await checkAudioAsset(getAdminDb(), access.ctx.uid, body);
    if (!res.ok) return audioErrorJson(res.error, res.code, res.status);
    if (res.exists) return Response.json({ exists: true, asset: res.asset });
    return Response.json({ exists: false });
  } catch (e) {
    console.error('[api/audio/check] failed:', e);
    return audioErrorJson('Не удалось проверить файл, попробуйте позже', 'server_error', 500);
  }
}
