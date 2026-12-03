/**
 * Appeals creation and adjudication (`POST /api/appeals`, `POST /api/admin/appeals/decide`, Section 6).
 *
 * Enforces:
 * - At most 1 appeal per `(userId, subjectId)` (409 on duplicate)
 * - 30-day appeal window from the disputed action
 * - Reviewer CANNOT be the same moderator/admin who issued the disputed decision (403)
 */
import { z } from 'zod';
import { Timestamp, type Firestore } from 'firebase-admin/firestore';
import { APPEAL_SUBJECT_TYPES, APPEAL_WINDOW_DAYS, DAY_MS, type AppealSubjectType } from './status.ts';
import { toMillis } from './time.ts';
import { writeModerationLog } from './log.ts';
import { sendModerationNotification } from './notifications.ts';
import { revokeCopyrightStrike } from './strikes.ts';
import { onCopyrightRemovalReverted } from '../audio/moderation-hooks.ts';
import type { UserRole } from '../types.ts';

export const createAppealSchema = z.object({
  subjectType: z.enum(APPEAL_SUBJECT_TYPES),
  subjectId: z.string().trim().min(1, 'Укажите объект апелляции').max(200),
  text: z
    .string()
    .trim()
    .min(20, 'Опишите доводы апелляции (минимум 20 символов)')
    .max(2000, 'Текст апелляции не должен превышать 2000 символов'),
});

export const decideAppealSchema = z
  .object({
    appealId: z.string().trim().min(1).max(200),
    decision: z.enum(['accepted', 'rejected']),
    reviewerNote: z.string().trim().max(1000).optional().default(''),
  })
  .superRefine((data, ctx) => {
    if (data.decision === 'rejected' && !data.reviewerNote.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['reviewerNote'],
        message: 'При отклонении апелляции обязателен комментарий',
      });
    }
  });

export type CreateAppealResult =
  | { ok: true; appealId: string }
  | { ok: false; status: number; code: string; error: string };

export type DecideAppealResult =
  | { ok: true; decision: 'accepted' | 'rejected' }
  | { ok: false; status: number; code: string; error: string };

interface SubjectLookup {
  found: boolean;
  actionMs: number | null;
  originalActorId: string | null;
  targetType: 'user' | 'karaoke' | 'comment';
  targetId: string;
  actionKind?: string;
}

async function resolveAppealSubject(
  db: Firestore,
  userId: string,
  subjectType: AppealSubjectType,
  subjectId: string
): Promise<SubjectLookup> {
  if (subjectType === 'ban') {
    const userSnap = await db.collection('users').doc(userId).get();
    const userData = userSnap.data() ?? {};
    const logsSnap = await db
      .collection('moderationLog')
      .where('targetType', '==', 'user')
      .where('targetId', '==', userId)
      .get();
    const banLogs = logsSnap.docs
      .map((d) => d.data())
      .filter((d) => d.action === 'user_banned')
      .sort((a, b) => (toMillis(b.createdAt) ?? 0) - (toMillis(a.createdAt) ?? 0));
    const latest = banLogs[0];
    if (!userData.banned && !latest) {
      return { found: false, actionMs: null, originalActorId: null, targetType: 'user', targetId: userId };
    }
    return {
      found: true,
      actionMs: latest ? toMillis(latest.createdAt) : null,
      originalActorId: latest ? String(latest.actorId) : userData.bannedBy ? String(userData.bannedBy) : null,
      targetType: 'user',
      targetId: userId,
    };
  }

  if (subjectType === 'strike') {
    const userSnap = await db.collection('users').doc(userId).get();
    const strikes = Array.isArray(userSnap.data()?.copyrightStrikes) ? userSnap.data()!.copyrightStrikes : [];
    const strike = strikes.find((s: { reportId?: string; revokedAt?: unknown }) => s.reportId === subjectId && !s.revokedAt);
    if (!strike) {
      return { found: false, actionMs: null, originalActorId: null, targetType: 'user', targetId: userId };
    }
    const reportSnap = await db.collection('reports').doc(subjectId).get();
    const reportData = reportSnap.exists ? reportSnap.data()! : null;
    return {
      found: true,
      actionMs: toMillis(strike.createdAt),
      originalActorId: reportData?.moderatorId ? String(reportData.moderatorId) : null,
      targetType: 'user',
      targetId: userId,
    };
  }

  // moderation_action: subjectId can be a reportId or karaokeId
  const reportSnap = await db.collection('reports').doc(subjectId).get();
  if (reportSnap.exists) {
    const r = reportSnap.data()!;
    if (r.targetOwnerId !== userId) {
      return { found: false, actionMs: null, originalActorId: null, targetType: 'karaoke', targetId: subjectId };
    }
    return {
      found: true,
      actionMs: toMillis(r.resolvedAt) ?? toMillis(r.updatedAt) ?? toMillis(r.createdAt),
      originalActorId: r.moderatorId ? String(r.moderatorId) : null,
      targetType: (r.targetType as 'karaoke' | 'comment' | 'user') || 'karaoke',
      targetId: String(r.targetId),
      actionKind: r.resolution ? String(r.resolution) : undefined,
    };
  }

  const trackSnap = await db.collection('karaokes').doc(subjectId).get();
  if (trackSnap.exists && trackSnap.data()!.authorId === userId) {
    const logsSnap = await db
      .collection('moderationLog')
      .where('targetType', '==', 'karaoke')
      .where('targetId', '==', subjectId)
      .get();
    const modLogs = logsSnap.docs
      .map((d) => d.data())
      .filter((d) => d.action === 'content_restricted' || d.action === 'content_removed')
      .sort((a, b) => (toMillis(b.createdAt) ?? 0) - (toMillis(a.createdAt) ?? 0));
    const latest = modLogs[0];
    return {
      found: true,
      actionMs: latest ? toMillis(latest.createdAt) : null,
      originalActorId: latest ? String(latest.actorId) : null,
      targetType: 'karaoke',
      targetId: subjectId,
      actionKind: latest ? String(latest.action) : undefined,
    };
  }

  return { found: false, actionMs: null, originalActorId: null, targetType: 'user', targetId: userId };
}

