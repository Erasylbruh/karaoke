/**
 * Append-only writer for `moderationLog/{id}`.
 */
import { Timestamp, type Firestore, type Transaction } from 'firebase-admin/firestore';
import type { ModerationLogAction } from './status.ts';
import type { ReportTargetType } from './reasons.ts';

export interface LogParams {
  actorId: string;
  action: ModerationLogAction;
  targetType: ReportTargetType | 'appeal' | 'counter_notice' | 'strike' | 'report' | 'audio_asset';
  targetId: string;
  reportId?: string | null;
  before?: Record<string, unknown> | null;
  after?: Record<string, unknown> | null;
  note?: string | null;
  createdAt?: Timestamp;
}

export function buildModerationLogDoc(params: LogParams) {
  return {
    actorId: params.actorId,
    action: params.action,
    targetType: params.targetType,
    targetId: params.targetId,
    reportId: params.reportId ?? null,
    before: params.before ?? null,
    after: params.after ?? null,
    note: params.note ?? null,
    createdAt: params.createdAt ?? Timestamp.now(),
  };
}

export async function writeModerationLog(db: Firestore, params: LogParams): Promise<string> {
  const ref = db.collection('moderationLog').doc();
  await ref.set(buildModerationLogDoc(params));
  return ref.id;
}

export function writeModerationLogInTx(tx: Transaction, db: Firestore, params: LogParams): string {
  const ref = db.collection('moderationLog').doc();
  tx.set(ref, buildModerationLogDoc(params));
  return ref.id;
}
