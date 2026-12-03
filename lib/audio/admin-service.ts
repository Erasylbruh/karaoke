/**
 * Admin / moderator service helpers for `/api/admin/audio` and `/api/admin/audio/[id]/action` (Section 4.7).
 */
import { z } from 'zod';
import { Timestamp, type Firestore } from 'firebase-admin/firestore';
import { recomputeAssetStatus, type AdminAudioAssetItem, type AudioAssetStatus } from './types.ts';
import { SHA256_HEX_RE, type ServiceFailure } from './service.ts';
import { onCopyrightRemoval } from './moderation-hooks.ts';
import { publicUrlFromStoragePath, type StorageServerOps } from './supabase-server.ts';
import { toIso } from '../moderation/time.ts';
import { writeModerationLog } from '../moderation/log.ts';

export function serializeAdminAudioAsset(
  id: string,
  data: Record<string, unknown>,
  uid: string
): AdminAudioAssetItem {
  const registeredBy = Array.isArray(data.registeredBy) ? data.registeredBy : [];
  const restrictedReportIds = Array.isArray(data.restrictedReportIds) ? data.restrictedReportIds.map(String) : [];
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
    uploaderId: typeof data.uploaderId === 'string' && data.uploaderId ? data.uploaderId : null,
    status: (data.status as AudioAssetStatus) || 'active',
    staffRestricted: Boolean(data.staffRestricted),
    restrictedReportIds,
    removedReason: typeof data.removedReason === 'string' ? data.removedReason : null,
    createdAt: toIso(data.createdAt as Parameters<typeof toIso>[0]),
  };
}

export async function listAdminAudioAssets(
  db: Firestore,
  uid: string,
  params: { status?: string | null; id?: string | null }
): Promise<{ ok: true; items: AdminAudioAssetItem[] } | ServiceFailure> {
  const cleanId = params.id?.trim().toLowerCase() || '';
  if (cleanId) {
    if (!SHA256_HEX_RE.test(cleanId)) {
      return { ok: true, items: [] };
    }
    const snap = await db.collection('audioAssets').doc(cleanId).get();
    if (!snap.exists) {
      return { ok: true, items: [] };
    }
    return {
      ok: true,
      items: [serializeAdminAudioAsset(snap.id, snap.data()!, uid)],
    };
  }

  const rawStatus = params.status?.trim() || 'all';
  if (rawStatus !== 'all' && rawStatus !== 'restricted' && rawStatus !== 'removed') {
    return { ok: false, status: 400, code: 'validation', error: 'Недопустимый фильтр status' };
  }

  const snap =
    rawStatus === 'all'
      ? await db.collection('audioAssets').orderBy('createdAt', 'desc').limit(50).get()
      : await db
          .collection('audioAssets')
          .where('status', '==', rawStatus)
          .orderBy('createdAt', 'desc')
          .limit(50)
          .get();

  return {
    ok: true,
    items: snap.docs.map((d) => serializeAdminAudioAsset(d.id, d.data(), uid)),
  };
}

const adminAudioActionSchema = z
  .object({
    action: z.enum(['restrict', 'restore', 'remove']),
    note: z.string().trim().max(1000).optional(),
  })
  .superRefine((data, ctx) => {
    if (data.action === 'remove' && !data.note?.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['note'],
        message: 'Для удаления файла укажите причину (note)',
      });
    }
  });

export async function executeAdminAudioAction(
  db: Firestore,
  actorUid: string,
  assetId: string,
  rawInput: unknown,
  ops?: StorageServerOps,
  nowMs = Date.now()
): Promise<{ ok: true; status: AudioAssetStatus } | ServiceFailure> {
  if (!SHA256_HEX_RE.test(assetId)) {
    return { ok: false, status: 400, code: 'validation', error: 'Некорректный ID аудиофайла' };
  }
  const parsed = adminAudioActionSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      ok: false,
      status: 400,
      code: 'validation',
      error: parsed.error.issues[0]?.message || 'Некорректное действие',
    };
  }
  const { action, note } = parsed.data;
  const nowTs = Timestamp.fromMillis(nowMs);
  const assetRef = db.collection('audioAssets').doc(assetId);

  if (action === 'remove') {
    const res = await onCopyrightRemoval(db, {
      assetId,
      reportId: null,
      actorId: actorUid,
      note: note!.trim(),
      ops,
      nowMs,
    });
    if (!res.ok) {
      return { ok: false, status: 404, code: 'not_found', error: 'Аудиофайл не найден' };
    }
    return { ok: true, status: 'removed' };
  }

  return db.runTransaction(async (tx): Promise<{ ok: true; status: AudioAssetStatus } | ServiceFailure> => {
    const snap = await tx.get(assetRef);
    if (!snap.exists) {
      return { ok: false, status: 404, code: 'not_found', error: 'Аудиофайл не найден' };
    }
    const existing = snap.data()!;
    if (existing.status === 'removed') {
      return { ok: false, status: 409, code: 'asset_unavailable', error: 'Удалённый файл нельзя изменить' };
    }

    const nextStaffRestricted = action === 'restrict';
    const nextStatus = recomputeAssetStatus({
      status: existing.status,
      restrictedReportIds: existing.restrictedReportIds,
      staffRestricted: nextStaffRestricted,
    });

    tx.update(assetRef, {
      staffRestricted: nextStaffRestricted,
      status: nextStatus,
      updatedAt: nowTs,
    });

    return { ok: true, status: nextStatus };
  }).then(async (txRes) => {
    if (!txRes.ok) return txRes;
    await writeModerationLog(db, {
      actorId: actorUid,
      action: action === 'restrict' ? 'audio_asset_restricted' : 'audio_asset_restored',
      targetType: 'audio_asset',
      targetId: assetId,
      reportId: null,
      before: { staffRestricted: action !== 'restrict' },
      after: { staffRestricted: action === 'restrict', status: txRes.status },
      note: note?.trim() || null,
      createdAt: nowTs,
    });
    return txRes;
  });
}