export async function createAppeal(
  db: Firestore,
  userId: string,
  rawInput: unknown,
  nowMs = Date.now()
): Promise<CreateAppealResult> {
  const parsed = createAppealSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      ok: false,
      status: 400,
      code: 'validation_error',
      error: parsed.error.issues[0]?.message || 'Проверьте текст апелляции',
    };
  }
  const input = parsed.data;

  // Enforce 1 appeal per (userId, subjectId) regardless of status (Sections 6.1 & 6.4).
  const existingSnap = await db.collection('appeals').where('userId', '==', userId).get();
  if (existingSnap.docs.some((d) => d.data().subjectId === input.subjectId)) {
    return {
      ok: false,
      status: 409,
      code: 'duplicate_appeal',
      error: 'Апелляция по этому решению уже подана. Повторная подача невозможна.',
    };
  }

  const subject = await resolveAppealSubject(db, userId, input.subjectType, input.subjectId);
  if (!subject.found) {
    return { ok: false, status: 404, code: 'subject_not_found', error: 'Объект апелляции не найден' };
  }

  if (subject.actionMs !== null && nowMs - subject.actionMs > APPEAL_WINDOW_DAYS * DAY_MS) {
    return {
      ok: false,
      status: 400,
      code: 'appeal_window_expired',
      error: `Срок подачи апелляции (${APPEAL_WINDOW_DAYS} суток) истёк`,
    };
  }

  const nowTs = Timestamp.fromMillis(nowMs);
  const appealRef = db.collection('appeals').doc();
  await appealRef.set({
    subjectType: input.subjectType,
    subjectId: input.subjectId,
    userId,
    text: input.text,
    status: 'open',
    reviewedBy: null,
    reviewerNote: null,
    originalActorId: subject.originalActorId ?? null,
    targetType: subject.targetType,
    targetId: subject.targetId,
    createdAt: nowTs,
    resolvedAt: null,
  });

  await writeModerationLog(db, {
    actorId: userId,
    action: 'appeal_created',
    targetType: 'appeal',
    targetId: appealRef.id,
    reportId: input.subjectType === 'strike' || input.subjectType === 'moderation_action' ? input.subjectId : null,
    before: null,
    after: { subjectType: input.subjectType, subjectId: input.subjectId, status: 'open' },
    note: null,
    createdAt: nowTs,
  });

  return { ok: true, appealId: appealRef.id };
}

