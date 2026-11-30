/**
 * Server-side writer for moderation notifications (`notifications/{id}`).
 */
import { Timestamp, type Firestore, type Transaction } from 'firebase-admin/firestore';
import type { ModerationNotificationKind } from './status.ts';

export interface NotificationParams {
  userId: string;
  kind: ModerationNotificationKind;
  title: string;
  body: string;
  relatedId?: string | null;
  createdAt?: Timestamp;
}

export function buildNotificationDoc(id: string, params: NotificationParams) {
  return {
    id,
    userId: params.userId,
    kind: params.kind,
    title: params.title,
    body: params.body,
    text: `${params.title}: ${params.body}`.slice(0, 500),
    relatedId: params.relatedId ?? null,
    read: false,
    createdAt: params.createdAt ?? Timestamp.now(),
  };
}

export async function sendModerationNotification(db: Firestore, params: NotificationParams): Promise<string> {
  if (!params.userId) return '';
  const ref = db.collection('notifications').doc();
  await ref.set(buildNotificationDoc(ref.id, params));
  return ref.id;
}

export function sendModerationNotificationInTx(tx: Transaction, db: Firestore, params: NotificationParams): string {
  if (!params.userId) return '';
  const ref = db.collection('notifications').doc();
  tx.set(ref, buildNotificationDoc(ref.id, params));
  return ref.id;
}
