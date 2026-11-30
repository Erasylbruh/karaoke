/**
 * Copyright strike tracking (90-day active window) and automatic enforcement / recalculation.
 */
import { Timestamp, type Firestore } from 'firebase-admin/firestore';
import type { Auth } from 'firebase-admin/auth';
import { getAdminAuth } from '../firebase/admin.ts';
import { DAY_MS, STRIKE_EXPIRY_DAYS } from './status.ts';
import { toMillis } from './time.ts';
import type { CopyrightStrike } from './types.ts';
import { writeModerationLog } from './log.ts';
import { sendModerationNotification } from './notifications.ts';
import { markStaleReports } from './stale.ts';

export const THREE_STRIKES_BAN_REASON = 'Три активных страйка за нарушение авторских прав';

export function getActiveStrikes(strikes: CopyrightStrike[] | undefined | null, nowMs = Date.now()): CopyrightStrike[] {
  if (!Array.isArray(strikes)) return [];
  const cutoffMs = nowMs - STRIKE_EXPIRY_DAYS * DAY_MS;
  return strikes.filter((s) => {
    if (!s || (s.revokedAt !== null && s.revokedAt !== undefined)) return false;
    const ms = toMillis(s.createdAt);
    return ms !== null && ms > cutoffMs;
  });
}

async function hideOwnerContentOnBan(db: Firestore, uid: string, nowTs: Timestamp) {
  const tracksSnap = await db.collection('karaokes').where('authorId', '==', uid).get();
  for (const docSnap of tracksSnap.docs) {
    const t = docSnap.data();
    const vis = String(t.visibility || 'public');
    if (t.status !== 'deleted' && (vis === 'public' || vis === 'unlisted')) {
      await docSnap.ref.update({
        visibility: 'restricted',
        visibilityBeforeRestriction: t.visibilityBeforeRestriction ?? vis,
        restrictedReason: 'owner_banned',
      });
      await writeModerationLog(db, {
        actorId: 'system',
        action: 'content_restricted',
        targetType: 'karaoke',
        targetId: docSnap.id,
        before: { visibility: vis },
        after: { visibility: 'restricted', restrictedReason: 'owner_banned' },
        note: 'Автоматическое скрытие трека при блокировке автора',
        createdAt: nowTs,
      });
    }
  }

  const commentsSnap = await db.collection('comments').where('userId', '==', uid).get();
  for (const docSnap of commentsSnap.docs) {
    const c = docSnap.data();
    if ((c.visibility ?? 'public') === 'public') {
      await docSnap.ref.update({ visibility: 'removed', hiddenByBan: true });
    }
  }
}

async function restoreOwnerContentOnUnban(db: Firestore, uid: string) {
  const tracksSnap = await db
    .collection('karaokes')
    .where('authorId', '==', uid)
    .where('restrictedReason', '==', 'owner_banned')
    .get();
  for (const docSnap of tracksSnap.docs) {
    const t = docSnap.data();
    const restored = t.visibilityBeforeRestriction || 'public';
    await docSnap.ref.update({
      visibility: restored,
      visibilityBeforeRestriction: null,
      restrictedReason: null,
    });
  }

  const commentsSnap = await db
    .collection('comments')
    .where('userId', '==', uid)
    .where('hiddenByBan', '==', true)
    .get();
  for (const docSnap of commentsSnap.docs) {
    await docSnap.ref.update({ visibility: 'public', hiddenByBan: false });
  }
}

async function safeRevokeTokens(uid: string, authOverride?: Pick<Auth, 'revokeRefreshTokens'>) {
  try {
    const auth = authOverride ?? getAdminAuth();
    await auth.revokeRefreshTokens(uid);
  } catch {
    /* ignore in unit tests / emulator without auth user */
  }
}