async function restoreContentByTarget(
  db: Firestore,
  targetType: string,
  targetId: string,
  actorId: string,
  note: string,
  nowTs: Timestamp
) {
  if (targetType === 'karaoke') {
    const ref = db.collection('karaokes').doc(targetId);
    const snap = await ref.get();
    if (!snap.exists) return;
    const t = snap.data()!;
    const restoredVis = t.visibilityBeforeRestriction || 'public';
    await ref.update({
      visibility: restoredVis,
      visibilityBeforeRestriction: null,
      restrictedReason: null,
      status: 'active',
    });
    await writeModerationLog(db, {
      actorId,
      action: 'content_restored',
      targetType: 'karaoke',
      targetId,
      before: { visibility: t.visibility ?? 'restricted', status: t.status ?? 'active' },
      after: { visibility: restoredVis, status: 'active' },
      note,
      createdAt: nowTs,
    });
  } else if (targetType === 'comment') {
    const ref = db.collection('comments').doc(targetId);
    const snap = await ref.get();
    if (!snap.exists) return;
    await ref.update({ visibility: 'public', hiddenByBan: false });
    await writeModerationLog(db, {
      actorId,
      action: 'content_restored',
      targetType: 'comment',
      targetId,
      before: { visibility: snap.data()!.visibility ?? 'removed' },
      after: { visibility: 'public' },
      note,
      createdAt: nowTs,
    });
  }
}

