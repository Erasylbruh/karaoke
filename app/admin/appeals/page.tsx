'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { authedFetch } from '@/lib/moderation/client';
import type { AppealSubjectType } from '@/lib/moderation/status';

interface AdminAppealItem {
  id: string;
  subjectType: AppealSubjectType;
  subjectId: string;
  userId: string;
  user: { username: string; name: string } | null;
  text: string;
  status: 'open' | 'accepted' | 'rejected';
  reviewedBy: string | null;
  reviewer: { username: string; name: string } | null;
  reviewerNote: string | null;
  originalActorId: string | null;
  canCurrentStaffReview: boolean;
  createdAt: string | null;
  resolvedAt: string | null;
}

const SUBJECT_LABEL: Record<AppealSubjectType, string> = {
  ban: 'Блокировка аккаунта',
  strike: 'Страйк за авторские права',
  moderation_action: 'Решение модерации',
};

const STATUS_LABEL: Record<AdminAppealItem['status'], string> = {
  open: 'Открыта',
  accepted: 'Принята',
  rejected: 'Отклонена',
};

export default function AdminAppealsPage() {
  const [tab, setTab] = useState<'open' | 'closed'>('open');
  const [items, setItems] = useState<AdminAppealItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [busyId, setBusyId] = useState<string | null>(null);
  const [actionMsg, setActionMsg] = useState<Record<string, { ok?: string; err?: string }>>({});

  useEffect(() => {
    let cancelled = false;
    authedFetch<{ items: AdminAppealItem[] }>(`/api/admin/appeals?tab=${tab}`).then((res) => {
      if (cancelled) return;
      setLoading(false);
      if (!res.ok || !res.data) {
        setErr(res.error || 'Не удалось загрузить апелляции');
      } else {
        setErr('');
        setItems(res.data.items);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [tab]);

  const switchTab = (next: 'open' | 'closed') => {
    if (next === tab) return;
    setLoading(true);
    setTab(next);
  };

  const refresh = async () => {
    const res = await authedFetch<{ items: AdminAppealItem[] }>(`/api/admin/appeals?tab=${tab}`);
    if (res.ok && res.data) {
      setErr('');
      setItems(res.data.items);
    }
  };

  const decide = async (appealId: string, decision: 'accepted' | 'rejected') => {
    const note = (notes[appealId] || '').trim();
    if (decision === 'rejected' && !note) {
      setActionMsg((prev) => ({ ...prev, [appealId]: { err: 'Для отклонения апелляции укажите комментарий.' } }));
      return;
    }
    setBusyId(appealId);
    setActionMsg((prev) => ({ ...prev, [appealId]: {} }));
    const res = await authedFetch('/api/admin/appeals/decide', {
      method: 'POST',
      body: JSON.stringify({
        appealId,
        decision,
        reviewerNote: note || undefined,
      }),
    });
    setBusyId(null);
    if (!res.ok) {
      setActionMsg((prev) => ({ ...prev, [appealId]: { err: res.error || 'Не удалось выполнить действие' } }));
      return;
    }
    setActionMsg((prev) => ({
      ...prev,
      [appealId]: { ok: decision === 'accepted' ? 'Апелляция принята' : 'Апелляция отклонена' },
    }));
    await refresh();
  };

  return (
    <div className="stack">
      <div className="row" style={{ gap: 8 }}>
        <button type="button" className={`bt sm ${tab === 'open' ? 'pr' : ''}`} onClick={() => switchTab('open')}>
          Открытые
        </button>
        <button type="button" className={`bt sm ${tab === 'closed' ? 'pr' : ''}`} onClick={() => switchTab('closed')}>
          Закрытые
        </button>
      </div>

      {err && (
        <p className="err" role="alert">
          {err}
        </p>
      )}

      {loading ? (
        <p className="mu sm">Загрузка апелляций…</p>
      ) : items.length === 0 ? (
        <div className="card em2">В этом разделе пока нет апелляций.</div>
      ) : (
        items.map((item) => {
          const msg = actionMsg[item.id];
          return (
            <div key={item.id} className="card stack" style={{ gap: 10 }}>
              <div className="row" style={{ justifyContent: 'space-between', flexWrap: 'wrap' }}>
                <div>
                  <b>{SUBJECT_LABEL[item.subjectType]}</b> <span className="mu sm">({item.subjectId})</span>
                </div>
                <span className={`pill ${item.status === 'accepted' ? 'ok' : item.status === 'rejected' ? 'dg' : ''}`}>
                  {STATUS_LABEL[item.status]}
                </span>
              </div>

              <div className="mu sm">
                Пользователь:{' '}
                {item.user ? (
                  <Link href={`/u/${encodeURIComponent(item.user.username)}`} className="lk">
                    {item.user.name} (@{item.user.username})
                  </Link>
                ) : (
                  item.userId
                )}
                {item.createdAt ? ` · Подана: ${new Date(item.createdAt).toLocaleString('ru-RU')}` : ''}
              </div>

              <div className="sm" style={{ whiteSpace: 'pre-wrap' }}>
                {item.text}
              </div>

              {tab === 'open' ? (
                <>
                  {!item.canCurrentStaffReview && (
                    <p className="err sm" style={{ margin: 0 }}>
                      Самопроверка запрещена: вы вынесли исходное решение. Эту апелляцию должен рассмотреть другой сотрудник.
                    </p>
                  )}

                  <label className="fld">
                    <span>Комментарий рецензента (обязателен при отклонении)</span>
                    <textarea
                      className="in"
                      rows={2}
                      maxLength={1000}
                      value={notes[item.id] ?? ''}
                      onChange={(e) => setNotes((prev) => ({ ...prev, [item.id]: e.target.value }))}
                      placeholder="Причина решения по апелляции…"
                      disabled={!item.canCurrentStaffReview || busyId === item.id}
                    />
                  </label>

                  {msg?.err && (
                    <p className="err sm" role="alert" style={{ margin: 0 }}>
                      {msg.err}
                    </p>
                  )}
                  {msg?.ok && (
                    <p className="ok sm" role="status" style={{ margin: 0 }}>
                      {msg.ok}
                    </p>
                  )}

                  <div className="row" style={{ justifyContent: 'flex-end' }}>
                    <button
                      type="button"
                      className="bt dg sm"
                      disabled={!item.canCurrentStaffReview || busyId === item.id}
                      onClick={() => void decide(item.id, 'rejected')}
                    >
                      Отклонить
                    </button>
                    <button
                      type="button"
                      className="bt pr sm"
                      disabled={!item.canCurrentStaffReview || busyId === item.id}
                      onClick={() => void decide(item.id, 'accepted')}
                    >
                      Принять
                    </button>
                  </div>
                </>
              ) : (
                <div className="mu sm stack" style={{ gap: 4 }}>
                  <div>
                    Рассмотрел:{' '}
                    {item.reviewer ? `${item.reviewer.name} (@${item.reviewer.username})` : item.reviewedBy || '—'}
                    {item.resolvedAt ? ` · ${new Date(item.resolvedAt).toLocaleString('ru-RU')}` : ''}
                  </div>
                  {item.reviewerNote && <div>Комментарий: {item.reviewerNote}</div>}
                </div>
              )}
            </div>
          );
        })
      )}
    </div>
  );
}
