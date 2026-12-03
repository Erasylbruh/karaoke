import { getAdminDb } from '@/lib/firebase/admin';
import { authErrorResponse, requireStaff } from '@/lib/moderation/auth';
import { detachBodySchema } from '@/lib/audio/http';
import { releaseAudioForKaraoke } from '@/lib/audio/release';

/** POST /api/admin/karaokes/release — releases a track's audioAssetId before permanent admin purge. */
export async function POST(request: Request) {
  const auth = await requireStaff(request);
  if (!auth.ok) return authErrorResponse(auth);

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: 'Некорректный JSON', code: 'validation' }, { status: 400 });
  }

  const parsed = detachBodySchema.safeParse(body);
  if (!parsed.success) {
    return Response.json({ error: 'Некорректный karaokeId', code: 'validation' }, { status: 400 });
  }

  try {
    const res = await releaseAudioForKaraoke(getAdminDb(), parsed.data.karaokeId);
    return Response.json({ ok: true, ...res });
  } catch (e) {
    console.error('[api/admin/karaokes/release] failed:', e);
    return Response.json({ error: 'Не удалось отвязать аудиофайл трека', code: 'server_error' }, { status: 500 });
  }
}
