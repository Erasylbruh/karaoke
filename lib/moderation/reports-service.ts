/**
 * Report validation and creation service (`POST /api/reports`).
 *
 * Handles standard reports (`spam`, `abuse`, `illegal`, `other`) as well as `copyright` claims
 * which immediately restrict the track, set a 14-day counter-notice deadline, notify the author
 * and log `content_restricted` in the same Firestore transaction.
 */
import { z } from 'zod';
import { Timestamp, type Firestore } from 'firebase-admin/firestore';
import {
  CLAIMANT_RELATIONSHIPS,
  REPORT_TARGET_TYPES,
  REPORT_TYPES,
  isValidReasonForType,
  type ReportTargetType,
  type ReportType,
} from './reasons.ts';
import {
  COPYRIGHT_COUNTER_NOTICE_DAYS,
  DAY_MS,
  REPORT_RATE_LIMIT_MAX,
} from './status.ts';
import { toMillis } from './time.ts';
import { buildModerationLogDoc } from './log.ts';
import { buildNotificationDoc } from './notifications.ts';
import { onCopyrightClaimFiled } from '../audio/moderation-hooks.ts';

const httpsUrlSchema = z
  .string()
  .trim()
  .url('Укажите корректную ссылку на оригинал')
  .refine((u) => u.startsWith('https://'), 'Ссылка на оригинал должна начинаться с https://');

const claimantSchema = z.object({
  name: z.string().trim().min(2, 'Укажите имя заявителя (от 2 символов)').max(120, 'Слишком длинное имя'),
  email: z.string().trim().email('Укажите корректный email заявителя').max(200),
  organization: z.string().trim().max(120).nullable().optional().transform((v) => (v ? v : null)),
  relationship: z.enum(CLAIMANT_RELATIONSHIPS),
});

export const createReportSchema = z
  .object({
    type: z.enum(REPORT_TYPES),
    targetType: z.enum(REPORT_TARGET_TYPES),
    targetId: z.string().trim().min(1, 'Не указан объект жалобы').max(200),
    reason: z.string().trim().min(1, 'Выберите причину жалобы'),
    details: z.string().trim().max(2000, 'Описание не может превышать 2000 символов').optional().default(''),
    claimant: claimantSchema.optional(),
    originalWorkUrl: httpsUrlSchema.optional(),
    statementGoodFaith: z.boolean().optional(),
    statementAccuracy: z.boolean().optional(),
    signature: z.string().trim().max(120).optional(),
  })
  .superRefine((data, ctx) => {
    if (!isValidReasonForType(data.type, data.reason)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['reason'],
        message: 'Причина не соответствует выбранному типу жалобы',
      });
    }
    if (data.type === 'other' && data.details.trim().length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['details'],
        message: 'Для категории «Другое» описание обязательно',
      });
    }
    if (data.type === 'copyright') {
      if (data.targetType !== 'karaoke') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['targetType'],
          message: 'Жалоба на авторские права подаётся на конкретный трек',
        });
      }
      if (data.details.trim().length < 20) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['details'],
          message: 'Опишите нарушение авторских прав (минимум 20 символов)',
        });
      }
      if (!data.claimant) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['claimant'],
          message: 'Заполните сведения о заявителе',
        });
      }
      if (!data.originalWorkUrl) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['originalWorkUrl'],
          message: 'Укажите https-ссылку на оригинальное произведение',
        });
      }
      if (data.statementGoodFaith !== true) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['statementGoodFaith'],
          message: 'Подтвердите добросовестность заявления',
        });
      }
      if (data.statementAccuracy !== true) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['statementAccuracy'],
          message: 'Подтвердите точность сведений и полномочия',
        });
      }
      if (!data.signature || data.signature.trim().length < 2) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['signature'],
          message: 'Укажите ФИО в качестве подписи (от 2 символов)',
        });
      }
    }
  });

export type CreateReportInput = z.infer<typeof createReportSchema>;

export type CreateReportResult =
  | { ok: true; reportId: string; status: 'open'; restrictedImmediately: boolean }
  | { ok: false; status: number; code: string; error: string };

