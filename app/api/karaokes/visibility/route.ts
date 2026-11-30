import { z } from 'zod';
import { getAdminDb } from '@/lib/firebase/admin';
import { authErrorResponse, authenticateRequest } from '@/lib/moderation/auth';

const schema = z.object({
  karaokeId: z.string().trim().min(1).max(200),
  visibility: z.enum(['public', 'unlisted', 'private']),
});

/**
 * POST /api/karaokes/visibility — allows an active track owner to switch visibility
 * among `public | unlisted | private` while preventing changes on restricted or removed tracks.
 */
export async function POST(request: Request) {
  const auth = await authenticateRequest(request);
  if (!auth.ok) return authErrorResponse(auth);

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: 'Некорректный запрос' }, { status: 400 });
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success) return Response.json({ error: 'Недопустимое значение доступа' }, { status: 400 });

  const db = getAdminDb();
  const ref = db.collection('karaokes').doc(parsed.data.karaokeId);
  const snap = await ref.get();
  if (!snap.exists) return Response.json({ error: 'Трек не найден' }, { status: 404 });

  const track = snap.data()!;
  if (track.authorId !== auth.ctx.uid) {
    return Response.json({ error: 'Недостаточно прав' }, { status: 403 });
  }
  if (track.status === 'deleted' || track.visibility === 'removed') {
    return Response.json({ error: 'Удалённый трек нельзя изменить' }, { status: 409 });
  }
  if (track.visibility === 'restricted' || track.status === 'blocked') {
    return Response.json({ error: 'Доступ ограничен модерацией — сменить его вручную нельзя' }, { status: 409 });
  }

  await ref.update({ visibility: parsed.data.visibility });
  return Response.json({ ok: true, visibility: parsed.data.visibility });
}
