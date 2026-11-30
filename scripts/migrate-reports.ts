/**
 * Manual idempotent migration script:
 * 1. Migrates legacy `projectReports` documents into `reports`.
 * 2. Backfills defaults on `karaokes` (`visibility`, `restrictedReason`, `audioSha256`),
 *    `comments` (`visibility: 'public'`), and `users` (`banned`, `restrictions`, `copyrightStrikes`).
 *
 * Usage:
 *   node scripts/migrate-reports.ts [--dry-run]
 */
import { Timestamp } from 'firebase-admin/firestore';
import { getAdminDb } from '../lib/firebase/admin.ts';
import type { ReportResolution, ReportStatus } from '../lib/moderation/status.ts';
import type { ReportType } from '../lib/moderation/reasons.ts';
import { toMillis } from '../lib/moderation/time.ts';

const dryRun = process.argv.includes('--dry-run');

function mapLegacyType(raw: unknown): { type: ReportType; reason: string } {
  switch (raw) {
    case 'copyright':
      return { type: 'copyright', reason: 'own_work_infringed' };
    case 'spam':
      return { type: 'spam', reason: 'advertising' };
    case 'abuse':
      return { type: 'abuse', reason: 'harassment' };
    case 'inappropriate':
      return { type: 'abuse', reason: 'inappropriate_for_minors' };
    default:
      return { type: 'other', reason: 'other' };
  }
}

function toTimestamp(value: unknown, fallback: Timestamp): Timestamp {
  const ms = toMillis(value as Parameters<typeof toMillis>[0]);
  return ms !== null ? Timestamp.fromMillis(ms) : fallback;
}

async function main() {
  const db = getAdminDb();
  const now = Timestamp.now();

  let migratedReports = 0;
  let skippedReports = 0;
  let updatedTracks = 0;
  let updatedComments = 0;
  let updatedUsers = 0;

  const legacySnap = await db.collection('projectReports').get();
  for (const docSnap of legacySnap.docs) {
    const targetRef = db.collection('reports').doc(docSnap.id);
    if ((await targetRef.get()).exists) {
      skippedReports++;
      continue;
    }

    const d = docSnap.data();
    const karaokeId = String(d.karaokeId || '');
    const trackSnap = karaokeId ? await db.collection('karaokes').doc(karaokeId).get() : null;
    const targetOwnerId = String(trackSnap?.data()?.authorId || d.targetOwnerId || 'unknown');
    const { type, reason } = mapLegacyType(d.type);
    const createdAt = toTimestamp(d.createdAt, now);
    const isReviewed = d.status === 'reviewed';
    const status: ReportStatus = isReviewed ? 'resolved' : 'open';
    const resolution: ReportResolution | null = isReviewed ? 'no_violation' : null;
    const resolvedAt = isReviewed ? toTimestamp(d.reviewedAt, createdAt) : null;

    const payload = {
      type,
      targetType: 'karaoke',
      targetId: karaokeId,
      targetOwnerId,
      reporterId: String(d.reporterId || 'unknown'),
      reason,
      details: String(d.details || '').slice(0, 2000),
      status,
      resolution,
      moderatorId: isReviewed ? String(d.reviewedBy || 'system') : null,
      moderatorNote: isReviewed ? 'Мигрировано из projectReports' : null,
      groupKey: `karaoke:${karaokeId}`,
      createdAt,
      updatedAt: resolvedAt ?? createdAt,
      resolvedAt,
    };

    if (!dryRun) {
      await targetRef.set(payload);
    }
    migratedReports++;
  }

  const tracksSnap = await db.collection('karaokes').get();
  for (const docSnap of tracksSnap.docs) {
    const d = docSnap.data();
    const patch: Record<string, unknown> = {};
    if (!d.visibility) patch.visibility = 'public';
    if (!('restrictedReason' in d)) patch.restrictedReason = null;
    if (!('audioSha256' in d)) patch.audioSha256 = null;
    if (Object.keys(patch).length > 0) {
      if (!dryRun) await docSnap.ref.update(patch);
      updatedTracks++;
    }
  }

  const commentsSnap = await db.collection('comments').get();
  for (const docSnap of commentsSnap.docs) {
    const d = docSnap.data();
    if (!d.visibility) {
      if (!dryRun) await docSnap.ref.update({ visibility: 'public' });
      updatedComments++;
    }
  }

  const usersSnap = await db.collection('users').get();
  for (const docSnap of usersSnap.docs) {
    const d = docSnap.data();
    const patch: Record<string, unknown> = {};
    if (!d.role) patch.role = 'user';
    if (!('banned' in d)) {
      const legacyPerm = d.status === 'banned_perm';
      const legacyTemp = d.status === 'banned_temp';
      const legacyUntilMs = typeof d.banUntilMs === 'number' ? d.banUntilMs : toMillis(d.banUntil);
      const isLegacyActive = legacyPerm || (legacyTemp && (legacyUntilMs === null || legacyUntilMs > Date.now()));
      patch.banned = isLegacyActive;
      if (isLegacyActive && !('bannedUntil' in d)) {
        patch.bannedUntil = legacyPerm ? null : legacyUntilMs !== null ? Timestamp.fromMillis(legacyUntilMs) : null;
      }
      if (isLegacyActive && !('banReason' in d)) {
        const privSnap = await db.collection('userPrivate').doc(docSnap.id).get();
        patch.banReason = privSnap.data()?.banReason ?? null;
      }
    }
    if (!('restrictions' in d)) patch.restrictions = { upload: null, review: null };
    if (!Array.isArray(d.copyrightStrikes)) patch.copyrightStrikes = [];
    if (Object.keys(patch).length > 0) {
      if (!dryRun) await docSnap.ref.update(patch);
      updatedUsers++;
    }
  }

  console.log(
    JSON.stringify(
      {
        dryRun,
        migratedReports,
        skippedReports,
        updatedTracks,
        updatedComments,
        updatedUsers,
      },
      null,
      2
    )
  );
}

main().catch((err) => {
  console.error('Migration failed:', err);
  process.exit(1);
});
