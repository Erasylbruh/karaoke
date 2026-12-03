/**
 * Closed lists of report statuses, allowed transitions, resolutions, moderation actions and notification kinds.
 */

export const REPORT_STATUSES = ['open', 'in_review', 'resolved', 'rejected', 'stale'] as const;
export type ReportStatus = (typeof REPORT_STATUSES)[number];

export const ACTIVE_REPORT_STATUSES = ['open', 'in_review'] as const;
export const ARCHIVE_REPORT_STATUSES = ['resolved', 'rejected', 'stale'] as const;

export const REPORT_STATUS_LABELS: Record<ReportStatus, string> = {
  open: 'Открыта',
  in_review: 'На рассмотрении',
  resolved: 'Решена',
  rejected: 'Отклонена',
  stale: 'Неактуальна',
};

export const REPORT_RESOLUTIONS = [
  'content_removed',
  'content_restricted',
  'user_restricted',
  'user_banned',
  'warning',
  'no_violation',
  'target_deleted',
  'duplicate',
  'expired',
] as const;
export type ReportResolution = (typeof REPORT_RESOLUTIONS)[number];

export const REPORT_RESOLUTION_LABELS: Record<ReportResolution, string> = {
  content_removed: 'Контент удалён',
  content_restricted: 'Доступ к контенту ограничен',
  user_restricted: 'Пользователю ограничены права',
  user_banned: 'Пользователь заблокирован',
  warning: 'Выдано предупреждение',
  no_violation: 'Нарушений не выявлено',
  target_deleted: 'Объект или владелец удалён/забанен',
  duplicate: 'Дубликат уже решённой жалобы',
  expired: 'Истёк срок ожидания (30 дней)',
};

export const ALLOWED_STATUS_TRANSITIONS: Record<ReportStatus, readonly ReportStatus[]> = {
  open: ['in_review', 'resolved', 'rejected', 'stale'],
  in_review: ['open', 'resolved', 'rejected', 'stale'],
  resolved: [],
  rejected: [],
  stale: [],
};

export function isActiveReportStatus(status: ReportStatus): boolean {
  return status === 'open' || status === 'in_review';
}

export function canTransitionReportStatus(from: ReportStatus, to: ReportStatus): boolean {
  return ALLOWED_STATUS_TRANSITIONS[from].includes(to);
}

export const MODERATION_LOG_ACTIONS = [
  'report_created',
  'report_status_changed',
  'content_restricted',
  'content_removed',
  'content_restored',
  'user_restricted',
  'user_unrestricted',
  'user_banned',
  'user_unbanned',
  'strike_added',
  'strike_revoked',
  'counter_notice_created',
  'counter_notice_decided',
  'appeal_created',
  'appeal_decided',
  'report_marked_stale',
  'role_changed',
  'audio_asset_restricted',
  'audio_asset_restored',
  'audio_asset_removed',
] as const;
export type ModerationLogAction = (typeof MODERATION_LOG_ACTIONS)[number];

export const MODERATOR_COMMAND_ACTIONS = [
  'restrict_content',
  'remove_content',
  'restore_content',
  'restrict_user',
  'unrestrict_user',
  'ban_user',
  'unban_user',
  'dismiss',
  'warn',
] as const;
export type ModeratorCommandAction = (typeof MODERATOR_COMMAND_ACTIONS)[number];

export const MODERATION_NOTIFICATION_KINDS = [
  'report_decision',
  'copyright_notice',
  'counter_notice_result',
  'ban',
  'restriction',
  'strike',
  'appeal_result',
] as const;
export type ModerationNotificationKind = (typeof MODERATION_NOTIFICATION_KINDS)[number];

export const SOCIAL_NOTIFICATION_TYPES = ['like', 'comment', 'reply', 'playlist', 'follow', 'download'] as const;
export type SocialNotificationType = (typeof SOCIAL_NOTIFICATION_TYPES)[number];

export const LEGACY_MODERATION_NOTIFICATION_TYPES = ['warning', 'ban', 'report'] as const;

export const APPEAL_SUBJECT_TYPES = ['moderation_action', 'ban', 'strike'] as const;
export type AppealSubjectType = (typeof APPEAL_SUBJECT_TYPES)[number];

export const APPEAL_STATUSES = ['open', 'accepted', 'rejected'] as const;
export type AppealStatus = (typeof APPEAL_STATUSES)[number];

export const COUNTER_NOTICE_STATUSES = ['pending', 'accepted', 'rejected'] as const;
export type CounterNoticeStatus = (typeof COUNTER_NOTICE_STATUSES)[number];

export const DAY_MS = 86_400_000;
export const REPORT_RATE_LIMIT_MAX = 10;
export const REPORT_STALE_DAYS = 30;
export const COPYRIGHT_COUNTER_NOTICE_DAYS = 14;
export const COPYRIGHT_RESTORE_AFTER_DAYS = 14;
export const STRIKE_EXPIRY_DAYS = 90;
export const APPEAL_WINDOW_DAYS = 30;
