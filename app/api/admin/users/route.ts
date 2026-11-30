import { getAdminDb } from '@/lib/firebase/admin';
import { authErrorResponse, isUserRecordBanned, requireStaff } from '@/lib/moderation/auth';
import { getActiveStrikes } from '@/lib/moderation/strikes';
import { toIso, toMillis } from '@/lib/moderation/time';

/** GET /api/admin/users — staff search by email, uid, username or name with ban/restriction/strike details. */
export async function GET(request: Request) {
  const auth = await requireStaff(request);
  if (!auth.ok) return authErrorResponse(auth);

  const { searchParams } = new URL(request.url);
  const q = (searchParams.get('q') || '').trim().toLowerCase();
  const db = getAdminDb();
  const nowMs = Date.now();

  const [usersSnap, privateSnap] = await Promise.all([
    db.collection('users').get(),
    db.collection('userPrivate').get(),
  ]);
  const privMap = new Map(privateSnap.docs.map((d) => [d.id, d.data()]));

  const items = usersSnap.docs
    .map((doc) => {
      const d = doc.data();
      const p = privMap.get(doc.id);
      const email = String(p?.email || d.email || '');
      const ban = isUserRecordBanned(d, nowMs);
      const r = (d.restrictions as { upload?: unknown; review?: unknown } | undefined) ?? {};
      const uploadMs = toMillis(r.upload as Parameters<typeof toMillis>[0]);
      const reviewMs = toMillis(r.review as Parameters<typeof toMillis>[0]);
      const strikes = Array.isArray(d.copyrightStrikes) ? d.copyrightStrikes : [];
      const activeStrikes = getActiveStrikes(strikes, nowMs);

      return {
        id: doc.id,
        uid: String(d.uid || doc.id),
        username: String(d.username || ''),
        name: String(d.name || ''),
        avatar: String(d.avatar || ''),
        email,
        role: (d.role || 'user') as 'user' | 'moderator' | 'admin',
        createdAt: String(d.createdAt || ''),
        warnings: Number(p?.warnings ?? d.warnings ?? 0),
        banned: ban.banned,
        banReason: ban.reason || (p?.banReason ? String(p.banReason) : null),
        bannedUntil: ban.untilMs !== null ? new Date(ban.untilMs).toISOString() : null,
        bannedBy: d.bannedBy ? String(d.bannedBy) : null,
        bannedByRole: d.bannedByRole ? String(d.bannedByRole) : null,
        restrictions: {
          upload: uploadMs !== null && uploadMs > nowMs ? new Date(uploadMs).toISOString() : null,
          review: reviewMs !== null && reviewMs > nowMs ? new Date(reviewMs).toISOString() : null,
        },
        activeStrikes: activeStrikes.map((s) => ({
          reportId: s.reportId,
          createdAt: toIso(s.createdAt),
        })),
      };
    })
    .filter((u) => {
      if (!q) return true;
      const cleanTag = q.replace(/^@/, '');
      return (
        u.id.toLowerCase().includes(q) ||
        u.uid.toLowerCase().includes(q) ||
        u.email.toLowerCase().includes(q) ||
        u.username.toLowerCase().includes(cleanTag) ||
        u.name.toLowerCase().includes(q)
      );
    })
    .sort((a, b) => Date.parse(a.createdAt || '0') - Date.parse(b.createdAt || '0'));

  return Response.json({ items });
}
