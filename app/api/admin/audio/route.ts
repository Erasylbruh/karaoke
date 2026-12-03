import { getAdminDb } from '@/lib/firebase/admin';
import { authErrorResponse, requireStaff } from '@/lib/moderation/auth';
import { listAdminAudioAssets } from '@/lib/audio/admin-service';

/** GET /api/admin/audio — staff listing & lookup of audioAssets by status or exact sha256 id. */
export async function GET(request: Request) {
  const auth = await requireStaff(request);
  if (!auth.ok) return authErrorResponse(auth);

  const { searchParams } = new URL(request.url);
  try {
    const res = await listAdminAudioAssets(getAdminDb(), auth.ctx.uid, {
      status: searchParams.get('status'),
      id: searchParams.get('id'),
    });
    if (!res.ok) {
      return Response.json({ error: res.error, code: res.code }, { status: res.status });
    }
    return Response.json({ items: res.items });
  } catch (e) {
    console.error('[api/admin/audio] failed:', e);
    return Response.json({ error: 'Не удалось загрузить библиотеку аудио', code: 'server_error' }, { status: 500 });
  }
}