async function resolveTarget(
  db: Firestore,
  targetType: ReportTargetType,
  targetId: string
): Promise<{ exists: boolean; removed: boolean; ownerId: string; title?: string; visibility?: string }> {
  if (targetType === 'karaoke') {
    const snap = await db.collection('karaokes').doc(targetId).get();
    if (!snap.exists) return { exists: false, removed: true, ownerId: '' };
    const d = snap.data()!;
    const removed = d.status === 'deleted' || d.visibility === 'removed';
    return {
      exists: true,
      removed,
      ownerId: String(d.authorId || ''),
      title: String(d.title || 'Без названия'),
      visibility: String(d.visibility || 'public'),
    };
  }
  if (targetType === 'comment') {
    const snap = await db.collection('comments').doc(targetId).get();
    if (!snap.exists) return { exists: false, removed: true, ownerId: '' };
    const d = snap.data()!;
    return {
      exists: true,
      removed: d.visibility === 'removed',
      ownerId: String(d.userId || ''),
    };
  }
  const snap = await db.collection('users').doc(targetId).get();
  if (!snap.exists) return { exists: false, removed: true, ownerId: '' };
  return { exists: true, removed: false, ownerId: targetId };
}

export async function createReport(
  db: Firestore,
  reporterId: string,
  rawInput: unknown,
  nowMs = Date.now()
): Promise<CreateReportResult> {
  const parsed = createReportSchema.safeParse(rawInput);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    return {
      ok: false,
      status: 400,
      code: 'validation_error',
      error: first?.message || 'Проверьте заполнение формы жалобы',
    };
  }
  const input = parsed.data;
  const target = await resolveTarget(db, input.targetType, input.targetId);
  if (!target.exists || target.removed || !target.ownerId) {
    return { ok: false, status: 404, code: 'target_not_found', error: 'Объект жалобы не найден или уже удалён' };
  }
  if (target.ownerId === reporterId) {
    return { ok: false, status: 403, code: 'self_report', error: 'Нельзя пожаловаться на собственный объект' };
  }

  const groupKey = `${input.targetType}:${input.targetId}`;

  // Duplicate check: same reporter + same groupKey while open/in_review.
  const existingMineSnap = await db
    .collection('reports')
    .where('reporterId', '==', reporterId)
    .get();

  const dayAgoMs = nowMs - DAY_MS;
  let last24hCount = 0;
  for (const docSnap of existingMineSnap.docs) {
    const d = docSnap.data();
    const createdMs = toMillis(d.createdAt) ?? 0;
    if (createdMs >= dayAgoMs) last24hCount++;
    if (d.groupKey === groupKey && (d.status === 'open' || d.status === 'in_review')) {
      return {
        ok: false,
        status: 409,
        code: 'duplicate_report',
        error: 'Вы уже отправили жалобу на этот объект — она ещё на рассмотрении',
      };
    }
  }

  if (last24hCount >= REPORT_RATE_LIMIT_MAX) {
    return {
      ok: false,
      status: 429,
      code: 'rate_limit',
      error: `Достигнут дневной лимит жалоб (не более ${REPORT_RATE_LIMIT_MAX} за 24 часа)`,
    };
  }

  const nowTs = Timestamp.fromMillis(nowMs);
  const reportRef = db.collection('reports').doc();
  let restrictedImmediately = false;

  if (input.type === 'copyright') {
    const trackRef = db.collection('karaokes').doc(input.targetId);
    const activeCopyrightSnap = await db
      .collection('reports')
      .where('status', 'in', ['open', 'in_review'])
      .where('groupKey', '==', groupKey)
      .get();

    let earliestNoticeTs: Timestamp | null = null;
    let earliestDeadlineTs: Timestamp | null = null;
    for (const r of activeCopyrightSnap.docs) {
      const rd = r.data();
      if (rd.type === 'copyright' && rd.noticeSentToAuthorAt) {
        const ms = toMillis(rd.noticeSentToAuthorAt) ?? Number.MAX_SAFE_INTEGER;
        if (earliestNoticeTs === null || ms < (toMillis(earliestNoticeTs) ?? Number.MAX_SAFE_INTEGER)) {
          earliestNoticeTs = Timestamp.fromMillis(ms);
          const dlMs = toMillis(rd.counterNoticeDeadline);
          earliestDeadlineTs = dlMs !== null ? Timestamp.fromMillis(dlMs) : Timestamp.fromMillis(ms + COPYRIGHT_COUNTER_NOTICE_DAYS * DAY_MS);
        }
      }
    }

    await db.runTransaction(async (tx) => {
      const trackSnap = await tx.get(trackRef);
      if (!trackSnap.exists) throw new Error('TARGET_MISSING');
      const track = trackSnap.data()!;
      if (track.status === 'deleted' || track.visibility === 'removed') throw new Error('TARGET_MISSING');

      const alreadyCopyrightRestricted =
        track.visibility === 'restricted' &&
        typeof track.restrictedReason === 'string' &&
        track.restrictedReason.startsWith('copyright_claim:') &&
        earliestNoticeTs !== null;

      const noticeTs = alreadyCopyrightRestricted && earliestNoticeTs ? earliestNoticeTs : nowTs;
      const deadlineTs =
        alreadyCopyrightRestricted && earliestDeadlineTs
          ? earliestDeadlineTs
          : Timestamp.fromMillis(nowMs + COPYRIGHT_COUNTER_NOTICE_DAYS * DAY_MS);

      tx.set(reportRef, {
        type: 'copyright' satisfies ReportType,
        targetType: 'karaoke' satisfies ReportTargetType,
        targetId: input.targetId,
        targetOwnerId: String(track.authorId),
        reporterId,
        reason: input.reason,
        details: input.details,
        status: 'open',
        resolution: null,
        moderatorId: null,
        moderatorNote: null,
        groupKey,
        createdAt: nowTs,
        updatedAt: nowTs,
        resolvedAt: null,
        claimant: input.claimant!,
        originalWorkUrl: input.originalWorkUrl!,
        statementGoodFaith: true,
        statementAccuracy: true,
        signature: input.signature!,
        noticeSentToAuthorAt: noticeTs,
        counterNoticeDeadline: deadlineTs,
        counterNoticeId: null,
        restoreAfter: null,
      });

      if (!alreadyCopyrightRestricted) {
        const prevVis =
          track.visibility === 'unlisted' || track.visibility === 'private' || track.visibility === 'public'
            ? track.visibility
            : 'public';
        tx.update(trackRef, {
          visibility: 'restricted',
          visibilityBeforeRestriction: track.visibilityBeforeRestriction ?? prevVis,
          restrictedReason: `copyright_claim:${reportRef.id}`,
        });

        const deadlineLabel = new Date(toMillis(deadlineTs) ?? nowMs).toLocaleDateString('ru-RU');
        const dateLabel = new Date(nowMs).toLocaleDateString('ru-RU');
        const notifRef = db.collection('notifications').doc();
        tx.set(
          notifRef,
          buildNotificationDoc(notifRef.id, {
            userId: String(track.authorId),
            kind: 'copyright_notice',
            title: 'Жалоба на авторские права',
            body:
              `Трек «${track.title || 'Без названия'}» временно ограничен по жалобе от ${input.claimant!.name} (${dateLabel}). ` +
              `Подать встречное заявление можно до ${deadlineLabel} на странице трека или в Studio.`,
            relatedId: reportRef.id,
            createdAt: nowTs,
          })
        );

        const restrictLogRef = db.collection('moderationLog').doc();
        tx.set(
          restrictLogRef,
          buildModerationLogDoc({
            actorId: 'system',
            action: 'content_restricted',
            targetType: 'karaoke',
            targetId: input.targetId,
            reportId: reportRef.id,
            before: { visibility: track.visibility ?? 'public' },
            after: { visibility: 'restricted', restrictedReason: `copyright_claim:${reportRef.id}` },
            note: `Немедленное ограничение по жалобе на авторские права (${input.claimant!.name})`,
            createdAt: nowTs,
          })
        );
        restrictedImmediately = true;
      }

      const logRef = db.collection('moderationLog').doc();
      tx.set(
        logRef,
        buildModerationLogDoc({
          actorId: reporterId,
          action: 'report_created',
          targetType: 'karaoke',
          targetId: input.targetId,
          reportId: reportRef.id,
          before: null,
          after: { status: 'open', type: 'copyright', reason: input.reason },
          note: null,
          createdAt: nowTs,
        })
      );
    });
    await onCopyrightClaimFiled(db, {
      reportId: reportRef.id,
      karaokeId: input.targetId,
      nowMs,
    });
  } else {
    await db.runTransaction(async (tx) => {
      tx.set(reportRef, {
        type: input.type,
        targetType: input.targetType,
        targetId: input.targetId,
        targetOwnerId: target.ownerId,
        reporterId,
        reason: input.reason,
        details: input.details,
        status: 'open',
        resolution: null,
        moderatorId: null,
        moderatorNote: null,
        groupKey,
        createdAt: nowTs,
        updatedAt: nowTs,
        resolvedAt: null,
      });
      const logRef = db.collection('moderationLog').doc();
      tx.set(
        logRef,
        buildModerationLogDoc({
          actorId: reporterId,
          action: 'report_created',
          targetType: input.targetType,
          targetId: input.targetId,
          reportId: reportRef.id,
          before: null,
          after: { status: 'open', type: input.type, reason: input.reason },
          note: null,
          createdAt: nowTs,
        })
      );
    });
  }

  return { ok: true, reportId: reportRef.id, status: 'open', restrictedImmediately };
}
