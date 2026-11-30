'use client';

import { useState, type FormEvent } from 'react';
import ProjectModerationDialog from '@/components/ui/ProjectModerationDialog';
import { authedFetch } from '@/lib/moderation/client';
import { useAuth } from '@/context/AuthContext';

export default function CounterNoticeModal({
  reportId,
  trackTitle,
  onClose,
  onSubmitted,
}: {
  reportId: string;
  trackTitle: string;
  onClose: () => void;
  onSubmitted: () => void;
}) {
  const { user, authEmail } = useAuth();
  const [statement, setStatement] = useState('');
  const [signature, setSignature] = useState(user?.name || '');
  const [contactEmail, setContactEmail] = useState(user?.email || authEmail || '');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (sending) return;
    setError('');
    if (statement.trim().length < 20) {
      setError('Опишите основания встречного заявления (минимум 20 символов).');
      return;
    }

    setSending(true);
    const res = await authedFetch('/api/counter-notices', {
      method: 'POST',
      body: JSON.stringify({
        reportId,
        statement: statement.trim(),
        signature: signature.trim(),
        contactEmail: contactEmail.trim(),
      }),
    });
    setSending(false);
    if (!res.ok) {
      setError(res.error || 'Не удалось отправить встречное заявление.');
      return;
    }
    onSubmitted();
  }

  return (
    <ProjectModerationDialog
      onClose={() => { if (!sending) onClose(); }}
      title="Встречное заявление"
      description={`Трек «${trackTitle}». Заявитель получит уведомление и 14 дней на ответ.`}
    >
      <form className="stack" onSubmit={submit}>
        <label className="fld">
          Основание (лицензия, разрешение или авторство, от 20 символов) *
          <textarea
            rows={4}
            required
            minLength={20}
            maxLength={2000}
            disabled={sending}
            value={statement}
            onChange={(e) => setStatement(e.target.value)}
            placeholder="Укажите, почему жалоба ошибочна и на каком основании вы используете материал…"
          />
        </label>
        <label className="fld">
          Контактный email *
          <input
            type="email"
            required
            maxLength={200}
            disabled={sending}
            value={contactEmail}
            onChange={(e) => setContactEmail(e.target.value)}
          />
        </label>
        <label className="fld">
          Электронная подпись (ФИО) *
          <input
            type="text"
            required
            minLength={2}
            maxLength={120}
            disabled={sending}
            value={signature}
            onChange={(e) => setSignature(e.target.value)}
          />
        </label>
        {error && <p role="alert" className="text-sm text-red-400">{error}</p>}
        <div className="row">
          <button type="submit" className="bt pr" disabled={sending}>
            {sending ? 'Отправляем…' : 'Отправить встречное заявление'}
          </button>
          <button type="button" className="bt" disabled={sending} onClick={onClose}>Отмена</button>
        </div>
      </form>
    </ProjectModerationDialog>
  );
}
