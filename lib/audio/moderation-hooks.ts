/**
 * Moderation integration hooks for shared `audioAssets` (Section 6).
 */
import { Timestamp, type Firestore } from 'firebase-admin/firestore';
import { recomputeAssetStatus } from './types.ts';
import { defaultStorageServerOps, type StorageServerOps } from './supabase-server.ts';
import { writeModerationLog } from '../moderation/log.ts';
import { sendModerationNotification } from '../moderation/notifications.ts';

export const COPYRIGHT_REMOVED_NOTIFICATION_TITLE = 'Аудиофайл удалён';
export const APPEAL_AUDIO_REMOVED_NOTICE =
  'Апелляция принята, но аудиофайл уже удалён с сервера. Загрузите его заново или выберите другой в редакторе.';

/**
 * 6.1: Links `reports/{reportId}.audioAssetId`, adds reportId to asset `restrictedReportIds`,
 * recomputes status -> `restricted`, and logs `audio_asset_restricted`.
 */
export async function onCopyrightClaimFiled(
  db: Firestore,
  params: { reportId: string; karaokeId: string; nowMs?: number }
): Promise<{ applied: boolean; assetId: string | null }> {
  const nowTs = Timestamp.fromMillis(params.nowMs ?? Date.now());
  const karaokeRef = db.collection('karaokes').doc(params.karaokeId);
  const reportRef = db.collection('reports').doc(params.reportId);

  return db.runTransaction(async (tx) => {
    const kSnap = await tx.get(karaokeRef);
    if (!kSnap.exists) return { applied: false, assetId: null };
    const k = kSnap.data()!;
    const assetId = typeof k.audioAssetId === 'string' && k.audioAssetId ? k.audioAssetId : null;
    if (!assetId) return { applied: false, assetId: null };

    const assetRef = db.collection('audioAssets').doc(assetId);
    const [rSnap, aSnap] = await Promise.all([tx.get(reportRef), tx.get(assetRef)]);
    if (rSnap.exists) {
      tx.update(reportRef, { audioAssetId: assetId });
    }
    if (!aSnap.exists) return { applied: false, assetId };

    const asset = aSnap.data()!;
    if (asset.status === 'removed') {
      return { applied: false, assetId };
    }

    const prevStatus = String(asset.status || 'active');
    const prevIds = Array.isArray(asset.restrictedReportIds) ? asset.restrictedReportIds.map(String) : [];
    const nextIds = prevIds.includes(params.reportId) ? prevIds : [...prevIds, params.reportId];
    const nextStatus = recomputeAssetStatus({
      status: asset.status,
      restrictedReportIds: nextIds,
      staffRestricted: asset.staffRestricted,
    });

    tx.update(assetRef, {
      restrictedReportIds: nextIds,
      status: nextStatus,
      updatedAt: nowTs,
    });

    const logRef = db.collection('moderationLog').doc();
    tx.set(logRef, {
      actorId: 'system',
      action: 'audio_asset_restricted',
      targetType: 'audio_asset',
      targetId: assetId,
      reportId: params.reportId,
      before: { status: prevStatus, restrictedReportIds: prevIds },
      after: { status: nextStatus, restrictedReportIds: nextIds },
      note: 'Автоматическое ограничение актива при жалобе на авторские права',
      createdAt: nowTs,
    });

    return { applied: true, assetId };
  });
}

/**
 * 6.2: Removes the audio file from Supabase, marks asset `removed`, ensures `blockedAudioHashes/{sha256}`,
 * hides all non-removed/non-restricted tracks using it in batches of 400 with notifications, and logs `audio_asset_removed`.
 */
