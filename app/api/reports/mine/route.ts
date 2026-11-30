import { getAdminDb } from '@/lib/firebase/admin';
import { authErrorResponse, authenticateRequest } from '@/lib/moderation/auth';
import { toIso, toMillis } from '@/lib/moderation/time';

/** GET /api/reports/mine — lists reports submitted by the signed-in user. */
export async function GET(request: Request) {
  const auth = await authenticateRequest(request);
  if (!auth.ok) return authErrorResponse(auth);

  const db = getAdminDb();
  const snap = await db.collection('reports').where('reporterId', '==', auth.ctx.uid).get();
  const items = snap.docs
    .map((doc) => {
      const d = doc.data();
      return {
        id: doc.id,
        type: d.type,
        targetType: d.targetType,
        targetId: d.targetId,
        reason: d.reason,
        status: d.status,
        resolution: d.resolution ?? null,
        moderatorNote: d.moderatorNote ?? null,
        createdAt: toIso(d.createdAt),
        resolvedAt: toIso(d.resolvedAt),
      };
    })
    .sort((a, b) => (toMillis(b.createdAt) ?? 0) - (toMillis(a.createdAt) ?? 0));

  return Response.json({ items });
}
