import { getAdminDb } from '@/lib/firebase/admin';
import { authErrorResponse, authenticateRequest } from '@/lib/moderation/auth';
import { toIso, toMillis } from '@/lib/moderation/time';

/** GET /api/appeals/mine — lists the signed-in user's submitted appeals. */
export async function GET(request: Request) {
  const auth = await authenticateRequest(request, { allowBanned: true });
  if (!auth.ok) return authErrorResponse(auth);

  const snap = await getAdminDb().collection('appeals').where('userId', '==', auth.ctx.uid).get();
  const items = snap.docs
    .map((d) => {
      const a = d.data();
      return {
        id: d.id,
        subjectType: a.subjectType,
        subjectId: a.subjectId,
        text: a.text,
        status: a.status,
        reviewerNote: a.reviewerNote ?? null,
        createdAt: toIso(a.createdAt),
        resolvedAt: toIso(a.resolvedAt),
      };
    })
    .sort((a, b) => (toMillis(b.createdAt) ?? 0) - (toMillis(a.createdAt) ?? 0));

  return Response.json({ items });
}
