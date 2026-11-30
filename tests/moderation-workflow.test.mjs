/**
 * Unit & integration tests for reporting, moderation workflow, copyright 14+14d,
 * strikes & recalculation, 3-tier enforcement, blocked audio hashes, roles and appeals.
 * Uses an in-memory Firestore mock and mocked Auth/fetch dependencies.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Timestamp } from 'firebase-admin/firestore';

import {
  canTransitionReportStatus,
  DAY_MS,
} from '../lib/moderation/status.ts';
import { createReport } from '../lib/moderation/reports-service.ts';
import { executeModerationAction } from '../lib/moderation/actions-service.ts';
import { markStaleReports } from '../lib/moderation/stale.ts';
import { createCounterNotice } from '../lib/moderation/counter-notices-service.ts';
import { addCopyrightStrike, getActiveStrikes, revokeCopyrightStrike } from '../lib/moderation/strikes.ts';
import { runModerationCron } from '../lib/moderation/cron.ts';
import { createAppeal, decideAppeal } from '../lib/moderation/appeals-service.ts';
import { authenticateRequest, requireAdmin, requireStaff } from '../lib/moderation/auth.ts';
import { queryAdminReports } from '../lib/moderation/admin-queries.ts';
import { confirmAudioUpload, sha256Hex, signUpload, SUPABASE_BUCKET, SUPABASE_URL } from '../lib/server/storage.ts';

function getByPath(obj, path) {
  return path.split('.').reduce((acc, part) => (acc && typeof acc === 'object' ? acc[part] : undefined), obj);
}

function setByPath(obj, path, value) {
  const parts = path.split('.');
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const k = parts[i];
    if (!cur[k] || typeof cur[k] !== 'object') cur[k] = {};
    else cur[k] = { ...cur[k] };
    cur = cur[k];
  }
  cur[parts[parts.length - 1]] = value;
}

function cloneVal(v) {
  if (v instanceof Timestamp) return Timestamp.fromMillis(v.toMillis());
  if (Array.isArray(v)) return v.map(cloneVal);
  if (v && typeof v === 'object') {
    const out = {};
    for (const [k, val] of Object.entries(v)) out[k] = cloneVal(val);
    return out;
  }
  return v;
}

function createMockFirestore(initial = {}) {
  const store = new Map();
  let autoSeq = 1;

  function ensureCol(name) {
    if (!store.has(name)) store.set(name, new Map());
    return store.get(name);
  }

  for (const [col, docs] of Object.entries(initial)) {
    const map = ensureCol(col);
    for (const [id, data] of Object.entries(docs)) {
      map.set(id, cloneVal(data));
    }
  }

  function makeSnap(colName, id) {
    const data = ensureCol(colName).get(id);
    const ref = makeDocRef(colName, id);
    return {
      id,
      ref,
      exists: data !== undefined,
      data: () => (data !== undefined ? cloneVal(data) : undefined),
    };
  }

  function makeDocRef(colName, id) {
    return {
      id,
      path: `${colName}/${id}`,
      async get() {
        return makeSnap(colName, id);
      },
      async set(data) {
        ensureCol(colName).set(id, cloneVal(data));
      },
      async update(patch) {
        const col = ensureCol(colName);
        const cur = col.get(id);
        if (!cur) throw new Error(`Document ${colName}/${id} not found`);
        const next = cloneVal(cur);
        for (const [k, v] of Object.entries(patch)) {
          setByPath(next, k, cloneVal(v));
        }
        col.set(id, next);
      },
      async delete() {
        ensureCol(colName).delete(id);
      },
    };
  }

  function makeQuery(colName, filters = [], limitVal = null) {
    return {
      where(field, op, value) {
        return makeQuery(colName, [...filters, { field, op, value }], limitVal);
      },
      limit(n) {
        return makeQuery(colName, filters, n);
      },
      async get() {
        const col = ensureCol(colName);
        let docs = [];
        for (const [id] of col.entries()) {
          const snap = makeSnap(colName, id);
          const data = snap.data();
          const matches = filters.every((f) => {
            const val = getByPath(data, f.field);
            if (f.op === '==') return val === f.value;
            if (f.op === 'in') return Array.isArray(f.value) && f.value.includes(val);
            return false;
          });
          if (matches) docs.push(snap);
        }
        if (limitVal !== null) docs = docs.slice(0, limitVal);
        return {
          empty: docs.length === 0,
          size: docs.length,
          docs,
        };
      },
    };
  }

  return {
    raw: store,
    collection(name) {
      return {
        doc(id) {
          return makeDocRef(name, id ?? `auto_${autoSeq++}`);
        },
        async add(data) {
          const id = `auto_${autoSeq++}`;
          const ref = makeDocRef(name, id);
          await ref.set(data);
          return ref;
        },
        where(field, op, value) {
          return makeQuery(name, [{ field, op, value }]);
        },
        limit(n) {
          return makeQuery(name, [], n);
        },
        async get() {
          return makeQuery(name).get();
        },
      };
    },
    async runTransaction(fn) {
      const tx = {
        get: (ref) => ref.get(),
        set: (ref, data) => {
          ensureCol(ref.path.split('/')[0]).set(ref.id, cloneVal(data));
          return tx;
        },
        update: (ref, patch) => {
          const [colName, id] = ref.path.split('/');
          const cur = ensureCol(colName).get(id);
          if (!cur) throw new Error(`Document ${ref.path} not found`);
          const next = cloneVal(cur);
          for (const [k, v] of Object.entries(patch)) setByPath(next, k, cloneVal(v));
          ensureCol(colName).set(id, next);
          return tx;
        },
        delete: (ref) => {
          const [colName, id] = ref.path.split('/');
          ensureCol(colName).delete(id);
          return tx;
        },
      };
      return await fn(tx);
    },
  };
}

const T0 = Date.UTC(2026, 5, 1, 12, 0, 0);

test('status transitions: allowed transitions succeed and invalid transitions are rejected with 409', async () => {
  assert.equal(canTransitionReportStatus('open', 'in_review'), true);
  assert.equal(canTransitionReportStatus('in_review', 'open'), true);
  assert.equal(canTransitionReportStatus('open', 'resolved'), true);
  assert.equal(canTransitionReportStatus('in_review', 'rejected'), true);
  assert.equal(canTransitionReportStatus('open', 'stale'), true);

  assert.equal(canTransitionReportStatus('resolved', 'open'), false);
  assert.equal(canTransitionReportStatus('rejected', 'in_review'), false);
  assert.equal(canTransitionReportStatus('stale', 'resolved'), false);

  const db = createMockFirestore({
    users: { mod1: { id: 'mod1', role: 'moderator', name: 'Mod' } },
    reports: {
      r_closed: {
        type: 'spam',
        targetType: 'karaoke',
        targetId: 'k1',
        targetOwnerId: 'u1',
        reporterId: 'u2',
        status: 'resolved',
        resolution: 'no_violation',
        groupKey: 'karaoke:k1',
        createdAt: Timestamp.fromMillis(T0),
        updatedAt: Timestamp.fromMillis(T0),
      },
    },
  });

  const r1 = await executeModerationAction(db, { uid: 'mod1', role: 'moderator' }, {
    reportId: 'r_closed',
    statusChange: 'in_review',
  }, T0);
  assert.equal(r1.ok, false);
  assert.equal(r1.status, 409);

  const r2 = await executeModerationAction(db, { uid: 'mod1', role: 'moderator' }, {
    reportId: 'r_closed',
    action: 'remove_content',
    note: 'Попытка повторно решить',
  }, T0);
  assert.equal(r2.ok, false);
  assert.equal(r2.status, 409);
});

test('markStaleReports handles all 4 stale conditions and exempts copyright from 30-day expiry', async () => {
  const oldMs = T0 - 31 * DAY_MS;
  const freshMs = T0 - 5 * DAY_MS;
  const db = createMockFirestore({
    users: {
      owner_ok: { id: 'owner_ok', role: 'user' },
      owner_banned: { id: 'owner_banned', role: 'user', banned: true, bannedUntil: null },
    },
    karaokes: {
      k_deleted: { id: 'k_deleted', authorId: 'owner_ok', status: 'deleted', visibility: 'removed' },
      k_alive: { id: 'k_alive', authorId: 'owner_ok', status: 'active', visibility: 'public' },
      k_owner_banned: { id: 'k_owner_banned', authorId: 'owner_banned', status: 'active', visibility: 'restricted' },
      k_dup: { id: 'k_dup', authorId: 'owner_ok', status: 'active', visibility: 'public' },
    },
    reports: {
      r_target_deleted: {
        type: 'spam',
        targetType: 'karaoke',
        targetId: 'k_deleted',
        targetOwnerId: 'owner_ok',
        status: 'open',
        groupKey: 'karaoke:k_deleted',
        createdAt: Timestamp.fromMillis(freshMs),
        updatedAt: Timestamp.fromMillis(freshMs),
      },
      r_owner_banned: {
        type: 'abuse',
        targetType: 'karaoke',
        targetId: 'k_owner_banned',
        targetOwnerId: 'owner_banned',
        status: 'in_review',
        groupKey: 'karaoke:k_owner_banned',
        createdAt: Timestamp.fromMillis(freshMs),
        updatedAt: Timestamp.fromMillis(freshMs),
      },
      r_dup_older: {
        type: 'spam',
        targetType: 'karaoke',
        targetId: 'k_dup',
        targetOwnerId: 'owner_ok',
        status: 'open',
        groupKey: 'karaoke:k_dup',
        createdAt: Timestamp.fromMillis(freshMs - 2 * DAY_MS),
        updatedAt: Timestamp.fromMillis(freshMs - 2 * DAY_MS),
      },
      r_dup_later_resolved: {
        type: 'spam',
        targetType: 'karaoke',
        targetId: 'k_dup',
        targetOwnerId: 'owner_ok',
        status: 'resolved',
        resolution: 'content_removed',
        groupKey: 'karaoke:k_dup',
        createdAt: Timestamp.fromMillis(freshMs),
        updatedAt: Timestamp.fromMillis(freshMs),
      },
      r_expired_non_copy: {
        type: 'other',
        targetType: 'karaoke',
        targetId: 'k_alive',
        targetOwnerId: 'owner_ok',
        status: 'open',
        groupKey: 'karaoke:k_alive',
        createdAt: Timestamp.fromMillis(oldMs),
        updatedAt: Timestamp.fromMillis(oldMs),
      },
      r_old_copyright: {
        type: 'copyright',
        targetType: 'karaoke',
        targetId: 'k_alive',
        targetOwnerId: 'owner_ok',
        status: 'in_review',
        groupKey: 'karaoke:k_alive',
        createdAt: Timestamp.fromMillis(oldMs),
        updatedAt: Timestamp.fromMillis(oldMs),
      },
    },
  });

  const res = await markStaleReports(db, { nowMs: T0 });
  assert.equal(res.updated, 4);
  assert.deepEqual(res.byResolution, { target_deleted: 2, duplicate: 1, expired: 1 });

  const rep = (id) => db.raw.get('reports').get(id);
  assert.equal(rep('r_target_deleted').status, 'stale');
  assert.equal(rep('r_target_deleted').resolution, 'target_deleted');
  assert.equal(rep('r_owner_banned').status, 'stale');
  assert.equal(rep('r_owner_banned').resolution, 'target_deleted');
  assert.equal(rep('r_dup_older').status, 'stale');
  assert.equal(rep('r_dup_older').resolution, 'duplicate');
  assert.equal(rep('r_expired_non_copy').status, 'stale');
  assert.equal(rep('r_expired_non_copy').resolution, 'expired');
  // Copyright report > 30 days MUST stay active
  assert.equal(rep('r_old_copyright').status, 'in_review');
});

test('createReport: validation, self-report (403), duplicate (409), 10/24h rate limit (429)', async () => {
  const initial = {
    users: {
      reporter: { id: 'reporter', role: 'user' },
      author: { id: 'author', role: 'user' },
    },
    karaokes: {},
  };
  for (let i = 1; i <= 12; i++) {
    initial.karaokes[`k_${i}`] = {
      id: `k_${i}`,
      authorId: i === 12 ? 'reporter' : 'author',
      title: `Track ${i}`,
      status: 'active',
      visibility: 'public',
    };
  }
  const db = createMockFirestore(initial);

  // Invalid reason for type
  const badReason = await createReport(db, 'reporter', {
    type: 'spam',
    targetType: 'karaoke',
    targetId: 'k_1',
    reason: 'wrong_reason',
  }, T0);
  assert.equal(badReason.ok, false);
  assert.equal(badReason.status, 400);

  // "other" requires non-empty details
  const emptyOther = await createReport(db, 'reporter', {
    type: 'other',
    targetType: 'karaoke',
    targetId: 'k_1',
    reason: 'other',
    details: '   ',
  }, T0);
  assert.equal(emptyOther.ok, false);
  assert.equal(emptyOther.status, 400);

  // Self-report -> 403
  const selfRep = await createReport(db, 'reporter', {
    type: 'spam',
    targetType: 'karaoke',
    targetId: 'k_12',
    reason: 'advertising',
  }, T0);
  assert.equal(selfRep.ok, false);
  assert.equal(selfRep.status, 403);

  // 1st valid report succeeds
  const first = await createReport(db, 'reporter', {
    type: 'spam',
    targetType: 'karaoke',
    targetId: 'k_1',
    reason: 'advertising',
    details: 'Спам в описании',
  }, T0);
  assert.equal(first.ok, true);

  // Duplicate active report on same object -> 409
  const dup = await createReport(db, 'reporter', {
    type: 'abuse',
    targetType: 'karaoke',
    targetId: 'k_1',
    reason: 'harassment',
  }, T0 + 1000);
  assert.equal(dup.ok, false);
  assert.equal(dup.status, 409);

  // Submit 9 more distinct reports (total 10 in 24h)
  for (let i = 2; i <= 10; i++) {
    const ok = await createReport(db, 'reporter', {
      type: 'spam',
      targetType: 'karaoke',
      targetId: `k_${i}`,
      reason: 'advertising',
    }, T0 + i * 1000);
    assert.equal(ok.ok, true);
  }

  // 11th report within 24h -> 429
  const limited = await createReport(db, 'reporter', {
    type: 'spam',
    targetType: 'karaoke',
    targetId: 'k_11',
    reason: 'advertising',
  }, T0 + 20_000);
  assert.equal(limited.ok, false);
  assert.equal(limited.status, 429);

  // Next day (> 24h) succeeds again
  const nextDay = await createReport(db, 'reporter', {
    type: 'spam',
    targetType: 'karaoke',
    targetId: 'k_11',
    reason: 'advertising',
  }, T0 + DAY_MS + 30_000);
  assert.equal(nextDay.ok, true);
});

test('copyright flow: immediate restrict preserves unlisted visibility, counter-notice 14d restore, missed deadline auto-remove + blocked SHA-256 + strike', async () => {
  const hash1 = sha256Hex(new Uint8Array([1, 2, 3, 4]));
  const db = createMockFirestore({
    users: {
      claimant: { id: 'claimant', role: 'user' },
      author: { id: 'author', role: 'user', copyrightStrikes: [] },
    },
    karaokes: {
      k_restore: {
        id: 'k_restore',
        authorId: 'author',
        title: 'Disputed Track',
        status: 'active',
        visibility: 'unlisted',
      },
      k_expire: {
        id: 'k_expire',
        authorId: 'author',
        title: 'No Counter Track',
        status: 'active',
        visibility: 'public',
        audioSha256: hash1,
      },
    },
  });

  const copyPayload = (targetId) => ({
    type: 'copyright',
    targetType: 'karaoke',
    targetId,
    reason: 'audio_infringed',
    details: 'Этот трек полностью копирует нашу оригинальную фонограмму без разрешения правообладателя.',
    claimant: { name: 'Label LLC', email: 'dmca@label.example', relationship: 'owner' },
    originalWorkUrl: 'https://label.example/original-song',
    statementGoodFaith: true,
    statementAccuracy: true,
    signature: 'Иван Петров',
  });

  // Both copyright claims immediately restrict tracks
  const r1 = await createReport(db, 'claimant', copyPayload('k_restore'), T0);
  const r2 = await createReport(db, 'claimant', copyPayload('k_expire'), T0);
  assert.equal(r1.ok, true);
  assert.equal(r1.restrictedImmediately, true);

  const trackRestore = db.raw.get('karaokes').get('k_restore');
  assert.equal(trackRestore.visibility, 'restricted');
  assert.equal(trackRestore.visibilityBeforeRestriction, 'unlisted');

  // Author files counter-notice on k_restore before 14 days
  const cn = await createCounterNotice(db, 'author', {
    reportId: r1.reportId,
    statement: 'У меня есть лицензия от правообладателя и подтверждающие документы на использование трека.',
    signature: 'Автор Караоке',
    contactEmail: 'author@example.com',
  }, T0 + 2 * DAY_MS);
  assert.equal(cn.ok, true);
  assert.equal(db.raw.get('reports').get(r1.reportId).status, 'in_review');

  // Counter-notice on already submitted report -> 409; expired deadline -> 409
  const cnDup = await createCounterNotice(db, 'author', {
    reportId: r1.reportId,
    statement: 'Повторное заявление с достаточно длинным текстом более двадцати символов.',
    signature: 'Автор Караоке',
    contactEmail: 'author@example.com',
  }, T0 + 3 * DAY_MS);
  assert.equal(cnDup.status, 409);

  const cnLate = await createCounterNotice(db, 'author', {
    reportId: r2.reportId,
    statement: 'Опоздавшее заявление после 14 суток, должно быть отклонено сервером.',
    signature: 'Автор Караоке',
    contactEmail: 'author@example.com',
  }, T0 + 15 * DAY_MS);
  assert.equal(cnLate.status, 409);

  // Cron at +14d+1h: k_expire removed + SHA-256 blocked + strike 1 issued; k_restore waits until T0 + 2d + 14d
  const cron1 = await runModerationCron(db, T0 + 14 * DAY_MS + 3600_000);
  assert.equal(cron1.copyrightAutoRemoved, 1);
  assert.equal(cron1.copyrightAutoRestored, 0);
  assert.equal(db.raw.get('karaokes').get('k_expire').visibility, 'removed');
  assert.ok(db.raw.get('blockedAudioHashes').get(hash1));
  assert.equal(db.raw.get('users').get('author').copyrightStrikes.length, 1);

  // Re-upload of blocked audio hash via confirmAudioUpload returns 422
  const prevKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const prevFetch = globalThis.fetch;
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-key';
  const deletedPrefixes = [];
  globalThis.fetch = async (url, init) => {
    const sUrl = String(url);
    if (sUrl.includes('accounts:lookup')) {
      return new Response(JSON.stringify({ users: [{ localId: 'other_user', emailVerified: true }] }), { status: 200 });
    }
    if (sUrl.includes('firestore.googleapis.com')) {
      return new Response(JSON.stringify({ fields: { banned: { booleanValue: false } } }), { status: 200 });
    }
    if (init?.method === 'DELETE') {
      deletedPrefixes.push(JSON.parse(init.body).prefixes);
      return new Response(JSON.stringify([]), { status: 200 });
    }
    return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 });
  };
  try {
    const confirmRes = await confirmAudioUpload(
      new Request('http://localhost/api/storage/confirm', {
        method: 'POST',
        headers: { Authorization: 'Bearer tok', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          publicUrl: `${SUPABASE_URL}/storage/v1/object/public/${SUPABASE_BUCKET}/audio/other_user/test.mp3`,
        }),
      }),
      { isBlockedHash: async (sha) => db.raw.get('blockedAudioHashes').has(sha) }
    );
    assert.equal(confirmRes.status, 422);
    assert.deepEqual(deletedPrefixes[0], ['audio/other_user/test.mp3']);

    // Also test signOrUpload rejects upload-restricted users with 403
    globalThis.fetch = async (url) => {
      const sUrl = String(url);
      if (sUrl.includes('accounts:lookup')) {
        return new Response(JSON.stringify({ users: [{ localId: 'author', emailVerified: true }] }), { status: 200 });
      }
      if (sUrl.includes('firestore.googleapis.com')) {
        return new Response(
          JSON.stringify({
            fields: {
              restrictions: {
                mapValue: {
                  fields: { upload: { timestampValue: new Date(Date.now() + 3600_000).toISOString() } },
                },
              },
            },
          }),
          { status: 200 }
        );
      }
      return new Response('{}', { status: 200 });
    };
    const restrictedUpload = await signUpload(
      new Request('http://localhost/api/storage/upload', {
        method: 'POST',
        headers: { Authorization: 'Bearer tok', 'Content-Type': 'application/json' },
        body: JSON.stringify({ folder: 'audio', contentType: 'audio/mpeg', size: 1024 }),
      })
    );
    assert.equal(restrictedUpload.status, 403);
  } finally {
    globalThis.fetch = prevFetch;
    if (prevKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = prevKey;
  }

  // Cron at +16d+1h: k_restore auto-restored back to visibilityBeforeRestriction ('unlisted')
  const cron2 = await runModerationCron(db, T0 + 16 * DAY_MS + 3600_000);
  assert.equal(cron2.copyrightAutoRestored, 1);
  assert.equal(db.raw.get('karaokes').get('k_restore').visibility, 'unlisted');
  assert.equal(db.raw.get('karaokes').get('k_restore').restrictedReason, null);
  assert.equal(db.raw.get('reports').get(r1.reportId).status, 'rejected');
  assert.equal(db.raw.get('reports').get(r1.reportId).resolution, 'no_violation');
});

test('strikes: 1/2/3 consequences, 90-day expiry, and appeal revocation lifts ban & upload restriction', async () => {
  const revokedUsers = [];
  const fakeAuth = { revokeRefreshTokens: async (uid) => { revokedUsers.push(uid); } };

  const db = createMockFirestore({
    users: {
      author: { id: 'author', role: 'user', copyrightStrikes: [] },
      mod1: { id: 'mod1', role: 'moderator' },
      adm1: { id: 'adm1', role: 'admin' },
    },
    karaokes: {
      t1: { id: 't1', authorId: 'author', title: 'Track 1', status: 'active', visibility: 'public' },
    },
    comments: {
      c1: { id: 'c1', userId: 'author', visibility: 'public', content: 'hi' },
    },
    reports: {
      rep1: { type: 'copyright', targetType: 'karaoke', targetId: 't1', targetOwnerId: 'author', status: 'resolved', resolution: 'content_removed', moderatorId: 'system', createdAt: Timestamp.fromMillis(T0), resolvedAt: Timestamp.fromMillis(T0) },
      rep2: { type: 'copyright', targetType: 'karaoke', targetId: 't1', targetOwnerId: 'author', status: 'resolved', resolution: 'content_removed', moderatorId: 'system', createdAt: Timestamp.fromMillis(T0), resolvedAt: Timestamp.fromMillis(T0) },
      rep3: { type: 'copyright', targetType: 'karaoke', targetId: 't1', targetOwnerId: 'author', status: 'resolved', resolution: 'content_removed', moderatorId: 'system', createdAt: Timestamp.fromMillis(T0), resolvedAt: Timestamp.fromMillis(T0) },
    },
  });

  await addCopyrightStrike(db, 'author', 'rep1', T0, fakeAuth);
  assert.equal(getActiveStrikes(db.raw.get('users').get('author').copyrightStrikes, T0).length, 1);
  assert.equal(db.raw.get('users').get('author').banned ?? false, false);

  await addCopyrightStrike(db, 'author', 'rep2', T0 + 1000, fakeAuth);
  const after2 = db.raw.get('users').get('author');
  assert.ok(after2.restrictions?.upload, '2nd strike restricts uploads for 7 days');
  assert.equal(after2.banned ?? false, false);

  await addCopyrightStrike(db, 'author', 'rep3', T0 + 2000, fakeAuth);
  const after3 = db.raw.get('users').get('author');
  assert.equal(after3.banned, true);
  assert.equal(after3.bannedUntil, null);
  assert.ok(revokedUsers.includes('author'));
  assert.equal(db.raw.get('karaokes').get('t1').visibility, 'restricted');
  assert.equal(db.raw.get('comments').get('c1').visibility, 'removed');

  // Strike older than 90 days expires naturally
  assert.equal(getActiveStrikes(after3.copyrightStrikes, T0 + 91 * DAY_MS).length, 0);

  // Admin revokes strike #3 -> ban lifted & tracks/comments restored (now 2 strikes left, upload restriction remains)
  const rRev3 = await revokeCopyrightStrike(db, 'author', 'rep3', 'adm1', 'Ошибочный страйк', T0 + 3000, fakeAuth);
  assert.equal(rRev3.activeCount, 2);
  assert.equal(db.raw.get('users').get('author').banned, false);
  assert.equal(db.raw.get('karaokes').get('t1').visibility, 'public');
  assert.equal(db.raw.get('comments').get('c1').visibility, 'public');
  assert.ok(db.raw.get('users').get('author').restrictions?.upload);

  // Admin revokes strike #2 -> 1 active strike left -> auto upload restriction lifted too
  const rRev2 = await revokeCopyrightStrike(db, 'author', 'rep2', 'adm1', 'Снят второй', T0 + 4000, fakeAuth);
  assert.equal(rRev2.activeCount, 1);
  assert.equal(db.raw.get('users').get('author').restrictions?.upload, null);
});

test('role permissions, instant ban auth enforcement, lazy temp ban expiry, and admin protection', async () => {
  const revoked = [];
  const fakeAdminAuth = { revokeRefreshTokens: async (uid) => { revoked.push(uid); } };
  let now = T0;
  const fakeVerifyAuth = {
    verifyIdToken: async (token) => ({ uid: token, email: `${token}@ex.com`, email_verified: true }),
  };

  const db = createMockFirestore({
    users: {
      user1: { id: 'user1', role: 'user', name: 'U1' },
      mod1: { id: 'mod1', role: 'moderator', name: 'Mod1' },
      adm1: { id: 'adm1', role: 'admin', name: 'Admin1' },
    },
    karaokes: {
      t1: { id: 't1', authorId: 'user1', title: 'Track 1', status: 'active', visibility: 'public' },
    },
  });

  // 1. Moderator cannot ban/restrict admin (403) or self (403)
  const banAdmin = await executeModerationAction(db, { uid: 'mod1', role: 'moderator' }, {
    targetType: 'user',
    targetId: 'adm1',
    action: 'ban_user',
    note: 'Попытка бана админа',
    params: { days: 7 },
  }, now, fakeAdminAuth);
  assert.equal(banAdmin.status, 403);

  const banSelf = await executeModerationAction(db, { uid: 'mod1', role: 'moderator' }, {
    targetType: 'user',
    targetId: 'mod1',
    action: 'warn',
    note: 'Себя',
  }, now, fakeAdminAuth);
  assert.equal(banSelf.status, 403);

  // 2. Admin bans user1 for 5 days -> instant auth refusal (403 "banned") without disabling Auth account
  const banByAdmin = await executeModerationAction(db, { uid: 'adm1', role: 'admin' }, {
    targetType: 'user',
    targetId: 'user1',
    action: 'ban_user',
    note: 'Нарушение правил',
    params: { days: 5 },
  }, now, fakeAdminAuth);
  assert.equal(banByAdmin.ok, true);
  assert.ok(revoked.includes('user1'));
  assert.equal(db.raw.get('karaokes').get('t1').visibility, 'restricted');

  // Ordinary routes reject banned user with 403 code 'banned', while allowBanned routes allow
  const authDenied = await authenticateRequest(
    new Request('http://localhost/api/reports', { headers: { Authorization: 'Bearer user1' } }),
    { deps: { auth: fakeVerifyAuth, db, nowMs: () => now } }
  );
  assert.equal(authDenied.ok, false);
  assert.equal(authDenied.status, 403);
  assert.equal(authDenied.code, 'banned');

  const authAppealOk = await authenticateRequest(
    new Request('http://localhost/api/me/ban-status', { headers: { Authorization: 'Bearer user1' } }),
    { allowBanned: true, deps: { auth: fakeVerifyAuth, db, nowMs: () => now } }
  );
  assert.equal(authAppealOk.ok, true);
  assert.equal(authAppealOk.ctx.banned, true);

  // Moderator cannot unban an admin-issued ban (403), but admin can
  const modUnban = await executeModerationAction(db, { uid: 'mod1', role: 'moderator' }, {
    targetType: 'user',
    targetId: 'user1',
    action: 'unban_user',
    note: 'Снятие',
  }, now, fakeAdminAuth);
  assert.equal(modUnban.status, 403);

  // Advance clock past 5 days -> lazy expiry on authenticateRequest unbans user1 & restores t1!
  now = T0 + 6 * DAY_MS;
  const authAfterExpiry = await authenticateRequest(
    new Request('http://localhost/api/reports', { headers: { Authorization: 'Bearer user1' } }),
    { deps: { auth: fakeVerifyAuth, db, nowMs: () => now } }
  );
  assert.equal(authAfterExpiry.ok, true);
  assert.equal(authAfterExpiry.ctx.banned, false);
  assert.equal(db.raw.get('karaokes').get('t1').visibility, 'public');

  // Staff / admin role checks
  const modStaff = await requireStaff(
    new Request('http://localhost/api/admin/reports', { headers: { Authorization: 'Bearer mod1' } }),
    { auth: fakeVerifyAuth, db, nowMs: () => now }
  );
  assert.equal(modStaff.ok, true);

  const modAsAdmin = await requireAdmin(
    new Request('http://localhost/api/admin/users/role', { headers: { Authorization: 'Bearer mod1' } }),
    { auth: fakeVerifyAuth, db, nowMs: () => now }
  );
  assert.equal(modAsAdmin.ok, false);
  assert.equal(modAsAdmin.status, 403);

  // queryAdminReports returns counters & paginated items for archive
  const admReports = await queryAdminReports(db, { tab: 'archive' });
  assert.equal(admReports.counters.activeCount, 0);
  assert.ok(Array.isArray(admReports.items));
});

test('appeals: duplicate guard, 30-day window, self-review guard (403), moderator vs admin permissions, rollback', async () => {
  const db = createMockFirestore({
    users: {
      user1: { id: 'user1', role: 'user', banned: true, banReason: 'Ошибочный бан', bannedBy: 'mod1', bannedByRole: 'moderator', copyrightStrikes: [{ reportId: 'rep_s', createdAt: Timestamp.fromMillis(T0), revokedAt: null }] },
      userOld: { id: 'userOld', role: 'user', banned: true, banReason: 'Старый бан' },
      mod1: { id: 'mod1', role: 'moderator' },
      mod2: { id: 'mod2', role: 'moderator' },
      adm1: { id: 'adm1', role: 'admin' },
    },
    karaokes: {
      t1: { id: 't1', authorId: 'user1', title: 'Track', visibility: 'restricted', visibilityBeforeRestriction: 'public', restrictedReason: 'owner_banned' },
    },
    moderationLog: {
      l_ban1: { actorId: 'mod1', action: 'user_banned', targetType: 'user', targetId: 'user1', createdAt: Timestamp.fromMillis(T0) },
      l_ban_old: { actorId: 'mod1', action: 'user_banned', targetType: 'user', targetId: 'userOld', createdAt: Timestamp.fromMillis(T0 - 40 * DAY_MS) },
    },
  });

  // Expired > 30 days -> 400
  const lateAppeal = await createAppeal(db, 'userOld', {
    subjectType: 'ban',
    subjectId: 'userOld',
    text: 'Очень подробная апелляция на старый бан, отправленная после 30 суток.',
  }, T0);
  assert.equal(lateAppeal.ok, false);
  assert.equal(lateAppeal.status, 400);

  // Valid ban appeal
  const apBan = await createAppeal(db, 'user1', {
    subjectType: 'ban',
    subjectId: 'user1',
    text: 'Я ничего не нарушал, пожалуйста пересмотрите блокировку аккаунта.',
  }, T0 + DAY_MS);
  assert.equal(apBan.ok, true);

  // Duplicate appeal -> 409
  const apDup = await createAppeal(db, 'user1', {
    subjectType: 'ban',
    subjectId: 'user1',
    text: 'Вторая попытка отправить апелляцию по тому же решению.',
  }, T0 + 2 * DAY_MS);
  assert.equal(apDup.ok, false);
  assert.equal(apDup.status, 409);

  // Self-review by mod1 -> 403
  const selfRev = await decideAppeal(db, { uid: 'mod1', role: 'moderator' }, {
    appealId: apBan.appealId,
    decision: 'accepted',
  }, T0 + 2 * DAY_MS);
  assert.equal(selfRev.ok, false);
  assert.equal(selfRev.status, 403);

  // Another moderator (mod2) can accept mod1's ban appeal and restore tracks
  const mod2Accept = await decideAppeal(db, { uid: 'mod2', role: 'moderator' }, {
    appealId: apBan.appealId,
    decision: 'accepted',
    reviewerNote: 'Бан снят после проверки',
  }, T0 + 2 * DAY_MS);
  assert.equal(mod2Accept.ok, true);
  assert.equal(db.raw.get('users').get('user1').banned, false);
  assert.equal(db.raw.get('karaokes').get('t1').visibility, 'public');
  assert.equal(db.raw.get('appeals').get(apBan.appealId).status, 'accepted');

  // Strike appeal: moderator cannot revoke strike (403), admin can!
  const apStrike = await createAppeal(db, 'user1', {
    subjectType: 'strike',
    subjectId: 'rep_s',
    text: 'Страйк выдан ошибочно, это полностью авторская запись без чужой фонограммы.',
  }, T0 + DAY_MS);
  assert.equal(apStrike.ok, true);

  const modStrikeAccept = await decideAppeal(db, { uid: 'mod2', role: 'moderator' }, {
    appealId: apStrike.appealId,
    decision: 'accepted',
  }, T0 + 3 * DAY_MS);
  assert.equal(modStrikeAccept.ok, false);
  assert.equal(modStrikeAccept.status, 403);

  // Rejection requires note
  const rejNoNote = await decideAppeal(db, { uid: 'adm1', role: 'admin' }, {
    appealId: apStrike.appealId,
    decision: 'rejected',
  }, T0 + 3 * DAY_MS);
  assert.equal(rejNoNote.ok, false);
  assert.equal(rejNoNote.status, 400);

  const admStrikeAccept = await decideAppeal(db, { uid: 'adm1', role: 'admin' }, {
    appealId: apStrike.appealId,
    decision: 'accepted',
    reviewerNote: 'Подтверждено авторство',
  }, T0 + 3 * DAY_MS);
  assert.equal(admStrikeAccept.ok, true);
  assert.equal(getActiveStrikes(db.raw.get('users').get('user1').copyrightStrikes, T0 + 3 * DAY_MS).length, 0);
});
