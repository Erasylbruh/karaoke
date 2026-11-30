import { getAdminDb, hasAdminConfig } from '@/lib/firebase/admin';
import { signUpload } from '@/lib/server/storage';

async function isBlockedAudioHash(sha256: string): Promise<boolean> {
  if (!hasAdminConfig()) return false;
  const snap = await getAdminDb().collection('blockedAudioHashes').doc(sha256).get();
  return snap.exists;
}

/** Issues a signed upload URL (or accepts multipart upload) after checking account state and blockedAudioHashes. */
export async function POST(request: Request) {
  return signUpload(request, { isBlockedHash: isBlockedAudioHash });
}
