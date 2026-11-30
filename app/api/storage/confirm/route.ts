import { getAdminDb, hasAdminConfig } from '@/lib/firebase/admin';
import { confirmAudioUpload } from '@/lib/server/storage';

async function isBlockedAudioHash(sha256: string): Promise<boolean> {
  if (!hasAdminConfig()) return false;
  const snap = await getAdminDb().collection('blockedAudioHashes').doc(sha256).get();
  return snap.exists;
}

/** POST /api/storage/confirm — verifies real SHA-256 of uploaded audio against `blockedAudioHashes`. */
export async function POST(request: Request) {
  return confirmAudioUpload(request, { isBlockedHash: isBlockedAudioHash });
}
