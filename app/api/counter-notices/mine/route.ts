import { getAdminDb } from '@/lib/firebase/admin';
import { authErrorResponse, authenticateRequest } from '@/lib/moderation/auth';
import { toIso } from '@/lib/moderation/time';

/**
 * GET /api/counter-notices/mine — returns active copyright claims against the signed-in author's tracks
 * (optionally filtered by `karaokeId`) so the author can view deadlines and file a counter-notice.
 */
export async function GET(request: Request) {
  const auth = await authenticateRequest(request);
  if (!auth.ok) return authErrorResponse(auth);

  const { searchParams } = new URL(request.url);
  const karaokeId = searchParams.get('karaokeId');

  const db = getAdminDb();
  const snap = await db
    .collection('reports')
    .where('targetOwnerId', '==', auth.ctx.uid)
    .get();

  const items = snap.docs
    .map((d) => ({ id: d.id, ...d.data() }) as Record<string, unknown>)
    .filter((r) => r.type === 'copyright' && (!karaokeId || r.targetId === karaokeId))
    .map((r) => ({
      reportId: String(r.id),
      targetId: String(r.targetId || ''),
      status: String(r.status || ''),
      resolution: r.resolution ?? null,
      claimantName: (r.claimant as { name?: string } | undefined)?.name || 'Правообладатель',
      noticeSentToAuthorAt: toIso(r.noticeSentToAuthorAt as Parameters<typeof toIso>[0]),
      counterNoticeDeadline: toIso(r.counterNoticeDeadline as Parameters<typeof toIso>[0]),
      counterNoticeId: r.counterNoticeId ? String(r.counterNoticeId) : null,
      restoreAfter: toIso(r.restoreAfter as Parameters<typeof toIso>[0]),
    }));

  return Response.json({ items });
}
