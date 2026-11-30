import { z } from 'zod';
import { getAdminDb } from '@/lib/firebase/admin';
import { authErrorResponse, authenticateRequest } from '@/lib/moderation/auth';
import { markStaleReports } from '@/lib/moderation/stale';

const schema = z.object({
  targetType: z.enum(['karaoke', 'comment']),
  targetId: z.string().trim().min(1).max(200),
});

/**
 * POST /api/reports/sync-target — called after an author deletes their track or review
 * so active reports on that groupKey immediately move to `stale` (`target_deleted`).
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
  if (!parsed.success) return Response.json({ error: 'Некорректные параметры' }, { status: 400 });

  const db = getAdminDb();
  const { targetType, targetId } = parsed.data;
  const isStaff = auth.ctx.role === 'admin' || auth.ctx.role === 'moderator';

  if (!isStaff) {
    if (targetType === 'karaoke') {
      const snap = await db.collection('karaokes').doc(targetId).get();
      if (snap.exists && snap.data()?.authorId !== auth.ctx.uid) {
        return Response.json({ error: 'Недостаточно прав' }, { status: 403 });
      }
    } else {
      const snap = await db.collection('comments').doc(targetId).get();
      if (snap.exists && snap.data()?.userId !== auth.ctx.uid) {
        return Response.json({ error: 'Недостаточно прав' }, { status: 403 });
      }
    }
  }

  const res = await markStaleReports(db, { groupKey: `${targetType}:${targetId}` });
  return Response.json(res);
}