export async function decideAppeal(
  db: Firestore,
  reviewer: { uid: string; role: UserRole },
  rawInput: unknown,
  nowMs = Date.now()
): Promise<DecideAppealResult> {
  const parsed = decideAppealSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      ok: false,
      status: 400,
      code: 'validation_error',
      error: parsed.error.issues[0]?.message || 'Некорректный запрос',
    };
  }
  const input = parsed.data;
  const appealRef = db.collection('appeals').doc(input.appealId);
  const snap = await appealRef.get();
  if (!snap.exists) {
    return { ok: false, status: 404, code: 'appeal_not_found', error: 'Апелляция не найдена' };
  }

  const appeal = snap.data()!;
  if (appeal.status !== 'open') {
    return { ok: false, status: 409, code: 'appeal_already_decided', error: 'Апелляция уже рассмотрена' };
  }

  const subjectType = appeal.subjectType as AppealSubjectType;
  const originalActorId = appeal.originalActorId ? String(appeal.originalActorId) : null;
  if (originalActorId && originalActorId !== 'system' && originalActorId === reviewer.uid) {
    return {
      ok: false,
      status: 403,
      code: 'self_review_forbidden',
      error: 'Модератор не может рассматривать апелляцию на собственное решение',
    };
  }

  if (input.decision === 'accepted' && subjectType === 'strike' && reviewer.role !== 'admin') {
    return {
      ok: false,
      status: 403,
      code: 'forbidden_strike_revoke',
      error: 'Снимать страйки может только администратор',
    };
  }

  const userId = String(appeal.userId);
  if (input.decision === 'accepted' && (subjectType === 'ban' || subjectType === 'moderation_action')) {
    const userSnap = await db.collection('users').doc(userId).get();
    const u = userSnap.data() ?? {};
    let checkingBan = subjectType === 'ban';
    if (subjectType === 'moderation_action') {
      const repSnap = await db.collection('reports').doc(String(appeal.subjectId)).get();
      checkingBan = repSnap.exists && repSnap.data()!.resolution === 'user_banned';
    }
    if (checkingBan && u.bannedByRole === 'admin' && u.bannedBy !== 'system' && reviewer.role !== 'admin') {
      return {
        ok: false,
        status: 403,
        code: 'forbidden_admin_ban',
        error: 'Отменить бан, наложенный администратором, может только администратор',
      };
    }
  }

  const nowTs = Timestamp.fromMillis(nowMs);
  const note = input.reviewerNote.trim() || (input.decision === 'accepted' ? 'Апелляция удовлетворена' : '');
  let audioRemovedNotice = '';

  if (input.decision === 'accepted') {
    if (subjectType === 'ban') {
      const userRef = db.collection('users').doc(userId);
      const uSnap = await userRef.get();
      const prev = uSnap.data() ?? {};
      await userRef.update({
        banned: false,
        banReason: null,
        bannedUntil: null,
        bannedBy: null,
        bannedByRole: null,
        strikeAutoBan: false,
        status: 'active',
        banUntil: null,
        banUntilMs: null,
      });

      const tracksSnap = await db
        .collection('karaokes')
        .where('authorId', '==', userId)
        .where('restrictedReason', '==', 'owner_banned')
        .get();
      for (const d of tracksSnap.docs) {
        await restoreContentByTarget(db, 'karaoke', d.id, reviewer.uid, 'Восстановлено по принятой апелляции на бан', nowTs);
      }
      const commentsSnap = await db
        .collection('comments')
        .where('userId', '==', userId)
        .where('hiddenByBan', '==', true)
        .get();
      for (const d of commentsSnap.docs) {
        await restoreContentByTarget(db, 'comment', d.id, reviewer.uid, 'Восстановлено по принятой апелляции на бан', nowTs);
      }
      await writeModerationLog(db, {
        actorId: reviewer.uid,
        action: 'user_unbanned',
        targetType: 'user',
        targetId: userId,
        before: { banned: Boolean(prev.banned), banReason: prev.banReason ?? null },
        after: { banned: false },
        note,
        createdAt: nowTs,
      });
    } else if (subjectType === 'strike') {
      await revokeCopyrightStrike(db, userId, String(appeal.subjectId), reviewer.uid, note, nowMs);
      const repSnap = await db.collection('reports').doc(String(appeal.subjectId)).get();
      if (repSnap.exists) {
        const rep = repSnap.data()!;
        await restoreContentByTarget(db, String(rep.targetType || 'karaoke'), String(rep.targetId), reviewer.uid, 'Восстановлено после снятия страйка', nowTs);
        if (rep.type === 'copyright' && rep.resolution === 'content_removed') {
          const rev = await onCopyrightRemovalReverted(db, { reportId: repSnap.id, nowMs });
          if (rev.notificationSuffix) audioRemovedNotice = rev.notificationSuffix;
        }
      }
    } else {
      // moderation_action rollback (note: original report.status stays unchanged per Section 2.2)
      const repSnap = await db.collection('reports').doc(String(appeal.subjectId)).get();
      if (repSnap.exists) {
        const rep = repSnap.data()!;
        if (rep.resolution === 'user_restricted') {
          await db.collection('users').doc(userId).update({ restrictions: { upload: null, review: null } });
          await writeModerationLog(db, {
            actorId: reviewer.uid,
            action: 'user_unrestricted',
            targetType: 'user',
            targetId: userId,
            reportId: repSnap.id,
            before: null,
            after: { restrictions: { upload: null, review: null } },
            note,
            createdAt: nowTs,
          });
        } else if (rep.resolution === 'user_banned') {
          await db.collection('users').doc(userId).update({
            banned: false,
            banReason: null,
            bannedUntil: null,
            status: 'active',
            banUntil: null,
            banUntilMs: null,
          });
          await writeModerationLog(db, {
            actorId: reviewer.uid,
            action: 'user_unbanned',
            targetType: 'user',
            targetId: userId,
            reportId: repSnap.id,
            before: { banned: true },
            after: { banned: false },
            note,
            createdAt: nowTs,
          });
        } else {
          await restoreContentByTarget(db, String(rep.targetType), String(rep.targetId), reviewer.uid, note, nowTs);
          if (rep.type === 'copyright' && rep.resolution === 'content_removed') {
            const rev = await onCopyrightRemovalReverted(db, { reportId: repSnap.id, nowMs });
            if (rev.notificationSuffix) audioRemovedNotice = rev.notificationSuffix;
          }
        }
      } else if (appeal.targetType && appeal.targetId) {
        await restoreContentByTarget(db, String(appeal.targetType), String(appeal.targetId), reviewer.uid, note, nowTs);
      }
    }
  }

  await appealRef.update({
    status: input.decision,
    reviewedBy: reviewer.uid,
    reviewerNote: note || null,
    resolvedAt: nowTs,
  });

  await writeModerationLog(db, {
    actorId: reviewer.uid,
    action: 'appeal_decided',
    targetType: 'appeal',
    targetId: input.appealId,
    before: { status: 'open' },
    after: { status: input.decision, reviewedBy: reviewer.uid },
    note: note || null,
    createdAt: nowTs,
  });

  const acceptedBody = `Ваша апелляция удовлетворена${note ? `: ${note}` : '.'}${audioRemovedNotice ? ` ${audioRemovedNotice}` : ''}`;
  await sendModerationNotification(db, {
    userId,
    kind: 'appeal_result',
    title: input.decision === 'accepted' ? 'Апелляция принята' : 'Апелляция отклонена',
    body: input.decision === 'accepted'
      ? acceptedBody
      : `Ваша апелляция отклонена: ${note}`,
    relatedId: input.appealId,
    createdAt: nowTs,
  });

  return { ok: true, decision: input.decision };
}
