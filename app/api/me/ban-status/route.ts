import { getAdminDb } from '@/lib/firebase/admin';
import { authErrorResponse, authenticateRequest } from '@/lib/moderation/auth';
import { getActiveStrikes } from '@/lib/moderation/strikes';
import { toIso } from '@/lib/moderation/time';

/**
 * GET /api/me/ban-status — accessible even to banned users (Answer 2).
 * Returns current ban details, active restrictions, active strikes and appealable moderation actions.
 */
export async function GET(request: Request) {
  const auth = await authenticateRequest(request, { allowBanned: true });
  if (!auth.ok) return authErrorResponse(auth);

  const db = getAdminDb();
  const uid = auth.ctx.uid;
  const userData = auth.ctx.user;
  const strikes = getActiveStrikes((userData.copyrightStrikes as never[]) ?? []);

  const [appealsSnap, reportsSnap] = await Promise.all([
    db.collection('appeals').where('userId', '==', uid).get(),
    db.collection('reports').where('targetOwnerId', '==', uid).get(),
  ]);

  const appeals = appealsSnap.docs.map((d) => {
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
  });

  const resolvedActions = reportsSnap.docs
    .map((d) => ({ id: d.id, ...d.data() }) as Record<string, unknown>)
    .filter((r) => r.status === 'resolved' && ['content_removed', 'content_restricted', 'user_restricted', 'user_banned'].includes(String(r.resolution)))
    .map((r) => ({
      reportId: String(r.id),
      targetType: String(r.targetType),
      targetId: String(r.targetId),
      resolution: String(r.resolution),
      resolvedAt: toIso(r.resolvedAt as Parameters<typeof toIso>[0]),
    }));

  return Response.json({
    uid,
    banned: auth.ctx.banned,
    banReason: auth.ctx.banReason,
    bannedUntil: auth.ctx.bannedUntilMs !== null ? new Date(auth.ctx.bannedUntilMs).toISOString() : null,
    strikes: strikes.map((s) => ({ reportId: s.reportId, createdAt: toIso(s.createdAt) })),
    resolvedActions,
    appeals,
  });
}
