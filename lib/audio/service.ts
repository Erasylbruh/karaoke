/**
 * Core server business logic for Audio Library endpoints (`check`, `search`, `register`, `attach`, `patch`) (Section 4).
 */
import { z } from 'zod';
import { Timestamp, type Firestore } from 'firebase-admin/firestore';
import type { PublicAsset } from './types.ts';
import {
  MAX_SEARCH_QUERY_LENGTH,
  buildAssetSearchFields,
  matchesQueryTokens,
  selectPrimaryQueryKey,
  tokenize,
} from './search.ts';
import {
  defaultStorageServerOps,
  isOwnAudioStoragePath,
  publicUrlFromStoragePath,
  type StorageServerOps,
} from './supabase-server.ts';
import { writeModerationLogInTx } from '../moderation/log.ts';

export const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

export const AUDIO_MESSAGES = {
  blockedHash: 'Этот файл ранее был удалён по жалобе на авторские права.',
  assetUnavailable: 'Этот файл временно недоступен.',
  rateLimited: 'Слишком много запросов. Попробуйте через минуту.',
} as const;

export type ServiceFailure = { ok: false; status: number; code: string; error: string };

export function serializePublicAsset(
  id: string,
  data: Record<string, unknown>,
  uid: string
): PublicAsset {
  const registeredBy = Array.isArray(data.registeredBy) ? data.registeredBy : [];
  const storagePath = typeof data.storagePath === 'string' ? data.storagePath : '';
  return {
    id,
    title: String(data.title || ''),
    artist: String(data.artist || ''),
    durationSec: typeof data.durationSec === 'number' ? data.durationSec : null,
    sizeBytes: Number(data.sizeBytes || 0),
    usageCount: Number(data.usageCount || 0),
    url: publicUrlFromStoragePath(storagePath),
    isMine: Boolean(uid) && registeredBy.includes(uid),
    isPublic: Boolean(data.isPublic),
  };
}

// ---------- 4.1 POST /api/audio/check ----------

const checkSchema = z.object({
  sha256: z.string().regex(SHA256_HEX_RE, 'Некорректный SHA-256 хеш файла'),
});

export type CheckAudioResult =
  | { ok: true; exists: false }
  | { ok: true; exists: true; asset: PublicAsset }
  | ServiceFailure;

export async function checkAudioAsset(
  db: Firestore,
  uid: string,
  rawInput: unknown
): Promise<CheckAudioResult> {
  const parsed = checkSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      ok: false,
      status: 400,
      code: 'validation',
      error: parsed.error.issues[0]?.message || 'Некорректный SHA-256',
    };
  }
  const { sha256 } = parsed.data;

  const blockedSnap = await db.collection('blockedAudioHashes').doc(sha256).get();
  if (blockedSnap.exists) {
    return { ok: false, status: 422, code: 'blocked_hash', error: AUDIO_MESSAGES.blockedHash };
  }

  const assetSnap = await db.collection('audioAssets').doc(sha256).get();
  if (!assetSnap.exists) {
    return { ok: true, exists: false };
  }

  const data = assetSnap.data()!;
  if (data.status === 'removed') {
    return { ok: false, status: 422, code: 'blocked_hash', error: AUDIO_MESSAGES.blockedHash };
  }
  if (data.status === 'restricted') {
    return { ok: false, status: 409, code: 'asset_unavailable', error: AUDIO_MESSAGES.assetUnavailable };
  }
  if (data.status === 'active') {
    const reg = Array.isArray(data.registeredBy) ? data.registeredBy : [];
    if (data.isPublic === true || reg.includes(uid)) {
      return {
        ok: true,
        exists: true,
        asset: serializePublicAsset(assetSnap.id, data, uid),
      };
    }
  }

  return { ok: true, exists: false };
}

// ---------- 4.2 GET /api/audio/search ----------

export type SearchAudioResult =
  | { ok: true; items: PublicAsset[] }
  | ServiceFailure;

