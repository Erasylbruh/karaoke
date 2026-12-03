/**
 * Domain models for reports, copyright counter-notices, appeals, moderation logs, strikes and restrictions.
 */
import type { ClaimantRelationship, ReportReasonCode, ReportTargetType, ReportType } from './reasons';
import type {
  AppealStatus,
  AppealSubjectType,
  CounterNoticeStatus,
  ModerationLogAction,
  ModerationNotificationKind,
  ReportResolution,
  ReportStatus,
} from './status';
import type { TimestampLike } from './time';

export interface CopyrightClaimant {
  name: string;
  email: string;
  organization: string | null;
  relationship: ClaimantRelationship;
}

export interface ModerationReport {
  id: string;
  type: ReportType;
  targetType: ReportTargetType;
  targetId: string;
  targetOwnerId: string;
  reporterId: string;
  reason: ReportReasonCode | string;
  details: string;
  status: ReportStatus;
  resolution: ReportResolution | null;
  moderatorId: string | null;
  moderatorNote: string | null;
  groupKey: string;
  createdAt: TimestampLike;
  updatedAt: TimestampLike;
  resolvedAt: TimestampLike | null;
  // Copyright-only fields
  claimant?: CopyrightClaimant;
  originalWorkUrl?: string;
  statementGoodFaith?: true;
  statementAccuracy?: true;
  signature?: string;
  noticeSentToAuthorAt?: TimestampLike | null;
  counterNoticeDeadline?: TimestampLike | null;
  counterNoticeId?: string | null;
  restoreAfter?: TimestampLike | null;
  audioAssetId?: string | null;
}

export interface CounterNotice {
  id: string;
  reportId: string;
  authorId: string;
  statement: string;
  signature: string;
  contactEmail: string;
  createdAt: TimestampLike;
  status: CounterNoticeStatus;
}

export interface Appeal {
  id: string;
  subjectType: AppealSubjectType;
  subjectId: string;
  userId: string;
  text: string;
  status: AppealStatus;
  reviewedBy: string | null;
  reviewerNote: string | null;
  createdAt: TimestampLike;
  resolvedAt: TimestampLike | null;
}

export interface ModerationLogEntry {
  id: string;
  actorId: string;
  action: ModerationLogAction;
  targetType: ReportTargetType | 'appeal' | 'counter_notice' | 'strike' | 'report' | 'audio_asset';
  targetId: string;
  reportId: string | null;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  note: string | null;
  createdAt: TimestampLike;
}

export interface BlockedAudioHash {
  sha256: string;
  reportId: string | null;
  createdAt: TimestampLike;
}

export interface UserRestrictions {
  upload: TimestampLike | null;
  review: TimestampLike | null;
}

export interface CopyrightStrike {
  reportId: string;
  createdAt: TimestampLike;
  revokedAt: TimestampLike | null;
}

export interface ServerNotificationPayload {
  id: string;
  userId: string;
  kind: ModerationNotificationKind;
  title: string;
  body: string;
  relatedId: string | null;
  read: boolean;
  createdAt: TimestampLike;
}
