/**
 * Unified report status transition wrapper (`transitionReport`) preserving existing moderation behavior
 * while invoking Audio Library moderation hooks (Section 6.0).
 */
import { Timestamp, type Firestore } from 'firebase-admin/firestore';
import { type ModerationLogAction, type ReportResolution, type ReportStatus } from './status.ts';
import type { ReportTargetType } from './reasons.ts';
import { writeModerationLog } from './log.ts';
import { onCopyrightClaimCleared, onCopyrightRemoval } from '../audio/moderation-hooks.ts';

export interface TransitionReportParams {
  reportId: string;
  reportData: Record<string, unknown>;
  nextStatus: ReportStatus;
  resolution?: ReportResolution | null;
  moderatorId?: string | null;
  moderatorNote?: string | null;
  logAction: Extract<ModerationLogAction, 'report_status_changed' | 'report_marked_stale'>;
  logActorId: string;
  logBefore: Record<string, unknown> | null;
  logAfter: Record<string, unknown> | null;
  logNote: string | null;
  nowMs?: number;
}

export async function transitionReport(db: Firestore, params: TransitionReportParams): Promise<void> {
  const nowMs = params.nowMs ?? Date.now();
  const nowTs = Timestamp.fromMillis(nowMs);
  const reportRef = db.collection('reports').doc(params.reportId);

  const patch: Record<string, unknown> = {
    status: params.nextStatus,
    updatedAt: nowTs,
  };
  if (params.resolution !== undefined) {
    patch.resolution = params.resolution;
  }
  if (params.moderatorId !== undefined) {
    patch.moderatorId = params.moderatorId;
  }
  if (params.moderatorNote !== undefined) {
    patch.moderatorNote = params.moderatorNote;
  }
  const isFinal = params.nextStatus === 'resolved' || params.nextStatus === 'rejected' || params.nextStatus === 'stale';
  if (isFinal) {
    patch.resolvedAt = nowTs;
  }

  await reportRef.update(patch);

  await writeModerationLog(db, {
    actorId: params.logActorId,
    action: params.logAction,
    targetType: params.reportData.targetType as ReportTargetType,
    targetId: String(params.reportData.targetId),
    reportId: params.reportId,
    before: params.logBefore,
    after: params.logAfter,
    note: params.logNote,
    createdAt: nowTs,
  });

  if (isFinal && params.reportData.type === 'copyright') {
    const resolution = params.resolution ?? (params.reportData.resolution as ReportResolution | null);
    if (params.nextStatus === 'resolved' && resolution === 'content_removed') {
      let assetId =
        typeof params.reportData.audioAssetId === 'string' && params.reportData.audioAssetId
          ? params.reportData.audioAssetId
          : null;
      if (!assetId && params.reportData.targetType === 'karaoke' && params.reportData.targetId) {
        const trackSnap = await db.collection('karaokes').doc(String(params.reportData.targetId)).get();
        const kAsset = trackSnap.exists ? trackSnap.data()?.audioAssetId : null;
        if (typeof kAsset === 'string' && kAsset) assetId = kAsset;
      }
      if (assetId) {
        await onCopyrightRemoval(db, {
          assetId,
          reportId: params.reportId,
          actorId: params.logActorId,
          note: params.logNote,
          nowMs,
        });
      }
    } else {
      await onCopyrightClaimCleared(db, { reportId: params.reportId, nowMs });
    }
  }
}