export async function onCopyrightRemoval(
  db: Firestore,
  params: {
    assetId: string;
    reportId: string | null;
    actorId: string;
    note?: string | null;
    ops?: StorageServerOps;
    nowMs?: number;
  }
): Promise<{ ok: boolean; alreadyRemoved?: boolean; hiddenKaraokes: number }> {
  const ops = params.ops ?? defaultStorageServerOps;
  const nowTs = Timestamp.fromMillis(params.nowMs ?? Date.now());
  const assetRef = db.collection('audioAssets').doc(params.assetId);
  const assetSnap = await assetRef.get();
  if (!assetSnap.exists) {
    return { ok: false, hiddenKaraokes: 0 };
  }

  const asset = assetSnap.data()!;
  const sha256 = String(asset.sha256 || params.assetId);
  const blockedRef = db.collection('blockedAudioHashes').doc(sha256);
  const blockedSnap = await blockedRef.get();

  if (asset.status === 'removed') {
    if (!blockedSnap.exists) {
      await blockedRef.set({
        sha256,
        reportId: params.reportId ?? null,
        createdAt: nowTs,
      });
    }
    return { ok: true, alreadyRemoved: true, hiddenKaraokes: 0 };
  }

  const prevStatus = String(asset.status || 'active');
  const reason = params.note?.trim() || (params.reportId ? `copyright_claim:${params.reportId}` : 'moderation:removed');

  await assetRef.update({
    status: 'removed',
    removedAt: nowTs,
    removedReason: reason,
    updatedAt: nowTs,
  });

  const storagePath = typeof asset.storagePath === 'string' ? asset.storagePath : '';
  if (storagePath) {
    try {
      const removed = await ops.removeObject(storagePath);
      if (!removed) {
        console.warn('[audio/onCopyrightRemoval] Supabase delete failed for:', storagePath);
      }
    } catch (e) {
      console.warn('[audio/onCopyrightRemoval] Supabase delete threw:', storagePath, e);
    }
  }

  if (!blockedSnap.exists) {
    await blockedRef.set({
      sha256,
      reportId: params.reportId ?? null,
      createdAt: nowTs,
    });
  }

  const linkedSnap = await db.collection('karaokes').where('audioAssetId', '==', params.assetId).get();
  const toRestrict = linkedSnap.docs.filter((docSnap) => {
    const d = docSnap.data();
    return d.visibility !== 'removed' && d.visibility !== 'restricted';
  });

  const restrictedReason = `audio_removed:${params.assetId}`;
  for (let i = 0; i < toRestrict.length; i += 400) {
    const chunk = toRestrict.slice(i, i + 400);
    const batch = db.batch();
    for (const docSnap of chunk) {
      const d = docSnap.data();
      const curVis = d.visibility === 'unlisted' || d.visibility === 'private' || d.visibility === 'public'
        ? d.visibility
        : (d.visibilityBeforeRestriction ?? 'public');
      batch.update(docSnap.ref, {
        visibilityBeforeRestriction: curVis,
        visibility: 'restricted',
        restrictedReason,
      });
    }
    await batch.commit();
  }

  for (const docSnap of toRestrict) {
    const d = docSnap.data();
    const ownerUid = typeof d.authorId === 'string' ? d.authorId : '';
    if (!ownerUid) continue;
    await sendModerationNotification(db, {
      userId: ownerUid,
      kind: 'restriction',
      title: COPYRIGHT_REMOVED_NOTIFICATION_TITLE,
      body: `Аудиофайл вашего караоке «${d.title || 'Без названия'}» удалён по жалобе на авторские права. Выберите другой файл в редакторе, чтобы вернуть караоке в каталог.`,
      relatedId: docSnap.id,
      createdAt: nowTs,
    });
  }

  await writeModerationLog(db, {
    actorId: params.actorId,
    action: 'audio_asset_removed',
    targetType: 'audio_asset',
    targetId: params.assetId,
    reportId: params.reportId,
    before: { status: prevStatus },
    after: { status: 'removed', hiddenKaraokes: toRestrict.length },
    note: reason,
    createdAt: nowTs,
  });

  return { ok: true, hiddenKaraokes: toRestrict.length };
}

/**
 * 6.3: Clears a copyright claim from `audioAssets/{assetId}.restrictedReportIds` when resolved/rejected/stale
 * without `content_removed`; restores `active` only when no claims or staff restriction remain.
 */
