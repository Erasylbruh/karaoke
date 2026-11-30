import { z } from 'zod';
import { getAdminDb } from '@/lib/firebase/admin';
import { authErrorResponse, requireAdmin } from '@/lib/moderation/auth';
import { revokeCopyrightStrike } from '@/lib/moderation/strikes';

const schema = z.object({
  userId: z.string().trim().min(1).max(200),
  reportId: z.string().trim().min(1).max(200),
  note: z.string().trim().max(500).optional(),
});

/** POST /api/admin/strikes/revoke — admin-only manual strike revocation with consequence recalculation. */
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
  if (!parsed.success) return Response.json({ error: 'Некорректные параметры' }, { status: 400 });

  const res = await revokeCopyrightStrike(
    getAdminDb(),
    parsed.data.userId,
    parsed.data.reportId,
    auth.ctx.uid,
    parsed.data.note || 'Снятие страйка администратором'
  );
  if (!res.revoked) {
    return Response.json({ error: 'Активный страйк по этой жалобе не найден' }, { status: 404 });
  }
  return Response.json({ ok: true, activeCount: res.activeCount });
}
