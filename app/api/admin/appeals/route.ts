import { getAdminDb } from '@/lib/firebase/admin';
import { authErrorResponse, requireStaff } from '@/lib/moderation/auth';
import { toIso, toMillis } from '@/lib/moderation/time';

/** GET /api/admin/appeals — lists open and closed appeals for staff review. */
export async function GET(request: Request) {
  const auth = await requireStaff(request);
  if (!auth.ok) return authErrorResponse(auth);

  const { searchParams } = new URL(request.url);
  const tab = searchParams.get('tab') === 'closed' ? 'closed' : 'open';
  const db = getAdminDb();

  const snap = await db.collection('appeals').get();
  const usersCache = new Map<string, { username: string; name: string } | null>();

  const loadUser = async (uid: string) => {
    if (!uid) return null;
    if (usersCache.has(uid)) return usersCache.get(uid)!;
    const uSnap = await db.collection('users').doc(uid).get();
    const out = uSnap.exists ? { username: String(uSnap.data()!.username || ''), name: String(uSnap.data()!.name || '') } : null;
    usersCache.set(uid, out);
    return out;
  };

  const filtered = snap.docs
    .map((d) => ({ id: d.id, ...d.data() }) as Record<string, unknown>)
    .filter((a) => (tab === 'open' ? a.status === 'open' : a.status === 'accepted' || a.status === 'rejected'))
    .sort((a, b) => {
      const bMs = toMillis(b.createdAt as Parameters<typeof toMillis>[0]) ?? 0;
      const aMs = toMillis(a.createdAt as Parameters<typeof toMillis>[0]) ?? 0;
      return tab === 'open' ? aMs - bMs : bMs - aMs;
    });

  const items = await Promise.all(
    filtered.map(async (a) => {
      const user = await loadUser(String(a.userId || ''));
      const reviewer = a.reviewedBy ? await loadUser(String(a.reviewedBy)) : null;
      return {
        id: String(a.id),
        subjectType: String(a.subjectType),
        subjectId: String(a.subjectId),
        userId: String(a.userId),
        user,
        text: String(a.text || ''),
        status: String(a.status),
        reviewedBy: a.reviewedBy ? String(a.reviewedBy) : null,
        reviewer,
        reviewerNote: a.reviewerNote ? String(a.reviewerNote) : null,
        originalActorId: a.originalActorId ? String(a.originalActorId) : null,
        canCurrentStaffReview: !(a.originalActorId && a.originalActorId !== 'system' && a.originalActorId === auth.ctx.uid),
        createdAt: toIso(a.createdAt as Parameters<typeof toIso>[0]),
        resolvedAt: toIso(a.resolvedAt as Parameters<typeof toIso>[0]),
      };
    })
  );

  return Response.json({ items });
}