export async function onCopyrightClaimCleared(
  db: Firestore,
  params: { reportId: string; nowMs?: number }
): Promise<{ restored: boolean; assetId: string | null }> {
  const reportSnap = await db.collection('reports').doc(params.reportId).get();
  if (!reportSnap.exists) return { restored: false, assetId: null };
  const report = reportSnap.data()!;
  const assetId = typeof report.audioAssetId === 'string' && report.audioAssetId ? report.audioAssetId : null;
  if (!assetId) return { restored: false, assetId: null };

  const nowTs = Timestamp.fromMillis(params.nowMs ?? Date.now());
  const assetRef = db.collection('audioAssets').doc(assetId);

  return db.runTransaction(async (tx) => {
    const aSnap = await tx.get(assetRef);
    if (!aSnap.exists) return { restored: false, assetId };
    const asset = aSnap.data()!;
    if (asset.status === 'removed') {
      return { restored: false, assetId };
    }

    const prevStatus = String(asset.status || 'active');
    const prevIds = Array.isArray(asset.restrictedReportIds) ? asset.restrictedReportIds.map(String) : [];
    const nextIds = prevIds.filter((id) => id !== params.reportId);
    const nextStatus = recomputeAssetStatus({
      status: asset.status,
      restrictedReportIds: nextIds,
      staffRestricted: asset.staffRestricted,
    });

    tx.update(assetRef, {
      restrictedReportIds: nextIds,
      status: nextStatus,
      updatedAt: nowTs,
    });

    const becameActive = prevStatus !== 'active' && nextStatus === 'active';
    if (becameActive) {
      const logRef = db.collection('moderationLog').doc();
      tx.set(logRef, {
        actorId: 'system',
        action: 'audio_asset_restored',
        targetType: 'audio_asset',
        targetId: assetId,
        reportId: params.reportId,
        before: { status: prevStatus, restrictedReportIds: prevIds },
        after: { status: nextStatus, restrictedReportIds: nextIds },
        note: 'Снятие ограничения актива после закрытия жалобы',
        createdAt: nowTs,
      });
    }

    return { restored: becameActive, assetId };
  });
}

/**
 * 6.4: Runs on accepted appeal reverting a copyright removal: deletes `blockedAudioHashes/{sha256}`
 * if linked to this report, leaves asset `removed`, keeps track restricted with `audio_removed:${assetId}`
 * while preserving `visibilityBeforeRestriction`, and returns notification suffix.
 */
export async function onCopyrightRemovalReverted(
  db: Firestore,
  params: { reportId: string; nowMs?: number }
): Promise<{ reverted: boolean; assetId: string | null; notificationSuffix?: string }> {
  const reportSnap = await db.collection('reports').doc(params.reportId).get();
  if (!reportSnap.exists) return { reverted: false, assetId: null };
  const report = reportSnap.data()!;
  let assetId = typeof report.audioAssetId === 'string' && report.audioAssetId ? report.audioAssetId : null;
  if (!assetId && report.targetType === 'karaoke' && report.targetId) {
    const kSnap = await db.collection('karaokes').doc(String(report.targetId)).get();
    const kAsset = kSnap.exists ? kSnap.data()?.audioAssetId : null;
    if (typeof kAsset === 'string' && kAsset) {
      const aSnap = await db.collection('audioAssets').doc(kAsset).get();
      if (aSnap.exists && aSnap.data()?.status === 'removed') {
        assetId = kAsset;
      }
    }
  }
  if (!assetId) return { reverted: false, assetId: null };

  const blockedRef = db.collection('blockedAudioHashes').doc(assetId);
  const blockedSnap = await blockedRef.get();
  if (blockedSnap.exists && blockedSnap.data()?.reportId === params.reportId) {
    await blockedRef.delete();
  }

  const targetId = typeof report.targetId === 'string' ? report.targetId : '';
  if (targetId) {
    const trackRef = db.collection('karaokes').doc(targetId);
    const trackSnap = await trackRef.get();
    if (trackSnap.exists) {
      const t = trackSnap.data()!;
      const curVis =
        t.visibilityBeforeRestriction ??
        (t.visibility === 'unlisted' || t.visibility === 'private' || t.visibility === 'public'
          ? t.visibility
          : 'public');
      await trackRef.update({
        visibility: 'restricted',
        visibilityBeforeRestriction: curVis,
        restrictedReason: `audio_removed:${assetId}`,
        status: 'active',
      });
    }
  }

  return {
    reverted: true,
    assetId,
    notificationSuffix: APPEAL_AUDIO_REMOVED_NOTICE,
  };
}
