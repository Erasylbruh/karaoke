'use client';

import React, { useEffect, useRef, useState } from 'react';
import { Music, Pause, Play, Search, X } from 'lucide-react';
import type { PublicAsset } from '@/lib/audio/types';
import { authedFetch } from '@/lib/moderation/client';

type LibraryScope = 'public' | 'mine';

interface AudioLibraryModalProps {
  onClose: () => void;
  onSelect: (asset: PublicAsset) => void;
}

function formatDurationMmSs(sec: number | null): string {
  if (sec === null || !Number.isFinite(sec) || sec <= 0) return '—';
  const total = Math.floor(sec);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export default function AudioLibraryModal({ onClose, onSelect }: AudioLibraryModalProps) {
  const [scope, setScope] = useState<LibraryScope>('public');
  const [query, setQuery] = useState('');
  const [items, setItems] = useState<PublicAsset[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [playingId, setPlayingId] = useState<string | null>(null);

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);

  const stopPreview = () => {
    const el = audioRef.current;
    if (el) {
      el.pause();
      el.removeAttribute('src');
    }
    setPlayingId(null);
  };

  useEffect(() => {
    const el = audioRef.current;
    return () => {
      if (el) {
        el.pause();
        el.removeAttribute('src');
      }
    };
  }, []);

  useEffect(() => {
    const trimmed = query.trim();
    if (trimmed.length > 0 && trimmed.length < 2) {
      return;
    }

    let alive = true;
    const delay = trimmed.length === 0 ? 0 : 400;
    const timer = setTimeout(() => {
      setLoading(true);
      setError(null);
      const qs = new URLSearchParams({ scope, ...(trimmed ? { q: trimmed } : {}) });
      void authedFetch<{ items: PublicAsset[] }>(`/api/audio/search?${qs.toString()}`).then((res) => {
        if (!alive) return;
        setLoading(false);
        if (!res.ok) {
          if (res.code === 'rate_limited') {
            setError('Слишком много запросов. Попробуйте через минуту.');
          } else if (res.code === 'query_too_short') {
            setError('Введите минимум 2 символа.');
          } else {
            setError(res.error || 'Не удалось загрузить библиотеку аудио');
          }
          return;
        }
        setItems(res.data?.items ?? []);
      });
    }, delay);

    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [scope, query]);

  const togglePreview = (asset: PublicAsset) => {
    const el = audioRef.current;
    if (!el) return;
    if (playingId === asset.id) {
      el.pause();
      setPlayingId(null);
      return;
    }
    el.pause();
    el.src = asset.url;
    void el.play().catch(() => {
      setPlayingId(null);
    });
    setPlayingId(asset.id);
  };

  const handleClose = () => {
    stopPreview();
    onClose();
  };

  const handlePick = (asset: PublicAsset) => {
    stopPreview();
    onSelect(asset);
  };

  const onTabKeyDown = (e: React.KeyboardEvent, idx: number) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight' && e.key !== 'Home' && e.key !== 'End') return;
    e.preventDefault();
    const nextIdx = e.key === 'Home' ? 0 : e.key === 'End' ? 1 : (idx + 1) % 2;
    setScope(nextIdx === 0 ? 'public' : 'mine');
    tabRefs.current[nextIdx]?.focus();
  };

  const trimmedQuery = query.trim();
  const isTooShort = trimmedQuery.length > 0 && trimmedQuery.length < 2;

  return (
    <div
      className="mdl"
      onClick={(e) => {
        if (e.target === e.currentTarget) handleClose();
      }}
    >
      <div
        className="st-lib-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="audio-lib-title"
      >
        <audio
          ref={audioRef}
          preload="none"
          hidden
          onEnded={() => setPlayingId(null)}
        />

        <div className="st-lib-head">
          <div className="st-lib-title-row">
            <Music className="ic" aria-hidden="true" />
            <h2 id="audio-lib-title">Библиотека аудио</h2>
          </div>
          <button
            type="button"
            className="st-cell-btn"
            onClick={handleClose}
            aria-label="Закрыть библиотеку аудио"
          >
            <X className="ic" aria-hidden="true" />
          </button>
        </div>

        <div className="st-tabs" role="tablist" aria-label="Разделы библиотеки аудио">
          <button
            ref={(el) => {
              tabRefs.current[0] = el;
            }}
            type="button"
            role="tab"
            id="lib-tab-public"
            aria-selected={scope === 'public'}
            tabIndex={scope === 'public' ? 0 : -1}
            className="st-tab"
            onClick={() => {
              stopPreview();
              setScope('public');
            }}
            onKeyDown={(e) => onTabKeyDown(e, 0)}
          >
            Общая
          </button>
          <button
            ref={(el) => {
              tabRefs.current[1] = el;
            }}
            type="button"
            role="tab"
            id="lib-tab-mine"
            aria-selected={scope === 'mine'}
            tabIndex={scope === 'mine' ? 0 : -1}
            className="st-tab"
            onClick={() => {
              stopPreview();
              setScope('mine');
            }}
            onKeyDown={(e) => onTabKeyDown(e, 1)}
          >
            Мои файлы
          </button>
        </div>

        <label className="st-lib-search">
          <Search className="ic" aria-hidden="true" />
          <input
            type="search"
            className="in"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Название или исполнитель"
            aria-label="Поиск в библиотеке аудио"
          />
        </label>

        <div className="st-lib-body">
          {isTooShort ? (
            <p className="st-lib-empty">Введите минимум 2 символа.</p>
          ) : loading ? (
            <p className="st-lib-empty">Загружаем файлы…</p>
          ) : error ? (
            <p className="st-lib-empty err" role="alert">{error}</p>
          ) : items.length === 0 ? (
            <p className="st-lib-empty">Ничего не найдено. Загрузите свой файл.</p>
          ) : (
            <ul className="st-lib-list">
              {items.map((item) => {
                const isPlayingItem = playingId === item.id;
                return (
                  <li key={item.id} className="st-lib-row">
                    <div className="st-lib-info">
                      <b>{item.title}</b>
                      <div className="st-lib-meta">
                        {item.artist && <span>{item.artist}</span>}
                        <span>{formatDurationMmSs(item.durationSec)}</span>
                        {scope === 'public' && (
                          <span>Используют: {item.usageCount}</span>
                        )}
                      </div>
                    </div>

                    <div className="st-lib-actions">
                      <button
                        type="button"
                        className="bt sm gh"
                        onClick={() => togglePreview(item)}
                      >
                        {isPlayingItem ? <Pause className="ic" aria-hidden="true" /> : <Play className="ic" aria-hidden="true" />}
                        <span>{isPlayingItem ? 'Пауза' : 'Прослушать'}</span>
                      </button>
                      <button
                        type="button"
                        className="bt sm pr"
                        onClick={() => handlePick(item)}
                      >
                        Выбрать
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>
    </div>
  );
}
