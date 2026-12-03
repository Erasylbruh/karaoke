/**
 * Unit and workflow tests for the Audio Library feature (`lib/audio/*`).
 * Run directly under Node (`npm run test:audio`).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { FieldPath, FieldValue, Timestamp } from 'firebase-admin/firestore';

import {
  buildAssetSearchFields,
  buildSearchKeys,
  matchesQueryTokens,
  normalizeText,
  selectPrimaryQueryKey,
  tokenize,
} from '../lib/audio/search.ts';
import { recomputeAssetStatus } from '../lib/audio/types.ts';
import { checkAudioRateLimit, resetAudioRateLimits } from '../lib/audio/rate-limit.ts';
import { streamHashSupabaseObject } from '../lib/audio/supabase-server.ts';
import {
  attachAudioAsset,
  checkAudioAsset,
  patchAudioAsset,
  registerAudioAsset,
  searchAudioAssets,
} from '../lib/audio/service.ts';
import { cleanupAccountAudioAssets, releaseAudioForKaraoke } from '../lib/audio/release.ts';
import {
  APPEAL_AUDIO_REMOVED_NOTICE,
  onCopyrightClaimCleared,
  onCopyrightClaimFiled,
  onCopyrightRemoval,
  onCopyrightRemovalReverted,
} from '../lib/audio/moderation-hooks.ts';
import { executeAdminAudioAction, listAdminAudioAssets } from '../lib/audio/admin-service.ts';
import { transitionReport } from '../lib/moderation/report-transition.ts';
import { decideAppeal } from '../lib/moderation/appeals-service.ts';
import { DAY_MS } from '../lib/moderation/status.ts';
import { gcAudioAssets } from '../lib/audio/gc.ts';
import { migrateLegacyAudioAssets } from '../lib/audio/migration.ts';
import { SUPABASE_BUCKET, SUPABASE_URL } from '../lib/server/storage.ts';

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

function getByPath(obj, path) {
  return path.split('.').reduce((acc, part) => (acc && typeof acc === 'object' ? acc[part] : undefined), obj);
}

function setByPath(obj, path, value) {
  if (value && value.constructor && value.constructor.name === 'ArrayRemoveTransform') {
    const curArr = getByPath(obj, path);
    const toRemove = Array.isArray(value.elements) ? value.elements : [];
    const nextArr = Array.isArray(curArr) ? curArr.filter((x) => !toRemove.includes(x)) : [];
    setByPath(obj, path, nextArr);
    return;
  }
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

function applyPatch(target, patch) {
  const next = cloneVal(target);
  for (const [k, v] of Object.entries(patch)) {
    const arrayRemoveArg = v && typeof v === 'object' && 'methodName' in v && v.methodName === 'FieldValue.arrayRemove'
      ? v
      : null;
    if (arrayRemoveArg) {
      // FieldValue.arrayRemove in firebase-admin stores elements internally; match via runtime apply or Array check
      const curArr = Array.isArray(next[k]) ? next[k] : [];
      const rawEls = Object.values(v).find((x) => Array.isArray(x)) ?? [];
      next[k] = curArr.filter((el) => !rawEls.includes(el));
    } else if (v instanceof FieldValue) {
      const curArr = Array.isArray(next[k]) ? next[k] : [];
      const rawEls = Object.values(v).find((x) => Array.isArray(x)) ?? [];
      next[k] = curArr.filter((el) => !rawEls.includes(el));
    } else {
      setByPath(next, k, cloneVal(v));
    }
  }
  return next;
}

function compareSortVal(a, b) {
  const na = a instanceof Timestamp ? a.toMillis() : typeof a === 'number' ? a : String(a ?? '');
  const nb = b instanceof Timestamp ? b.toMillis() : typeof b === 'number' ? b : String(b ?? '');
  if (na < nb) return -1;
  if (na > nb) return 1;
  return 0;
}

export function createAudioMockDb(initial = {}) {
  const store = new Map();
  let autoSeq = 1;
  let txChain = Promise.resolve();

  function ensureCol(name) {
    if (!store.has(name)) store.set(name, new Map());
    return store.get(name);
  }

  for (const [col, docs] of Object.entries(initial)) {
    const m = ensureCol(col);
    for (const [id, data] of Object.entries(docs)) m.set(id, cloneVal(data));
  }

  function makeSnap(colName, id) {
    const raw = ensureCol(colName).get(id);
    const ref = makeDocRef(colName, id);
    return {
      id,
      ref,
      exists: raw !== undefined,
      data: () => (raw !== undefined ? cloneVal(raw) : undefined),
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
        col.set(id, applyPatch(cur, patch));
      },
      async delete() {
        ensureCol(colName).delete(id);
      },
    };
  }

  function isDocIdField(field) {
    return (
      field === '__name__' ||
      (typeof field === 'object' &&
        field !== null &&
        typeof field.isEqual === 'function' &&
        field.isEqual(FieldPath.documentId()))
    );
  }

  function readFieldVal(snap, data, field) {
    if (isDocIdField(field)) return snap.id;
    return getByPath(data, String(field));
  }

  function makeQuery(colName, filters = [], orders = [], limitVal = null, startAfterCursor = null) {
    const evalDocs = () => {
      const col = ensureCol(colName);
      let docs = [];
      for (const [id] of col.entries()) {
        const snap = makeSnap(colName, id);
        const data = snap.data();
        const matches = filters.every((f) => {
          const val = readFieldVal(snap, data, f.field);
          if (f.op === '==') return val === f.value;
          if (f.op === '!=') return val !== f.value;
          if (f.op === '<') return val !== undefined && compareSortVal(val, f.value) < 0;
          if (f.op === '<=') return val !== undefined && compareSortVal(val, f.value) <= 0;
          if (f.op === '>') return val !== undefined && compareSortVal(val, f.value) > 0;
          if (f.op === '>=') return val !== undefined && compareSortVal(val, f.value) >= 0;
          if (f.op === 'in') return Array.isArray(f.value) && f.value.includes(val);
          if (f.op === 'array-contains') return Array.isArray(val) && val.includes(f.value);
          return false;
        });
        if (matches) docs.push(snap);
      }
      if (orders.length > 0) {
        docs.sort((a, b) => {
          const da = a.data();
          const db = b.data();
          for (const o of orders) {
            const cmp = compareSortVal(readFieldVal(a, da, o.field), readFieldVal(b, db, o.field));
            if (cmp !== 0) return o.dir === 'desc' ? -cmp : cmp;
          }
          return a.id.localeCompare(b.id);
        });
      }
      if (startAfterCursor !== null && orders.length > 0) {
        const primary = orders[0];
        const cursorIsSnap = typeof startAfterCursor === 'object' && startAfterCursor !== null && 'id' in startAfterCursor;
        const cursorVal = cursorIsSnap
          ? readFieldVal(startAfterCursor, startAfterCursor.data?.() ?? {}, primary.field)
          : startAfterCursor;
        const idx = docs.findIndex((d) => {
          if (cursorIsSnap && d.id === startAfterCursor.id) return true;
          const dv = readFieldVal(d, d.data(), primary.field);
          return dv === cursorVal;
        });
        if (idx >= 0) {
          docs = docs.slice(idx + 1);
        } else {
          docs = docs.filter((d) => {
            const cmp = compareSortVal(readFieldVal(d, d.data(), primary.field), cursorVal);
            return primary.dir === 'desc' ? cmp < 0 : cmp > 0;
          });
        }
      }
      if (limitVal !== null) docs = docs.slice(0, limitVal);
      return docs;
    };

    return {
      where(field, op, value) {
        return makeQuery(colName, [...filters, { field, op, value }], orders, limitVal, startAfterCursor);
      },
      orderBy(field, dir = 'asc') {
        return makeQuery(colName, filters, [...orders, { field, dir }], limitVal, startAfterCursor);
      },
      startAfter(cursor) {
        return makeQuery(colName, filters, orders, limitVal, cursor);
      },
      limit(n) {
        return makeQuery(colName, filters, orders, n, startAfterCursor);
      },
      count() {
        return {
          async get() {
            const docs = evalDocs();
            return { data: () => ({ count: docs.length }) };
          },
        };
      },
      async get() {
        const docs = evalDocs();
        return { empty: docs.length === 0, size: docs.length, docs };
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
        where(field, op, value) {
          return makeQuery(name, [{ field, op, value }]);
        },
        orderBy(field, dir = 'asc') {
          return makeQuery(name, [], [{ field, dir }]);
        },
        limit(n) {
          return makeQuery(name, [], [], n);
        },
        async get() {
          return makeQuery(name).get();
        },
      };
    },
    batch() {
      const ops = [];
      return {
        set(ref, data) {
          ops.push(() => ref.set(data));
        },
        update(ref, patch) {
          ops.push(() => ref.update(patch));
        },
        delete(ref) {
          ops.push(() => ref.delete());
        },
        async commit() {
          for (const op of ops) await op();
        },
      };
    },
    async runTransaction(fn) {
      const run = async () => {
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
            ensureCol(colName).set(id, applyPatch(cur, patch));
            return tx;
          },
          delete: (ref) => {
            const [colName, id] = ref.path.split('/');
            ensureCol(colName).delete(id);
            return tx;
          },
        };
        return await fn(tx);
      };
      const next = txChain.then(run, run);
      txChain = next.then(() => undefined, () => undefined);
      return next;
    },
  };
}

const sha = (seed) => createHash('sha256').update(seed).digest('hex');

test('search: normalizeText, tokenize and buildSearchKeys follow section 3.5 examples and edge cases', () => {
  assert.deepEqual(tokenize('Imagine — John Lennon (Live)'), ['imagine', 'john', 'lennon', 'live']);
  assert.deepEqual(tokenize('Ёлка — Прованс'), ['елка', 'прованс']);
  assert.deepEqual(tokenize('Қайрат Нұртас'), ['қаират', 'нұртас']);
  assert.deepEqual(tokenize('A B'), []);
  assert.deepEqual(tokenize(''), []);
  assert.deepEqual(tokenize('  !!! —  '), []);
  assert.deepEqual(tokenize('x'), []);
  assert.deepEqual(buildSearchKeys(['live']), ['li', 'liv', 'live']);

  const many = Array.from({ length: 15 }, (_, i) => `word${String(i + 1).padStart(2, '0')}`).join(' ');
  const tokens15 = tokenize(`word01 word01 ${many}`);
  assert.equal(tokens15.length, 12);
  assert.equal(tokens15[0], 'word01');
  assert.equal(tokens15[11], 'word12');

  const longKeys = buildSearchKeys(['supercalifragilistic', 'supercalifragilistic']);
  assert.equal(longKeys[0], 'su');
  assert.equal(longKeys[longKeys.length - 1], 'supercalifragil');
  assert.equal(longKeys.length, 14);

  assert.equal(normalizeText('Йошкар-Ола Ёж'), 'иошкар ола еж');
  const assetFields = buildAssetSearchFields('Ёлка — Прованс', 'Йошкар');
  assert.deepEqual(assetFields.searchTokens, ['елка', 'прованс', 'иошкар']);
});

test('search: primary key selection & in-memory multi-token prefix matching', () => {
  assert.equal(selectPrimaryQueryKey(['ab', 'abcdef', 'xyz']), 'abcdef');
  assert.equal(selectPrimaryQueryKey(['abcd', 'wxyz']), 'abcd');
  assert.equal(selectPrimaryQueryKey(['verylongtokenexceedingfifteenchars']), 'verylongtokenex');

  const assetTokens = ['imagine', 'john', 'lennon', 'live'];
  assert.equal(matchesQueryTokens(assetTokens, ['ima', 'len']), true);
  assert.equal(matchesQueryTokens(assetTokens, ['ima', 'missing']), false);
  assert.equal(matchesQueryTokens(assetTokens, []), true);
});

test('status & rate limit helpers', () => {
  assert.equal(recomputeAssetStatus({ status: 'removed', restrictedReportIds: [], staffRestricted: false }), 'removed');
  assert.equal(recomputeAssetStatus({ status: 'active', restrictedReportIds: ['r1'], staffRestricted: false }), 'restricted');
  assert.equal(recomputeAssetStatus({ status: 'active', restrictedReportIds: [], staffRestricted: true }), 'restricted');
  assert.equal(recomputeAssetStatus({ status: 'restricted', restrictedReportIds: [], staffRestricted: false }), 'active');

  resetAudioRateLimits();
  for (let i = 0; i < 30; i++) {
    assert.equal(checkAudioRateLimit('check', 'u1', 10_000).allowed, true);
  }
  const limited = checkAudioRateLimit('check', 'u1', 10_000);
  assert.equal(limited.allowed, false);
  if (!limited.allowed) {
    assert.equal(limited.status, 429);
    assert.equal(limited.code, 'rate_limited');
  }
  resetAudioRateLimits();
});

test('supabase streaming hash rejects non-audio (415) and oversized files (413) and hashes chunks', async () => {
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'sb_secret_test';
  const payload = new Uint8Array([1, 2, 3, 4, 5, 6]);
  const expected = createHash('sha256').update(payload).digest('hex');

  const mockFetch = (mode) => async (url) => {
    if (String(url).includes('/object/sign/') && !String(url).includes('?token=')) {
      return Response.json({ signedURL: '/object/sign/uploads/audio/u1/a.mp3?token=t1' });
    }
    if (mode === 'not_audio') {
      return new Response('<html>hi</html>', { status: 200, headers: { 'content-type': 'text/html', 'content-length': '15' } });
    }
    if (mode === 'too_large') {
      return new Response('', { status: 200, headers: { 'content-type': 'audio/mpeg', 'content-length': String(41 * 1024 * 1024) } });
    }
    const stream = new ReadableStream({
      start(c) {
        c.enqueue(payload.slice(0, 3));
        c.enqueue(payload.slice(3));
        c.close();
      },
    });
    return new Response(stream, { status: 200, headers: { 'content-type': 'audio/mpeg' } });
  };

  const notAudio = await streamHashSupabaseObject('audio/u1/a.mp3', { fetchFn: mockFetch('not_audio') });
  assert.equal(notAudio.ok, false);
  if (!notAudio.ok) assert.equal(notAudio.status, 415);

  const tooLarge = await streamHashSupabaseObject('audio/u1/a.mp3', { fetchFn: mockFetch('too_large') });
  assert.equal(tooLarge.ok, false);
  if (!tooLarge.ok) assert.equal(tooLarge.status, 413);

  const streamTooLarge = await streamHashSupabaseObject('audio/u1/a.mp3', { maxBytes: 4, fetchFn: mockFetch('ok') });
  assert.equal(streamTooLarge.ok, false);
  if (!streamTooLarge.ok) assert.equal(streamTooLarge.status, 413);

  const ok = await streamHashSupabaseObject('audio/u1/a.mp3', { fetchFn: mockFetch('ok') });
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.equal(ok.sha256, expected);
    assert.equal(ok.sizeBytes, 6);
    assert.equal(ok.mimeType, 'audio/mpeg');
  }
});

test('checkAudioAsset: blocked hash (422), restricted (409), private privacy & public/own visibility', async () => {
  const hBlocked = sha('blocked');
  const hRestr = sha('restricted');
  const hPriv = sha('private');
  const hPub = sha('public');
  const db = createAudioMockDb({
    blockedAudioHashes: { [hBlocked]: { sha256: hBlocked, reportId: 'r1' } },
    audioAssets: {
      [hRestr]: { sha256: hRestr, storagePath: 'audio/u1/r.mp3', status: 'restricted', isPublic: true, registeredBy: ['u1'] },
      [hPriv]: {
        sha256: hPriv,
        storagePath: 'audio/u1/priv.mp3',
        title: 'Private',
        artist: 'Author',
        sizeBytes: 100,
        usageCount: 1,
        status: 'active',
        isPublic: false,
        registeredBy: ['u1'],
      },
      [hPub]: {
        sha256: hPub,
        storagePath: 'audio/u1/pub.mp3',
        title: 'Public',
        artist: 'Star',
        sizeBytes: 200,
        usageCount: 3,
        status: 'active',
        isPublic: true,
        registeredBy: ['u1'],
      },
    },
  });

  const c1 = await checkAudioAsset(db, 'u2', { sha256: hBlocked });
  assert.equal(c1.ok, false);
  if (!c1.ok) assert.equal(c1.status, 422);

  const c2 = await checkAudioAsset(db, 'u2', { sha256: hRestr });
  assert.equal(c2.ok, false);
  if (!c2.ok) assert.equal(c2.status, 409);

  const c3Other = await checkAudioAsset(db, 'u2', { sha256: hPriv });
  assert.deepEqual(c3Other, { ok: true, exists: false });

  const c3Owner = await checkAudioAsset(db, 'u1', { sha256: hPriv });
  assert.equal(c3Owner.ok && c3Owner.exists, true);
  if (c3Owner.ok && c3Owner.exists) assert.equal(c3Owner.asset.isMine, true);

  const c4 = await checkAudioAsset(db, 'u2', { sha256: hPub });
  assert.equal(c4.ok && c4.exists, true);
  if (c4.ok && c4.exists) assert.equal(c4.asset.isMine, false);
});

test('searchAudioAssets: query_too_short (400), public prefix filtering & mine scope', async () => {
  const h1 = sha('s1');
  const h2 = sha('s2');
  const db = createAudioMockDb({
    audioAssets: {
      [h1]: {
        sha256: h1,
        storagePath: 'audio/u1/1.mp3',
        title: 'Город гаснет',
        artist: 'Лиза Ветер',
        ...buildAssetSearchFields('Город гаснет', 'Лиза Ветер'),
        usageCount: 5,
        status: 'active',
        isPublic: true,
        registeredBy: ['u1'],
        createdAt: Timestamp.fromMillis(1000),
      },
      [h2]: {
        sha256: h2,
        storagePath: 'audio/u2/2.mp3',
        title: 'Секрет',
        artist: 'Инкогнито',
        ...buildAssetSearchFields('Секрет', 'Инкогнито'),
        usageCount: 10,
        status: 'active',
        isPublic: false,
        registeredBy: ['u2'],
        createdAt: Timestamp.fromMillis(2000),
      },
    },
  });

  const shortRes = await searchAudioAssets(db, 'u2', { q: 'a', scope: 'public' });
  assert.equal(shortRes.ok, false);
  if (!shortRes.ok) {
    assert.equal(shortRes.status, 400);
    assert.equal(shortRes.code, 'query_too_short');
  }

  const pubHit = await searchAudioAssets(db, 'u2', { q: 'гор лиз', scope: 'public' });
  assert.equal(pubHit.ok, true);
  if (pubHit.ok) {
    assert.equal(pubHit.items.length, 1);
    assert.equal(pubHit.items[0].id, h1);
    assert.equal('searchKeys' in pubHit.items[0], false);
  }

  const pubMiss = await searchAudioAssets(db, 'u2', { q: 'гор несуществующее', scope: 'public' });
  assert.equal(pubMiss.ok && pubMiss.items.length === 0, true);

  const mineHit = await searchAudioAssets(db, 'u2', { q: '', scope: 'mine' });
  assert.equal(mineHit.ok && mineHit.items.length === 1 && mineHit.items[0].id === h2, true);
});

test('registerAudioAsset: path checks, validation, blocked delete, dedup & concurrent race', async () => {
  const hGood = sha('audio-bytes');
  const hBlock = sha('blocked-bytes');
  const db = createAudioMockDb({
    blockedAudioHashes: { [hBlock]: { sha256: hBlock, reportId: 'rep' } },
  });

  const deletedPaths = [];
  const makeOps = (hash, ok = true, status = 200, code = '') => ({
    streamHash: async () =>
      ok
        ? { ok: true, sha256: hash, sizeBytes: 1234, mimeType: 'audio/mpeg' }
        : { ok: false, status, code, error: 'err' },
    removeObject: async (p) => {
      deletedPaths.push(p);
      return true;
    },
  });

  // Forbidden foreign path
  const badPath = await registerAudioAsset(db, 'u1', {
    storagePath: 'audio/u2/file.mp3',
    title: 'Song',
    artist: '',
    durationSec: null,
    isPublic: false,
    rightsConfirmed: false,
  }, makeOps(hGood));
  assert.equal(badPath.ok === false && badPath.status === 403, true);

  // isPublic without rightsConfirmed -> 400
  const noRights = await registerAudioAsset(db, 'u1', {
    storagePath: 'audio/u1/file.mp3',
    title: 'Song',
    artist: '',
    durationSec: null,
    isPublic: true,
    rightsConfirmed: false,
  }, makeOps(hGood));
  assert.equal(noRights.ok === false && noRights.status === 400, true);

  // Blocked hash -> 422 + deletes uploaded temp file
  const blockedRes = await registerAudioAsset(db, 'u1', {
    storagePath: 'audio/u1/blocked.mp3',
    title: 'Blocked',
    artist: '',
    durationSec: 120,
    isPublic: false,
    rightsConfirmed: false,
  }, makeOps(hBlock));
  assert.equal(blockedRes.ok === false && blockedRes.status === 422, true);
  assert.deepEqual(deletedPaths, ['audio/u1/blocked.mp3']);

  // Concurrent race for same SHA-256 -> only 1 document created, duplicate object deleted, 2nd title ignored
  deletedPaths.length = 0;
  const [r1, r2] = await Promise.all([
    registerAudioAsset(db, 'u1', {
      storagePath: 'audio/u1/first.mp3',
      title: 'Original Title',
      artist: 'Original Artist',
      durationSec: 180,
      isPublic: true,
      rightsConfirmed: true,
    }, makeOps(hGood)),
    registerAudioAsset(db, 'u2', {
      storagePath: 'audio/u2/second.mp3',
      title: 'Duplicate Ignored',
      artist: 'Other',
      durationSec: 190,
      isPublic: false,
      rightsConfirmed: false,
    }, makeOps(hGood)),
  ]);

  assert.equal(r1.ok && r2.ok, true);
  if (r1.ok && r2.ok) {
    assert.equal(r1.deduplicated, false);
    assert.equal(r2.deduplicated, true);
    assert.equal(r1.url, `${SUPABASE_URL}/storage/v1/object/public/${SUPABASE_BUCKET}/audio/u1/first.mp3`);
    assert.equal(r2.url, r1.url);
    assert.deepEqual(deletedPaths, ['audio/u2/second.mp3']);
  }
  const savedAsset = (await db.collection('audioAssets').doc(hGood).get()).data();
  assert.equal(savedAsset.title, 'Original Title');
  assert.deepEqual(savedAsset.registeredBy, ['u1', 'u2']);
});

test('attachAudioAsset, patchAudioAsset, releaseAudioForKaraoke & cleanupAccountAudioAssets', async () => {
  const h1 = sha('track-a');
  const h2 = sha('track-b');
  const hPrivOther = sha('priv-other');
  const hRestr = sha('restr');
  const hRem = sha('rem');

  const db = createAudioMockDb({
    audioAssets: {
      [h1]: {
        sha256: h1,
        storagePath: 'audio/u1/a.mp3',
        title: 'First',
        artist: 'Art',
        usageCount: 0,
        status: 'active',
        isPublic: true,
        uploaderId: 'u1',
        registeredBy: ['u1'],
        zeroSince: Timestamp.fromMillis(100),
      },
      [h2]: {
        sha256: h2,
        storagePath: 'audio/u2/b.mp3',
        title: 'Second',
        artist: 'Art2',
        usageCount: 1,
        status: 'active',
        isPublic: true,
        uploaderId: 'u2',
        registeredBy: ['u2'],
        zeroSince: null,
      },
      [hPrivOther]: {
        sha256: hPrivOther,
        storagePath: 'audio/u2/p.mp3',
        title: 'Priv',
        artist: '',
        usageCount: 0,
        status: 'active',
        isPublic: false,
        uploaderId: 'u2',
        registeredBy: ['u2'],
      },
      [hRestr]: { sha256: hRestr, storagePath: 'audio/u2/r.mp3', status: 'restricted', isPublic: true, registeredBy: ['u2'] },
      [hRem]: { sha256: hRem, storagePath: 'audio/u2/x.mp3', status: 'removed', isPublic: true, registeredBy: ['u2'] },
    },
    karaokes: {
      k1: {
        id: 'k1',
        authorId: 'u1',
        title: 'My Track',
        visibility: 'restricted',
        visibilityBeforeRestriction: 'public',
        restrictedReason: `audio_removed:${hRem}`,
        audioAssetId: null,
      },
      k2_u2: {
        id: 'k2_u2',
        authorId: 'u2',
        title: 'Other Track Using First',
        visibility: 'public',
        audioAssetId: null,
      },
    },
  });

  // Forbidden on foreign karaoke (403)
  const f1 = await attachAudioAsset(db, 'u2', { karaokeId: 'k1', audioAssetId: h1 });
  assert.equal(f1.ok === false && f1.status === 403, true);

  // Private foreign asset -> 404
  const f2 = await attachAudioAsset(db, 'u1', { karaokeId: 'k1', audioAssetId: hPrivOther });
  assert.equal(f2.ok === false && f2.status === 404, true);

  // Restricted -> 409, Removed -> 422
  assert.equal((await attachAudioAsset(db, 'u1', { karaokeId: 'k1', audioAssetId: hRestr })).status, 409);
  assert.equal((await attachAudioAsset(db, 'u1', { karaokeId: 'k1', audioAssetId: hRem })).status, 422);

  // Attach h1 -> clears audio_removed restriction & writes content_restored log & bumps usageCount
  const a1 = await attachAudioAsset(db, 'u1', { karaokeId: 'k1', audioAssetId: h1 }, 5000);
  assert.equal(a1.ok, true);
  const k1After = (await db.collection('karaokes').doc('k1').get()).data();
  assert.equal(k1After.visibility, 'public');
  assert.equal(k1After.restrictedReason, null);
  assert.equal(k1After.audioAssetId, h1);
  assert.equal(k1After.audioSha256, h1);
  assert.equal((await db.collection('audioAssets').doc(h1).get()).data().usageCount, 1);

  // Idempotent repeat -> usageCount remains 1
  const a1Again = await attachAudioAsset(db, 'u1', { karaokeId: 'k1', audioAssetId: h1 }, 6000);
  assert.equal(a1Again.ok, true);
  assert.equal((await db.collection('audioAssets').doc(h1).get()).data().usageCount, 1);

  // Switch k1 from h1 -> h2: decrements h1 to 0 with zeroSince, increments h2 to 2
  const a2 = await attachAudioAsset(db, 'u1', { karaokeId: 'k1', audioAssetId: h2 }, 7000);
  assert.equal(a2.ok, true);
  assert.equal((await db.collection('audioAssets').doc(h1).get()).data().usageCount, 0);
  assert.notEqual((await db.collection('audioAssets').doc(h1).get()).data().zeroSince, null);
  assert.equal((await db.collection('audioAssets').doc(h2).get()).data().usageCount, 2);

  // Patch metadata (u2 cannot patch u1's asset -> 403; u1 succeeds and rebuilds tokens)
  const pForbidden = await patchAudioAsset(db, 'u2', h1, { title: 'Hack' });
  assert.equal(pForbidden.ok === false && pForbidden.status === 403, true);
  const pOk = await patchAudioAsset(db, 'u1', h1, { title: 'Обновлённая Песня', artist: 'Ёлка' });
  assert.equal(pOk.ok, true);
  assert.deepEqual((await db.collection('audioAssets').doc(h1).get()).data().searchTokens, ['обновленная', 'песня', 'елка']);

  // Release on k1 decrements h2 to 1 and sets k1.audioAssetId = null
  const rel = await releaseAudioForKaraoke(db, 'k1', 8000);
  assert.equal(rel.released, true);
  assert.equal((await db.collection('audioAssets').doc(h2).get()).data().usageCount, 1);
  assert.equal((await db.collection('karaokes').doc('k1').get()).data().audioAssetId, null);

  // Release again when already null -> no-op
  const rel2 = await releaseAudioForKaraoke(db, 'k1', 8100);
  assert.equal(rel2.released, false);

  // Attach u2's track k2_u2 to h1 so u1's upload is now shared (usageCount=1), then cleanupAccountAudioAssets(u1):
  // h1 must keep existing with uploaderId = null, registeredBy without u1, while a private u1 zero-usage asset is deleted.
  const hZeroU1 = sha('zero-u1');
  await db.collection('audioAssets').doc(hZeroU1).set({
    sha256: hZeroU1,
    storagePath: 'audio/u1/unused.mp3',
    uploaderId: 'u1',
    registeredBy: ['u1'],
    usageCount: 0,
    status: 'active',
  });
  await attachAudioAsset(db, 'u2', { karaokeId: 'k2_u2', audioAssetId: h1 }, 9000);

  const deletedStorage = [];
  const cleanupRes = await cleanupAccountAudioAssets(db, 'u1', {
    streamHash: async () => ({ ok: false, status: 500, code: 'e', error: 'e' }),
    removeObject: async (p) => {
      deletedStorage.push(p);
      return true;
    },
  });
  assert.equal(cleanupRes.deletedAssets, 1);
  assert.deepEqual(deletedStorage, ['audio/u1/unused.mp3']);
  assert.equal((await db.collection('audioAssets').doc(hZeroU1).get()).exists, false);
  const sharedAfter = (await db.collection('audioAssets').doc(h1).get()).data();
  assert.equal(sharedAfter.uploaderId, null);
  assert.deepEqual(sharedAfter.registeredBy, []);
});


test('moderation hooks 6.1 & 6.3: copyright claim filed restricts asset without hiding other tracks and clears only when no claims or staff restriction remain', async () => {
  const assetId = sha('shared-claim-song');
  const db = createAudioMockDb({
    audioAssets: {
      [assetId]: {
        sha256: assetId,
        storagePath: 'audio/u1/claim-song.mp3',
        title: 'Shared Song',
        artist: 'Band',
        isPublic: true,
        uploaderId: 'u1',
        registeredBy: ['u1', 'u2'],
        usageCount: 2,
        status: 'active',
        staffRestricted: false,
        restrictedReportIds: [],
        createdAt: Timestamp.fromMillis(1000),
      },
    },
    karaokes: {
      k1: { id: 'k1', authorId: 'u1', title: 'Track 1', visibility: 'restricted', audioAssetId: assetId },
      k2: { id: 'k2', authorId: 'u2', title: 'Track 2', visibility: 'public', audioAssetId: assetId },
    },
    reports: {
      rep1: {
        type: 'copyright',
        targetType: 'karaoke',
        targetId: 'k1',
        targetOwnerId: 'u1',
        status: 'open',
      },
      rep2: {
        type: 'copyright',
        targetType: 'karaoke',
        targetId: 'k2',
        targetOwnerId: 'u2',
        status: 'open',
      },
    },
  });

  // 6.1: first copyright claim links report and restricts asset while k2 keeps playing
  const f1 = await onCopyrightClaimFiled(db, { reportId: 'rep1', karaokeId: 'k1', nowMs: 2000 });
  assert.deepEqual(f1, { applied: true, assetId });
  assert.equal((await db.collection('reports').doc('rep1').get()).data().audioAssetId, assetId);
  const a1 = (await db.collection('audioAssets').doc(assetId).get()).data();
  assert.equal(a1.status, 'restricted');
  assert.deepEqual(a1.restrictedReportIds, ['rep1']);
  assert.equal((await db.collection('karaokes').doc('k2').get()).data().visibility, 'public');

  // Second claim + staffRestricted flag
  await onCopyrightClaimFiled(db, { reportId: 'rep2', karaokeId: 'k2', nowMs: 2100 });
  await db.collection('audioAssets').doc(assetId).update({ staffRestricted: true });

  // 6.3: clearing rep1 keeps restricted because rep2 remains
  await transitionReport(db, {
    reportId: 'rep1',
    reportData: (await db.collection('reports').doc('rep1').get()).data(),
    nextStatus: 'rejected',
    resolution: 'rejected',
    logAction: 'report_status_changed',
    logActorId: 'mod1',
    logBefore: { status: 'open' },
    logAfter: { status: 'rejected' },
    logNote: 'Отклонено',
    nowMs: 3000,
  });
  const afterRep1 = (await db.collection('audioAssets').doc(assetId).get()).data();
  assert.equal(afterRep1.status, 'restricted');
  assert.deepEqual(afterRep1.restrictedReportIds, ['rep2']);

  // Clearing rep2 while staffRestricted=true still keeps status restricted
  await db.collection('reports').doc('rep2').update({ status: 'stale', resolution: 'duplicate' });
  const clr2 = await onCopyrightClaimCleared(db, { reportId: 'rep2', nowMs: 3100 });
  assert.equal(clr2.restored, false);
  const afterRep2 = (await db.collection('audioAssets').doc(assetId).get()).data();
  assert.equal(afterRep2.status, 'restricted');
  assert.deepEqual(afterRep2.restrictedReportIds, []);

  // Re-add rep2, unset staffRestricted, clear rep2 -> restores active and writes audio_asset_restored
  await db.collection('audioAssets').doc(assetId).update({ staffRestricted: false, restrictedReportIds: ['rep2'] });
  const clr3 = await onCopyrightClaimCleared(db, { reportId: 'rep2', nowMs: 3200 });
  assert.equal(clr3.restored, true);
  assert.equal((await db.collection('audioAssets').doc(assetId).get()).data().status, 'active');
  const logSnap = await db.collection('moderationLog').get();
  assert.equal(
    logSnap.docs.some((d) => d.data().action === 'audio_asset_restored' && d.data().targetId === assetId),
    true
  );
});

test('moderation hooks 6.2 & 6.4: copyright removal deletes storage, hides public/unlisted tracks without touching restricted/removed, and appeal revert preserves restriction', async () => {
  const assetId = sha('dmca-removed-song');
  const storagePath = 'audio/u1/dmca.mp3';
  const db = createAudioMockDb({
    audioAssets: {
      [assetId]: {
        sha256: assetId,
        storagePath,
        title: 'DMCA Track',
        artist: 'Artist',
        isPublic: true,
        uploaderId: 'u1',
        registeredBy: ['u1', 'u2', 'u3'],
        usageCount: 4,
        status: 'restricted',
        staffRestricted: false,
        restrictedReportIds: ['rep_dmca'],
        createdAt: Timestamp.fromMillis(1000),
      },
    },
    karaokes: {
      k_target: {
        id: 'k_target',
        authorId: 'u1',
        title: 'Target Track',
        visibility: 'restricted',
        visibilityBeforeRestriction: 'unlisted',
        restrictedReason: 'copyright_claim:rep_dmca',
        audioAssetId: assetId,
      },
      k_pub: {
        id: 'k_pub',
        authorId: 'u2',
        title: 'Other Public Track',
        visibility: 'public',
        audioAssetId: assetId,
      },
      k_unl: {
        id: 'k_unl',
        authorId: 'u2',
        title: 'Other Unlisted Track',
        visibility: 'unlisted',
        audioAssetId: assetId,
      },
      k_rem: {
        id: 'k_rem',
        authorId: 'u3',
        title: 'Already Removed Track',
        visibility: 'removed',
        audioAssetId: assetId,
      },
    },
    reports: {
      rep_dmca: {
        type: 'copyright',
        targetType: 'karaoke',
        targetId: 'k_target',
        targetOwnerId: 'u1',
        audioAssetId: assetId,
        status: 'resolved',
        resolution: 'content_removed',
        moderatorId: 'mod1',
        createdAt: Timestamp.fromMillis(1000),
        resolvedAt: Timestamp.fromMillis(2000),
      },
    },
    appeals: {
      app_1: {
        subjectType: 'moderation_action',
        subjectId: 'rep_dmca',
        userId: 'u1',
        text: 'Ошибка в жалобе',
        status: 'open',
        originalActorId: 'mod1',
        targetType: 'karaoke',
        targetId: 'k_target',
        createdAt: Timestamp.fromMillis(2500),
      },
    },
    users: {
      u1: { uid: 'u1', email: 'u1@example.com' },
      u2: { uid: 'u2', email: 'u2@example.com' },
      u3: { uid: 'u3', email: 'u3@example.com' },
    },
  });

  const removedPaths = [];
  const res = await onCopyrightRemoval(db, {
    assetId,
    reportId: 'rep_dmca',
    actorId: 'mod1',
    note: 'Правообладатель подтвердил нарушение',
    ops: {
      streamHash: async () => ({ ok: false, status: 500, code: 'e', error: 'e' }),
      removeObject: async (p) => {
        removedPaths.push(p);
        return true;
      },
    },
    nowMs: 3000,
  });

  assert.equal(res.ok, true);
  assert.equal(res.hiddenKaraokes, 2); // k_pub + k_unl only (k_target already restricted, k_rem already removed)
  assert.deepEqual(removedPaths, [storagePath]);

  const assetAfter = (await db.collection('audioAssets').doc(assetId).get()).data();
  assert.equal(assetAfter.status, 'removed');
  const blockedSnap = await db.collection('blockedAudioHashes').doc(assetId).get();
  assert.equal(blockedSnap.exists, true);
  assert.equal(blockedSnap.data().reportId, 'rep_dmca');

  // Other tracks hidden with preserved visibility & audio_removed reason; k_rem untouched
  assert.equal((await db.collection('karaokes').doc('k_pub').get()).data().visibility, 'restricted');
  assert.equal((await db.collection('karaokes').doc('k_pub').get()).data().visibilityBeforeRestriction, 'public');
  assert.equal((await db.collection('karaokes').doc('k_pub').get()).data().restrictedReason, `audio_removed:${assetId}`);
  assert.equal((await db.collection('karaokes').doc('k_unl').get()).data().visibilityBeforeRestriction, 'unlisted');
  assert.equal((await db.collection('karaokes').doc('k_rem').get()).data().visibility, 'removed');

  // Notifications sent only to u2 (twice for k_pub & k_unl), not to u3 or extra strikes
  const notifsAfterRemoval = (await db.collection('notifications').get()).docs.map((d) => d.data());
  assert.equal(notifsAfterRemoval.filter((n) => n.kind === 'restriction' && n.userId === 'u2').length, 2);
  assert.equal(notifsAfterRemoval.filter((n) => n.userId === 'u3').length, 0);

  // 6.4: Appeal accepted by another moderator reverts copyright removal
  const dec = await decideAppeal(
    db,
    { uid: 'mod2', role: 'moderator' },
    { appealId: 'app_1', decision: 'accepted', reviewerNote: 'Доказательства приняты' },
    4000
  );
  assert.equal(dec.ok, true);

  // Hash unblocked because reportId matched, asset stays removed, k_target stays restricted with audio_removed while preserving unlisted
  assert.equal((await db.collection('blockedAudioHashes').doc(assetId).get()).exists, false);
  assert.equal((await db.collection('audioAssets').doc(assetId).get()).data().status, 'removed');
  const kTargetAfter = (await db.collection('karaokes').doc('k_target').get()).data();
  assert.equal(kTargetAfter.visibility, 'restricted');
  assert.equal(kTargetAfter.visibilityBeforeRestriction, 'unlisted');
  assert.equal(kTargetAfter.restrictedReason, `audio_removed:${assetId}`);

  const appealNotifs = (await db.collection('notifications').get()).docs
    .map((d) => d.data())
    .filter((n) => n.kind === 'appeal_result' && n.relatedId === 'app_1');
  assert.equal(appealNotifs.length, 1);
  assert.equal(appealNotifs[0].body.includes(APPEAL_AUDIO_REMOVED_NOTICE), true);
});

test('admin audio service: list filter/id lookup and restrict/restore/remove actions', async () => {
  const hAct = sha('admin-act-1');
  const hRem = sha('admin-rem-2');
  const db = createAudioMockDb({
    audioAssets: {
      [hAct]: {
        sha256: hAct,
        storagePath: 'audio/u1/a1.mp3',
        title: 'Admin Test',
        artist: 'Tester',
        isPublic: true,
        uploaderId: 'u1',
        registeredBy: ['u1'],
        usageCount: 1,
        status: 'active',
        staffRestricted: false,
        restrictedReportIds: [],
        createdAt: Timestamp.fromMillis(2000),
      },
      [hRem]: {
        sha256: hRem,
        storagePath: 'audio/u1/a2.mp3',
        title: 'Removed Test',
        artist: 'Tester',
        isPublic: false,
        uploaderId: 'u1',
        registeredBy: ['u1'],
        usageCount: 0,
        status: 'removed',
        staffRestricted: false,
        restrictedReportIds: [],
        removedReason: 'Manual removal',
        createdAt: Timestamp.fromMillis(1000),
      },
    },
    karaokes: {
      k_use: { id: 'k_use', authorId: 'u1', title: 'Track', visibility: 'public', audioAssetId: hAct },
    },
  });

  // Lookup by SHA-256 ID and by status filter
  const byId = await listAdminAudioAssets(db, 'staff1', { id: hAct.toUpperCase() });
  assert.equal(byId.ok && byId.items.length === 1 && byId.items[0].id === hAct, true);
  const onlyRem = await listAdminAudioAssets(db, 'staff1', { status: 'removed' });
  assert.equal(onlyRem.ok && onlyRem.items.length === 1 && onlyRem.items[0].id === hRem, true);

  // restrict -> restore -> remove (requires non-empty note)
  const r1 = await executeAdminAudioAction(db, 'staff1', hAct, { action: 'restrict', note: 'Проверка прав' });
  assert.deepEqual(r1, { ok: true, status: 'restricted' });
  assert.equal((await db.collection('audioAssets').doc(hAct).get()).data().staffRestricted, true);

  const r2 = await executeAdminAudioAction(db, 'staff1', hAct, { action: 'restore' });
  assert.deepEqual(r2, { ok: true, status: 'active' });
  assert.equal((await db.collection('audioAssets').doc(hAct).get()).data().staffRestricted, false);

  // Cannot restore removed asset -> 409
  const rFailRem = await executeAdminAudioAction(db, 'staff1', hRem, { action: 'restore' });
  assert.equal(rFailRem.ok === false && rFailRem.status === 409, true);

  // remove requires note -> 400
  const rNoNote = await executeAdminAudioAction(db, 'staff1', hAct, { action: 'remove', note: '  ' });
  assert.equal(rNoNote.ok === false && rNoNote.status === 400, true);

  // remove creates blockedAudioHashes with reportId: null and removes storage object
  const delPaths = [];
  const rDel = await executeAdminAudioAction(
    db,
    'staff1',
    hAct,
    { action: 'remove', note: 'Удалено администратором' },
    {
      streamHash: async () => ({ ok: false, status: 500, code: 'e', error: 'e' }),
      removeObject: async (p) => {
        delPaths.push(p);
        return true;
      },
    },
    5000
  );
  assert.deepEqual(rDel, { ok: true, status: 'removed' });
  assert.deepEqual(delPaths, ['audio/u1/a1.mp3']);
  assert.equal((await db.collection('blockedAudioHashes').doc(hAct).get()).data().reportId, null);
  assert.equal((await db.collection('karaokes').doc('k_use').get()).data().visibility, 'restricted');
});


test('onCopyrightRemovalReverted keeps blockedAudioHashes when reportId does not match', async () => {
  const assetId = sha('foreign-blocked-song');
  const db = createAudioMockDb({
    blockedAudioHashes: {
      [assetId]: { sha256: assetId, reportId: 'other_report', createdAt: Timestamp.fromMillis(1000) },
    },
    reports: {
      rep_target: {
        type: 'copyright',
        targetType: 'karaoke',
        targetId: 'k_rep',
        audioAssetId: assetId,
      },
    },
    karaokes: {
      k_rep: {
        id: 'k_rep',
        authorId: 'u1',
        visibility: 'public',
        audioAssetId: assetId,
      },
    },
  });

  const res = await onCopyrightRemovalReverted(db, { reportId: 'rep_target', nowMs: 2000 });
  assert.equal(res.reverted, true);
  // Hash belonged to 'other_report', so it must stay blocked
  assert.equal((await db.collection('blockedAudioHashes').doc(assetId).get()).exists, true);
  assert.equal((await db.collection('karaokes').doc('k_rep').get()).data().restrictedReason, `audio_removed:${assetId}`);
});

test('gcAudioAssets: fixes zero-drift, applies 7d grace delete without blockedAudioHashes, ignores restricted/removed, and honors time budget', async () => {
  const now = 20 * DAY_MS;
  const hFixZero = sha('gc-fix-zero');
  const hMarkZero = sha('gc-mark-zero');
  const hTooFresh = sha('gc-too-fresh');
  const hExpired = sha('gc-expired');
  const hDriftDown = sha('gc-drift-down');
  const hRestrictedZero = sha('gc-restricted-zero');
  const hRemovedZero = sha('gc-removed-zero');

  const db = createAudioMockDb({
    audioAssets: {
      [hFixZero]: {
        sha256: hFixZero,
        storagePath: 'audio/u1/fix.mp3',
        status: 'active',
        usageCount: 0,
        zeroSince: Timestamp.fromMillis(now - 10 * DAY_MS),
        lastRecountAt: Timestamp.fromMillis(1000),
      },
      [hMarkZero]: {
        sha256: hMarkZero,
        storagePath: 'audio/u1/mark.mp3',
        status: 'active',
        usageCount: 0,
        zeroSince: null,
        lastRecountAt: Timestamp.fromMillis(2000),
      },
      [hTooFresh]: {
        sha256: hTooFresh,
        storagePath: 'audio/u1/fresh.mp3',
        status: 'active',
        usageCount: 0,
        zeroSince: Timestamp.fromMillis(now - 6 * DAY_MS),
        lastRecountAt: Timestamp.fromMillis(3000),
      },
      [hExpired]: {
        sha256: hExpired,
        storagePath: 'audio/u1/expired.mp3',
        status: 'active',
        usageCount: 0,
        zeroSince: Timestamp.fromMillis(now - 7 * DAY_MS),
        lastRecountAt: Timestamp.fromMillis(4000),
      },
      [hDriftDown]: {
        sha256: hDriftDown,
        storagePath: 'audio/u1/drift.mp3',
        status: 'active',
        usageCount: 5,
        zeroSince: null,
        lastRecountAt: Timestamp.fromMillis(500),
      },
      [hRestrictedZero]: {
        sha256: hRestrictedZero,
        storagePath: 'audio/u1/restr.mp3',
        status: 'restricted',
        usageCount: 0,
        zeroSince: Timestamp.fromMillis(now - 15 * DAY_MS),
        lastRecountAt: Timestamp.fromMillis(100),
      },
      [hRemovedZero]: {
        sha256: hRemovedZero,
        storagePath: '',
        status: 'removed',
        usageCount: 0,
        zeroSince: Timestamp.fromMillis(now - 15 * DAY_MS),
        lastRecountAt: Timestamp.fromMillis(50),
      },
    },
    karaokes: {
      k_real: { id: 'k_real', authorId: 'u1', visibility: 'public', audioAssetId: hFixZero },
      k_one: { id: 'k_one', authorId: 'u2', visibility: 'unlisted', audioAssetId: hDriftDown },
    },
  });

  const deletedStorage = [];
  const res = await gcAudioAssets(db, {
    nowMs: now,
    ops: {
      streamHash: async () => ({ ok: false, status: 500, code: 'e', error: 'e' }),
      removeObject: async (p) => {
        deletedStorage.push(p);
        return true;
      },
    },
  });

  assert.equal(res.checkedZero, 4);
  assert.equal(res.fixedFromZero, 1);
  assert.equal(res.markedZeroSince, 1);
  assert.equal(res.deletedAssets, 1);
  assert.equal(res.recountFixed >= 1, true);
  assert.equal(res.stoppedEarlyByBudget, false);
  assert.deepEqual(deletedStorage, ['audio/u1/expired.mp3']);

  assert.equal((await db.collection('audioAssets').doc(hFixZero).get()).data().usageCount, 1);
  assert.equal((await db.collection('audioAssets').doc(hFixZero).get()).data().zeroSince, null);
  assert.notEqual((await db.collection('audioAssets').doc(hMarkZero).get()).data().zeroSince, null);
  assert.equal((await db.collection('audioAssets').doc(hTooFresh).get()).exists, true);
  assert.equal((await db.collection('audioAssets').doc(hExpired).get()).exists, false);
  assert.equal((await db.collection('blockedAudioHashes').doc(hExpired).get()).exists, false);
  assert.equal((await db.collection('audioAssets').doc(hDriftDown).get()).data().usageCount, 1);
  assert.equal((await db.collection('audioAssets').doc(hRestrictedZero).get()).exists, true);
  assert.equal((await db.collection('audioAssets').doc(hRemovedZero).get()).exists, true);

  // Budget guard test
  let ticks = 0;
  const budgetRes = await gcAudioAssets(db, {
    nowMs: now,
    timeBudgetMs: 10,
    clockMs: () => (ticks++ === 0 ? 0 : 25),
    ops: {
      streamHash: async () => ({ ok: false, status: 500, code: 'e', error: 'e' }),
      removeObject: async () => true,
    },
  });
  assert.equal(budgetRes.stoppedEarlyByBudget, true);
});

test('migrateLegacyAudioAssets: dry-run, blocked hash skip, pagination, dedup URL cleanup, and idempotent re-run', async () => {
  const pathA = 'audio/u1/legacy-a.mp3';
  const pathDup = 'audio/u2/legacy-a-dup.mp3';
  const pathBlocked = 'audio/u3/blocked.mp3';
  const pathSharedOldDup = 'audio/u4/shared-old.mp3';
  const urlA = `${SUPABASE_URL}/storage/v1/object/public/${SUPABASE_BUCKET}/${pathA}`;
  const urlDup = `${SUPABASE_URL}/storage/v1/object/public/${SUPABASE_BUCKET}/${pathDup}`;
  const urlBlocked = `${SUPABASE_URL}/storage/v1/object/public/${SUPABASE_BUCKET}/${pathBlocked}`;
  const urlSharedOld = `${SUPABASE_URL}/storage/v1/object/public/${SUPABASE_BUCKET}/${pathSharedOldDup}`;

  const hashSame = sha('identical-bytes');
  const hashBlocked = sha('dmca-bytes');

  const db = createAudioMockDb({
    blockedAudioHashes: {
      [hashBlocked]: { sha256: hashBlocked, reportId: 'rep_old', createdAt: Timestamp.fromMillis(100) },
    },
    karaokes: {
      k1: { id: 'k1', authorId: 'u1', title: 'Song Alpha', artist: 'Artist One', audioUrl: urlA },
      k2: { id: 'k2', authorId: 'u2', title: 'Song Alpha Copy', artist: 'Artist Two', audioUrl: urlDup },
      k3: { id: 'k3', authorId: 'u3', title: 'External Host', audioUrl: 'https://cdn.example.com/x.mp3' },
      k4: { id: 'k4', authorId: 'u3', title: 'No Audio Track' },
      k5: { id: 'k5', authorId: 'u3', title: 'Blocked Song', audioUrl: urlBlocked },
      k6: { id: 'k6', authorId: 'u4', title: 'Shared Old URL', audioUrl: urlSharedOld },
    },
  });

  const removed = [];
  const ops = {
    streamHash: async (p) => {
      if (p === pathBlocked) return { ok: true, sha256: hashBlocked, sizeBytes: 1200, mimeType: 'audio/mpeg' };
      return { ok: true, sha256: hashSame, sizeBytes: 2400, mimeType: 'audio/mpeg' };
    },
    removeObject: async (p) => {
      removed.push(p);
      return true;
    },
  };

  // Must refuse --delete-duplicates without --apply
  await assert.rejects(() => migrateLegacyAudioAssets(db, { apply: false, deleteDuplicates: true, ops }));

  // Dry run inspects without mutating
  const dry = await migrateLegacyAudioAssets(db, { apply: false, pageSize: 2, ops, nowMs: 5000 });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.createdAssets, 1);
  assert.equal(dry.deduplicatedLinks, 2); // k2 + k6 share hashSame in dryRunCreated
  assert.equal(dry.skippedExternalUrl, 1);
  assert.equal(dry.skippedNoAudio, 1);
  assert.equal(dry.skippedBlocked, 1);
  assert.equal(dry.manualReview.length, 1);
  assert.equal(dry.manualReview[0].karaokeId, 'k5');
  assert.equal((await db.collection('audioAssets').doc(hashSame).get()).exists, false);
  assert.equal((await db.collection('karaokes').doc('k1').get()).data().audioAssetId, undefined);

  // Add second track also sharing urlSharedOld: on migrating k6 first (page/limit 4 covers k1,k2,k5,k6), k7 still references urlSharedOld
  await db.collection('karaokes').doc('k7').set({
    id: 'k7',
    authorId: 'u5',
    title: 'Second User Of Old URL',
    audioUrl: urlSharedOld,
  });

  // Live apply first 4 candidates with deleteDuplicates -> k1 created, k2 deleted dup, k5 blocked, k6 updated URL but pathSharedOldDup NOT deleted because k7 still uses urlSharedOld!
  const run1 = await migrateLegacyAudioAssets(db, {
    apply: true,
    limit: 4,
    pageSize: 2,
    deleteDuplicates: true,
    ops,
    nowMs: 6000,
  });
  assert.equal(run1.createdAssets, 1);
  assert.equal(run1.deduplicatedLinks, 2);
  assert.equal(run1.skippedBlocked, 1);
  assert.deepEqual(removed, [pathDup]); // pathSharedOldDup spared while k7 still referenced urlSharedOld

  const k6After1 = (await db.collection('karaokes').doc('k6').get()).data();
  assert.equal(k6After1.audioAssetId, hashSame);
  assert.equal(k6After1.audioUrl, urlA);

  // Second run resumes and finishes k7, now safely deleting pathSharedOldDup and counting earlier migrated tracks as skippedAlreadyLinked
  const run2 = await migrateLegacyAudioAssets(db, {
    apply: true,
    pageSize: 2,
    deleteDuplicates: true,
    ops,
    nowMs: 7000,
  });
  assert.equal(run2.skippedAlreadyLinked, 3); // k1, k2, k6 already linked
  assert.equal(run2.deduplicatedLinks, 1); // k7
  assert.equal(run2.deletedDuplicateFiles, 1);
  assert.deepEqual(removed, [pathDup, pathSharedOldDup]);

  const assetFinal = (await db.collection('audioAssets').doc(hashSame).get()).data();
  assert.equal(assetFinal.usageCount, 4);
  assert.equal(assetFinal.isPublic, false);
  assert.equal(assetFinal.durationSec, null);
  assert.deepEqual(assetFinal.registeredBy, ['u1', 'u2', 'u4', 'u5']);
});
