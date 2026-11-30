/**
 * Automatic stale detection for active reports (`open` / `in_review`).
 *
 * Transitions a report to `status = 'stale'` (`actorId = 'system'`) when any condition holds:
 *   a) Target object is deleted or `visibility === 'removed'` -> `resolution = 'target_deleted'`
 *   b) Target owner has an active ban -> `resolution = 'target_deleted'`
 *   c) Same `groupKey` has a `resolved` report with `content_removed` or `user_banned` created LATER -> `resolution = 'duplicate'`
 *   d) Report is not `copyright` and `updatedAt` is older than 30 days -> `resolution = 'expired'`
 */
import { Timestamp, type Firestore } from 'firebase-admin/firestore';
import { DAY_MS, REPORT_STALE_DAYS, type ReportResolution } from './status.ts';
import { toMillis } from './time.ts';
import { isUserRecordBanned } from './auth.ts';
import { writeModerationLog } from './log.ts';

export interface MarkStaleOptions {
  groupKey?: string;
  targetOwnerId?: string;
  nowMs?: number;
}

export interface MarkStaleResult {
  updated: number;
  byResolution: Record<'target_deleted' | 'duplicate' | 'expired', number>;
}

async function isTargetMissingOrRemoved(
  db: Firestore,
  targetType: string,
  targetId: string,
  cache: Map<string, boolean>
): Promise<boolean> {
  const key = `${targetType}:${targetId}`;
  if (cache.has(key)) return cache.get(key)!;

  let removed = true;
  if (targetType === 'karaoke') {
    const snap = await db.collection('karaokes').doc(targetId).get();
    if (snap.exists) {
      const d = snap.data()!;
      removed = d.status === 'deleted' || d.visibility === 'removed';
    }
  } else if (targetType === 'comment') {
    const snap = await db.collection('comments').doc(targetId).get();
    if (snap.exists) {
      const d = snap.data()!;
      removed = d.visibility === 'removed';
    }
  } else if (targetType === 'user') {
    const snap = await db.collection('users').doc(targetId).get();
    removed = !snap.exists;
  }

  cache.set(key, removed);
  return removed;
}

async function isOwnerBanned(
  db: Firestore,
  ownerId: string,
  nowMs: number,
  cache: Map<string, boolean>
): Promise<boolean> {
  if (!ownerId) return false;
  if (cache.has(ownerId)) return cache.get(ownerId)!;
  const snap = await db.collection('users').doc(ownerId).get();
  const banned = snap.exists && isUserRecordBanned(snap.data() as Record<string, unknown>, nowMs).banned;
  cache.set(ownerId, banned);
  return banned;
}

async function latestResolvedStrongMs(
  db: Firestore,
  groupKey: string,
  cache: Map<string, number | null>
): Promise<number | null> {
  if (cache.has(groupKey)) return cache.get(groupKey)!;
  const snap = await db
    .collection('reports')
    .where('status', '==', 'resolved')
    .where('groupKey', '==', groupKey)
    .get();

  let latest: number | null = null;
  for (const docSnap of snap.docs) {
    const d = docSnap.data();
    if (d.resolution === 'content_removed' || d.resolution === 'user_banned') {
      const ms = toMillis(d.createdAt);
      if (ms !== null && (latest === null || ms > latest)) latest = ms;
    }
  }
  cache.set(groupKey, latest);
  return latest;
}

export async function markStaleReports(db: Firestore, options: MarkStaleOptions = {}): Promise<MarkStaleResult> {
  const nowMs = options.nowMs ?? Date.now();
  const nowTs = Timestamp.fromMillis(nowMs);
  const expireCutoffMs = nowMs - REPORT_STALE_DAYS * DAY_MS;

  let q = db.collection('reports').where('status', 'in', ['open', 'in_review']);
  if (options.groupKey) {
    q = q.where('groupKey', '==', options.groupKey);
  } else if (options.targetOwnerId) {
    q = q.where('targetOwnerId', '==', options.targetOwnerId);
  }

  const snap = await q.get();
  const targetCache = new Map<string, boolean>();
  const ownerCache = new Map<string, boolean>();
  const duplicateCache = new Map<string, number | null>();

  const result: MarkStaleResult = {
    updated: 0,
    byResolution: { target_deleted: 0, duplicate: 0, expired: 0 },
  };

  for (const docSnap of snap.docs) {
    const d = docSnap.data();
    let resolution: ReportResolution | null = null;

    if (await isTargetMissingOrRemoved(db, String(d.targetType), String(d.targetId), targetCache)) {
      resolution = 'target_deleted';
    } else if (await isOwnerBanned(db, String(d.targetOwnerId || ''), nowMs, ownerCache)) {
      resolution = 'target_deleted';
    } else {
      const strongMs = await latestResolvedStrongMs(db, String(d.groupKey), duplicateCache);
      const createdMs = toMillis(d.createdAt) ?? 0;
      if (strongMs !== null && strongMs > createdMs) {
        resolution = 'duplicate';
      } else if (d.type !== 'copyright') {
        const updatedMs = toMillis(d.updatedAt) ?? createdMs;
        if (updatedMs <= expireCutoffMs) {
          resolution = 'expired';
        }
      }
    }

    if (!resolution) continue;

    await docSnap.ref.update({
      status: 'stale',
      resolution,
      updatedAt: nowTs,
      resolvedAt: nowTs,
    });

    await writeModerationLog(db, {
      actorId: 'system',
      action: 'report_marked_stale',
      targetType: d.targetType,
      targetId: String(d.targetId),
      reportId: docSnap.id,
      before: { status: d.status, resolution: d.resolution ?? null },
      after: { status: 'stale', resolution },
      note: `Автоматический перевод в неактуальные (${resolution})`,
      createdAt: nowTs,
    });

    result.updated++;
    result.byResolution[resolution]++;
  }

  return result;
}
