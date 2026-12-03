/**
 * Garbage collector and usage counter reconciliation for `audioAssets` (Sections 7.1, 7.3, 7.4).
 */
import { Timestamp, type Firestore } from 'firebase-admin/firestore';
import { DAY_MS } from '../moderation/status.ts';
import { toMillis } from '../moderation/time.ts';
import { defaultStorageServerOps, type StorageServerOps } from './supabase-server.ts';

export const AUDIO_GC_GRACE_DAYS = 7;
export const AUDIO_GC_TIME_BUDGET_MS = 45_000;

export interface AudioGcOptions {
  ops?: StorageServerOps;
  nowMs?: number;
  timeBudgetMs?: number;
  clockMs?: () => number;
}

export interface AudioGcResult {
  checkedZero: number;
  fixedFromZero: number;
  markedZeroSince: number;
  deletedAssets: number;
  recounted: number;
  recountFixed: number;
  stoppedEarlyByBudget: boolean;
}

async function countRealUsage(db: Firestore, assetId: string): Promise<number> {
  const snap = await db.collection('karaokes').where('audioAssetId', '==', assetId).count().get();
  return Number(snap.data().count || 0);
}

/**
 * Step A: Finds `usageCount == 0` active assets, verifies real references, fixes drift or marks `zeroSince`,
 * and deletes both doc and Supabase object once 7 days have elapsed (never writing `blockedAudioHashes`).
 * Step B: Recounts oldest `lastRecountAt` active assets (never touching `restricted` or `removed`).
 */
export async function gcAudioAssets(db: Firestore, opts: AudioGcOptions = {}): Promise<AudioGcResult> {
  const ops = opts.ops ?? defaultStorageServerOps;
  const clockMs = opts.clockMs ?? (() => Date.now());
  const startedAt = clockMs();
  const timeBudgetMs = opts.timeBudgetMs ?? AUDIO_GC_TIME_BUDGET_MS;
  const nowMs = opts.nowMs ?? Date.now();
  const nowTs = Timestamp.fromMillis(nowMs);
  const graceCutoffMs = AUDIO_GC_GRACE_DAYS * DAY_MS;

  const budgetExceeded = () => clockMs() - startedAt >= timeBudgetMs;

  const result: AudioGcResult = {
    checkedZero: 0,
    fixedFromZero: 0,
    markedZeroSince: 0,
    deletedAssets: 0,
    recounted: 0,
    recountFixed: 0,
    stoppedEarlyByBudget: false,
  };

  const deletedIds = new Set<string>();

  // Step A: Garbage-collect 0-usage active assets after 7-day grace period.
  const zeroSnap = await db
    .collection('audioAssets')
    .where('usageCount', '==', 0)
    .where('status', '==', 'active')
    .limit(100)
    .get();

  for (const docSnap of zeroSnap.docs) {
    if (budgetExceeded()) {
      result.stoppedEarlyByBudget = true;
      break;
    }

    result.checkedZero++;
    const realCount = await countRealUsage(db, docSnap.id);

    if (realCount > 0) {
      await docSnap.ref.update({
        usageCount: realCount,
        zeroSince: null,
        lastRecountAt: nowTs,
        updatedAt: nowTs,
      });
      result.fixedFromZero++;
      continue;
    }

    const d = docSnap.data();
    const zeroSinceMs = toMillis(d.zeroSince as Parameters<typeof toMillis>[0]);

    if (zeroSinceMs === null) {
      await docSnap.ref.update({
        zeroSince: nowTs,
        lastRecountAt: nowTs,
        updatedAt: nowTs,
      });
      result.markedZeroSince++;
      continue;
    }

    if (nowMs - zeroSinceMs >= graceCutoffMs) {
      // Atomically claim and remove asset doc so concurrent attach cannot race with storage deletion.
      const storagePathToDelete = await db.runTransaction(async (tx) => {
        const fresh = await tx.get(docSnap.ref);
        if (!fresh.exists) return null;
        const fd = fresh.data()!;
        if (fd.status !== 'active' || Number(fd.usageCount || 0) !== 0) {
          return null;
        }
        tx.delete(docSnap.ref);
        return typeof fd.storagePath === 'string' ? fd.storagePath : '';
      });

      if (storagePathToDelete !== null) {
        deletedIds.add(docSnap.id);
        result.deletedAssets++;
        if (storagePathToDelete) {
          try {
            const removed = await ops.removeObject(storagePathToDelete);
            if (!removed) {
              console.warn('[audio/gc] Supabase delete failed for:', storagePathToDelete);
            }
          } catch (e) {
            console.warn('[audio/gc] Supabase delete threw:', storagePathToDelete, e);
          }
        }
      }
    }
  }

  if (result.stoppedEarlyByBudget) {
    return result;
  }

  // Step B: Periodic drift reconciliation across active assets oldest by lastRecountAt.
  const recountSnap = await db
    .collection('audioAssets')
    .where('status', '==', 'active')
    .orderBy('lastRecountAt', 'asc')
    .limit(50)
    .get();

  for (const docSnap of recountSnap.docs) {
    if (deletedIds.has(docSnap.id)) continue;
    if (budgetExceeded()) {
      result.stoppedEarlyByBudget = true;
      break;
    }

    result.recounted++;
    const realCount = await countRealUsage(db, docSnap.id);

    const fixed = await db.runTransaction(async (tx) => {
      const fresh = await tx.get(docSnap.ref);
      if (!fresh.exists) return false;
      const fd = fresh.data()!;
      if (fd.status !== 'active') return false;

      const prevUsage = Number(fd.usageCount || 0);
      const hasZeroSince = fd.zeroSince !== null && fd.zeroSince !== undefined;
      const patch: Record<string, unknown> = {
        lastRecountAt: nowTs,
      };

      let changed = false;
      if (realCount !== prevUsage) {
        patch.usageCount = realCount;
        patch.updatedAt = nowTs;
        changed = true;
      }
      if (realCount === 0 && !hasZeroSince) {
        patch.zeroSince = nowTs;
        patch.updatedAt = nowTs;
        changed = true;
      } else if (realCount > 0 && hasZeroSince) {
        patch.zeroSince = null;
        patch.updatedAt = nowTs;
        changed = true;
      }

      tx.update(docSnap.ref, patch);
      return changed;
    });

    if (fixed) {
      result.recountFixed++;
    }
  }

  return result;
}
