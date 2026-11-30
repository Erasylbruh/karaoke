import { z } from 'zod';
import { getAdminDb } from '@/lib/firebase/admin';
import { authErrorResponse, requireAdmin } from '@/lib/moderation/auth';
import { writeModerationLog } from '@/lib/moderation/log';

const schema = z.object({
  userId: z.string().trim().min(1).max(200),
  role: z.enum(['user', 'moderator', 'admin']),
});

/** POST /api/admin/users/role — admin-only endpoint to assign or revoke user/moderator/admin roles. */
export async function POST(request: Request) {
  const auth = await requireAdmin(request);
  if (!auth.ok) return authErrorResponse(auth);

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: 'Некорректный JSON' }, { status: 400 });
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success) return Response.json({ error: 'Недопустимая роль или userId' }, { status: 400 });

  const { userId, role } = parsed.data;
  if (userId === auth.ctx.uid && role !== 'admin') {
    return Response.json({ error: 'Нельзя снять роль администратора с самого себя' }, { status: 403 });
  }

  const db = getAdminDb();
  const ref = db.collection('users').doc(userId);
  const snap = await ref.get();
  if (!snap.exists) return Response.json({ error: 'Пользователь не найден' }, { status: 404 });

  const prevRole = String(snap.data()!.role || 'user');
  if (prevRole === role) return Response.json({ ok: true, role });

  await ref.update({ role });
  await writeModerationLog(db, {
    actorId: auth.ctx.uid,
    action: 'role_changed',
    targetType: 'user',
    targetId: userId,
    before: { role: prevRole },
    after: { role },
    note: `Роль изменена: ${prevRole} → ${role}`,
  });

  return Response.json({ ok: true, role });
}
