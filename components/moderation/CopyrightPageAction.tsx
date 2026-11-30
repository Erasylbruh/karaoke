'use client';

import { useState, type FormEvent } from 'react';
import { useAuth } from '@/context/AuthContext';
import ReportModal from '@/components/moderation/ReportModal';

function extractKaraokeId(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    const parts = parsed.pathname.split('/').filter(Boolean);
    const idx = parts.indexOf('karaoke');
    if (idx >= 0 && parts[idx + 1]) return decodeURIComponent(parts[idx + 1]);
  } catch {
    /* treat as raw id */
  }
  const match = trimmed.match(/\/karaoke\/([^/?#]+)/);
  if (match?.[1]) return decodeURIComponent(match[1]);
  return trimmed;
}

export default function CopyrightPageAction() {
  const { user, openAuthPrompt } = useAuth();
  const [targetInput, setTargetInput] = useState('');
  const [targetId, setTargetId] = useState<string | null>(null);
  const [error, setError] = useState('');

  const handleOpen = (e: FormEvent) => {
    e.preventDefault();
    setError('');
    if (!user) {
      openAuthPrompt('Чтобы подать заявление о нарушении авторских прав на сайте, войдите в аккаунт.');
      return;
    }
    const id = extractKaraokeId(targetInput);
    if (!id) {
      setError('Вставьте ссылку на трек (/karaoke/...) или его идентификатор.');
      return;
    }
    setTargetId(id);
  };

  return (
    <div style={{ marginTop: 12 }}>
      <form className="row" onSubmit={handleOpen} style={{ maxWidth: 640 }}>
        <input
          type="text"
          className="in"
          style={{ flex: 1, minWidth: 240 }}
          value={targetInput}
          onChange={(e) => {
            setTargetInput(e.target.value);
            setError('');
          }}
          placeholder="Вставьте ссылку на трек, например https://karaokecraft.vercel.app/karaoke/..."
          aria-label="Ссылка или ID трека"
        />
        <button type="submit" className="bt pr">Подать заявление о нарушении прав</button>
      </form>
      {error && <p className="err sm" style={{ marginTop: 6 }}>{error}</p>}

      {targetId && (
        <ReportModal
          targetType="karaoke"
          targetId={targetId}
          targetLabel={`Трек ${targetId}`}
          initialType="copyright"
          onClose={() => setTargetId(null)}
          onSent={() => setTargetInput('')}
        />
      )}
    </div>
  );
}
