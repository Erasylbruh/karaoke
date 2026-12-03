import { getAdminDb } from '@/lib/firebase/admin';
import { audioErrorJson, detachBodySchema, requireAudioAccess } from '@/lib/audio/http';
import { releaseAudioForKaraoke } from '@/lib/audio/release';

/** POST /api/audio/detach — owner releases a track's reference to a shared audioAsset. */
export async function POST(request: Request) {
  const access = await requireAudioAccess(request, 'L1', 'detach');
  if (!access.ok) return access.response;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return audioErrorJson('Некорректный JSON в запросе', 'validation', 400);
  }

  const parsed = detachBodySchema.safeParse(body);
  if (!parsed.success) {
    return audioErrorJson(parsed.error.issues[0]?.message || 'Некорректные параметры', 'validation', 400);
  }

  const db = getAdminDb();
  const { karaokeId } = parsed.data;
  try {
    const snap = await db.collection('karaokes').doc(karaokeId).get();
    if (!snap.exists) {
      return audioErrorJson('Караоке не найдено', 'not_found', 404);
    }
    const track = snap.data()!;
    if (track.authorId !== access.ctx.uid) {
      return audioErrorJson('Недостаточно прав', 'forbidden', 403);
    }
    if (!track.audioAssetId) {
      return Response.json({ ok: true });
    }
    await releaseAudioForKaraoke(db, karaokeId);
    return Response.json({ ok: true });
  } catch (e) {
    console.error('[api/audio/detach] failed:', e);
    return audioErrorJson('Не удалось отвязать аудио, попробуйте позже', 'server_error', 500);
  }
}
