'use client';

import { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { useAuth } from '@/context/AuthContext';
import { authedFetch } from '@/lib/moderation/client';
import type { AppealSubjectType } from '@/lib/moderation/status';

interface AppealItem {
  id: string;
  subjectType: AppealSubjectType;
  subjectId: string;
  text: string;
  status: 'open' | 'accepted' | 'rejected';
  reviewerNote: string | null;
  createdAt: string | null;
  resolvedAt: string | null;
}

interface BanStatusResponse {
  uid: string;
  banned: boolean;
  banReason: string | null;
  bannedUntil: string | null;
  strikes: Array<{ reportId: string; createdAt: string | null }>;
  resolvedActions: Array<{
    reportId: string;
    targetType: string;
    targetId: string;
    resolution: string;
    resolvedAt: string | null;
  }>;
  appeals: AppealItem[];
}

const SUBJECT_LABEL: Record<AppealSubjectType, string> = {
  ban: 'Блокировка аккаунта',
  strike: 'Страйк за авторские права',
  moderation_action: 'Решение модерации',
};

const RESOLUTION_LABEL: Record<string, string> = {
  content_removed: 'Контент удалён',
  content_restricted: 'Доступ к контенту ограничен',
  user_restricted: 'Ограничения на аккаунт',
  user_banned: 'Блокировка аккаунта',
};

const APPEAL_STATUS_LABEL: Record<AppealItem['status'], string> = {
  open: 'На рассмотрении',
  accepted: 'Принята',
  rejected: 'Отклонена',
};

export default function AppealPage() {
  const { authUid, isLoading, isBanned, banInfo, logout } = useAuth();
  const [statusData, setStatusData] = useState<BanStatusResponse | null>(null);
  const [fetchErr, setFetchErr] = useState('');
  const [selectedKey, setSelectedKey] = useState('');
  const [text, setText] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [submitErr, setSubmitErr] = useState('');
  const [submitOk, setSubmitOk] = useState('');

  useEffect(() => {
    let cancelled = false;
    if (!authUid) return;
    authedFetch<BanStatusResponse>('/api/me/ban-status').then((res) => {
      if (cancelled) return;
      if (!res.ok || !res.data) {
        setFetchErr(res.error || 'Не удалось загрузить статус аккаунта');
      } else {
        setFetchErr('');
        setStatusData(res.data);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [authUid]);

  const reloadStatus = async () => {
    const res = await authedFetch<BanStatusResponse>('/api/me/ban-status');
    if (res.ok && res.data) {
      setFetchErr('');
      setStatusData(res.data);
    }
  };

  const options = useMemo(() => {
    if (!statusData) return [];
    const list: Array<{ key: string; subjectType: AppealSubjectType; subjectId: string; label: string }> = [];
    if (statusData.banned) {
      list.push({
        key: `ban:${statusData.uid}`,
        subjectType: 'ban',
        subjectId: statusData.uid,
        label: 'Блокировка аккаунта',
      });
    }
    for (const s of statusData.strikes) {
      const date = s.createdAt ? new Date(s.createdAt).toLocaleDateString('ru-RU') : '';
      list.push({
        key: `strike:${s.reportId}`,
        subjectType: 'strike',
        subjectId: s.reportId,
        label: `Страйк по жалобе ${s.reportId}${date ? ` (${date})` : ''}`,
      });
    }
    for (const r of statusData.resolvedActions) {
      const resLabel = RESOLUTION_LABEL[r.resolution] || r.resolution;
      list.push({
        key: `moderation_action:${r.reportId}`,
        subjectType: 'moderation_action',
        subjectId: r.reportId,
        label: `${resLabel} — жалоба ${r.reportId}`,
      });
    }
    return list;
  }, [statusData]);

  const activeChoice = useMemo(() => {
    if (options.length === 0) return null;
    return options.find((o) => o.key === selectedKey) ?? options[0];
  }, [options, selectedKey]);

  const submitAppeal = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeChoice) return;
    setSubmitErr('');
    setSubmitOk('');
    const trimmed = text.trim();
    if (trimmed.length < 20) {
      setSubmitErr('Опишите причину апелляции подробнее (минимум 20 символов).');
      return;
    }
    setSubmitting(true);
    const res = await authedFetch<{ ok: true; appealId: string }>('/api/appeals', {
      method: 'POST',
      body: JSON.stringify({
        subjectType: activeChoice.subjectType,
        subjectId: activeChoice.subjectId,
        text: trimmed,
      }),
    });
    setSubmitting(false);
    if (!res.ok) {
      setSubmitErr(res.error || 'Не удалось отправить апелляцию');
      return;
    }
    setText('');
    setSubmitOk('Апелляция отправлена и передана на рассмотрение.');
    await reloadStatus();
  };

  if (isLoading) {
    return (
      <div className="pg" style={{ maxWidth: 680 }}>
        <p className="mu">Загрузка…</p>
      </div>
    );
  }

  if (!authUid) {
    return (
      <div className="pg" style={{ maxWidth: 520, paddingTop: 48 }}>
        <h1 className="pg-h">Апелляция</h1>
        <p className="pg-sub">Войдите в свой аккаунт, чтобы посмотреть статус блокировки или подать апелляцию.</p>
        <Link href="/login" className="bt pr">
          Войти
        </Link>
      </div>
    );
  }

  const effectiveBanned = statusData?.banned ?? isBanned;
  const effectiveReason = statusData?.banReason ?? banInfo?.reason ?? null;
  const effectiveUntil =
    statusData?.bannedUntil ??
    (banInfo?.untilMs !== null && banInfo?.untilMs !== undefined ? new Date(banInfo.untilMs).toISOString() : null);

  return (
    <div className="pg" style={{ maxWidth: 740, paddingTop: 32 }}>
      <div className="row" style={{ justifyContent: 'space-between', marginBottom: 16 }}>
        <div>
          <h1 className="pg-h">Апелляция</h1>
          <p className="pg-sub" style={{ marginBottom: 0 }}>
            Обжалование блокировки аккаунта, страйков и решений модерации в течение 30 дней.
          </p>
        </div>
        <button type="button" className="bt gh sm" onClick={logout}>
          Выйти из аккаунта
        </button>
      </div>

      {fetchErr && (
        <p className="err" role="alert" style={{ marginBottom: 12 }}>
          {fetchErr}
        </p>
      )}

      {effectiveBanned && (
        <div className="card" style={{ borderColor: 'var(--dg)', marginBottom: 16 }}>
          <div className="row" style={{ justifyContent: 'space-between', marginBottom: 8 }}>
            <b style={{ color: 'var(--dg)' }}>Ваш аккаунт заблокирован</b>
            <span className="pill dg">
              {effectiveUntil ? `До ${new Date(effectiveUntil).toLocaleString('ru-RU')}` : 'Бессрочно'}
            </span>
          </div>
          <div className="sm">
            <b>Причина:</b> {effectiveReason || 'Не указана'}
          </div>
          <p className="mu sm" style={{ marginTop: 8, marginBottom: 0 }}>
            Пока блокировка активна, остальные разделы платформы недоступны. Вы можете подать апелляцию ниже.
          </p>
        </div>
      )}

      {statusData && !effectiveBanned && statusData.strikes.length > 0 && (
        <div className="card" style={{ marginBottom: 16 }}>
          <b>Активные страйки за авторские права: {statusData.strikes.length} из 3</b>
          <p className="mu sm" style={{ marginTop: 4, marginBottom: 0 }}>
            При достижении 3 активных страйков аккаунт блокируется. Действующие страйки можно оспорить ниже.
          </p>
        </div>
      )}

      <div className="card" style={{ marginBottom: 20 }}>
        <h2 style={{ fontSize: 18, margin: '0 0 12px' }}>Подать апелляцию</h2>
        {!statusData && !fetchErr ? (
          <p className="mu sm">Загрузка доступных обращений…</p>
        ) : options.length === 0 ? (
          <p className="mu sm" style={{ marginBottom: 0 }}>
            У вас нет активных блокировок, страйков или решений модерации для обжалования.
          </p>
        ) : (
          <form onSubmit={(e) => void submitAppeal(e)} className="stack">
            <label className="fld">
              <span>Предмет апелляции</span>
              <select
                className="in"
                value={activeChoice?.key ?? ''}
                onChange={(e) => setSelectedKey(e.target.value)}
              >
                {options.map((o) => (
                  <option key={o.key} value={o.key}>
                    {o.label}
                  </option>
                ))}
              </select>
            </label>

            <label className="fld">
              <span>Обоснование апелляции (от 20 до 2000 символов)</span>
              <textarea
                className="in"
                rows={4}
                maxLength={2000}
                value={text}
                onChange={(e) => setText(e.target.value)}
                placeholder="Объясните, почему решение должно быть пересмотрено…"
              />
              <span className="mu sm">{text.trim().length} / 2000</span>
            </label>

            {submitErr && (
              <p className="err" role="alert" style={{ margin: 0 }}>
                {submitErr}
              </p>
            )}
            {submitOk && (
              <p className="ok" role="status" style={{ margin: 0 }}>
                {submitOk}
              </p>
            )}

            <div className="row" style={{ justifyContent: 'flex-end' }}>
              <button type="submit" className="bt pr" disabled={submitting}>
                {submitting ? 'Отправка…' : 'Отправить апелляцию'}
              </button>
            </div>
          </form>
        )}
      </div>

      <div className="stack">
        <h2 style={{ fontSize: 18, margin: '0 0 4px' }}>Мои апелляции</h2>
        {!statusData || statusData.appeals.length === 0 ? (
          <div className="card em2">Апелляций пока нет.</div>
        ) : (
          statusData.appeals.map((a) => (
            <div key={a.id} className="card stack" style={{ gap: 8 }}>
              <div className="row" style={{ justifyContent: 'space-between' }}>
                <b>
                  {SUBJECT_LABEL[a.subjectType]} ({a.subjectId})
                </b>
                <span className={`pill ${a.status === 'accepted' ? 'ok' : a.status === 'rejected' ? 'dg' : ''}`}>
                  {APPEAL_STATUS_LABEL[a.status]}
                </span>
              </div>
              <div className="sm">{a.text}</div>
              {a.reviewerNote && (
                <div className="sm" style={{ padding: '8px 10px', borderRadius: 8, background: 'var(--bg2)' }}>
                  <b>Комментарий модератора:</b> {a.reviewerNote}
                </div>
              )}
              <div className="mu sm">
                {a.createdAt ? `Подана: ${new Date(a.createdAt).toLocaleString('ru-RU')}` : ''}
                {a.resolvedAt ? ` · Рассмотрена: ${new Date(a.resolvedAt).toLocaleString('ru-RU')}` : ''}
              </div>
            </div>
          ))
        )}
      </div>
    </div>
  );
}
