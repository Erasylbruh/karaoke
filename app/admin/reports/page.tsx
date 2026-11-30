'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import Tabs from '@/components/ui/Tabs';
import { useAuth } from '@/context/AuthContext';
import { authedFetch } from '@/lib/moderation/client';
import {
  CLAIMANT_RELATIONSHIP_LABELS,
  REPORT_REASON_LABELS,
  REPORT_TARGET_LABELS,
  REPORT_TARGET_TYPES,
  REPORT_TYPE_LABELS,
  REPORT_TYPES,
  type ClaimantRelationship,
  type ReportReasonCode,
  type ReportTargetType,
  type ReportType,
} from '@/lib/moderation/reasons';
import {
  DAY_MS,
  REPORT_RESOLUTION_LABELS,
  REPORT_RESOLUTIONS,
  REPORT_STATUS_LABELS,
  type ModeratorCommandAction,
  type ReportResolution,
  type ReportStatus,
} from '@/lib/moderation/status';
import { safeMediaUrl } from '@/lib/format';

type Tab = 'active' | 'archive';

interface ReportItem {
  id: string;
  type: ReportType;
  targetType: ReportTargetType;
  targetId: string;
  targetOwnerId: string;
  reporterId: string;
  reason: string;
  details: string;
  status: ReportStatus;
  resolution: ReportResolution | null;
  moderatorId: string | null;
  moderatorNote: string | null;
  groupKey: string;
  createdAt: string | null;
  updatedAt: string | null;
  resolvedAt: string | null;
  claimant?: {
    name: string;
    email: string;
    organization: string | null;
    relationship: ClaimantRelationship;
  };
  originalWorkUrl?: string;
  signature?: string;
  noticeSentToAuthorAt?: string | null;
  counterNoticeDeadline?: string | null;
  counterNoticeId?: string | null;
  restoreAfter?: string | null;
  reporter: { id: string; name: string; username: string } | null;
  owner: { id: string; name: string; username: string; banned: boolean; activeStrikes: number } | null;
  targetPreview: Record<string, unknown> | null;
  counterNotice: {
    id: string;
    statement: string;
    signature: string;
    contactEmail: string;
    status: string;
    createdAt: string;
  } | null;
  logs: Array<{
    id: string;
    actorId: string;
    action: string;
    note: string | null;
    createdAt: string | null;
  }>;
}

interface ReportGroup {
  groupKey: string;
  targetType: ReportTargetType;
  targetId: string;
  count: number;
  oldestCreatedAt: string | null;
  hasCopyright: boolean;
  hasCounterNotice: boolean;
  primary: ReportItem;
  reports: ReportItem[];
}

interface ReportsResponse {
  counters: { activeCount: number; copyrightActiveCount: number; withCounterNoticeCount: number };
  groups: ReportGroup[];
  items: ReportItem[];
  nextCursor: string | null;
}

function daysLeft(iso: string | null | undefined): string {
  if (!iso) return '—';
  const left = Math.ceil((Date.parse(iso) - Date.now()) / DAY_MS);
  if (left <= 0) return 'срок истёк';
  return `осталось ${left} дн.`;
}

function fmtDate(iso: string | null | undefined): string {
  if (!iso) return '—';
  return new Date(iso).toLocaleString('ru-RU');
}