export async function searchAudioAssets(
  db: Firestore,
  uid: string,
  params: { q?: string | null; scope?: string | null }
): Promise<SearchAudioResult> {
  const rawScope = params.scope ?? 'public';
  if (rawScope !== 'public' && rawScope !== 'mine') {
    return { ok: false, status: 400, code: 'validation', error: 'Недопустимый параметр scope' };
  }
  const rawQ = typeof params.q === 'string' ? params.q.trim() : '';
  if (rawQ.length > MAX_SEARCH_QUERY_LENGTH) {
    return {
      ok: false,
      status: 400,
      code: 'validation',
      error: `Поисковый запрос не должен превышать ${MAX_SEARCH_QUERY_LENGTH} символов`,
    };
  }

  const queryTokens = rawQ ? tokenize(rawQ) : [];
  if (rawQ && queryTokens.length === 0) {
    return { ok: false, status: 400, code: 'query_too_short', error: 'Введите минимум 2 символа.' };
  }

  if (rawScope === 'public') {
    if (queryTokens.length === 0) {
      const snap = await db
        .collection('audioAssets')
        .where('status', '==', 'active')
        .where('isPublic', '==', true)
        .orderBy('usageCount', 'desc')
        .limit(20)
        .get();
      return {
        ok: true,
        items: snap.docs.map((d) => serializePublicAsset(d.id, d.data(), uid)),
      };
    }

    const primaryKey = selectPrimaryQueryKey(queryTokens);
    const snap = await db
      .collection('audioAssets')
      .where('status', '==', 'active')
      .where('isPublic', '==', true)
      .where('searchKeys', 'array-contains', primaryKey)
      .orderBy('usageCount', 'desc')
      .limit(40)
      .get();

    const filtered = snap.docs
      .filter((d) => matchesQueryTokens(d.data().searchTokens, queryTokens))
      .slice(0, 20);
    return {
      ok: true,
      items: filtered.map((d) => serializePublicAsset(d.id, d.data(), uid)),
    };
  }

  const snap = await db
    .collection('audioAssets')
    .where('status', '==', 'active')
    .where('registeredBy', 'array-contains', uid)
    .orderBy('createdAt', 'desc')
    .limit(50)
    .get();

  const docs = queryTokens.length > 0
    ? snap.docs.filter((d) => matchesQueryTokens(d.data().searchTokens, queryTokens))
    : snap.docs;

  return {
    ok: true,
    items: docs.slice(0, 50).map((d) => serializePublicAsset(d.id, d.data(), uid)),
  };
}

// ---------- 4.3 POST /api/audio/register ----------

const registerSchema = z
  .object({
    storagePath: z.string().trim().min(1, 'Не указан путь файла').max(400),
    title: z.string().trim().min(1, 'Укажите название песни').max(120, 'Название не должно превышать 120 символов'),
    artist: z.string().trim().max(120, 'Имя исполнителя не должно превышать 120 символов').optional().default(''),
    durationSec: z
      .union([
        z.null(),
        z.number().int('Длительность должна быть целым числом').min(1, 'Минимум 1 секунда').max(7200, 'Максимум 7200 секунд'),
      ])
      .optional()
      .transform((v) => (v === undefined ? null : v)),
    isPublic: z.boolean().optional().default(false),
    rightsConfirmed: z.boolean().optional().default(false),
  })
  .superRefine((data, ctx) => {
    if (data.isPublic && !data.rightsConfirmed) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['rightsConfirmed'],
        message: 'Для добавления в общую библиотеку подтвердите права на файл',
      });
    }
  });

export type RegisterAudioResult =
  | { ok: true; assetId: string; url: string; deduplicated: boolean }
  | ServiceFailure;

async function safeDeleteObject(storagePath: string, ops: StorageServerOps): Promise<void> {
  try {
    const removed = await ops.removeObject(storagePath);
    if (!removed) {
      console.warn('[audio/register] failed to delete temporary object:', storagePath);
    }
  } catch (e) {
    console.warn('[audio/register] delete object threw:', storagePath, e);
  }
}

