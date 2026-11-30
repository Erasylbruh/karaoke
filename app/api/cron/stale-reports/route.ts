import { getAdminDb, hasAdminConfig } from '@/lib/firebase/admin';
import { runModerationCron } from '@/lib/moderation/cron';

/** GET /api/cron/stale-reports — daily maintenance triggered by Vercel Cron with Bearer CRON_SECRET. */
export async function GET(request: Request) {
  const expected = process.env.CRON_SECRET?.trim();
  const header = request.headers.get('authorization') || '';
  if (!expected || header !== `Bearer ${expected}`) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }
  if (!hasAdminConfig()) {
    return Response.json({ error: 'Firebase Admin SDK is not configured' }, { status: 503 });
  }

  const result = await runModerationCron(getAdminDb());
  return Response.json(result);
}