export default function AdminReportsPage() {
  const { isStaff } = useAuth();
  const [tab, setTab] = useState<Tab>('active');
  const [typeFilter, setTypeFilter] = useState<string>('all');
  const [targetFilter, setTargetFilter] = useState<string>('all');
  const [statusFilter, setStatusFilter] = useState<string>('all');
  const [resolutionFilter, setResolutionFilter] = useState<string>('all');

  const [counters, setCounters] = useState({ activeCount: 0, copyrightActiveCount: 0, withCounterNoticeCount: 0 });
  const [groups, setGroups] = useState<ReportGroup[]>([]);
  const [archiveItems, setArchiveItems] = useState<ReportItem[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [restrictScope, setRestrictScope] = useState<Record<string, 'upload' | 'review'>>({});
  const [restrictDays, setRestrictDays] = useState<Record<string, number>>({});
  const [banDays, setBanDays] = useState<Record<string, string>>({});
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const [reloadTick, setReloadTick] = useState(0);

  const buildQueryString = useCallback(
    (cursor?: string) => {
      const qs = new URLSearchParams({
        tab,
        type: typeFilter,
        targetType: targetFilter,
        status: statusFilter,
        resolution: resolutionFilter,
      });
      if (cursor) qs.set('cursor', cursor);
      return qs.toString();
    },
    [tab, typeFilter, targetFilter, statusFilter, resolutionFilter]
  );

  useEffect(() => {
    if (!isStaff) return;
    let active = true;
    void authedFetch<ReportsResponse>(`/api/admin/reports?${buildQueryString()}`).then((res) => {
      if (!active) return;
      setLoading(false);
      if (!res.ok || !res.data) {
        setError(res.error || 'Не удалось загрузить очередь жалоб.');
        return;
      }
      setError('');
      setCounters(res.data.counters);
      if (tab === 'active') {
        setGroups(res.data.groups);
      } else {
        setArchiveItems(res.data.items);
        setNextCursor(res.data.nextCursor);
      }
    });
    return () => {
      active = false;
    };
  }, [isStaff, tab, buildQueryString, reloadTick]);

  const load = async (cursor?: string) => {
    if (!isStaff) return;
    if (cursor) {
      setLoadingMore(true);
      setError('');
      const res = await authedFetch<ReportsResponse>(`/api/admin/reports?${buildQueryString(cursor)}`);
      setLoadingMore(false);
      if (!res.ok || !res.data) {
        setError(res.error || 'Не удалось загрузить очередь жалоб.');
        return;
      }
      setCounters(res.data.counters);
      setArchiveItems((prev) => [...prev, ...res.data!.items]);
      setNextCursor(res.data.nextCursor);
      return;
    }
    setLoading(true);
    setReloadTick((n) => n + 1);
  };

  async function runAction(
    report: ReportItem,
    action: ModeratorCommandAction | 'set_in_review' | 'reopen',
    extra: Record<string, unknown> = {}
  ) {
    const note = (notes[report.id] ?? '').trim();
    if ((action === 'dismiss' || action === 'ban_user' || action === 'remove_content' || action === 'restrict_content' || action === 'restrict_user' || action === 'warn') && !note) {
      setError('Укажите комментарий модератора (moderatorNote) перед принятием решения.');
      return;
    }
    if (action === 'remove_content' && !window.confirm('Удалить материал без возможности возврата автором?')) return;
    if (action === 'ban_user' && !window.confirm('Заблокировать пользователя? Его публичный контент будет скрыт, а активные жалобы закроются.')) return;

    setBusyKey(report.id);
    setError('');
    setNotice('');

    if (action === 'set_in_review' || action === 'reopen') {
      const res = await authedFetch('/api/admin/moderation/action', {
        method: 'POST',
        body: JSON.stringify({
          reportId: report.id,
          statusChange: action === 'set_in_review' ? 'in_review' : 'open',
          note,
        }),
      });
      setBusyKey(null);
      if (!res.ok) {
        setError(res.error || 'Не удалось обновить статус жалобы.');
        return;
      }
      setNotice('Статус жалобы обновлён.');
      await load();
      return;
    }

    const res = await authedFetch('/api/admin/moderation/action', {
      method: 'POST',
      body: JSON.stringify({
        reportId: report.id,
        action,
        note,
        params: extra,
      }),
    });
    setBusyKey(null);
    if (!res.ok) {
      setError(res.error || 'Не удалось выполнить действие модератора.');
      return;
    }
    setNotice('Решение применено и записано в журнал модерации.');
    await load();
  }

  function renderPreview(r: ReportItem) {
    const p = r.targetPreview;
    if (!p) return <p className="mu sm">Объект удалён или недоступен ({r.targetType}:{r.targetId})</p>;
    if (p.kind === 'karaoke') {
      return (
        <div className="sm">
          Трек: <Link className="lk" href={`/karaoke/${encodeURIComponent(String(p.id))}`}><b>{String(p.title)}</b></Link>{' '}
          <span className="mu">({String(p.artist)}) · доступ: {String(p.visibility)} · статус: {String(p.status)}</span>
        </div>
      );
    }
    if (p.kind === 'comment') {
      return (
        <div className="sm">
          Отзыв к <Link className="lk" href={`/karaoke/${encodeURIComponent(String(p.karaokeId))}#c-${encodeURIComponent(String(p.id))}`}>треку</Link>:{' '}
          <span>«{String(p.content)}»</span> <span className="mu">({String(p.visibility)})</span>
        </div>
      );
    }
    return (
      <div className="sm">
        Профиль: <Link className="lk" href={`/u/${encodeURIComponent(String(p.username))}`}><b>{String(p.name)}</b> (@{String(p.username)})</Link>{' '}
        <span className="mu">{p.banned ? '· забанен' : ''}</span>
      </div>
    );
  }

  function renderCard(r: ReportItem, group?: ReportGroup) {
    const isExpanded = !!expandedGroups[r.groupKey];
    const safeOrigUrl = safeMediaUrl(r.originalWorkUrl);
    const scope = restrictScope[r.id] ?? 'upload';
    const days = restrictDays[r.id] ?? 7;
    const rawBanDays = banDays[r.id] ?? '7';

    return (
      <li key={group ? group.groupKey : r.id} className="card stack">
        <div className="row" style={{ justifyContent: 'space-between' }}>
          <div className="row">
            <span className="pill wn">{REPORT_TYPE_LABELS[r.type] ?? r.type}</span>
            <span className="pill">{REPORT_TARGET_LABELS[r.targetType] ?? r.targetType}</span>
            <span className={`pill ${r.status === 'open' ? 'ac' : r.status === 'in_review' ? 'wn' : 'ok'}`}>
              {REPORT_STATUS_LABELS[r.status] ?? r.status}
            </span>
            {r.resolution && <span className="pill">{REPORT_RESOLUTION_LABELS[r.resolution] ?? r.resolution}</span>}
            {group && group.count > 1 && <span className="pill ac">Жалоб в группе: {group.count}</span>}
          </div>
          <time className="mu sm">{fmtDate(r.createdAt)}</time>
        </div>

        {renderPreview(r)}

        <div className="mu sm">
          Причина: <b>{REPORT_REASON_LABELS[r.reason as ReportReasonCode] ?? r.reason}</b>
          {' · '}Заявитель: {r.reporter ? <Link className="lk" href={`/u/${r.reporter.username}`}>@{r.reporter.username}</Link> : r.reporterId}
          {' · '}Владелец: {r.owner ? (
            <>
              <Link className="lk" href={`/u/${r.owner.username}`}>@{r.owner.username}</Link>
              {` (активных страйков: ${r.owner.activeStrikes})`}
            </>
          ) : r.targetOwnerId}
        </div>

        {r.details && <p className="sm" style={{ margin: 0, whiteSpace: 'pre-wrap' }}>{r.details}</p>}

        {r.type === 'copyright' && r.claimant && (
          <div className="card" style={{ padding: 12, background: 'var(--s2)' }}>
            <b className="sm">Сведения об авторских правах</b>
            <div className="mu sm" style={{ marginTop: 6 }}>
              Заявитель: {r.claimant.name} ({r.claimant.email})
              {r.claimant.organization ? ` · ${r.claimant.organization}` : ''}
              {' · '}{CLAIMANT_RELATIONSHIP_LABELS[r.claimant.relationship] ?? r.claimant.relationship}
            </div>
            {safeOrigUrl && (
              <div className="sm" style={{ marginTop: 4 }}>
                Оригинал: <a href={safeOrigUrl} target="_blank" rel="noopener noreferrer" className="lk" style={{ color: 'var(--ac)' }}>{safeOrigUrl}</a>
              </div>
            )}
            <div className="mu sm" style={{ marginTop: 4 }}>
              Срок встречного заявления: {fmtDate(r.counterNoticeDeadline)} ({daysLeft(r.counterNoticeDeadline)})
              {r.restoreAfter && ` · Срок возврата (restoreAfter): ${fmtDate(r.restoreAfter)} (${daysLeft(r.restoreAfter)})`}
            </div>
            {r.counterNotice && (
              <div style={{ marginTop: 8, paddingTop: 8, borderTop: '1px solid var(--ln)' }}>
                <b className="sm">Встречное заявление ({r.counterNotice.status})</b>
                <p className="sm" style={{ margin: '4px 0', whiteSpace: 'pre-wrap' }}>{r.counterNotice.statement}</p>
                <span className="mu sm">Подпись: {r.counterNotice.signature} · {r.counterNotice.contactEmail}</span>
              </div>
            )}
          </div>
        )}

        {group && group.count > 1 && (
          <div>
            <button
              type="button"
              className="lk sm"
              style={{ color: 'var(--ac)' }}
              onClick={() => setExpandedGroups((prev) => ({ ...prev, [r.groupKey]: !isExpanded }))}
            >
              {isExpanded ? 'Скрыть жалобы группы' : `Показать все жалобы группы (${group.count})`}
            </button>
            {isExpanded && (
              <ul className="stack" style={{ marginTop: 8, paddingLeft: 14 }}>
                {group.reports.map((item) => (
                  <li key={item.id} className="sm" style={{ borderLeft: '2px solid var(--ln)', paddingLeft: 10 }}>
                    <div>
                      <b>{REPORT_TYPE_LABELS[item.type]}</b> · {REPORT_REASON_LABELS[item.reason as ReportReasonCode] ?? item.reason} ·{' '}
                      <span className="mu">{fmtDate(item.createdAt)} · @{item.reporter?.username ?? item.reporterId}</span>
                    </div>
                    {item.details && <div className="mu">{item.details}</div>}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}

        {r.moderatorNote && (
          <div className="mu sm">Решение ({fmtDate(r.resolvedAt)}): {r.moderatorNote}</div>
        )}

        {r.logs.length > 0 && (
          <details>
            <summary className="mu sm" style={{ cursor: 'pointer' }}>История moderationLog ({r.logs.length})</summary>
            <ul className="stack" style={{ marginTop: 8 }}>
              {r.logs.map((l) => (
                <li key={l.id} className="mu sm">
                  {fmtDate(l.createdAt)} · <b>{l.action}</b> · actor: {l.actorId}{l.note ? ` — ${l.note}` : ''}
                </li>
              ))}
            </ul>
          </details>
        )}

        {(r.status === 'open' || r.status === 'in_review') && (
          <div className="stack" style={{ borderTop: '1px solid var(--ln)', paddingTop: 12 }}>
            <label className="fld">
              Комментарий модератора (обязателен при решении/отклонении/бане)
              <textarea
                rows={2}
                maxLength={1000}
                value={notes[r.id] ?? ''}
                onChange={(e) => setNotes((prev) => ({ ...prev, [r.id]: e.target.value }))}
                placeholder="Опишите основание решения…"
              />
            </label>

            <div className="row">
              {r.status === 'open' && (
                <button type="button" className="bt sm" disabled={busyKey === r.id} onClick={() => void runAction(r, 'set_in_review')}>
                  Взять в работу
                </button>
              )}
              {r.status === 'in_review' && (
                <button type="button" className="bt sm" disabled={busyKey === r.id} onClick={() => void runAction(r, 'reopen')}>
                  Вернуть в открытые
                </button>
              )}
              {r.type === 'copyright' ? (
                <>
                  <button type="button" className="bt sm dg" disabled={busyKey === r.id} onClick={() => void runAction(r, 'remove_content')}>
                    Подтвердить нарушение (удалить + страйк)
                  </button>
                  <button type="button" className="bt sm pr" disabled={busyKey === r.id} onClick={() => void runAction(r, 'dismiss')}>
                    Отклонить жалобу
                  </button>
                </>
              ) : (
                <>
                  {r.targetType !== 'user' && (
                    <>
                      <button type="button" className="bt sm" disabled={busyKey === r.id} onClick={() => void runAction(r, 'restrict_content')}>
                        Скрыть контент
                      </button>
                      <button type="button" className="bt sm dg" disabled={busyKey === r.id} onClick={() => void runAction(r, 'remove_content')}>
                        Удалить контент
                      </button>
                      <button type="button" className="bt sm" disabled={busyKey === r.id} onClick={() => void runAction(r, 'restore_content')}>
                        Восстановить контент
                      </button>
                    </>
                  )}
                  <button type="button" className="bt sm" disabled={busyKey === r.id} onClick={() => void runAction(r, 'warn')}>
                    Предупредить
                  </button>
                  <button type="button" className="bt sm" disabled={busyKey === r.id} onClick={() => void runAction(r, 'dismiss')}>
                    Отклонить (нет нарушения)
                  </button>
                </>
              )}
            </div>

            <div className="row" style={{ fontSize: 13 }}>
              <span>Ограничить пользователя:</span>
              <select
                className="in"
                style={{ width: 'auto', padding: '5px 8px' }}
                value={scope}
                onChange={(e) => setRestrictScope((p) => ({ ...p, [r.id]: e.target.value as 'upload' | 'review' }))}
              >
                <option value="upload">загрузка треков</option>
                <option value="review">отзывы</option>
              </select>
              <input
                type="number"
                className="in"
                min={1}
                max={365}
                style={{ width: 76, padding: '5px 8px' }}
                value={days}
                onChange={(e) => setRestrictDays((p) => ({ ...p, [r.id]: Number(e.target.value) || 7 }))}
                aria-label="Дней ограничения"
              />
              <span>дн.</span>
              <button
                type="button"
                className="bt sm"
                disabled={busyKey === r.id}
                onClick={() => void runAction(r, 'restrict_user', { scope, days })}
              >
                Ограничить
              </button>

              <span style={{ marginLeft: 8 }}>Бан (дн., пусто = навсегда):</span>
              <input
                type="text"
                className="in"
                style={{ width: 76, padding: '5px 8px' }}
                value={rawBanDays}
                placeholder="∞"
                onChange={(e) => setBanDays((p) => ({ ...p, [r.id]: e.target.value }))}
                aria-label="Дней бана"
              />
              <button
                type="button"
                className="bt sm dg"
                disabled={busyKey === r.id}
                onClick={() =>
                  void runAction(r, 'ban_user', {
                    days: rawBanDays.trim() ? Number(rawBanDays) : null,
                    reason: (notes[r.id] ?? '').trim(),
                  })
                }
              >
                Забанить
              </button>
            </div>
          </div>
        )}
      </li>
    );
  }

  return (
    <>
      <h1 className="pg-h">Жалобы</h1>
      <p className="pg-sub">Очередь модерации, группировка по объектам, авторские права и архив решений.</p>

      <div className="kpis" style={{ marginBottom: 18 }}>
        <div className="kpi"><b>{counters.activeCount}</b><span>Актуальных</span></div>
        <div className="kpi"><b>{counters.copyrightActiveCount}</b><span>Авторские права</span></div>
        <div className="kpi"><b>{counters.withCounterNoticeCount}</b><span>Со встречным заявлением</span></div>
      </div>

      <Tabs<Tab>
        value={tab}
        onChange={(next) => {
          setTab(next);
          setStatusFilter('all');
          setResolutionFilter('all');
        }}
        label="Разделы жалоб"
        tabs={[
          { id: 'active', label: 'Актуальные', count: counters.activeCount },
          { id: 'archive', label: 'Архив' },
        ]}
      />

      <div className="row" style={{ marginBottom: 16 }}>
        <label className="fld" style={{ minWidth: 180 }}>
          Тип
          <select value={typeFilter} onChange={(e) => setTypeFilter(e.target.value)}>
            <option value="all">Все типы</option>
            {REPORT_TYPES.map((t) => <option key={t} value={t}>{REPORT_TYPE_LABELS[t]}</option>)}
          </select>
        </label>
        <label className="fld" style={{ minWidth: 160 }}>
          Объект
          <select value={targetFilter} onChange={(e) => setTargetFilter(e.target.value)}>
            <option value="all">Все объекты</option>
            {REPORT_TARGET_TYPES.map((t) => <option key={t} value={t}>{REPORT_TARGET_LABELS[t]}</option>)}
          </select>
        </label>
        <label className="fld" style={{ minWidth: 160 }}>
          Статус
          <select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)}>
            <option value="all">Все статусы</option>
            {(tab === 'active' ? (['open', 'in_review'] as ReportStatus[]) : (['resolved', 'rejected', 'stale'] as ReportStatus[])).map((s) => (
              <option key={s} value={s}>{REPORT_STATUS_LABELS[s]}</option>
            ))}
          </select>
        </label>
        {tab === 'archive' && (
          <label className="fld" style={{ minWidth: 190 }}>
            Итог
            <select value={resolutionFilter} onChange={(e) => setResolutionFilter(e.target.value)}>
              <option value="all">Все итоги</option>
              {REPORT_RESOLUTIONS.map((res) => (
                <option key={res} value={res}>{REPORT_RESOLUTION_LABELS[res]}</option>
              ))}
            </select>
          </label>
        )}
      </div>

      {error && <p className="err" role="alert" style={{ marginBottom: 12 }}>{error}</p>}
      {notice && <p className="ok" role="status" style={{ marginBottom: 12 }}>{notice}</p>}

      {loading ? (
        <p className="card em2" role="status">Загрузка жалоб…</p>
      ) : tab === 'active' ? (
        groups.length === 0 ? (
          <p className="card em2">Актуальных жалоб с выбранными фильтрами нет.</p>
        ) : (
          <ul className="stack" style={{ listStyle: 'none', padding: 0, margin: 0 }}>
            {groups.map((g) => renderCard(g.primary, g))}
          </ul>
        )
      ) : archiveItems.length === 0 ? (
        <p className="card em2">В архиве нет записей с выбранными фильтрами.</p>
      ) : (
        <>
          <ul className="stack" style={{ listStyle: 'none', padding: 0, margin: 0 }}>
            {archiveItems.map((item) => renderCard(item))}
          </ul>
          {nextCursor && (
            <div style={{ marginTop: 16, textAlign: 'center' }}>
              <button type="button" className="bt" disabled={loadingMore} onClick={() => void load(nextCursor)}>
                {loadingMore ? 'Загружаем…' : 'Загрузить ещё'}
              </button>
            </div>
          )}
        </>
      )}
    </>
  );
}
