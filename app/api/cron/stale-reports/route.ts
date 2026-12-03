import { getAdminDb, hasAdminConfig } from '@/lib/firebase/admin';
import { runModerationCron } from '@/lib/moderation/cron';
import { gcAudioAssets, type AudioGcResult } from '@/lib/audio/gc';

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

  const db = getAdminDb();
  const result = await runModerationCron(db);
  let audioGc: AudioGcResult | { error: string };
  try {
    audioGc = await gcAudioAssets(db);
  } catch (err) {
    console.error('[cron] gcAudioAssets failed:', err);
    audioGc = { error: err instanceof Error ? err.message : 'audioGc failed' };
  }

  return Response.json({ ...result, audioGc });
}
