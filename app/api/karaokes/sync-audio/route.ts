import { z } from 'zod';
import { getAdminDb } from '@/lib/firebase/admin';
import { authErrorResponse, authenticateRequest } from '@/lib/moderation/auth';
import { BLOCKED_AUDIO_ERROR, objectFromPublicUrl, sha256Hex } from '@/lib/server/storage';

const schema = z.object({
  karaokeId: z.string().trim().min(1).max(200),
});

/**
 * POST /api/karaokes/sync-audio — server-side SHA-256 computation & check for a track's audioUrl.
 * Writes `karaokes/{id}.audioSha256` via Admin SDK (immutable from client SDK).
 * If the hash is in `blockedAudioHashes`, removes the track and responds 422.
 */
export async function POST(request: Request) {
  const auth = await authenticateRequest(request);
  if (!auth.ok) return authErrorResponse(auth);

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: 'Некорректный JSON' }, { status: 400 });
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success) return Response.json({ error: 'Укажите karaokeId' }, { status: 400 });

  const db = getAdminDb();
  const trackRef = db.collection('karaokes').doc(parsed.data.karaokeId);
  const trackSnap = await trackRef.get();
  if (!trackSnap.exists) return Response.json({ error: 'Трек не найден' }, { status: 404 });

  const track = trackSnap.data()!;
  if (track.authorId !== auth.ctx.uid) {
    return Response.json({ error: 'Недостаточно прав' }, { status: 403 });
  }

  const audioUrl = typeof track.audioUrl === 'string' ? track.audioUrl : '';
  const obj = objectFromPublicUrl(audioUrl);
  if (!obj) {
    return Response.json({ ok: true, audioSha256: null });
  }

  let fileRes: Response;
  try {
    fileRes = await fetch(audioUrl, { cache: 'no-store' });
  } catch {
    return Response.json({ error: 'Не удалось проверить аудиофайл' }, { status: 502 });
  }
  if (!fileRes.ok) {
    return Response.json({ ok: true, audioSha256: null });
  }

  const bytes = new Uint8Array(await fileRes.arrayBuffer());
  const sha256 = sha256Hex(bytes);
  const blockedSnap = await db.collection('blockedAudioHashes').doc(sha256).get();
  if (blockedSnap.exists) {
    await trackRef.update({
      visibility: 'removed',
      status: 'blocked',
      restrictedReason: 'blocked_audio_hash',
      audioSha256: sha256,
    });
    return Response.json({ error: BLOCKED_AUDIO_ERROR, code: 'blocked_audio' }, { status: 422 });
  }

  await trackRef.update({ audioSha256: sha256 });
  return Response.json({ ok: true, audioSha256: sha256 });
}
