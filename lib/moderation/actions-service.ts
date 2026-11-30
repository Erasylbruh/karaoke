/**
 * Server-side moderation execution (`POST /api/admin/moderation/action`):
 * handles status transitions, group resolutions, 3-level enforcement (content / restrictions / bans),
 * copyright takedowns & dismissals, counter-notice updates, and immutable `moderationLog` entries.
 */
import { z } from 'zod';
import { Timestamp, type Firestore } from 'firebase-admin/firestore';
import type { Auth } from 'firebase-admin/auth';
import { getAdminAuth } from '../firebase/admin.ts';
import {
  DAY_MS,
  MODERATOR_COMMAND_ACTIONS,
  canTransitionReportStatus,
  isActiveReportStatus,
  type ModeratorCommandAction,
  type ReportResolution,
  type ReportStatus,
} from './status.ts';
import type { ReportTargetType } from './reasons.ts';
import type { UserRole } from '../types.ts';
import { writeModerationLog } from './log.ts';
import { sendModerationNotification } from './notifications.ts';
import { addCopyrightStrike } from './strikes.ts';
import { markStaleReports } from './stale.ts';

export const moderationActionSchema = z.object({
  reportId: z.string().trim().min(1).optional(),
  targetType: z.enum(['karaoke', 'comment', 'user']).optional(),
  targetId: z.string().trim().min(1).optional(),
  statusChange: z.enum(['open', 'in_review']).optional(),
  action: z.enum(MODERATOR_COMMAND_ACTIONS).optional(),
  note: z.string().trim().max(1000).optional().default(''),
  params: z
    .object({
      scope: z.enum(['upload', 'review']).optional(),
      days: z.number().finite().nullable().optional(),
      reason: z.string().trim().max(1000).optional(),
    })
    .optional(),
});

export type ModerationActionInput = z.infer<typeof moderationActionSchema>;

export type ModerationActionResult =
  | { ok: true; affectedReports: number }
  | { ok: false; status: number; code: string; error: string };

async function safeRevokeTokens(uid: string, authOverride?: Pick<Auth, 'revokeRefreshTokens'>) {
  try {
    const auth = authOverride ?? getAdminAuth();
    await auth.revokeRefreshTokens(uid);
  } catch {
    /* ignore when Auth user does not exist in unit tests */
  }
}

function noteRequiredFor(action: ModeratorCommandAction): boolean {
  return action === 'dismiss' || action === 'ban_user' || action === 'remove_content' || action === 'warn';
}