export async function registerAudioAsset(
  db: Firestore,
  uid: string,
  rawInput: unknown,
  ops: StorageServerOps = defaultStorageServerOps,
  nowMs = Date.now()
): Promise<RegisterAudioResult> {
  const parsed = registerSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      ok: false,
      status: 400,
      code: 'validation',
      error: parsed.error.issues[0]?.message || 'Некорректные данные регистрации аудио',
    };
  }
  const input = parsed.data;

  if (!isOwnAudioStoragePath(input.storagePath, uid)) {
    return { ok: false, status: 403, code: 'forbidden', error: 'Недопустимый путь к аудиофайлу' };
  }

  const hashed = await ops.streamHash(input.storagePath);
  if (!hashed.ok) {
    return hashed;
  }

  const { sha256, sizeBytes, mimeType } = hashed;
  const nowTs = Timestamp.fromMillis(nowMs);

  try {
    const blockedSnap = await db.collection('blockedAudioHashes').doc(sha256).get();
    if (blockedSnap.exists) {
      await safeDeleteObject(input.storagePath, ops);
      return { ok: false, status: 422, code: 'blocked_hash', error: AUDIO_MESSAGES.blockedHash };
    }

    const assetRef = db.collection('audioAssets').doc(sha256);
    const blockedRef = db.collection('blockedAudioHashes').doc(sha256);
    const { searchTokens, searchKeys } = buildAssetSearchFields(input.title, input.artist);

    const txOutcome = await db.runTransaction(async (tx) => {
      const [bSnap, aSnap] = await Promise.all([tx.get(blockedRef), tx.get(assetRef)]);
      if (bSnap.exists) {
        return { kind: 'blocked' as const };
      }

      if (!aSnap.exists) {
        tx.set(assetRef, {
          sha256,
          storagePath: input.storagePath,
          sizeBytes,
          mimeType,
          durationSec: input.durationSec,
          title: input.title,
          artist: input.artist,
          searchTokens,
          searchKeys,
          uploaderId: uid,
          registeredBy: [uid],
          isPublic: input.isPublic,
          publicConsentAt: input.isPublic ? nowTs : null,
          status: 'active',
          restrictedReportIds: [],
          staffRestricted: false,
          removedAt: null,
          removedReason: null,
          usageCount: 0,
          zeroSince: nowTs,
          lastRecountAt: nowTs,
          createdAt: nowTs,
          updatedAt: nowTs,
        });
        return { kind: 'created' as const, canonicalPath: input.storagePath };
      }

      const existing = aSnap.data()!;
      if (existing.status === 'removed') {
        return { kind: 'blocked' as const };
      }
      if (existing.status === 'restricted') {
        return { kind: 'restricted' as const };
      }

      const existingReg = Array.isArray(existing.registeredBy) ? existing.registeredBy : [];
      if (!existingReg.includes(uid) && existingReg.length < 200) {
        tx.update(assetRef, {
          registeredBy: [...existingReg, uid],
          updatedAt: nowTs,
        });
      }

      return {
        kind: 'deduplicated' as const,
        canonicalPath: String(existing.storagePath || input.storagePath),
      };
    });

    if (txOutcome.kind === 'blocked') {
      await safeDeleteObject(input.storagePath, ops);
      return { ok: false, status: 422, code: 'blocked_hash', error: AUDIO_MESSAGES.blockedHash };
    }
    if (txOutcome.kind === 'restricted') {
      await safeDeleteObject(input.storagePath, ops);
      return { ok: false, status: 409, code: 'asset_unavailable', error: AUDIO_MESSAGES.assetUnavailable };
    }

    if (txOutcome.kind === 'deduplicated' && txOutcome.canonicalPath !== input.storagePath) {
      await safeDeleteObject(input.storagePath, ops);
    }

    return {
      ok: true,
      assetId: sha256,
      url: publicUrlFromStoragePath(txOutcome.canonicalPath),
      deduplicated: txOutcome.kind === 'deduplicated',
    };
  } catch (err) {
    await safeDeleteObject(input.storagePath, ops);
    throw err;
  }
}

