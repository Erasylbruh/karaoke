import { getAdminDb } from '@/lib/firebase/admin';
import { authErrorResponse, requireStaff } from '@/lib/moderation/auth';
import { toIso, toMillis } from '@/lib/moderation/time';

/**
 * GET /api/admin/moderation/log — admins see the entire log (with optional filters),
 * while moderators can view logs only for objects present in their active reports queue (Section 7.4).
 */
export async function GET(request: Request) {
  const auth = await requireStaff(request);
  if (!auth.ok) return authErrorResponse(auth);

  const { searchParams } = new URL(request.url);
  const targetType = searchParams.get('targetType');
  const targetId = searchParams.get('targetId');
  const db = getAdminDb();

  if (auth.ctx.role !== 'admin') {
    if (!targetType || !targetId) {
      return Response.json(
        { error: 'Просмотр полного журнала модерации доступен только администратору' },
        { status: 403 }
      );
    }
    const activeSnap = await db
      .collection('reports')
      .where('status', 'in', ['open', 'in_review'])
      .where('groupKey', '==', `${targetType}:${targetId}`)
      .limit(1)
      .get();
    if (activeSnap.empty) {
      return Response.json(
        { error: 'Модератор видит журнал только по объектам из актуальной очереди' },
        { status: 403 }
      );
    }
  }

  let q: FirebaseFirestore.Query = db.collection('moderationLog');
  if (targetType && targetId) {
    q = q.where('targetType', '==', targetType).where('targetId', '==', targetId);
  }
  const snap = await q.get();
  const items = snap.docs
    .map((d) => {
      const data = d.data();
      return {
        id: d.id,
        actorId: data.actorId,
        action: data.action,
        targetType: data.targetType,
        targetId: data.targetId,
        reportId: data.reportId ?? null,
        before: data.before ?? null,
        after: data.after ?? null,
        note: data.note ?? null,
        createdAt: toIso(data.createdAt),
      };
    })
    .sort((a, b) => (toMillis(b.createdAt) ?? 0) - (toMillis(a.createdAt) ?? 0))
    .slice(0, 100);

  return Response.json({ items });
}
