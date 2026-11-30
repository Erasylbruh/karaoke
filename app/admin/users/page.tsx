'use client';

import React, { useEffect, useState } from 'react';
import Link from 'next/link';
import { UserRole } from '@/lib/types';
import { useAuth } from '@/context/AuthContext';
import { authedFetch } from '@/lib/moderation/client';
import { safeMediaUrl } from '@/lib/format';
import Tabs from '@/components/ui/Tabs';
import ActionMenu, { type ActionItem } from '@/components/ui/ActionMenu';
import ModerationModal, { type ModerationKind } from '@/components/admin/ModerationModal';
import { getUsers, movePrivateUserData, usersWithPublicPrivateData } from '@/lib/storage';
import { backfillUsernameReservations } from '@/lib/account';

interface AdminUserRow {
  id: string;
  uid: string;
  username: string;
  name: string;
  avatar: string;
  email: string;
  role: UserRole;
  createdAt: string;
  warnings: number;
  banned: boolean;
  banReason: string | null;
  bannedUntil: string | null;
  bannedBy: string | null;
  bannedByRole: string | null;
  restrictions: { upload: string | null; review: string | null };
  activeStrikes: Array<{ reportId: string; createdAt: string | null }>;
}

type Tab = 'all' | 'restricted' | 'banned';

const ROLE_LABELS: Record<UserRole, string> = {
  user: 'Пользователь',
  moderator: 'Модератор',
  admin: 'Админ',
};