export async function addCopyrightStrike(
  db: Firestore,
  uid: string,
  reportId: string,
  nowMs = Date.now(),
  authOverride?: Pick<Auth, 'revokeRefreshTokens'>
): Promise<{ activeCount: number; alreadyHadStrike: boolean }> {
  const userRef = db.collection('users').doc(uid);
  const snap = await userRef.get();
  if (!snap.exists) return { activeCount: 0, alreadyHadStrike: false };

  const user = snap.data()!;
  const strikes: CopyrightStrike[] = Array.isArray(user.copyrightStrikes) ? [...user.copyrightStrikes] : [];
  if (strikes.some((s) => s.reportId === reportId && !s.revokedAt)) {
    return { activeCount: getActiveStrikes(strikes, nowMs).length, alreadyHadStrike: true };
  }

  const nowTs = Timestamp.fromMillis(nowMs);
  strikes.push({ reportId, createdAt: nowTs, revokedAt: null });
  await userRef.update({ copyrightStrikes: strikes });

  await writeModerationLog(db, {
    actorId: 'system',
    action: 'strike_added',
    targetType: 'user',
    targetId: uid,
    reportId,
    before: { activeStrikes: getActiveStrikes(user.copyrightStrikes, nowMs).length },
    after: { activeStrikes: getActiveStrikes(strikes, nowMs).length },
    note: 'Добавлен страйк за нарушение авторских прав',
    createdAt: nowTs,
  });

  const activeCount = await applyStrikeConsequences(db, uid, strikes, nowMs, {
    newlyAdded: true,
    reportId,
    authOverride,
  });
  return { activeCount, alreadyHadStrike: false };
}

export async function revokeCopyrightStrike(
  db: Firestore,
  uid: string,
  reportId: string,
  actorId: string,
  note: string | null,
  nowMs = Date.now(),
  authOverride?: Pick<Auth, 'revokeRefreshTokens'>
): Promise<{ revoked: boolean; activeCount: number }> {
  const userRef = db.collection('users').doc(uid);
  const snap = await userRef.get();
  if (!snap.exists) return { revoked: false, activeCount: 0 };

  const user = snap.data()!;
  const strikes: CopyrightStrike[] = Array.isArray(user.copyrightStrikes) ? [...user.copyrightStrikes] : [];
  const idx = strikes.findIndex((s) => s.reportId === reportId && !s.revokedAt);
  if (idx === -1) return { revoked: false, activeCount: getActiveStrikes(strikes, nowMs).length };

  const nowTs = Timestamp.fromMillis(nowMs);
  const prevActive = getActiveStrikes(strikes, nowMs).length;
  strikes[idx] = { ...strikes[idx], revokedAt: nowTs };
  await userRef.update({ copyrightStrikes: strikes });

  const activeCount = getActiveStrikes(strikes, nowMs).length;
  await writeModerationLog(db, {
    actorId,
    action: 'strike_revoked',
    targetType: 'user',
    targetId: uid,
    reportId,
    before: { activeStrikes: prevActive },
    after: { activeStrikes: activeCount },
    note,
    createdAt: nowTs,
  });

  await recalculateAfterStrikeRevocation(db, uid, user, activeCount, nowMs, authOverride);
  return { revoked: true, activeCount };
}

