'use client';

import React, { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useAuth } from '@/context/AuthContext';
import { useDataVersion } from '@/components/DataProvider';
import { getKaraokesByAuthor, softDeleteKaraoke, applyLocalKaraokeVisibility } from '@/lib/storage';
import { deleteTrackFiles } from '@/lib/track-files';
import { authedFetch, syncDeletedTarget } from '@/lib/moderation/client';
import { Karaoke, KaraokeBaseVisibility, Visibility } from '@/lib/types';
import Tabs from '@/components/ui/Tabs';
import CounterNoticeModal from '@/components/moderation/CounterNoticeModal';

type Tab = 'all' | KaraokeBaseVisibility | 'restricted';

const VIS_LABEL: Record<Visibility, string> = {
  public: 'Опубликовано',
  unlisted: 'По ссылке',
  private: 'Только я',
  restricted: 'Ограничено',
  removed: 'Удалено',
};

export default function StudioContent() {
  const { user } = useAuth();
  const version = useDataVersion();
  const router = useRouter();
  const [tab, setTab] = useState<Tab>('all');
  const [copied, setCopied] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  const [claims, setClaims] = useState<Array<{ reportId: string; targetId: string; status: string; counterNoticeId: string | null; counterNoticeDeadline: string | null }>>([]);
  const [claimsTick, setClaimsTick] = useState(0);
  const [counterTarget, setCounterTarget] = useState<{ reportId: string; title: string } | null>(null);

  useEffect(() => {
    if (!user) return;
    let alive = true;
    void authedFetch<{ items: Array<{ reportId: string; targetId: string; status: string; counterNoticeId: string | null; counterNoticeDeadline: string | null }> }>(
      '/api/counter-notices/mine'
    ).then((res) => {
      if (alive && res.ok && res.data) setClaims(res.data.items);
    });
    return () => {
      alive = false;
    };
  }, [user, claimsTick]);

  /** Deleting a track releases any shared audioAsset first, then cleans non-asset files (Section 5.4). */
  const removeTrack = async (k: Karaoke) => {
    if (!window.confirm(`Удалить «${k.title}»? Это действие нельзя отменить.`)) return;
    setNotice('');
    if (k.audioAssetId) {
      const detachRes = await authedFetch('/api/audio/detach', {
        method: 'POST',
        body: JSON.stringify({ karaokeId: k.id }),
      });
      if (!detachRes.ok) {
        setNotice(detachRes.error || 'Не удалось отвязать аудиофайл. Попробуйте ещё раз.');
        return;
      }
    }
    softDeleteKaraoke(k.id);
    void syncDeletedTarget('karaoke', k.id);
    deleteTrackFiles(k).catch((e) => {
      console.warn('[studio] could not delete track files', e);
      setNotice('Трек удалён, но его файлы не удалось убрать из хранилища. Попробуйте позже или напишите в поддержку.');
    });
  };

  const changeVisibility = async (k: Karaoke, next: KaraokeBaseVisibility) => {
    setNotice('');
    const res = await authedFetch('/api/karaokes/visibility', {
      method: 'POST',
      body: JSON.stringify({ karaokeId: k.id, visibility: next }),
    });
    if (!res.ok) {
      setNotice(res.error || 'Не удалось изменить доступ.');
      return;
    }
    applyLocalKaraokeVisibility(k.id, next);
  };

  const items = useMemo(
    () => (user ? getKaraokesByAuthor(user.id).filter((k) => k.status !== 'deleted' && k.visibility !== 'removed') : []),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [user, version]
  );

  const count = (v: Tab) => items.filter((k) => k.visibility === v).length;
  const shown = tab === 'all' ? items : items.filter((k) => k.visibility === tab);

  const copyLink = (id: string) => {
    navigator.clipboard?.writeText(`${window.location.origin}/karaoke/${encodeURIComponent(id)}`);
    setCopied(id);
    setTimeout(() => setCopied(null), 2000);
  };

  return (
    <>
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <div>
          <h1 className="pg-h">Контент</h1>
          <p className="pg-sub">Нажмите на караоке, чтобы отредактировать его. Доступ можно сменить прямо в таблице.</p>
        </div>
        <Link href="/create" className="bt pr">Создать караоке</Link>
      </div>

      <Tabs<Tab>
        value={tab}
        onChange={setTab}
        label="Фильтр контента"
        tabs={[
          { id: 'all', label: 'Все', count: items.length },
          { id: 'public', label: 'Опубликованные', count: count('public') },
          { id: 'unlisted', label: 'По ссылке', count: count('unlisted') },
          { id: 'private', label: 'Только я', count: count('private') },
        ]}
      />

      {notice && <p className="err" role="alert" style={{ marginBottom: 12 }}>{notice}</p>}

      {shown.length === 0 ? (
        <div className="card em2">Здесь пока ничего нет.</div>
      ) : (
        <div className="tw">
          <table className="tbl">
            <thead>
              <tr><th>Караоке</th><th>Доступ</th><th>Прослушивания</th><th>Лайки</th><th className="ac">Действия</th></tr>
            </thead>
            <tbody>
              {shown.map((k) => (
                <tr key={k.id} className="rowlink" onClick={(e) => { if (!(e.target as HTMLElement).closest('button, select, a')) router.push(`/edit/${encodeURIComponent(k.id)}`); }}>
                  <td>
                    <Link href={`/edit/${encodeURIComponent(k.id)}`} className="lk"><b>{k.title}</b></Link>
                    <div className="mu sm">{k.artist}</div>
                    {k.status === 'blocked' && <span className="pill dg">Заблокировано модератором</span>}
                    {k.visibility === 'restricted' && (
                      <div style={{ marginTop: 4 }}>
                        <span className="pill dg">
                          {k.restrictedReason?.startsWith('copyright_claim:')
                            ? 'Ограничен: жалоба на авторские права'
                            : 'Ограничен модератором'}
                        </span>
                        {(() => {
                          const activeClaim = claims.find(
                            (c) => c.targetId === k.id && (c.status === 'open' || c.status === 'in_review') && !c.counterNoticeId
                          );
                          if (activeClaim) {
                            return (
                              <button
                                type="button"
                                className="lk sm"
                                style={{ marginLeft: 8, color: 'var(--ac)' }}
                                onClick={() => setCounterTarget({ reportId: activeClaim.reportId, title: k.title })}
                              >
                                Подать встречное заявление
                              </button>
                            );
                          }
                          return (
                            <Link href="/appeal" className="lk sm" style={{ marginLeft: 8 }}>
                              Оспорить в апелляциях
                            </Link>
                          );
                        })()}
                      </div>
                    )}
                  </td>
                  <td>
                    {k.visibility === 'restricted' || k.visibility === 'removed' ? (
                      <span className="mu sm">{VIS_LABEL[k.visibility]}</span>
                    ) : (
                      <select
                        className="in"
                        style={{ width: 'auto', padding: '6px 10px' }}
                        value={k.visibility}
                        aria-label={`Доступ к «${k.title}»`}
                        onChange={(e) => void changeVisibility(k, e.target.value as KaraokeBaseVisibility)}
                      >
                        {(['public', 'unlisted', 'private'] as KaraokeBaseVisibility[]).map((v) => (
                          <option key={v} value={v}>{VIS_LABEL[v]}</option>
                        ))}
                      </select>
                    )}
                  </td>
                  <td>{k.viewsCount.toLocaleString('ru-RU')}</td>
                  <td>{k.likesCount.toLocaleString('ru-RU')}</td>
                  <td className="ac">
                    <div className="row" style={{ justifyContent: 'flex-end' }}>
                      <Link href={`/karaoke/${encodeURIComponent(k.id)}`} className="bt sm gh">Открыть</Link>
                      {k.visibility === 'unlisted' && (
                        <button className="bt sm" onClick={() => copyLink(k.id)}>
                          {copied === k.id ? 'Скопировано' : 'Копировать ссылку'}
                        </button>
                      )}
                      <button className="bt sm dg" onClick={() => removeTrack(k)}>
                        Удалить
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {counterTarget && (
        <CounterNoticeModal
          reportId={counterTarget.reportId}
          trackTitle={counterTarget.title}
          onClose={() => setCounterTarget(null)}
          onSubmitted={() => {
            setCounterTarget(null);
            setClaimsTick((n) => n + 1);
            setNotice('Встречное заявление отправлено.');
          }}
        />
      )}
    </>
  );
}
