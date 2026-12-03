/**
 * Transactional release of shared `audioAssets` references when a track or account is deleted (Sections 5.5, 7.2).
 */
import { FieldValue, Timestamp, type Firestore } from 'firebase-admin/firestore';
import { defaultStorageServerOps, type StorageServerOps } from './supabase-server.ts';

export interface ReleaseResult {
  released: boolean;
  assetId: string | null;
  newUsageCount?: number;
}

/**
 * Releases `karaokes/{karaokeId}.audioAssetId` inside a single Firestore transaction:
 * decrements `usageCount` (floored at 0), sets `zeroSince` when hitting 0, and clears `karaoke.audioAssetId`.
 */
export async function releaseAudioForKaraoke(
  db: Firestore,
  karaokeId: string,
  nowMs = Date.now()
): Promise<ReleaseResult> {
  const karaokeRef = db.collection('karaokes').doc(karaokeId);
  const nowTs = Timestamp.fromMillis(nowMs);

  return db.runTransaction(async (tx) => {
    const kSnap = await tx.get(karaokeRef);
    if (!kSnap.exists) {
      return { released: false, assetId: null };
    }
    const karaoke = kSnap.data()!;
    const assetId = typeof karaoke.audioAssetId === 'string' && karaoke.audioAssetId ? karaoke.audioAssetId : null;
    if (!assetId) {
      return { released: false, assetId: null };
    }

    const assetRef = db.collection('audioAssets').doc(assetId);
    const assetSnap = await tx.get(assetRef);

    let newUsageCount: number | undefined;
    if (assetSnap.exists) {
      const prevUsage = Number(assetSnap.data()!.usageCount || 0);
      newUsageCount = Math.max(0, prevUsage - 1);
      const assetPatch: Record<string, unknown> = {
        usageCount: newUsageCount,
        updatedAt: nowTs,
      };
      if (newUsageCount === 0) {
        assetPatch.zeroSince = assetSnap.data()!.zeroSince ?? nowTs;
      }
      tx.update(assetRef, assetPatch);
    }

    tx.update(karaokeRef, { audioAssetId: null });
    return { released: true, assetId, newUsageCount };
  });
}

/**
 * Releases all audio assets used by tracks of `uid`, then cleans up `audioAssets` ownership on account deletion (Section 5.5):
 * - Assets with `uploaderId == uid` and `usageCount > 0` keep existing (`uploaderId = null`, remove `uid` from `registeredBy`).
 * - Assets with `uploaderId == uid` and `usageCount == 0` (and not `removed`) delete their Supabase object and asset doc immediately.
 * - Any other assets where `uid` is in `registeredBy` remove `uid` from `registeredBy`.
 */
export async function cleanupAccountAudioAssets(
  db: Firestore,
  uid: string,
  ops: StorageServerOps = defaultStorageServerOps,
  nowMs = Date.now()
): Promise<{ releasedTracks: number; detachedAssets: number; deletedAssets: number }> {
  let releasedTracks = 0;
  let detachedAssets = 0;
  let deletedAssets = 0;

  const userTracksSnap = await db.collection('karaokes').where('authorId', '==', uid).get();
  for (const docSnap of userTracksSnap.docs) {
    const d = docSnap.data();
    if (typeof d.audioAssetId === 'string' && d.audioAssetId) {
      const res = await releaseAudioForKaraoke(db, docSnap.id, nowMs);
      if (res.released) releasedTracks++;
    }
  }

  const [byUploaderSnap, byRegisteredSnap] = await Promise.all([
    db.collection('audioAssets').where('uploaderId', '==', uid).get(),
    db.collection('audioAssets').where('registeredBy', 'array-contains', uid).get(),
  ]);

  const seenAssetIds = new Set<string>();
  const docsToProcess = [...byUploaderSnap.docs, ...byRegisteredSnap.docs].filter((d) => {
    if (seenAssetIds.has(d.id)) return false;
    seenAssetIds.add(d.id);
    return true;
  });

  const nowTs = Timestamp.fromMillis(nowMs);

  for (const docSnap of docsToProcess) {
    const asset = docSnap.data();
    const isUploader = asset.uploaderId === uid;
    const realUsageSnap = await db.collection('karaokes').where('audioAssetId', '==', docSnap.id).count().get();
    const realUsage = realUsageSnap.data().count;

    if (isUploader && realUsage === 0 && asset.status !== 'removed') {
      const storagePath = typeof asset.storagePath === 'string' ? asset.storagePath : '';
      if (storagePath) {
        const deleted = await ops.removeObject(storagePath);
        if (!deleted) {
          console.warn('[audio/account-cleanup] failed to delete storage object:', storagePath);
        }
      }
      await docSnap.ref.delete();
      deletedAssets++;
      continue;
    }

    const patch: Record<string, unknown> = {
      registeredBy: FieldValue.arrayRemove(uid),
      updatedAt: nowTs,
    };
    if (isUploader) {
      patch.uploaderId = null;
    }
    await docSnap.ref.update(patch);
    detachedAssets++;
  }

  return { releasedTracks, detachedAssets, deletedAssets };
}

/**
 * Returns storage paths in `audio/{uid}/...` that are still referenced by `audioAssets` with `usageCount > 0`
 * (or restricted claims) so account-level `purgeOwn` does not destroy files shared with other users.
 */
export async function getProtectedAudioPathsForUser(db: Firestore, uid: string): Promise<Set<string>> {
  const [byUploaderSnap, byRegisteredSnap] = await Promise.all([
    db.collection('audioAssets').where('uploaderId', '==', uid).get(),
    db.collection('audioAssets').where('registeredBy', 'array-contains', uid).get(),
  ]);
  const protectedPaths = new Set<string>();
  const prefix = `audio/${uid}/`;
  for (const d of [...byUploaderSnap.docs, ...byRegisteredSnap.docs]) {
    const data = d.data();
    const p = typeof data.storagePath === 'string' ? data.storagePath : '';
    if (p.startsWith(prefix) && (Number(data.usageCount || 0) > 0 || data.status === 'restricted')) {
      protectedPaths.add(p);
    }
  }
  return protectedPaths;
}