// ---------- 4.4 POST /api/audio/attach ----------

const attachSchema = z.object({
  karaokeId: z.string().trim().min(1, 'Укажите karaokeId').max(200),
  audioAssetId: z.string().regex(SHA256_HEX_RE, 'Некорректный audioAssetId'),
});

export type AttachAudioResult =
  | { ok: true; audioUrl: string }
  | ServiceFailure;

export async function attachAudioAsset(
  db: Firestore,
  uid: string,
  rawInput: unknown,
  nowMs = Date.now()
): Promise<AttachAudioResult> {
  const parsed = attachSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      ok: false,
      status: 400,
      code: 'validation',
      error: parsed.error.issues[0]?.message || 'Некорректные параметры',
    };
  }
  const { karaokeId, audioAssetId } = parsed.data;
  const nowTs = Timestamp.fromMillis(nowMs);

  const karaokeRef = db.collection('karaokes').doc(karaokeId);
  const newAssetRef = db.collection('audioAssets').doc(audioAssetId);

  return db.runTransaction(async (tx): Promise<AttachAudioResult> => {
    const [kSnap, newSnap] = await Promise.all([tx.get(karaokeRef), tx.get(newAssetRef)]);
    if (!kSnap.exists) {
      return { ok: false, status: 404, code: 'not_found', error: 'Караоке не найдено' };
    }
    const karaoke = kSnap.data()!;
    if (karaoke.authorId !== uid) {
      return { ok: false, status: 403, code: 'forbidden', error: 'Недостаточно прав' };
    }

    if (!newSnap.exists) {
      return { ok: false, status: 404, code: 'not_found', error: 'Аудиофайл не найден' };
    }
    const newAsset = newSnap.data()!;
    const reg = Array.isArray(newAsset.registeredBy) ? newAsset.registeredBy : [];
    if (newAsset.isPublic !== true && !reg.includes(uid)) {
      return { ok: false, status: 404, code: 'not_found', error: 'Аудиофайл не найден' };
    }

    if (newAsset.status === 'removed') {
      return { ok: false, status: 422, code: 'blocked_hash', error: AUDIO_MESSAGES.blockedHash };
    }
    if (newAsset.status !== 'active') {
      return { ok: false, status: 409, code: 'asset_unavailable', error: AUDIO_MESSAGES.assetUnavailable };
    }

    const nextUrl = publicUrlFromStoragePath(String(newAsset.storagePath || ''));

    if (karaoke.audioAssetId === audioAssetId) {
      return { ok: true, audioUrl: nextUrl };
    }

    const oldAssetId =
      typeof karaoke.audioAssetId === 'string' && karaoke.audioAssetId && karaoke.audioAssetId !== audioAssetId
        ? karaoke.audioAssetId
        : null;
    const oldAssetRef = oldAssetId ? db.collection('audioAssets').doc(oldAssetId) : null;
    const oldSnap = oldAssetRef ? await tx.get(oldAssetRef) : null;

    if (oldAssetRef && oldSnap && oldSnap.exists) {
      const prevCount = Number(oldSnap.data()!.usageCount || 0);
      const nextCount = Math.max(0, prevCount - 1);
      const patch: Record<string, unknown> = {
        usageCount: nextCount,
        updatedAt: nowTs,
      };
      if (nextCount === 0) {
        patch.zeroSince = oldSnap.data()!.zeroSince ?? nowTs;
      }
      tx.update(oldAssetRef, patch);
    }

    const newUsage = Number(newAsset.usageCount || 0) + 1;
    tx.update(newAssetRef, {
      usageCount: newUsage,
      zeroSince: null,
      updatedAt: nowTs,
    });

    const karaokePatch: Record<string, unknown> = {
      audioAssetId,
      audioSha256: String(newAsset.sha256 || audioAssetId),
      audioUrl: nextUrl,
    };

    if (
      karaoke.visibility === 'restricted' &&
      typeof karaoke.restrictedReason === 'string' &&
      karaoke.restrictedReason.startsWith('audio_removed:')
    ) {
      const restoredVis = karaoke.visibilityBeforeRestriction || 'public';
      karaokePatch.visibility = restoredVis;
      karaokePatch.restrictedReason = null;
      karaokePatch.visibilityBeforeRestriction = null;
      writeModerationLogInTx(tx, db, {
        actorId: uid,
        action: 'content_restored',
        targetType: 'karaoke',
        targetId: karaokeId,
        before: { visibility: 'restricted', restrictedReason: karaoke.restrictedReason },
        after: { visibility: restoredVis, audioAssetId },
        note: 'audio replaced',
        createdAt: nowTs,
      });
    }

    tx.update(karaokeRef, karaokePatch);
    return { ok: true, audioUrl: nextUrl };
  });
}