export async function executeModerationAction(
  db: Firestore,
  actor: { uid: string; role: UserRole },
  rawInput: unknown,
  nowMs = Date.now(),
  authOverride?: Pick<Auth, 'revokeRefreshTokens'>
): Promise<ModerationActionResult> {
  const parsed = moderationActionSchema.safeParse(rawInput);
  if (!parsed.success) {
    return { ok: false, status: 400, code: 'validation_error', error: parsed.error.issues[0]?.message || 'Некорректный запрос' };
  }
  const input = parsed.data;
  const nowTs = Timestamp.fromMillis(nowMs);

  // 1. Resolve primary report (if reportId provided) or direct target.
  let reportData: Record<string, unknown> | null = null;
  let targetType: ReportTargetType;
  let targetId: string;
  let targetOwnerId = '';
  let groupKey = '';

  if (input.reportId) {
    const snap = await db.collection('reports').doc(input.reportId).get();
    if (!snap.exists) {
      return { ok: false, status: 404, code: 'report_not_found', error: 'Жалоба не найдена' };
    }
    reportData = { ...snap.data()!, id: snap.id };
    targetType = reportData.targetType as ReportTargetType;
    targetId = String(reportData.targetId);
    targetOwnerId = String(reportData.targetOwnerId || '');
    groupKey = String(reportData.groupKey || `${targetType}:${targetId}`);
  } else if (input.targetType && input.targetId) {
    targetType = input.targetType;
    targetId = input.targetId;
    groupKey = `${targetType}:${targetId}`;
    if (targetType === 'user') targetOwnerId = targetId;
    else if (targetType === 'karaoke') {
      const tSnap = await db.collection('karaokes').doc(targetId).get();
      if (!tSnap.exists) return { ok: false, status: 404, code: 'target_not_found', error: 'Трек не найден' };
      targetOwnerId = String(tSnap.data()!.authorId || '');
    } else {
      const cSnap = await db.collection('comments').doc(targetId).get();
      if (!cSnap.exists) return { ok: false, status: 404, code: 'target_not_found', error: 'Отзыв не найден' };
      targetOwnerId = String(cSnap.data()!.userId || '');
    }
  } else {
    return { ok: false, status: 400, code: 'missing_target', error: 'Укажите reportId или объект модерации' };
  }

  // 2. Simple status transition (`open` <-> `in_review`).
  if (input.statusChange && !input.action) {
    if (!reportData || !input.reportId) {
      return { ok: false, status: 400, code: 'missing_report', error: 'Для смены статуса нужен reportId' };
    }
    const curStatus = reportData.status as ReportStatus;
    if (!canTransitionReportStatus(curStatus, input.statusChange)) {
      return { ok: false, status: 409, code: 'invalid_transition', error: `Нельзя перевести жалобу из «${curStatus}» в «${input.statusChange}»` };
    }
    await db.collection('reports').doc(input.reportId).update({
      status: input.statusChange,
      moderatorId: actor.uid,
      updatedAt: nowTs,
    });
    await writeModerationLog(db, {
      actorId: actor.uid,
      action: 'report_status_changed',
      targetType,
      targetId,
      reportId: input.reportId,
      before: { status: curStatus },
      after: { status: input.statusChange },
      note: input.note || null,
      createdAt: nowTs,
    });
    return { ok: true, affectedReports: 1 };
  }

  if (!input.action) {
    return { ok: false, status: 400, code: 'missing_action', error: 'Не указано действие модератора' };
  }
  const action = input.action;

  if (reportData) {
    const curStatus = reportData.status as ReportStatus;
    if (!isActiveReportStatus(curStatus)) {
      return {
        ok: false,
        status: 409,
        code: 'invalid_transition',
        error: `Нельзя изменить решение: жалоба уже в статусе «${curStatus}»`,
      };
    }
  }

  const note = (input.note || input.params?.reason || '').trim();
  if (noteRequiredFor(action) && !note) {
    return { ok: false, status: 400, code: 'note_required', error: 'Укажите комментарий/причину решения модератора' };
  }

  // 3. Role & self-moderation checks for user-level actions.
  const isUserAction =
    action === 'ban_user' ||
    action === 'unban_user' ||
    action === 'restrict_user' ||
    action === 'unrestrict_user' ||
    action === 'warn';

  if (isUserAction && targetOwnerId) {
    if (targetOwnerId === actor.uid) {
      return { ok: false, status: 403, code: 'self_moderation', error: 'Нельзя применять санкции к самому себе' };
    }
    const ownerSnap = await db.collection('users').doc(targetOwnerId).get();
    if (!ownerSnap.exists) {
      return { ok: false, status: 404, code: 'user_not_found', error: 'Пользователь не найден' };
    }
    const owner = ownerSnap.data()!;
    if (owner.role === 'admin' && actor.role !== 'admin') {
      return { ok: false, status: 403, code: 'forbidden_admin_target', error: 'Модератор не может наказывать администратора' };
    }
    if (action === 'unban_user' && owner.bannedByRole === 'admin' && owner.bannedBy !== 'system' && actor.role !== 'admin') {
      return {
        ok: false,
        status: 403,
        code: 'forbidden_admin_ban',
        error: 'Только администратор может снять бан, наложенный другим администратором',
      };
    }
  }

  // 4. Load all active reports in the group if acting via a report (Section 2.4).
  const activeGroupReports: Array<{ id: string; data: Record<string, unknown> }> = [];
  if (input.reportId) {
    const groupSnap = await db
      .collection('reports')
      .where('status', 'in', ['open', 'in_review'])
      .where('groupKey', '==', groupKey)
      .get();
    for (const d of groupSnap.docs) activeGroupReports.push({ id: d.id, data: d.data() });
  }

  const finalizeGroupReports = async (nextStatus: 'resolved' | 'rejected', resolution: ReportResolution) => {
    for (const rep of activeGroupReports) {
      const prevStatus = rep.data.status;
      await db.collection('reports').doc(rep.id).update({
        status: nextStatus,
        resolution,
        moderatorId: actor.uid,
        moderatorNote: note || null,
        updatedAt: nowTs,
        resolvedAt: nowTs,
      });
      await writeModerationLog(db, {
        actorId: actor.uid,
        action: 'report_status_changed',
        targetType,
        targetId,
        reportId: rep.id,
        before: { status: prevStatus },
        after: { status: nextStatus, resolution },
        note: note || null,
        createdAt: nowTs,
      });
    }
  };

  // 5. Execute the specific command.
  if (action === 'restrict_content') {
    if (targetType === 'user') return { ok: false, status: 400, code: 'invalid_target', error: 'Нельзя скрыть профиль этим действием' };
    if (targetType === 'karaoke') {
      const ref = db.collection('karaokes').doc(targetId);
      const snap = await ref.get();
      if (!snap.exists) return { ok: false, status: 404, code: 'target_not_found', error: 'Трек не найден' };
      const t = snap.data()!;
      const prevVis = t.visibility ?? 'public';
      const baseVis = prevVis === 'public' || prevVis === 'unlisted' || prevVis === 'private' ? prevVis : t.visibilityBeforeRestriction ?? 'public';
      const reason = input.reportId ? `moderation:${input.reportId}` : 'moderation:manual';
      await ref.update({
        visibility: 'restricted',
        visibilityBeforeRestriction: t.visibilityBeforeRestriction ?? baseVis,
        restrictedReason: reason,
      });
      await writeModerationLog(db, {
        actorId: actor.uid,
        action: 'content_restricted',
        targetType: 'karaoke',
        targetId,
        reportId: input.reportId ?? null,
        before: { visibility: prevVis },
        after: { visibility: 'restricted', restrictedReason: reason },
        note: note || null,
        createdAt: nowTs,
      });
      if (targetOwnerId) {
        await sendModerationNotification(db, {
          userId: targetOwnerId,
          kind: 'report_decision',
          title: 'Доступ к треку ограничен',
          body: `Трек «${t.title || targetId}» ограничен модератором${note ? `: ${note}` : '.'}`,
          relatedId: input.reportId ?? targetId,
          createdAt: nowTs,
        });
      }
    } else {
      const ref = db.collection('comments').doc(targetId);
      const snap = await ref.get();
      if (!snap.exists) return { ok: false, status: 404, code: 'target_not_found', error: 'Отзыв не найден' };
      const c = snap.data()!;
      await ref.update({ visibility: 'removed' });
      await writeModerationLog(db, {
        actorId: actor.uid,
        action: 'content_restricted',
        targetType: 'comment',
        targetId,
        reportId: input.reportId ?? null,
        before: { visibility: c.visibility ?? 'public' },
        after: { visibility: 'removed' },
        note: note || null,
        createdAt: nowTs,
      });
    }
    await finalizeGroupReports('resolved', 'content_restricted');
    return { ok: true, affectedReports: activeGroupReports.length };
  }

  if (action === 'remove_content') {
    if (targetType === 'user') return { ok: false, status: 400, code: 'invalid_target', error: 'Для блокировки пользователя выберите ban_user' };

    if (targetType === 'karaoke') {
      const ref = db.collection('karaokes').doc(targetId);
      const snap = await ref.get();
      if (!snap.exists) return { ok: false, status: 404, code: 'target_not_found', error: 'Трек не найден' };
      const t = snap.data()!;
      const isCopyright = reportData?.type === 'copyright' || activeGroupReports.some((r) => r.data.type === 'copyright');
      const reason = isCopyright && input.reportId ? `copyright_claim:${input.reportId}` : input.reportId ? `moderation:${input.reportId}` : 'moderation:removed';

      await ref.update({
        visibility: 'removed',
        status: 'blocked',
        restrictedReason: reason,
      });

      if (isCopyright && typeof t.audioSha256 === 'string' && t.audioSha256) {
        await db.collection('blockedAudioHashes').doc(t.audioSha256).set({
          sha256: t.audioSha256,
          reportId: input.reportId ?? 'manual',
          createdAt: nowTs,
        });
      }

      await writeModerationLog(db, {
        actorId: actor.uid,
        action: 'content_removed',
        targetType: 'karaoke',
        targetId,
        reportId: input.reportId ?? null,
        before: { visibility: t.visibility ?? 'public', status: t.status ?? 'active' },
        after: { visibility: 'removed', status: 'blocked', restrictedReason: reason },
        note: note || null,
        createdAt: nowTs,
      });

      await finalizeGroupReports('resolved', 'content_removed');

      // Update counter-notices & issue copyright strike when copyright violation is confirmed (4.5a & 4.5d).
      if (isCopyright && targetOwnerId) {
        for (const rep of activeGroupReports) {
          if (rep.data.type === 'copyright' && rep.data.counterNoticeId) {
            const cnId = String(rep.data.counterNoticeId);
            await db.collection('counterNotices').doc(cnId).update({ status: 'rejected' });
            await writeModerationLog(db, {
              actorId: actor.uid,
              action: 'counter_notice_decided',
              targetType: 'counter_notice',
              targetId: cnId,
              reportId: rep.id,
              before: { status: 'pending' },
              after: { status: 'rejected' },
              note: note || 'Нарушение подтверждено модератором',
              createdAt: nowTs,
            });
            await sendModerationNotification(db, {
              userId: targetOwnerId,
              kind: 'counter_notice_result',
              title: 'Встречное заявление отклонено',
              body: `По треку «${t.title || targetId}» нарушение подтверждено: ${note}`,
              relatedId: rep.id,
              createdAt: nowTs,
            });
          }
        }
        await addCopyrightStrike(db, targetOwnerId, input.reportId ?? activeGroupReports[0]?.id ?? targetId, nowMs, authOverride);
      }

      if (targetOwnerId) {
        await sendModerationNotification(db, {
          userId: targetOwnerId,
          kind: 'report_decision',
          title: 'Трек удалён модератором',
          body: `Трек «${t.title || targetId}» удалён: ${note}`,
          relatedId: input.reportId ?? targetId,
          createdAt: nowTs,
        });
      }
    } else {
      const ref = db.collection('comments').doc(targetId);
      const snap = await ref.get();
      if (!snap.exists) return { ok: false, status: 404, code: 'target_not_found', error: 'Отзыв не найден' };
      const c = snap.data()!;
      await ref.update({ visibility: 'removed' });
      await writeModerationLog(db, {
        actorId: actor.uid,
        action: 'content_removed',
        targetType: 'comment',
        targetId,
        reportId: input.reportId ?? null,
        before: { visibility: c.visibility ?? 'public' },
        after: { visibility: 'removed' },
        note: note || null,
        createdAt: nowTs,
      });
      await finalizeGroupReports('resolved', 'content_removed');
      if (targetOwnerId) {
        await sendModerationNotification(db, {
          userId: targetOwnerId,
          kind: 'report_decision',
          title: 'Отзыв удалён модератором',
          body: `Ваш отзыв удалён: ${note}`,
          relatedId: input.reportId ?? targetId,
          createdAt: nowTs,
        });
      }
    }

    await markStaleReports(db, { groupKey, nowMs });
    return { ok: true, affectedReports: activeGroupReports.length };
  }

  if (action === 'restore_content') {
    if (targetType === 'user') return { ok: false, status: 400, code: 'invalid_target', error: 'Для разблокировки пользователя выберите unban_user' };
    if (targetType === 'karaoke') {
      const ref = db.collection('karaokes').doc(targetId);
      const snap = await ref.get();
      if (!snap.exists) return { ok: false, status: 404, code: 'target_not_found', error: 'Трек не найден' };
      const t = snap.data()!;
      const restoredVis = t.visibilityBeforeRestriction || 'public';
      await ref.update({
        visibility: restoredVis,
        visibilityBeforeRestriction: null,
        restrictedReason: null,
        status: 'active',
      });
      await writeModerationLog(db, {
        actorId: actor.uid,
        action: 'content_restored',
        targetType: 'karaoke',
        targetId,
        reportId: input.reportId ?? null,
        before: { visibility: t.visibility ?? 'public', status: t.status ?? 'active' },
        after: { visibility: restoredVis, status: 'active' },
        note: note || null,
        createdAt: nowTs,
      });
      if (targetOwnerId) {
        await sendModerationNotification(db, {
          userId: targetOwnerId,
          kind: 'report_decision',
          title: 'Трек восстановлен',
          body: `Доступ к треку «${t.title || targetId}» восстановлен.`,
          relatedId: input.reportId ?? targetId,
          createdAt: nowTs,
        });
      }
    } else {
      const ref = db.collection('comments').doc(targetId);
      const snap = await ref.get();
      if (!snap.exists) return { ok: false, status: 404, code: 'target_not_found', error: 'Отзыв не найден' };
      const c = snap.data()!;
      await ref.update({ visibility: 'public', hiddenByBan: false });
      await writeModerationLog(db, {
        actorId: actor.uid,
        action: 'content_restored',
        targetType: 'comment',
        targetId,
        reportId: input.reportId ?? null,
        before: { visibility: c.visibility ?? 'removed' },
        after: { visibility: 'public' },
        note: note || null,
        createdAt: nowTs,
      });
    }
    await finalizeGroupReports('rejected', 'no_violation');
    return { ok: true, affectedReports: activeGroupReports.length };
  }

  if (action === 'restrict_user') {
    const scope = input.params?.scope;
    const days = Number(input.params?.days ?? 7);
    if (scope !== 'upload' && scope !== 'review') {
      return { ok: false, status: 400, code: 'invalid_scope', error: 'Укажите тип ограничения: upload или review' };
    }
    if (!Number.isInteger(days) || days < 1 || days > 365) {
      return { ok: false, status: 400, code: 'invalid_days', error: 'Срок ограничения должен быть от 1 до 365 дней' };
    }
    const userRef = db.collection('users').doc(targetOwnerId);
    const uSnap = await userRef.get();
    const prevR = uSnap.data()?.restrictions ?? { upload: null, review: null };
    const untilTs = Timestamp.fromMillis(nowMs + days * DAY_MS);

    await userRef.update({ [`restrictions.${scope}`]: untilTs });
    await writeModerationLog(db, {
      actorId: actor.uid,
      action: 'user_restricted',
      targetType: 'user',
      targetId: targetOwnerId,
      reportId: input.reportId ?? null,
      before: { restrictions: prevR },
      after: { restrictions: { ...prevR, [scope]: untilTs } },
      note: note || `Ограничение ${scope} на ${days} дн.`,
      createdAt: nowTs,
    });
    await sendModerationNotification(db, {
      userId: targetOwnerId,
      kind: 'restriction',
      title: scope === 'upload' ? 'Ограничена загрузка треков' : 'Ограничена публикация отзывов',
      body: `Ограничение действует ${days} дн. (до ${new Date(nowMs + days * DAY_MS).toLocaleDateString('ru-RU')})${note ? `: ${note}` : '.'}`,
      relatedId: input.reportId ?? targetOwnerId,
      createdAt: nowTs,
    });
    await finalizeGroupReports('resolved', 'user_restricted');
    return { ok: true, affectedReports: activeGroupReports.length };
  }

  if (action === 'unrestrict_user') {
    const scope = input.params?.scope;
    const userRef = db.collection('users').doc(targetOwnerId);
    const uSnap = await userRef.get();
    const prevR = uSnap.data()?.restrictions ?? { upload: null, review: null };
    const nextR =
      scope === 'upload'
        ? { ...prevR, upload: null }
        : scope === 'review'
          ? { ...prevR, review: null }
          : { upload: null, review: null };

    await userRef.update({ restrictions: nextR });
    await writeModerationLog(db, {
      actorId: actor.uid,
      action: 'user_unrestricted',
      targetType: 'user',
      targetId: targetOwnerId,
      reportId: input.reportId ?? null,
      before: { restrictions: prevR },
      after: { restrictions: nextR },
      note: note || 'Ограничения сняты',
      createdAt: nowTs,
    });
    await sendModerationNotification(db, {
      userId: targetOwnerId,
      kind: 'restriction',
      title: 'Ограничения сняты',
      body: 'Ограничения на вашем аккаунте сняты модератором.',
      relatedId: input.reportId ?? targetOwnerId,
      createdAt: nowTs,
    });
    return { ok: true, affectedReports: 0 };
  }

  if (action === 'ban_user') {
    const rawDays = input.params?.days ?? null;
    if (rawDays !== null && (!Number.isInteger(rawDays) || rawDays < 1 || rawDays > 3650)) {
      return { ok: false, status: 400, code: 'invalid_days', error: 'Срок бана должен быть от 1 до 3650 дней или бессрочным' };
    }
    const userRef = db.collection('users').doc(targetOwnerId);
    const uSnap = await userRef.get();
    const prev = uSnap.data() ?? {};
    const untilMs = rawDays === null ? null : nowMs + rawDays * DAY_MS;
    const untilTs = untilMs === null ? null : Timestamp.fromMillis(untilMs);

    await userRef.update({
      banned: true,
      banReason: note,
      bannedUntil: untilTs,
      bannedBy: actor.uid,
      bannedByRole: actor.role,
      strikeAutoBan: false,
      status: untilMs === null ? 'banned_perm' : 'banned_temp',
      banUntil: untilMs === null ? null : new Date(untilMs).toISOString(),
      banUntilMs: untilMs,
    });
    await safeRevokeTokens(targetOwnerId, authOverride);

    // Hide all public/unlisted tracks & reviews of the banned user (Section 7.2).
    const tracksSnap = await db.collection('karaokes').where('authorId', '==', targetOwnerId).get();
    for (const d of tracksSnap.docs) {
      const t = d.data();
      const vis = t.visibility ?? 'public';
      if (t.status !== 'deleted' && (vis === 'public' || vis === 'unlisted')) {
        await d.ref.update({
          visibility: 'restricted',
          visibilityBeforeRestriction: t.visibilityBeforeRestriction ?? vis,
          restrictedReason: 'owner_banned',
        });
      }
    }
    const commentsSnap = await db.collection('comments').where('userId', '==', targetOwnerId).get();
    for (const d of commentsSnap.docs) {
      if ((d.data().visibility ?? 'public') === 'public') {
        await d.ref.update({ visibility: 'removed', hiddenByBan: true });
      }
    }

    await writeModerationLog(db, {
      actorId: actor.uid,
      action: 'user_banned',
      targetType: 'user',
      targetId: targetOwnerId,
      reportId: input.reportId ?? null,
      before: { banned: Boolean(prev.banned), bannedUntil: prev.bannedUntil ?? null },
      after: { banned: true, bannedUntil: untilTs, banReason: note },
      note,
      createdAt: nowTs,
    });
    await sendModerationNotification(db, {
      userId: targetOwnerId,
      kind: 'ban',
      title: untilMs === null ? 'Аккаунт заблокирован навсегда' : `Аккаунт заблокирован на ${rawDays} дн.`,
      body: `Причина: ${note}. Вы можете подать апелляцию на странице /appeal.`,
      relatedId: input.reportId ?? targetOwnerId,
      createdAt: nowTs,
    });

    await finalizeGroupReports('resolved', 'user_banned');
    await markStaleReports(db, { targetOwnerId, nowMs });
    return { ok: true, affectedReports: activeGroupReports.length };
  }

  if (action === 'unban_user') {
    const userRef = db.collection('users').doc(targetOwnerId);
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
      .where('authorId', '==', targetOwnerId)
      .where('restrictedReason', '==', 'owner_banned')
      .get();
    for (const d of tracksSnap.docs) {
      const t = d.data();
      const restoredVis = t.visibilityBeforeRestriction || 'public';
      await d.ref.update({
        visibility: restoredVis,
        visibilityBeforeRestriction: null,
        restrictedReason: null,
      });
    }
    const commentsSnap = await db
      .collection('comments')
      .where('userId', '==', targetOwnerId)
      .where('hiddenByBan', '==', true)
      .get();
    for (const d of commentsSnap.docs) {
      await d.ref.update({ visibility: 'public', hiddenByBan: false });
    }

    await writeModerationLog(db, {
      actorId: actor.uid,
      action: 'user_unbanned',
      targetType: 'user',
      targetId: targetOwnerId,
      reportId: input.reportId ?? null,
      before: { banned: Boolean(prev.banned), banReason: prev.banReason ?? null },
      after: { banned: false },
      note: note || 'Блокировка снята',
      createdAt: nowTs,
    });
    await sendModerationNotification(db, {
      userId: targetOwnerId,
      kind: 'ban',
      title: 'Блокировка снята',
      body: 'Ваш аккаунт разблокирован модератором.',
      relatedId: input.reportId ?? targetOwnerId,
      createdAt: nowTs,
    });
    return { ok: true, affectedReports: 0 };
  }

  if (action === 'warn') {
    const privRef = db.collection('userPrivate').doc(targetOwnerId);
    const privSnap = await privRef.get();
    const curWarnings = Number(privSnap.data()?.warnings ?? 0);
    await privRef.set({ id: targetOwnerId, warnings: curWarnings + 1 }, { merge: true });

    await writeModerationLog(db, {
      actorId: actor.uid,
      action: 'report_status_changed',
      targetType: 'user',
      targetId: targetOwnerId,
      reportId: input.reportId ?? null,
      before: { warnings: curWarnings },
      after: { warnings: curWarnings + 1 },
      note,
      createdAt: nowTs,
    });
    await sendModerationNotification(db, {
      userId: targetOwnerId,
      kind: 'report_decision',
      title: 'Предупреждение от модерации',
      body: note,
      relatedId: input.reportId ?? targetOwnerId,
      createdAt: nowTs,
    });
    await finalizeGroupReports('resolved', 'warning');
    return { ok: true, affectedReports: activeGroupReports.length };
  }

  // action === 'dismiss'
  await finalizeGroupReports('rejected', 'no_violation');

  // Copyright dismissal (4.5b & 4.5d): update counter-notices and restore track if no other active copyright reports remain.
  if (targetType === 'karaoke') {
    for (const rep of activeGroupReports) {
      if (rep.data.type === 'copyright' && rep.data.counterNoticeId) {
        const cnId = String(rep.data.counterNoticeId);
        await db.collection('counterNotices').doc(cnId).update({ status: 'accepted' });
        await writeModerationLog(db, {
          actorId: actor.uid,
          action: 'counter_notice_decided',
          targetType: 'counter_notice',
          targetId: cnId,
          reportId: rep.id,
          before: { status: 'pending' },
          after: { status: 'accepted' },
          note,
          createdAt: nowTs,
        });
        if (targetOwnerId) {
          await sendModerationNotification(db, {
            userId: targetOwnerId,
            kind: 'counter_notice_result',
            title: 'Встречное заявление принято',
            body: `Жалоба отклонена модератором: ${note}`,
            relatedId: rep.id,
            createdAt: nowTs,
          });
        }
      }
      if (rep.data.reporterId) {
        await sendModerationNotification(db, {
          userId: String(rep.data.reporterId),
          kind: 'report_decision',
          title: 'Жалоба отклонена',
          body: `Нарушений не выявлено: ${note}`,
          relatedId: rep.id,
          createdAt: nowTs,
        });
      }
    }

    const remainingActiveSnap = await db
      .collection('reports')
      .where('status', 'in', ['open', 'in_review'])
      .where('groupKey', '==', groupKey)
      .get();
    const otherActiveCopyright = remainingActiveSnap.docs.some((d) => d.data().type === 'copyright');
    const trackRef = db.collection('karaokes').doc(targetId);
    const trackSnap = await trackRef.get();
    const t = trackSnap.data();
    if (!otherActiveCopyright && trackSnap.exists && t && t.visibility === 'restricted' && String(t.restrictedReason || '').startsWith('copyright_claim:')) {
      const restoredVis = t.visibilityBeforeRestriction || 'public';
      await trackRef.update({
        visibility: restoredVis,
        visibilityBeforeRestriction: null,
        restrictedReason: null,
      });
      await writeModerationLog(db, {
        actorId: actor.uid,
        action: 'content_restored',
        targetType: 'karaoke',
        targetId,
        reportId: input.reportId ?? null,
        before: { visibility: 'restricted' },
        after: { visibility: restoredVis },
        note: 'Снято ограничение после отклонения жалобы на авторские права',
        createdAt: nowTs,
      });
    }
  } else {
    for (const rep of activeGroupReports) {
      if (rep.data.reporterId) {
        await sendModerationNotification(db, {
          userId: String(rep.data.reporterId),
          kind: 'report_decision',
          title: 'Жалоба отклонена',
          body: `Нарушений не выявлено: ${note}`,
          relatedId: rep.id,
          createdAt: nowTs,
        });
      }
    }
  }

  return { ok: true, affectedReports: activeGroupReports.length };
}
