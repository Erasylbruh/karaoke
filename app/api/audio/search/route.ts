import { getAdminDb } from '@/lib/firebase/admin';
import { audioErrorJson, requireAudioAccess } from '@/lib/audio/http';
import { searchAudioAssets } from '@/lib/audio/service';

/** GET /api/audio/search — searches active public or caller's own audio assets. */
export async function GET(request: Request) {
  const access = await requireAudioAccess(request, 'L1', 'search');
  if (!access.ok) return access.response;

  const { searchParams } = new URL(request.url);
  try {
    const res = await searchAudioAssets(getAdminDb(), access.ctx.uid, {
      q: searchParams.get('q'),
      scope: searchParams.get('scope'),
    });
    if (!res.ok) return audioErrorJson(res.error, res.code, res.status);
    return Response.json({ items: res.items });
  } catch (e) {
    console.error('[api/audio/search] failed:', e);
    return audioErrorJson('Не удалось выполнить поиск по библиотеке', 'server_error', 500);
  }
}