// ---------- 4.6 PATCH /api/audio/[id] ----------

const patchSchema = z.object({
  title: z.string().trim().min(1, 'Укажите название песни').max(120, 'Название не должно превышать 120 символов').optional(),
  artist: z.string().trim().max(120, 'Имя исполнителя не должно превышать 120 символов').optional(),
  isPublic: z.boolean().optional(),
  rightsConfirmed: z.boolean().optional(),
});

export type PatchAudioResult =
  | { ok: true; asset: PublicAsset }
  | ServiceFailure;

export async function patchAudioAsset(
  db: Firestore,
  uid: string,
  assetId: string,
  rawInput: unknown,
  nowMs = Date.now()
): Promise<PatchAudioResult> {
  if (!SHA256_HEX_RE.test(assetId)) {
    return { ok: false, status: 400, code: 'validation', error: 'Некорректный ID файла' };
  }
  const parsed = patchSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      ok: false,
      status: 400,
      code: 'validation',
      error: parsed.error.issues[0]?.message || 'Некорректные данные',
    };
  }
  const input = parsed.data;
  if (input.title === undefined && input.artist === undefined && input.isPublic === undefined) {
    return { ok: false, status: 400, code: 'validation', error: 'Нет полей для обновления' };
  }

  const assetRef = db.collection('audioAssets').doc(assetId);
  const nowTs = Timestamp.fromMillis(nowMs);

  return db.runTransaction(async (tx): Promise<PatchAudioResult> => {
    const snap = await tx.get(assetRef);
    if (!snap.exists) {
      return { ok: false, status: 404, code: 'not_found', error: 'Аудиофайл не найден' };
    }
    const existing = snap.data()!;
    if (existing.uploaderId !== uid) {
      return { ok: false, status: 403, code: 'forbidden', error: 'Редактировать метаданные может только автор загрузки' };
    }
    if (existing.status !== 'active') {
      return { ok: false, status: 409, code: 'asset_unavailable', error: AUDIO_MESSAGES.assetUnavailable };
    }

    const patch: Record<string, unknown> = { updatedAt: nowTs };
    const nextTitle = input.title !== undefined ? input.title : String(existing.title || '');
    const nextArtist = input.artist !== undefined ? input.artist : String(existing.artist || '');

    if (input.title !== undefined || input.artist !== undefined) {
      const { searchTokens, searchKeys } = buildAssetSearchFields(nextTitle, nextArtist);
      patch.title = nextTitle;
      patch.artist = nextArtist;
      patch.searchTokens = searchTokens;
      patch.searchKeys = searchKeys;
    }

    if (input.isPublic !== undefined) {
      if (input.isPublic === true && existing.isPublic !== true) {
        if (input.rightsConfirmed !== true) {
          return {
            ok: false,
            status: 400,
            code: 'validation',
            error: 'Для публикации в общую библиотеку подтвердите права на файл',
          };
        }
        patch.publicConsentAt = nowTs;
      }
      patch.isPublic = input.isPublic;
    }

    tx.update(assetRef, patch);
    const merged = { ...existing, ...patch };
    return {
      ok: true,
      asset: serializePublicAsset(snap.id, merged, uid),
    };
  });
}
