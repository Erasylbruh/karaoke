import { getAdminDb } from '@/lib/firebase/admin';
import { audioErrorJson, requireAudioAccess } from '@/lib/audio/http';
import { cleanupAccountAudioAssets } from '@/lib/audio/release';

/** POST /api/audio/account-cleanup — releases and cleans up the caller's audioAssets before account deletion. */
export async function POST(request: Request) {
  const access = await requireAudioAccess(request, 'L1');
  if (!access.ok) return access.response;

  try {
    const res = await cleanupAccountAudioAssets(getAdminDb(), access.ctx.uid);
    return Response.json({ ok: true, ...res });
  } catch (e) {
    console.error('[api/audio/account-cleanup] failed:', e);
    return audioErrorJson('Не удалось освободить аудиофайлы аккаунта', 'server_error', 500);
  }
}
