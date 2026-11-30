/**
 * Server-side query layer for `/api/admin/reports` (tabs Active/Archive, counters, grouping, logs).
 */
import type { Firestore } from 'firebase-admin/firestore';
import { toIso, toMillis } from './time.ts';
import { getActiveStrikes } from './strikes.ts';

export interface AdminReportsQuery {
  tab: 'active' | 'archive';
  type?: string;
  targetType?: string;
  status?: string;
  resolution?: string;
  cursor?: string;
  limit?: number;
}

function serializeValue(val: unknown): unknown {
  const ms = toMillis(val as Parameters<typeof toMillis>[0]);
  if (ms !== null && typeof val === 'object' && val !== null) return new Date(ms).toISOString();
  if (Array.isArray(val)) return val.map(serializeValue);
  if (val && typeof val === 'object') {
    return Object.fromEntries(Object.entries(val as Record<string, unknown>).map(([k, v]) => [k, serializeValue(v)]));
  }
  return val;
}

export async function queryAdminReports(db: Firestore, params: AdminReportsQuery) {
  const limit = Math.min(50, Math.max(1, params.limit ?? 25));

  // Counters above tabs always reflect all currently active reports.
  const allActiveSnap = await db.collection('reports').where('status', 'in', ['open', 'in_review']).get();
  let activeCount = 0;
  let copyrightActiveCount = 0;
  let withCounterNoticeCount = 0;
  for (const docSnap of allActiveSnap.docs) {
    const d = docSnap.data();
    activeCount++;
    if (d.type === 'copyright') copyrightActiveCount++;
    if (d.counterNoticeId) withCounterNoticeCount++;
  }

  const targetCache = new Map<string, Record<string, unknown> | null>();
  const userCache = new Map<string, Record<string, unknown> | null>();
  const counterNoticeCache = new Map<string, Record<string, unknown> | null>();
  const logCache = new Map<string, Array<Record<string, unknown>>>();

  const loadUser = async (uid: string): Promise<Record<string, unknown> | null> => {
    if (!uid) return null;
    if (userCache.has(uid)) return userCache.get(uid)!;
    const snap = await db.collection('users').doc(uid).get();
    const out: Record<string, unknown> | null = snap.exists
      ? { ...(snap.data() as Record<string, unknown>), id: snap.id }
      : null;
    userCache.set(uid, out);
    return out;
  };

  const loadTargetPreview = async (targetType: string, targetId: string) => {
    const key = `${targetType}:${targetId}`;
    if (targetCache.has(key)) return targetCache.get(key)!;
    let preview: Record<string, unknown> | null = null;
    if (targetType === 'karaoke') {
      const snap = await db.collection('karaokes').doc(targetId).get();
      if (snap.exists) {
        const d = snap.data()!;
        preview = {
          kind: 'karaoke',
          id: snap.id,
          title: d.title ?? '',
          artist: d.artist ?? '',
          visibility: d.visibility ?? 'public',
          status: d.status ?? 'active',
          restrictedReason: d.restrictedReason ?? null,
          authorId: d.authorId ?? '',
          authorName: d.authorName ?? '',
        };
      }
    } else if (targetType === 'comment') {
      const snap = await db.collection('comments').doc(targetId).get();
      if (snap.exists) {
        const d = snap.data()!;
        preview = {
          kind: 'comment',
          id: snap.id,
          karaokeId: d.karaokeId ?? '',
          userId: d.userId ?? '',
          userName: d.userName ?? '',
          content: d.content ?? '',
          visibility: d.visibility ?? 'public',
        };
      }
    } else if (targetType === 'user') {
      const u = await loadUser(targetId);
      if (u) {
        preview = {
          kind: 'user',
          id: targetId,
          name: u.name ?? '',
          username: u.username ?? '',
          banned: Boolean(u.banned),
          role: u.role ?? 'user',
        };
      }
    }
    targetCache.set(key, preview);
    return preview;
  };

  const loadCounterNotice = async (id: string | null | undefined) => {
    if (!id) return null;
    if (counterNoticeCache.has(id)) return counterNoticeCache.get(id)!;
    const snap = await db.collection('counterNotices').doc(id).get();
    const out = snap.exists ? (serializeValue({ ...snap.data(), id: snap.id }) as Record<string, unknown>) : null;
    counterNoticeCache.set(id, out);
    return out;
  };

  const loadTargetLogs = async (targetType: string, targetId: string) => {
    const key = `${targetType}:${targetId}`;
    if (logCache.has(key)) return logCache.get(key)!;
    const snap = await db
      .collection('moderationLog')
      .where('targetType', '==', targetType)
      .where('targetId', '==', targetId)
      .orderBy('createdAt', 'desc')
      .limit(20)
      .get()
      .catch(async () => {
        const fallback = await db
          .collection('moderationLog')
          .where('targetType', '==', targetType)
          .where('targetId', '==', targetId)
          .get();
        return fallback;
      });
    const list = snap.docs
      .map((d) => serializeValue({ ...d.data(), id: d.id }) as Record<string, unknown>)
      .sort((a, b) => (toMillis(b.createdAt as string) ?? 0) - (toMillis(a.createdAt as string) ?? 0))
      .slice(0, 20);
    logCache.set(key, list);
    return list;
  };

  const enrichReport = async (id: string, d: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const [reporter, owner, preview, counterNotice, logs] = await Promise.all([
      loadUser(String(d.reporterId || '')),
      loadUser(String(d.targetOwnerId || '')),
      loadTargetPreview(String(d.targetType), String(d.targetId)),
      loadCounterNotice(d.counterNoticeId ? String(d.counterNoticeId) : null),
      loadTargetLogs(String(d.targetType), String(d.targetId)),
    ]);

    const ownerStrikes = getActiveStrikes((owner?.copyrightStrikes as never[]) ?? []).length;
    return {
      ...(serializeValue(d) as Record<string, unknown>),
      id,
      createdAt: toIso(d.createdAt as Parameters<typeof toIso>[0]),
      updatedAt: toIso(d.updatedAt as Parameters<typeof toIso>[0]),
      resolvedAt: toIso(d.resolvedAt as Parameters<typeof toIso>[0]),
      noticeSentToAuthorAt: toIso(d.noticeSentToAuthorAt as Parameters<typeof toIso>[0]),
      counterNoticeDeadline: toIso(d.counterNoticeDeadline as Parameters<typeof toIso>[0]),
      restoreAfter: toIso(d.restoreAfter as Parameters<typeof toIso>[0]),
      reporter: reporter ? { id: reporter.id, name: reporter.name, username: reporter.username } : null,
      owner: owner
        ? {
            id: owner.id,
            name: owner.name,
            username: owner.username,
            banned: Boolean(owner.banned),
            activeStrikes: ownerStrikes,
          }
        : null,
      targetPreview: preview,
      counterNotice,
      logs,
    };
  };

  const matchesFilters = (d: Record<string, unknown>) => {
    if (params.type && params.type !== 'all' && d.type !== params.type) return false;
    if (params.targetType && params.targetType !== 'all' && d.targetType !== params.targetType) return false;
    if (params.status && params.status !== 'all' && d.status !== params.status) return false;
    if (params.tab === 'archive' && params.resolution && params.resolution !== 'all' && d.resolution !== params.resolution) {
      return false;
    }
    return true;
  };

  if (params.tab === 'active') {
    const filtered = allActiveSnap.docs
      .map((doc) => ({ id: doc.id, data: doc.data() }))
      .filter((x) => matchesFilters(x.data))
      .sort((a, b) => (toMillis(a.data.createdAt) ?? 0) - (toMillis(b.data.createdAt) ?? 0));

    const enriched = await Promise.all(filtered.map((x) => enrichReport(x.id, x.data)));
    const groupMap = new Map<
      string,
      {
        groupKey: string;
        targetType: string;
        targetId: string;
        count: number;
        oldestCreatedAt: string | null;
        hasCopyright: boolean;
        hasCounterNotice: boolean;
        primary: Record<string, unknown>;
        reports: Array<Record<string, unknown>>;
      }
    >();

    for (const item of enriched) {
      const gk = String(item.groupKey);
      const existing = groupMap.get(gk);
      if (!existing) {
        groupMap.set(gk, {
          groupKey: gk,
          targetType: String(item.targetType),
          targetId: String(item.targetId),
          count: 1,
          oldestCreatedAt: (item.createdAt as string | null) ?? null,
          hasCopyright: item.type === 'copyright',
          hasCounterNotice: Boolean(item.counterNoticeId),
          primary: item,
          reports: [item],
        });
      } else {
        existing.count++;
        existing.reports.push(item);
        if (item.type === 'copyright') existing.hasCopyright = true;
        if (item.counterNoticeId) existing.hasCounterNotice = true;
      }
    }

    return {
      counters: { activeCount, copyrightActiveCount, withCounterNoticeCount },
      groups: [...groupMap.values()],
      items: enriched,
      nextCursor: null,
    };
  }

  // Archive tab: cursor-based pagination, 25 per page, sorted resolvedAt desc.
  const archiveStatuses = params.status && ['resolved', 'rejected', 'stale'].includes(params.status)
    ? [params.status]
    : ['resolved', 'rejected', 'stale'];

  const archiveSnap = await db.collection('reports').where('status', 'in', archiveStatuses).get();
  const sorted = archiveSnap.docs
    .map((doc) => ({ id: doc.id, data: doc.data() }))
    .filter((x) => matchesFilters(x.data))
    .sort((a, b) => {
      const bMs = toMillis(b.data.resolvedAt) ?? toMillis(b.data.updatedAt) ?? 0;
      const aMs = toMillis(a.data.resolvedAt) ?? toMillis(a.data.updatedAt) ?? 0;
      return bMs - aMs || b.id.localeCompare(a.id);
    });

  let startIdx = 0;
  if (params.cursor) {
    const idx = sorted.findIndex((x) => x.id === params.cursor);
    if (idx >= 0) startIdx = idx + 1;
  }

  const page = sorted.slice(startIdx, startIdx + limit);
  const nextCursor = startIdx + limit < sorted.length ? page[page.length - 1]?.id ?? null : null;
  const items = await Promise.all(page.map((x) => enrichReport(x.id, x.data)));

  return {
    counters: { activeCount, copyrightActiveCount, withCounterNoticeCount },
    groups: [],
    items,
    nextCursor,
  };
}
