'use client';

import { useState, type FormEvent } from 'react';
import ProjectModerationDialog from '@/components/ui/ProjectModerationDialog';
import { authedFetch } from '@/lib/moderation/client';
import {
  CLAIMANT_RELATIONSHIP_LABELS,
  CLAIMANT_RELATIONSHIPS,
  REPORT_REASONS,
  REPORT_REASON_LABELS,
  REPORT_TYPE_LABELS,
  REPORT_TYPES,
  type ClaimantRelationship,
  type ReportReasonCode,
  type ReportTargetType,
  type ReportType,
} from '@/lib/moderation/reasons';

export interface ReportModalProps {
  targetType: ReportTargetType;
  targetId: string;
  targetLabel: string;
  initialType?: ReportType;
  onClose: () => void;
  onSent?: () => void;
}

export default function ReportModal({
  targetType,
  targetId,
  targetLabel,
  initialType,
  onClose,
  onSent,
}: ReportModalProps) {
  const allowedTypes: ReportType[] =
    targetType === 'karaoke' ? [...REPORT_TYPES] : REPORT_TYPES.filter((t) => t !== 'copyright');
  const defaultType: ReportType =
    initialType && allowedTypes.includes(initialType) ? initialType : allowedTypes[0];

  const [type, setType] = useState<ReportType>(defaultType);
  const [reason, setReason] = useState<ReportReasonCode>(REPORT_REASONS[defaultType][0]);
  const [details, setDetails] = useState('');

  // Copyright fields (Section 4.2)
  const [claimantName, setClaimantName] = useState('');
  const [claimantEmail, setClaimantEmail] = useState('');
  const [claimantOrg, setClaimantOrg] = useState('');
  const [relationship, setRelationship] = useState<ClaimantRelationship>('owner');
  const [originalWorkUrl, setOriginalWorkUrl] = useState('');
  const [statementGoodFaith, setStatementGoodFaith] = useState(false);
  const [statementAccuracy, setStatementAccuracy] = useState(false);
  const [signature, setSignature] = useState('');

  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const [sent, setSent] = useState(false);

  const trackUrl =
    typeof window !== 'undefined' && targetType === 'karaoke'
      ? `${window.location.origin}/karaoke/${encodeURIComponent(targetId)}`
      : `/karaoke/${encodeURIComponent(targetId)}`;

  function handleTypeChange(next: ReportType) {
    setType(next);
    setReason(REPORT_REASONS[next][0]);
    setError('');
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (sending) return;
    setError('');

    if (type === 'other' && !details.trim()) {
      setError('Для категории «Другое» опишите нарушение.');
      return;
    }
    if (type === 'copyright') {
      if (!statementGoodFaith || !statementAccuracy) {
        setError('Отметьте оба обязательных подтверждения.');
        return;
      }
      if (details.trim().length < 20) {
        setError('Опишите нарушение авторских прав (минимум 20 символов).');
        return;
      }
    }

    setSending(true);
    const payload =
      type === 'copyright'
        ? {
            type,
            targetType,
            targetId,
            reason,
            details: details.trim(),
            claimant: {
              name: claimantName.trim(),
              email: claimantEmail.trim(),
              organization: claimantOrg.trim() || null,
              relationship,
            },
            originalWorkUrl: originalWorkUrl.trim(),
            statementGoodFaith,
            statementAccuracy,
            signature: signature.trim(),
          }
        : {
            type,
            targetType,
            targetId,
            reason,
            details: details.trim(),
          };

    const res = await authedFetch('/api/reports', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    setSending(false);

    if (!res.ok) {
      setError(res.error || 'Не удалось отправить жалобу. Попробуйте снова.');
      return;
    }
    setSent(true);
    onSent?.();
  }

  const titleByTarget: Record<ReportTargetType, string> = {
    karaoke: 'Пожаловаться на трек',
    comment: 'Пожаловаться на отзыв',
    user: 'Пожаловаться на пользователя',
  };

  if (sent) {
    return (
      <ProjectModerationDialog onClose={onClose} title="Жалоба отправлена" description={targetLabel}>
        <div className="stack">
          <p className="mu sm">
            {type === 'copyright'
              ? 'Жалоба на авторские права принята. Доступ к треку временно ограничен, а автору направлено уведомление со сроком 14 дней для встречного заявления.'
              : 'Жалоба отправлена и добавлена в очередь модерации.'}
          </p>
          <div className="row">
            <button type="button" className="bt pr" onClick={onClose}>Закрыть</button>
          </div>
        </div>
      </ProjectModerationDialog>
    );
  }

  const reasonOptions = REPORT_REASONS[type];

  return (
    <ProjectModerationDialog
      onClose={() => { if (!sending) onClose(); }}
      title={titleByTarget[targetType]}
      description={targetLabel}
    >
      <form className="stack" onSubmit={submit}>
        <label className="fld">
          Тип жалобы
          <select value={type} disabled={sending} onChange={(e) => handleTypeChange(e.target.value as ReportType)}>
            {allowedTypes.map((id) => (
              <option key={id} value={id}>{REPORT_TYPE_LABELS[id]}</option>
            ))}
          </select>
        </label>

        <label className="fld">
          Причина
          <select value={reason} disabled={sending} onChange={(e) => setReason(e.target.value as ReportReasonCode)}>
            {reasonOptions.map((code) => (
              <option key={code} value={code}>{REPORT_REASON_LABELS[code]}</option>
            ))}
          </select>
        </label>

        {type === 'copyright' && (
          <>
            <label className="fld">
              Имя заявителя *
              <input type="text" required minLength={2} maxLength={120} disabled={sending}
                value={claimantName} onChange={(e) => setClaimantName(e.target.value)} placeholder="Иван Иванов" />
            </label>
            <label className="fld">
              Email для связи *
              <input type="email" required maxLength={200} disabled={sending}
                value={claimantEmail} onChange={(e) => setClaimantEmail(e.target.value)} placeholder="rights@example.com" />
            </label>
            <label className="fld">
              Организация (необязательно)
              <input type="text" maxLength={120} disabled={sending}
                value={claimantOrg} onChange={(e) => setClaimantOrg(e.target.value)} placeholder="Лейбл или издательство" />
            </label>
            <label className="fld">
              Полномочия *
              <select value={relationship} disabled={sending} onChange={(e) => setRelationship(e.target.value as ClaimantRelationship)}>
                {CLAIMANT_RELATIONSHIPS.map((rel) => (
                  <option key={rel} value={rel}>{CLAIMANT_RELATIONSHIP_LABELS[rel]}</option>
                ))}
              </select>
            </label>
            <label className="fld">
              Ссылка на спорный трек
              <input type="text" readOnly value={trackUrl} />
            </label>
            <label className="fld">
              Ссылка на оригинальное произведение (https://) *
              <input type="url" required disabled={sending}
                value={originalWorkUrl} onChange={(e) => setOriginalWorkUrl(e.target.value)} placeholder="https://..." />
            </label>
          </>
        )}

        <label className="fld">
          {type === 'copyright'
            ? 'Описание нарушения (от 20 символов) *'
            : type === 'other'
              ? 'Описание нарушения *'
              : 'Подробности (необязательно)'}
          <textarea
            rows={4}
            maxLength={2000}
            required={type === 'other' || type === 'copyright'}
            minLength={type === 'copyright' ? 20 : undefined}
            disabled={sending}
            value={details}
            onChange={(e) => setDetails(e.target.value)}
          />
        </label>

        {type === 'copyright' && (
          <>
            <label className="row sm" style={{ alignItems: 'flex-start', flexWrap: 'nowrap', gap: 8 }}>
              <input type="checkbox" checked={statementGoodFaith} disabled={sending}
                onChange={(e) => setStatementGoodFaith(e.target.checked)} style={{ marginTop: 3, flex: 'none' }} />
              <span>Я добросовестно считаю, что использование материала не разрешено правообладателем, его представителем или законом</span>
            </label>
            <label className="row sm" style={{ alignItems: 'flex-start', flexWrap: 'nowrap', gap: 8 }}>
              <input type="checkbox" checked={statementAccuracy} disabled={sending}
                onChange={(e) => setStatementAccuracy(e.target.checked)} style={{ marginTop: 3, flex: 'none' }} />
              <span>Информация в этом уведомлении точна, и я имею право действовать от имени правообладателя</span>
            </label>
            <label className="fld">
              Электронная подпись (ФИО) *
              <input type="text" required minLength={2} maxLength={120} disabled={sending}
                value={signature} onChange={(e) => setSignature(e.target.value)} placeholder="Полное имя" />
            </label>
          </>
        )}

        {error && <p role="alert" className="text-sm text-red-400">{error}</p>}

        <div className="row">
          <button type="submit" className="bt pr" disabled={sending}>
            {sending ? 'Отправляем…' : 'Отправить'}
          </button>
          <button type="button" className="bt" disabled={sending} onClick={onClose}>Отмена</button>
        </div>
      </form>
    </ProjectModerationDialog>
  );
}
