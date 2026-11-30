/**
 * Report types, per-type reason codes and Russian UI labels.
 * Shared across client forms, API validation and unit tests.
 */

export const REPORT_TYPES = ['copyright', 'spam', 'abuse', 'illegal', 'other'] as const;
export type ReportType = (typeof REPORT_TYPES)[number];

export const REPORT_TYPE_LABELS: Record<ReportType, string> = {
  copyright: 'Нарушение авторских прав',
  spam: 'Спам и вводящий в заблуждение контент',
  abuse: 'Оскорбления, угрозы и травля',
  illegal: 'Незаконный контент и личные данные',
  other: 'Другое',
};

export const REPORT_TARGET_TYPES = ['karaoke', 'comment', 'user'] as const;
export type ReportTargetType = (typeof REPORT_TARGET_TYPES)[number];

export const REPORT_TARGET_LABELS: Record<ReportTargetType, string> = {
  karaoke: 'Трек',
  comment: 'Отзыв',
  user: 'Пользователь',
};

export const REPORT_REASONS = {
  copyright: ['own_work_infringed', 'lyrics_infringed', 'audio_infringed'],
  spam: ['advertising', 'repeated_content', 'misleading'],
  abuse: ['harassment', 'hate', 'threats', 'inappropriate_for_minors'],
  illegal: ['illegal_content', 'personal_data'],
  other: ['other'],
} as const;

export type ReportReasonCode = (typeof REPORT_REASONS)[ReportType][number];

export const REPORT_REASON_LABELS: Record<ReportReasonCode, string> = {
  own_work_infringed: 'Нарушение моих авторских прав на произведение',
  lyrics_infringed: 'Незаконное использование текста песни',
  audio_infringed: 'Незаконное использование аудиозаписи',
  advertising: 'Реклама или навязчивый спам',
  repeated_content: 'Повторяющийся контент или дубликаты',
  misleading: 'Вводящий в заблуждение заголовок или описание',
  harassment: 'Травля, оскорбления или преследование',
  hate: 'Разжигание ненависти или дискриминация',
  threats: 'Угрозы насилия или вреда',
  inappropriate_for_minors: 'Контент, неподходящий для несовершеннолетних',
  illegal_content: 'Незаконный контент',
  personal_data: 'Публикация персональных данных без согласия',
  other: 'Другое нарушение',
};

export const CLAIMANT_RELATIONSHIPS = ['owner', 'authorized_agent'] as const;
export type ClaimantRelationship = (typeof CLAIMANT_RELATIONSHIPS)[number];

export const CLAIMANT_RELATIONSHIP_LABELS: Record<ClaimantRelationship, string> = {
  owner: 'Правообладатель',
  authorized_agent: 'Уполномоченный представитель правообладателя',
};

export function isValidReasonForType(type: ReportType, reason: string): reason is ReportReasonCode {
  return (REPORT_REASONS[type] as readonly string[]).includes(reason);
}
