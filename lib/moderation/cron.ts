/**
 * Scheduled maintenance (`GET /api/cron/stale-reports`):
 * 1. Cleans up expired temporary bans and expired upload/review restrictions.
 * 2. Processes 14-day copyright deadlines (auto-remove if no counter-notice, auto-restore if restoreAfter elapsed).
 * 3. Runs `markStaleReports()` across all active reports.
 */
import { Timestamp, type Firestore } from 'firebase-admin/firestore';
import type { Auth } from 'firebase-admin/auth';
import { toMillis } from './time.ts';
import { clearExpiredBanIfNeeded } from './auth.ts';
import { markStaleReports, type MarkStaleResult } from './stale.ts';
import { addCopyrightStrike } from './strikes.ts';
import { writeModerationLog } from './log.ts';
import { sendModerationNotification } from './notifications.ts';

export interface CronRunResult {
  expiredBansCleared: number;
  expiredRestrictionsCleared: number;
  copyrightAutoRemoved: number;
  copyrightAutoRestored: number;
  stale: MarkStaleResult;
}

export async function runModerationCron(
  db: Firestore,
  nowMs = Date.now(),
  authOverride?: Pick<Auth, 'revokeRefreshTokens'>
): Promise<CronRunResult> {
  const nowTs = Timestamp.fromMillis(nowMs);
  let expiredBansCleared = 0;
  let expiredRestrictionsCleared = 0;
  let copyrightAutoRemoved = 0;
  let copyrightAutoRestored = 0;

  // 1. Clean expired temporary bans.
  const bannedUsersSnap = await db.collection('users').where('banned', '==', true).get();
  for (const docSnap of bannedUsersSnap.docs) {
    const d = docSnap.data();
    const untilMs = toMillis(d.bannedUntil);
    if (untilMs !== null && untilMs <= nowMs) {
      await clearExpiredBanIfNeeded(db, docSnap.id, nowMs);
      expiredBansCleared++;
    }
  }

  // Clean expired restrictions.
  const usersSnap = await db.collection('users').get();
  for (const docSnap of usersSnap.docs) {
    const d = docSnap.data();
    const r = d.restrictions as { upload?: unknown; review?: unknown } | undefined;
    if (!r || typeof r !== 'object') continue;
    const patch: Record<string, unknown> = {};
    const uploadMs = toMillis(r.upload as Parameters<typeof toMillis>[0]);
    const reviewMs = toMillis(r.review as Parameters<typeof toMillis>[0]);
    if (uploadMs !== null && uploadMs <= nowMs) patch['restrictions.upload'] = null;
    if (reviewMs !== null && reviewMs <= nowMs) patch['restrictions.review'] = null;
    if (Object.keys(patch).length > 0) {
      await docSnap.ref.update(patch);
      expiredRestrictionsCleared++;
    }
  }

  // 2. Copyright deadlines (4.5 c).
  const activeReportsSnap = await db
    .collection('reports')
    .where('status', 'in', ['open', 'in_review'])
    .get();

  const copyrightDocs = activeReportsSnap.docs.filter((doc) => doc.data().type === 'copyright');
  for (const docSnap of copyrightDocs) {
    const r = docSnap.data();
    const deadlineMs = toMillis(r.counterNoticeDeadline);
    const restoreAfterMs = toMillis(r.restoreAfter);

    // 2a. No counter-notice within 14 days while still open -> remove content and issue strike.
    if (r.status === 'open' && !r.counterNoticeId && deadlineMs !== null && deadlineMs <= nowMs) {
      const trackRef = db.collection('karaokes').doc(String(r.targetId));
      const trackSnap = await trackRef.get();
      const track = trackSnap.exists ? trackSnap.data() : null;

      await docSnap.ref.update({
        status: 'resolved',
        resolution: 'content_removed',
        moderatorId: 'system',
        moderatorNote: 'Автоматическое удаление: встречное заявление не подано в течение 14 суток',
        updatedAt: nowTs,
        resolvedAt: nowTs,
      });

      if (trackSnap.exists && track && track.visibility !== 'removed') {
        await trackRef.update({
          visibility: 'removed',
          status: 'blocked',
          restrictedReason: `copyright_claim:${docSnap.id}`,
        });
        if (typeof track.audioSha256 === 'string' && track.audioSha256) {
          await db.collection('blockedAudioHashes').doc(track.audioSha256).set({
            sha256: track.audioSha256,
            reportId: docSnap.id,
            createdAt: nowTs,
          });
        }
        await writeModerationLog(db, {
          actorId: 'system',
          action: 'content_removed',
          targetType: 'karaoke',
          targetId: String(r.targetId),
          reportId: docSnap.id,
          before: { visibility: track.visibility ?? 'restricted' },
          after: { visibility: 'removed', status: 'blocked' },
          note: 'Истёк 14-дневный срок ответа на жалобу по авторским правам',
          createdAt: nowTs,
        });
      }

      await writeModerationLog(db, {
        actorId: 'system',
        action: 'report_status_changed',
        targetType: 'karaoke',
        targetId: String(r.targetId),
        reportId: docSnap.id,
        before: { status: r.status },
        after: { status: 'resolved', resolution: 'content_removed' },
        note: 'Автоматическое решение по истечении срока встречного заявления',
        createdAt: nowTs,
      });

      await addCopyrightStrike(db, String(r.targetOwnerId), docSnap.id, nowMs, authOverride);
      await sendModerationNotification(db, {
        userId: String(r.targetOwnerId),
        kind: 'report_decision',
        title: 'Трек удалён по жалобе на авторские права',
        body: `Трек «${track?.title || r.targetId}» удалён: встречное заявление не поступило за 14 дней.`,
        relatedId: docSnap.id,
        createdAt: nowTs,
      });
      copyrightAutoRemoved++;
      continue;
    }

    // 2b. Counter-notice filed and 14-day restoreAfter elapsed without moderator decision -> restore track.
    if (r.counterNoticeId && restoreAfterMs !== null && restoreAfterMs <= nowMs) {
      await docSnap.ref.update({
        status: 'rejected',
        resolution: 'no_violation',
        moderatorId: 'system',
        moderatorNote: 'Автоматический возврат: истёк 14-дневный срок после встречного заявления',
        updatedAt: nowTs,
        resolvedAt: nowTs,
      });

      const cnRef = db.collection('counterNotices').doc(String(r.counterNoticeId));
      if ((await cnRef.get()).exists) {
        await cnRef.update({ status: 'accepted' });
      }
      await writeModerationLog(db, {
        actorId: 'system',
        action: 'counter_notice_decided',
        targetType: 'counter_notice',
        targetId: String(r.counterNoticeId),
        reportId: docSnap.id,
        before: { status: 'pending' },
        after: { status: 'accepted' },
        note: 'Автоматическое принятие встречного заявления по истечении 14 дней',
        createdAt: nowTs,
      });

      // Only restore if no other active copyright reports remain for this groupKey.
      const remainingSnap = await db
        .collection('reports')
        .where('status', 'in', ['open', 'in_review'])
        .where('groupKey', '==', String(r.groupKey))
        .get();
      const otherActiveCopyright = remainingSnap.docs.some(
        (d) => d.id !== docSnap.id && d.data().type === 'copyright'
      );

      const trackRef = db.collection('karaokes').doc(String(r.targetId));
      const trackSnap = await trackRef.get();
      const track = trackSnap.exists ? trackSnap.data() : null;
      if (!otherActiveCopyright && trackSnap.exists && track && track.visibility === 'restricted') {
        const restoredVis = track.visibilityBeforeRestriction || 'public';
        await trackRef.update({
          visibility: restoredVis,
          visibilityBeforeRestriction: null,
          restrictedReason: null,
        });
        await writeModerationLog(db, {
          actorId: 'system',
          action: 'content_restored',
          targetType: 'karaoke',
          targetId: String(r.targetId),
          reportId: docSnap.id,
          before: { visibility: 'restricted' },
          after: { visibility: restoredVis },
          note: 'Автоматическое восстановление трека после встречного заявления',
          createdAt: nowTs,
        });
      }

      await writeModerationLog(db, {
        actorId: 'system',
        action: 'report_status_changed',
        targetType: 'karaoke',
        targetId: String(r.targetId),
        reportId: docSnap.id,
        before: { status: r.status },
        after: { status: 'rejected', resolution: 'no_violation' },
        note: 'Автоматическое отклонение жалобы после 14 дней без решения модератора',
        createdAt: nowTs,
      });

      await sendModerationNotification(db, {
        userId: String(r.targetOwnerId),
        kind: 'counter_notice_result',
        title: 'Встречное заявление принято',
        body: `Доступ к треку «${track?.title || r.targetId}» восстановлен по истечении 14 дней.`,
        relatedId: docSnap.id,
        createdAt: nowTs,
      });
      await sendModerationNotification(db, {
        userId: String(r.reporterId),
        kind: 'report_decision',
        title: 'Жалоба на авторские права закрыта',
        body: 'Автор подал встречное заявление, и за 14 дней не поступило подтверждение обращения в суд.',
        relatedId: docSnap.id,
        createdAt: nowTs,
      });
      copyrightAutoRestored++;
    }
  }

  // 3. Stale sweep across all remaining active reports.
  const stale = await markStaleReports(db, { nowMs });

  return {
    expiredBansCleared,
    expiredRestrictionsCleared,
    copyrightAutoRemoved,
    copyrightAutoRestored,
    stale,
  };
}
