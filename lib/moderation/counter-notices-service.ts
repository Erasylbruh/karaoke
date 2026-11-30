/**
 * Counter-notice validation and submission (`POST /api/counter-notices`, Section 4.4).
 */
import { z } from 'zod';
import { Timestamp, type Firestore } from 'firebase-admin/firestore';
import { CONTACT_EMAIL } from '../legal.ts';
import { COPYRIGHT_RESTORE_AFTER_DAYS, DAY_MS, isActiveReportStatus, type ReportStatus } from './status.ts';
import { toMillis } from './time.ts';
import { buildModerationLogDoc } from './log.ts';
import { buildNotificationDoc } from './notifications.ts';

export const counterNoticeSchema = z.object({
  reportId: z.string().trim().min(1, 'Укажите идентификатор жалобы').max(200),
  statement: z
    .string()
    .trim()
    .min(20, 'Опишите основания встречного заявления (минимум 20 символов)')
    .max(2000, 'Текст не может превышать 2000 символов'),
  signature: z.string().trim().min(2, 'Укажите ФИО в качестве подписи').max(120),
  contactEmail: z.string().trim().email('Укажите корректный email для связи').max(200),
});

export type CounterNoticeResult =
  | { ok: true; counterNoticeId: string; restoreAfter: string }
  | { ok: false; status: number; code: string; error: string };

export async function createCounterNotice(
  db: Firestore,
  authorUid: string,
  rawInput: unknown,
  nowMs = Date.now()
): Promise<CounterNoticeResult> {
  const parsed = counterNoticeSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      ok: false,
      status: 400,
      code: 'validation_error',
      error: parsed.error.issues[0]?.message || 'Проверьте заполнение встречного заявления',
    };
  }
  const input = parsed.data;
  const nowTs = Timestamp.fromMillis(nowMs);
  const restoreAfterMs = nowMs + COPYRIGHT_RESTORE_AFTER_DAYS * DAY_MS;
  const restoreAfterTs = Timestamp.fromMillis(restoreAfterMs);

  const reportRef = db.collection('reports').doc(input.reportId);
  const cnRef = db.collection('counterNotices').doc();

  const outcome = await db.runTransaction(async (tx): Promise<CounterNoticeResult> => {
    const snap = await tx.get(reportRef);
    if (!snap.exists) {
      return { ok: false, status: 404, code: 'report_not_found', error: 'Жалоба не найдена' };
    }
    const r = snap.data()!;
    if (r.type !== 'copyright') {
      return { ok: false, status: 400, code: 'not_copyright', error: 'Встречное заявление доступно только для жалоб на авторские права' };
    }
    if (r.targetOwnerId !== authorUid) {
      return { ok: false, status: 403, code: 'forbidden', error: 'Встречное заявление может подать только автор трека' };
    }
    const curStatus = r.status as ReportStatus;
    if (!isActiveReportStatus(curStatus)) {
      return { ok: false, status: 409, code: 'report_closed', error: 'Жалоба уже закрыта' };
    }
    if (r.counterNoticeId) {
      return { ok: false, status: 409, code: 'already_submitted', error: 'Встречное заявление по этой жалобе уже подано' };
    }
    const deadlineMs = toMillis(r.counterNoticeDeadline);
    if (deadlineMs !== null && nowMs > deadlineMs) {
      return { ok: false, status: 409, code: 'deadline_expired', error: 'Срок подачи встречного заявления (14 дней) уже истёк' };
    }

    tx.set(cnRef, {
      reportId: input.reportId,
      authorId: authorUid,
      statement: input.statement,
      signature: input.signature,
      contactEmail: input.contactEmail,
      createdAt: nowTs,
      status: 'pending',
    });

    tx.update(reportRef, {
      counterNoticeId: cnRef.id,
      status: 'in_review',
      restoreAfter: restoreAfterTs,
      updatedAt: nowTs,
    });

    // Notify claimant using kind "copyright_notice" with CONTACT_EMAIL from lib/legal.ts (Section 4.4).
    const notifRef = db.collection('notifications').doc();
    tx.set(
      notifRef,
      buildNotificationDoc(notifRef.id, {
        userId: String(r.reporterId),
        kind: 'copyright_notice',
        title: 'Получено встречное заявление',
        body: `Автор оспорил жалобу, у вас 14 дней, чтобы прислать доказательства или подтвердить обращение в суд на ${CONTACT_EMAIL}`,
        relatedId: input.reportId,
        createdAt: nowTs,
      })
    );

    const logRef = db.collection('moderationLog').doc();
    tx.set(
      logRef,
      buildModerationLogDoc({
        actorId: authorUid,
        action: 'counter_notice_created',
        targetType: 'karaoke',
        targetId: String(r.targetId),
        reportId: input.reportId,
        before: { status: curStatus, counterNoticeId: null },
        after: { status: 'in_review', counterNoticeId: cnRef.id },
        note: `Подано встречное заявление от ${input.signature}`,
        createdAt: nowTs,
      })
    );

    return {
      ok: true,
      counterNoticeId: cnRef.id,
      restoreAfter: new Date(restoreAfterMs).toISOString(),
    };
  });

  return outcome;
}
