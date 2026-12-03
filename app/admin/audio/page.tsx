'use client';

import React, { useEffect, useState } from 'react';
import Link from 'next/link';
import { useAuth } from '@/context/AuthContext';
import { authedFetch } from '@/lib/moderation/client';
import type { AdminAudioAssetItem, AudioAssetStatus } from '@/lib/audio/types';
import Tabs from '@/components/ui/Tabs';

type AudioStatusFilter = 'restricted' | 'removed' | 'all';

const STATUS_LABEL: Record<AudioAssetStatus, string> = {
  active: 'Активен',
  restricted: 'Ограничен',
  removed: 'Удалён',
};

const STATUS_PILL: Record<AudioAssetStatus, string> = {
  active: 'ok',
  restricted: 'wn',
  removed: 'dg',
};

export default function AdminAudioPage() {
  const { isStaff } = useAuth();
  const [status, setStatus] = useState<AudioStatusFilter>('restricted');
  const [idQuery, setIdQuery] = useState('');
  const [items, setItems] = useState<AdminAudioAssetItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [reloadTick, setReloadTick] = useState(0);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [removeTarget, setRemoveTarget] = useState<{ item: AdminAudioAssetItem; note: string } | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  useEffect(() => {
    if (!isStaff) return;
    let alive = true;
    const qs = new URLSearchParams({ status });
    const cleanId = idQuery.trim();
    if (cleanId) qs.set('id', cleanId);

    void authedFetch<{ items: AdminAudioAssetItem[] }>(`/api/admin/audio?${qs.toString()}`).then((res) => {
      if (!alive) return;
      setLoading(false);
      if (!res.ok || !res.data) {
        setError(res.error || 'Не удалось загрузить аудиофайлы');
        return;
      }
      setError('');
      setItems(res.data.items);
    });

    return () => {
      alive = false;
    };
  }, [isStaff, status, idQuery, reloadTick]);

  const reload = () => {
    setLoading(true);
    setReloadTick((n) => n + 1);
  };

  const runAction = async (id: string, action: 'restrict' | 'restore' | 'remove', note?: string) => {
    setBusyId(id);
    setError('');
    setNotice('');
    const res = await authedFetch(`/api/admin/audio/${encodeURIComponent(id)}/action`, {
      method: 'POST',
      body: JSON.stringify({ action, ...(note ? { note } : {}) }),
    });
    setBusyId(null);
    if (!res.ok) {
      setError(res.error || 'Не удалось выполнить действие');
      return false;
    }
    setNotice(
      action === 'restrict'
        ? 'Аудиофайл ограничен.'
        : action === 'restore'
          ? 'Ручное ограничение снято.'
          : 'Файл удалён, зависимые караоке скрыты.'
    );
    reload();
    return true;
  };

  return (
    <>
      <h1 className="pg-h">Аудио</h1>
      <p className="pg-sub">Модерация общих и загруженных аудиофайлов по SHA-256.</p>

      <Tabs<AudioStatusFilter>
        value={status}
        onChange={(next) => {
          setLoading(true);
          setStatus(next);
        }}
        label="Фильтр статуса аудио"
        tabs={[
          { id: 'restricted', label: 'Ограниченные' },
          { id: 'removed', label: 'Удалённые' },
          { id: 'all', label: 'Все' },
        ]}
      />

      <div className="row" style={{ marginBottom: 16 }}>
        <input
          className="in"
          style={{ maxWidth: 460 }}
          type="search"
          placeholder="Поиск по точному SHA-256 (64 символа)"
          value={idQuery}
          onChange={(e) => {
            setLoading(true);
            setIdQuery(e.target.value);
          }}
          aria-label="Поиск аудио по SHA-256"
        />
        {idQuery && (
          <button
            type="button"
            className="bt sm gh"
            onClick={() => {
              setLoading(true);
              setIdQuery('');
            }}
          >
            Сбросить
          </button>
        )}
      </div>

      {notice && (
        <p className="sm" style={{ color: '#4ade80', marginBottom: 12 }} role="status">
          {notice}
        </p>
      )}
      {error && (
        <p className="err sm" style={{ marginBottom: 12 }} role="alert">
          {error}
        </p>
      )}

      {loading ? (
        <div className="card em2">Загружаем…</div>
      ) : items.length === 0 ? (
        <div className="card em2">Ничего не найдено.</div>
      ) : (
        <div className="tw">
          <table className="tbl">
            <thead>
              <tr>
                <th>Название</th>
                <th>Исполнитель</th>
                <th>Загрузил</th>
                <th>Публичный</th>
                <th>Статус</th>
                <th>Используют</th>
                <th>Создан</th>
                <th className="ac">Действия</th>
              </tr>
            </thead>
            <tbody>
              {items.map((item) => {
                const isBusy = busyId === item.id;
                return (
                  <tr key={item.id}>
                    <td>
                      <b>{item.title || 'Без названия'}</b>
                      <div className="mu sm" style={{ fontFamily: 'monospace', fontSize: 11 }}>
                        {item.id.slice(0, 12)}…
                      </div>
                    </td>
                    <td>{item.artist || '—'}</td>
                    <td className="sm">
                      {item.uploaderId ? (
                        <Link href={`/u/${encodeURIComponent(item.uploaderId)}`} className="lk">
                          {item.uploaderId}
                        </Link>
                      ) : (
                        <span className="mu">Удалён</span>
                      )}
                    </td>
                    <td className="sm">{item.isPublic ? 'Да' : 'Нет'}</td>
                    <td>
                      <span className={`pill ${STATUS_PILL[item.status]}`}>
                        {STATUS_LABEL[item.status]}
                      </span>
                      {item.restrictedReportIds.length > 0 && (
                        <div className="mu sm">Жалоб: {item.restrictedReportIds.length}</div>
                      )}
                    </td>
                    <td>{item.usageCount}</td>
                    <td className="sm mu">
                      {item.createdAt ? new Date(item.createdAt).toLocaleDateString('ru-RU') : '—'}
                    </td>
                    <td className="ac">
                      <div className="row" style={{ justifyContent: 'flex-end' }}>
                        {item.status !== 'removed' && !item.staffRestricted && (
                          <button
                            type="button"
                            className="bt sm"
                            disabled={isBusy}
                            onClick={() => void runAction(item.id, 'restrict', 'Ограничено модератором')}
                          >
                            Ограничить
                          </button>
                        )}
                        {item.status !== 'removed' && item.staffRestricted && (
                          <button
                            type="button"
                            className="bt sm"
                            disabled={isBusy}
                            onClick={() => void runAction(item.id, 'restore', 'Ручное ограничение снято')}
                          >
                            Вернуть
                          </button>
                        )}
                        {item.status !== 'removed' && (
                          <button
                            type="button"
                            className="bt sm dg"
                            disabled={isBusy}
                            onClick={() => setRemoveTarget({ item, note: '' })}
                          >
                            Удалить файл
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {removeTarget && (
        <div
          className="mdl"
          onClick={(e) => {
            if (e.target === e.currentTarget) setRemoveTarget(null);
          }}
        >
          <div role="dialog" aria-modal="true" aria-labelledby="admin-audio-remove-title">
            <h3 id="admin-audio-remove-title">Удалить файл навсегда</h3>
            <p>Удалить файл навсегда? Все караоке, использующие его, будут скрыты.</p>
            <label className="fld" style={{ marginBottom: 16 }}>
              Причина удаления (обязательно)
              <textarea
                rows={3}
                value={removeTarget.note}
                onChange={(e) => setRemoveTarget({ ...removeTarget, note: e.target.value })}
                placeholder="Например: нарушение авторских прав"
              />
            </label>
            <div className="row">
              <button
                type="button"
                className="bt dg"
                disabled={!removeTarget.note.trim() || busyId === removeTarget.item.id}
                onClick={async () => {
                  const ok = await runAction(removeTarget.item.id, 'remove', removeTarget.note.trim());
                  if (ok) setRemoveTarget(null);
                }}
              >
                Удалить файл
              </button>
              <button type="button" className="bt gh" onClick={() => setRemoveTarget(null)}>
                Отмена
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