export default function AdminUsers() {
  const { user: me, isAdmin, isStaff } = useAuth();
  const [tab, setTab] = useState<Tab>('all');
  const [query, setQuery] = useState('');
  const [users, setUsers] = useState<AdminUserRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [reloadTick, setReloadTick] = useState(0);
  const [modal, setModal] = useState<{ kind: ModerationKind; user: AdminUserRow } | null>(null);
  const [restrictModal, setRestrictModal] = useState<{ user: AdminUserRow; scope: 'upload' | 'review'; days: number; note: string } | null>(null);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [moved, setMoved] = useState<number | null>(null);
  const [tagsNote, setTagsNote] = useState('');
  const [tagsBusy, setTagsBusy] = useState(false);

  useEffect(() => {
    if (!isStaff) return;
    let active = true;
    const qs = query.trim() ? `?q=${encodeURIComponent(query.trim())}` : '';
    void authedFetch<{ items: AdminUserRow[] }>(`/api/admin/users${qs}`).then((res) => {
      if (!active) return;
      setLoading(false);
      if (!res.ok || !res.data) {
        setError(res.error || 'Не удалось загрузить пользователей');
        return;
      }
      setError('');
      setUsers(res.data.items);
    });
    return () => {
      active = false;
    };
  }, [isStaff, query, reloadTick]);

  const reload = () => {
    setLoading(true);
    setReloadTick((n) => n + 1);
  };

  const reserveTags = async () => {
    setTagsBusy(true);
    setTagsNote('');
    try {
      const { created, conflicts } = await backfillUsernameReservations(getUsers());
      setTagsNote(
        `Зарезервировано тегов: ${created}.` +
          (conflicts.length ? ` Конфликты: ${conflicts.map((t) => '@' + t).join(', ')}.` : '')
      );
    } catch {
      setTagsNote('Не удалось зарезервировать теги.');
    } finally {
      setTagsBusy(false);
    }
  };

  const runModAction = async (
    targetId: string,
    action: string,
    note: string,
    params: Record<string, unknown> = {}
  ) => {
    setError('');
    setNotice('');
    const res = await authedFetch('/api/admin/moderation/action', {
      method: 'POST',
      body: JSON.stringify({ targetType: 'user', targetId, action, note, params }),
    });
    if (!res.ok) {
      setError(res.error || 'Не удалось выполнить действие');
      return;
    }
    setNotice('Изменения сохранены.');
    reload();
  };

  const changeRole = async (u: AdminUserRow, nextRole: UserRole) => {
    setError('');
    setNotice('');
    const res = await authedFetch('/api/admin/users/role', {
      method: 'POST',
      body: JSON.stringify({ userId: u.id, role: nextRole }),
    });
    if (!res.ok) {
      setError(res.error || 'Не удалось изменить роль');
      return;
    }
    setNotice(`Роль @${u.username} изменена на ${ROLE_LABELS[nextRole]}.`);
    reload();
  };

  const revokeStrike = async (u: AdminUserRow, reportId: string) => {
    if (!window.confirm(`Снять страйк (жалоба ${reportId}) у @${u.username}?`)) return;
    setError('');
    setNotice('');
    const res = await authedFetch('/api/admin/strikes/revoke', {
      method: 'POST',
      body: JSON.stringify({ userId: u.id, reportId, note: 'Снятие страйка администратором' }),
    });
    if (!res.ok) {
      setError(res.error || 'Не удалось снять страйк');
      return;
    }
    setNotice('Страйк снят, последствия пересчитаны.');
    reload();
  };

  const restrictedCount = users.filter((u) => u.restrictions.upload || u.restrictions.review || u.activeStrikes.length > 0).length;
  const bannedCount = users.filter((u) => u.banned).length;
  const rows = users.filter((u) => {
    if (tab === 'banned') return u.banned;
    if (tab === 'restricted') return Boolean(u.restrictions.upload || u.restrictions.review || u.activeStrikes.length > 0);
    return true;
  });

  const actionsFor = (u: AdminUserRow): ActionItem[] => {
    const items: ActionItem[] = [
      { label: 'Предупредить', onSelect: () => setModal({ kind: 'warn', user: u }) },
      { label: 'Ограничить (загрузка/отзывы)', onSelect: () => setRestrictModal({ user: u, scope: 'upload', days: 7, note: '' }) },
      { label: 'Бан на срок', onSelect: () => setModal({ kind: 'ban_temp', user: u }) },
      { label: 'Бан навсегда', danger: true, onSelect: () => setModal({ kind: 'ban_perm', user: u }) },
    ];
    if (u.restrictions.upload || u.restrictions.review) {
      items.push({ label: 'Снять ограничения', onSelect: () => void runModAction(u.id, 'unrestrict_user', 'Снятие ограничений') });
    }
    if (u.banned) {
      items.push({ label: 'Разбанить', onSelect: () => void runModAction(u.id, 'unban_user', 'Снятие блокировки') });
    }
    return items;
  };

  return (
    <>
      <h1 className="pg-h">Пользователи</h1>
      <p className="pg-sub">Поиск по email или UID, управление ролями, ограничениями, страйками и блокировками.</p>

      {isAdmin && usersWithPublicPrivateData().length > 0 && (
        <div className="card row" style={{ marginBottom: 16, justifyContent: 'space-between', padding: 14 }}>
          <span className="sm">Некоторые профили ещё содержат старые поля в открытой части.</span>
          <button type="button" className="bt sm" onClick={() => setMoved(movePrivateUserData())}>
            Скрыть личные данные
          </button>
        </div>
      )}
      {moved !== null && <p className="mb-4 text-sm" role="status">Перенесено профилей: {moved}.</p>}

      {isAdmin && (
        <div className="card row" style={{ marginBottom: 16, justifyContent: 'space-between', padding: 14 }}>
          <span className="sm">Резервирование тегов для старых профилей (безопасно запускать повторно).</span>
          <button type="button" className="bt sm" disabled={tagsBusy} onClick={() => void reserveTags()}>
            {tagsBusy ? 'Резервируем…' : 'Зарезервировать теги'}
          </button>
        </div>
      )}
      {tagsNote && <p className="mb-4 text-sm" role="status">{tagsNote}</p>}

      <Tabs<Tab>
        value={tab}
        onChange={setTab}
        label="Фильтр пользователей"
        tabs={[
          { id: 'all', label: 'Все', count: users.length },
          { id: 'restricted', label: 'Ограничения и страйки', count: restrictedCount },
          { id: 'banned', label: 'Забаненные', count: bannedCount },
        ]}
      />

      <input
        className="in"
        style={{ maxWidth: 420, marginBottom: 16 }}
        type="search"
        placeholder="Поиск по email, UID, тегу или имени"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        aria-label="Поиск пользователей по email или UID"
      />

      {error && <p className="err" role="alert" style={{ marginBottom: 12 }}>{error}</p>}
      {notice && <p className="ok" role="status" style={{ marginBottom: 12 }}>{notice}</p>}

      {loading ? (
        <div className="card em2" role="status">Загрузка пользователей…</div>
      ) : rows.length === 0 ? (
        <div className="card em2">Никого не найдено.</div>
      ) : (
        <div className="tw">
          <table className="tbl">
            <thead>
              <tr><th>Пользователь</th><th>Роль</th><th>Статус / Ограничения / Страйки</th><th className="ac">Действия</th></tr>
            </thead>
            <tbody>
              {rows.map((u) => (
                <tr key={u.id}>
                  <td>
                    <div className="who">
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img src={safeMediaUrl(u.avatar) || '/brand/karaokecraft-app-icon.svg'} alt="" className="av" />
                      <div>
                        <Link href={`/u/${u.username}`} className="lk"><b>{u.name}</b></Link>
                        <small>@{u.username} · UID: {u.uid}</small>
                        {u.email && <div className="mu sm">{u.email}</div>}
                      </div>
                    </div>
                  </td>
                  <td>
                    {isAdmin && u.id !== me?.id ? (
                      <select
                        className="in"
                        style={{ width: 'auto', padding: '5px 8px' }}
                        value={u.role}
                        aria-label={`Роль пользователя @${u.username}`}
                        onChange={(e) => void changeRole(u, e.target.value as UserRole)}
                      >
                        <option value="user">Пользователь</option>
                        <option value="moderator">Модератор</option>
                        <option value="admin">Админ</option>
                      </select>
                    ) : (
                      <span className="pill">{ROLE_LABELS[u.role]}</span>
                    )}
                  </td>
                  <td>
                    {u.banned ? (
                      <div>
                        <span className="pill dg">{u.bannedUntil ? `Бан до ${new Date(u.bannedUntil).toLocaleDateString('ru-RU')}` : 'Бан навсегда'}</span>
                        {u.banReason && <div className="mu sm">{u.banReason}</div>}
                      </div>
                    ) : (
                      <span className="pill ok">Активен</span>
                    )}
                    {u.restrictions.upload && (
                      <div className="mu sm">Запрет загрузки до {new Date(u.restrictions.upload).toLocaleDateString('ru-RU')}</div>
                    )}
                    {u.restrictions.review && (
                      <div className="mu sm">Запрет отзывов до {new Date(u.restrictions.review).toLocaleDateString('ru-RU')}</div>
                    )}
                    {u.activeStrikes.length > 0 && (
                      <div className="sm" style={{ marginTop: 4 }}>
                        <span className="pill wn">Страйков: {u.activeStrikes.length}</span>
                        {isAdmin && u.activeStrikes.map((s) => (
                          <button
                            key={s.reportId}
                            type="button"
                            className="lk sm"
                            style={{ marginLeft: 8, color: 'var(--ac)' }}
                            onClick={() => void revokeStrike(u, s.reportId)}
                          >
                            Снять страйк
                          </button>
                        ))}
                      </div>
                    )}
                  </td>
                  <td className="ac">
                    {u.id === me?.id ? <span className="mu sm">это вы</span> : <ActionMenu items={actionsFor(u)} />}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {modal && (
        <ModerationModal
          kind={modal.kind}
          target={modal.user.username}
          onCancel={() => setModal(null)}
          onConfirm={({ reason, days }) => {
            const u = modal.user;
            setModal(null);
            if (modal.kind === 'warn') {
              void runModAction(u.id, 'warn', reason);
            } else if (modal.kind === 'ban_temp') {
              void runModAction(u.id, 'ban_user', reason, { days: days ?? 7, reason });
            } else {
              void runModAction(u.id, 'ban_user', reason, { days: null, reason });
            }
          }}
        />
      )}

      {restrictModal && (
        <div className="mdl" onClick={() => setRestrictModal(null)} role="dialog" aria-modal="true" aria-label="Ограничение пользователя">
          <div onClick={(e) => e.stopPropagation()} className="stack">
            <h3>Ограничить @{restrictModal.user.username}</h3>
            <label className="fld">
              Область ограничения
              <select
                value={restrictModal.scope}
                onChange={(e) => setRestrictModal({ ...restrictModal, scope: e.target.value as 'upload' | 'review' })}
              >
                <option value="upload">Запретить загрузку треков</option>
                <option value="review">Запретить публикацию отзывов</option>
              </select>
            </label>
            <label className="fld">
              Срок (дней, 1–365)
              <input
                type="number"
                min={1}
                max={365}
                value={restrictModal.days}
                onChange={(e) => setRestrictModal({ ...restrictModal, days: Number(e.target.value) || 7 })}
              />
            </label>
            <label className="fld">
              Комментарий модератора
              <textarea
                rows={3}
                value={restrictModal.note}
                onChange={(e) => setRestrictModal({ ...restrictModal, note: e.target.value })}
              />
            </label>
            <div className="row">
              <button
                type="button"
                className="bt pr"
                onClick={() => {
                  const m = restrictModal;
                  setRestrictModal(null);
                  void runModAction(m.user.id, 'restrict_user', m.note || 'Ограничение модератора', { scope: m.scope, days: m.days });
                }}
              >
                Применить
              </button>
              <button type="button" className="bt" onClick={() => setRestrictModal(null)}>Отмена</button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
