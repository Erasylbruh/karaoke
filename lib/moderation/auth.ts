/**
 * Server-side request authentication, ban checks and role guards (admin / moderator / staff).
 *
 * Always checks `verifyIdToken(token, true)` (checkRevoked) AND reads `users/{uid}` from Firestore
 * so bans take effect immediately even before an already-issued ID token expires.
 */
import { Timestamp, type Firestore } from 'firebase-admin/firestore';
import type { Auth } from 'firebase-admin/auth';
import { getAdminAuth, getAdminDb, hasAdminConfig } from '../firebase/admin.ts';
import type { User, UserRole } from '../types.ts';
import { toMillis } from './time.ts';

export interface AuthContext {
  uid: string;
  email: string | null;
  emailVerified: boolean;
  role: UserRole;
  banned: boolean;
  banReason: string | null;
  bannedUntilMs: number | null;
  user: Record<string, unknown>;
}

export type AuthOutcome =
  | { ok: true; ctx: AuthContext }
  | { ok: false; status: number; code: string; error: string };

export interface AuthDeps {
  auth: Pick<Auth, 'verifyIdToken'>;
  db: Firestore;
  nowMs?: () => number;
}

export function extractBearerToken(request: Request): string {
  const header = request.headers.get('authorization') || '';
  return header.startsWith('Bearer ') ? header.slice(7).trim() : '';
}

export function isUserRecordBanned(userData: Record<string, unknown>, nowMs: number): {
  banned: boolean;
  expired: boolean;
  untilMs: number | null;
  reason: string | null;
} {
  const reason = typeof userData.banReason === 'string' && userData.banReason.trim() ? userData.banReason.trim() : null;
  if (userData.banned === true) {
    const untilMs = toMillis(userData.bannedUntil as Parameters<typeof toMillis>[0]);
    if (untilMs !== null && untilMs <= nowMs) {
      return { banned: false, expired: true, untilMs, reason };
    }
    return { banned: true, expired: false, untilMs, reason };
  }
  const status = typeof userData.status === 'string' ? userData.status : 'active';
  if (status === 'banned_perm') {
    return { banned: true, expired: false, untilMs: null, reason };
  }
  if (status === 'banned_temp') {
    const untilMs =
      typeof userData.banUntilMs === 'number'
        ? userData.banUntilMs
        : toMillis(userData.banUntil as Parameters<typeof toMillis>[0]);
    if (untilMs !== null && untilMs <= nowMs) {
      return { banned: false, expired: true, untilMs, reason };
    }
    return { banned: true, expired: false, untilMs, reason };
  }
  return { banned: false, expired: false, untilMs: null, reason };
}

/** Lazily clears an expired temporary ban and restores tracks/comments hidden by `owner_banned`. */
export async function clearExpiredBanIfNeeded(db: Firestore, uid: string, nowMs: number): Promise<void> {
  const userRef = db.collection('users').doc(uid);
  const snap = await userRef.get();
  if (!snap.exists) return;
  const data = snap.data() as Record<string, unknown>;
  const check = isUserRecordBanned(data, nowMs);
  if (!check.expired) return;

  await userRef.update({
    banned: false,
    banReason: null,
    bannedUntil: null,
    bannedBy: null,
    bannedByRole: null,
    status: 'active',
    banUntil: null,
    banUntilMs: null,
  });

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
    await docSnap.ref.update({
      visibility: 'public',
      hiddenByBan: false,
    });
  }

  await db.collection('moderationLog').add({
    actorId: 'system',
    action: 'user_unbanned',
    targetType: 'user',
    targetId: uid,
    reportId: null,
    before: { banned: true, bannedUntil: data.bannedUntil ?? null },
    after: { banned: false, bannedUntil: null },
    note: 'Срок временной блокировки истёк',
    createdAt: Timestamp.fromMillis(nowMs),
  });
}