async function applyStrikeConsequences(
  db: Firestore,
  uid: string,
  strikes: CopyrightStrike[],
  nowMs: number,
  opts: { newlyAdded: boolean; reportId: string; authOverride?: Pick<Auth, 'revokeRefreshTokens'> }
): Promise<number> {
  const active = getActiveStrikes(strikes, nowMs);
  const count = active.length;
  const nowTs = Timestamp.fromMillis(nowMs);
  const userRef = db.collection('users').doc(uid);
  const userSnap = await userRef.get();
  const userData = userSnap.data() ?? {};

  if (count === 1 && opts.newlyAdded) {
    await sendModerationNotification(db, {
      userId: uid,
      kind: 'strike',
      title: 'Предупреждение (1/3 страйк)',
      body: 'Вам выдан страйк за нарушение авторских прав. При 2 активных страйках ограничивается загрузка треков, при 3 — аккаунт блокируется.',
      relatedId: opts.reportId,
      createdAt: nowTs,
    });
  } else if (count === 2) {
    const uploadUntilTs = Timestamp.fromMillis(nowMs + 7 * DAY_MS);
    const curRestrictions = (userData.restrictions as Record<string, unknown> | undefined) ?? {};
    const curUploadMs = toMillis(curRestrictions.upload as Parameters<typeof toMillis>[0]);
    if (curUploadMs === null || curUploadMs < toMillis(uploadUntilTs)!) {
      await userRef.update({
        'restrictions.upload': uploadUntilTs,
        strikeAutoUploadRestriction: true,
      });
      await writeModerationLog(db, {
        actorId: 'system',
        action: 'user_restricted',
        targetType: 'user',
        targetId: uid,
        reportId: opts.reportId,
        before: { restrictions: curRestrictions },
        after: { restrictions: { ...curRestrictions, upload: uploadUntilTs } },
        note: 'Два активных страйка: запрет загрузки на 7 дней',
        createdAt: nowTs,
      });
      await sendModerationNotification(db, {
        userId: uid,
        kind: 'restriction',
        title: 'Ограничение загрузки (2/3 страйка)',
        body: 'Из-за двух активных страйков загрузка новых треков ограничена на 7 дней.',
        relatedId: opts.reportId,
        createdAt: nowTs,
      });
    }
  } else if (count >= 3) {
    await userRef.update({
      banned: true,
      bannedUntil: null,
      banReason: THREE_STRIKES_BAN_REASON,
      bannedBy: 'system',
      bannedByRole: 'admin',
      strikeAutoBan: true,
      status: 'banned_perm',
      banUntil: null,
      banUntilMs: null,
    });
    await safeRevokeTokens(uid, opts.authOverride);
    await hideOwnerContentOnBan(db, uid, nowTs);
    await writeModerationLog(db, {
      actorId: 'system',
      action: 'user_banned',
      targetType: 'user',
      targetId: uid,
      reportId: opts.reportId,
      before: { banned: Boolean(userData.banned) },
      after: { banned: true, bannedUntil: null, banReason: THREE_STRIKES_BAN_REASON },
      note: 'Три активных страйка за нарушение авторских прав',
      createdAt: nowTs,
    });
    await sendModerationNotification(db, {
      userId: uid,
      kind: 'ban',
      title: 'Аккаунт заблокирован (3/3 страйка)',
      body: `${THREE_STRIKES_BAN_REASON}. Вы можете подать апелляцию на странице /appeal.`,
      relatedId: opts.reportId,
      createdAt: nowTs,
    });
    await markStaleReports(db, { targetOwnerId: uid, nowMs });
  }

  return count;
}

async function recalculateAfterStrikeRevocation(
  db: Firestore,
  uid: string,
  prevUserData: Record<string, unknown>,
  activeCount: number,
  nowMs: number,
  authOverride?: Pick<Auth, 'revokeRefreshTokens'>
): Promise<void> {
  const nowTs = Timestamp.fromMillis(nowMs);
  const userRef = db.collection('users').doc(uid);

  const wasAutoBan =
    prevUserData.banned === true &&
    (prevUserData.strikeAutoBan === true || prevUserData.banReason === THREE_STRIKES_BAN_REASON);

  if (wasAutoBan && activeCount < 3) {
    await userRef.update({
      banned: false,
      bannedUntil: null,
      banReason: null,
      bannedBy: null,
      bannedByRole: null,
      strikeAutoBan: false,
      status: 'active',
      banUntil: null,
      banUntilMs: null,
    });
    await restoreOwnerContentOnUnban(db, uid);
    await writeModerationLog(db, {
      actorId: 'system',
      action: 'user_unbanned',
      targetType: 'user',
      targetId: uid,
      before: { banned: true, banReason: prevUserData.banReason ?? null },
      after: { banned: false },
      note: 'Пересчёт последствий после снятия страйка (меньше 3 активных страйков)',
      createdAt: nowTs,
    });
    void authOverride;
  }

  if (activeCount < 2 && prevUserData.strikeAutoUploadRestriction === true) {
    await userRef.update({
      'restrictions.upload': null,
      strikeAutoUploadRestriction: false,
    });
    await writeModerationLog(db, {
      actorId: 'system',
      action: 'user_unrestricted',
      targetType: 'user',
      targetId: uid,
      before: { restrictions: prevUserData.restrictions ?? null },
      after: { restrictions: { ...(prevUserData.restrictions as Record<string, unknown> | undefined), upload: null } },
      note: 'Пересчёт ограничений после снятия страйка (меньше 2 активных страйков)',
      createdAt: nowTs,
    });
  }
}