export async function authenticateRequest(
  request: Request,
  options: { allowBanned?: boolean; requireVerifiedEmail?: boolean; requireUploadAllowed?: boolean; deps?: AuthDeps } = {}
): Promise<AuthOutcome> {
  const token = extractBearerToken(request);
  if (!token) {
    return { ok: false, status: 401, code: 'unauthenticated', error: 'Требуется вход в аккаунт' };
  }

  let auth: Pick<Auth, 'verifyIdToken'>;
  let db: Firestore;
  if (options.deps) {
    auth = options.deps.auth;
    db = options.deps.db;
  } else {
    if (!hasAdminConfig()) {
      return {
        ok: false,
        status: 503,
        code: 'admin_not_configured',
        error: 'Серверная модерация не настроена (отсутствует ключ Firebase Admin)',
      };
    }
    auth = getAdminAuth();
    db = getAdminDb();
  }

  let decoded: { uid: string; email?: string; email_verified?: boolean };
  try {
    decoded = await auth.verifyIdToken(token, true);
  } catch (e) {
    const code = String((e as { code?: string })?.code ?? '');
    if (code.includes('revoked')) {
      return { ok: false, status: 401, code: 'token_revoked', error: 'Сессия отозвана. Войдите снова.' };
    }
    return { ok: false, status: 401, code: 'invalid_token', error: 'Сессия устарела: выйдите и войдите снова' };
  }

  const nowMs = options.deps?.nowMs ? options.deps.nowMs() : Date.now();
  const userSnap = await db.collection('users').doc(decoded.uid).get();
  const userData = (userSnap.exists ? userSnap.data() : {}) as Record<string, unknown>;

  let banCheck = isUserRecordBanned(userData, nowMs);
  if (banCheck.expired) {
    await clearExpiredBanIfNeeded(db, decoded.uid, nowMs);
    const refreshed = await db.collection('users').doc(decoded.uid).get();
    const nextData = (refreshed.exists ? refreshed.data() : {}) as Record<string, unknown>;
    banCheck = isUserRecordBanned(nextData, nowMs);
  }

  if (banCheck.banned && !options.allowBanned) {
    return {
      ok: false,
      status: 403,
      code: 'banned',
      error: banCheck.reason ? `Аккаунт заблокирован: ${banCheck.reason}` : 'Аккаунт заблокирован',
    };
  }

  const emailVerified = decoded.email_verified === true;
  if (options.requireVerifiedEmail && !emailVerified) {
    return {
      ok: false,
      status: 403,
      code: 'email_unverified',
      error: 'Подтвердите email по ссылке из письма, чтобы выполнить это действие',
    };
  }

  if (options.requireUploadAllowed) {
    const restrictions = userData.restrictions as { upload?: unknown } | undefined;
    const uploadUntilMs = toMillis(restrictions?.upload as Parameters<typeof toMillis>[0]);
    if (uploadUntilMs !== null && uploadUntilMs > nowMs) {
      return {
        ok: false,
        status: 403,
        code: 'forbidden',
        error: `Загрузка файлов ограничена до ${new Date(uploadUntilMs).toLocaleDateString('ru-RU')}`,
      };
    }
  }

  const rawRole = userData.role;
  const role: UserRole = rawRole === 'admin' || rawRole === 'moderator' ? rawRole : 'user';

  return {
    ok: true,
    ctx: {
      uid: decoded.uid,
      email: decoded.email ?? null,
      emailVerified,
      role,
      banned: banCheck.banned,
      banReason: banCheck.reason,
      bannedUntilMs: banCheck.untilMs,
      user: { ...(userData as Partial<User>), id: decoded.uid },
    },
  };
}

export async function requireStaff(request: Request, deps?: AuthDeps): Promise<AuthOutcome> {
  const res = await authenticateRequest(request, { deps });
  if (!res.ok) return res;
  if (res.ctx.role !== 'admin' && res.ctx.role !== 'moderator') {
    return { ok: false, status: 403, code: 'forbidden', error: 'Нужны права модератора или администратора' };
  }
  return res;
}

export async function requireAdmin(request: Request, deps?: AuthDeps): Promise<AuthOutcome> {
  const res = await authenticateRequest(request, { deps });
  if (!res.ok) return res;
  if (res.ctx.role !== 'admin') {
    return { ok: false, status: 403, code: 'forbidden', error: 'Нужны права администратора' };
  }
  return res;
}

export function authErrorResponse(outcome: Extract<AuthOutcome, { ok: false }>): Response {
  return Response.json({ error: outcome.error, code: outcome.code }, { status: outcome.status });
}
