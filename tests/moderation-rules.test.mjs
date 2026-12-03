/**
 * Firestore security rules tests for the reporting, moderation, appeals and 3-tier enforcement system.
 * Runs against the Firebase Firestore Emulator (`npm run test:rules`).
 */
import { test, before, after, beforeEach } from 'node:test';
import { readFileSync } from 'node:fs';
import {
  initializeTestEnvironment,
  assertFails,
  assertSucceeds,
} from '@firebase/rules-unit-testing';
import {
  Timestamp,
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  query,
  setDoc,
  updateDoc,
  where,
} from 'firebase/firestore';

let env;

before(async () => {
  env = await initializeTestEnvironment({
    projectId: 'demo-karaoke',
    firestore: {
      rules: readFileSync('firestore.rules', 'utf8'),
      host: '127.0.0.1',
      port: 8080,
    },
  });
});

after(async () => {
  if (env) await env.cleanup();
});

beforeEach(async () => {
  await env.clearFirestore();
});

async function seed(path, data) {
  await env.withSecurityRulesDisabled(async (ctx) => {
    await setDoc(doc(ctx.firestore(), path), data);
  });
}

function userDb(uid, emailVerified = true) {
  return env
    .authenticatedContext(uid, { email: `${uid}@example.com`, email_verified: emailVerified })
    .firestore();
}

test('users: client cannot modify role, banned, restrictions, copyrightStrikes, or status (even admin)', async () => {
  await seed('users/u1', { id: 'u1', uid: 'u1', username: 'user_one', name: 'User One', role: 'user', status: 'active' });
  await seed('users/adm', { id: 'adm', uid: 'adm', username: 'admin_one', name: 'Admin', role: 'admin', status: 'active' });
  await seed('usernames/user_one', { uid: 'u1' });

  const u1 = userDb('u1');
  const adm = userDb('adm');

  await assertFails(updateDoc(doc(u1, 'users/u1'), { role: 'admin' }));
  await assertFails(updateDoc(doc(u1, 'users/u1'), { role: 'moderator' }));
  await assertFails(updateDoc(doc(u1, 'users/u1'), { banned: false }));
  await assertFails(updateDoc(doc(u1, 'users/u1'), { restrictions: { upload: null, review: null } }));
  await assertFails(updateDoc(doc(u1, 'users/u1'), { copyrightStrikes: [] }));
  await assertFails(updateDoc(doc(u1, 'users/u1'), { status: 'banned_perm' }));

  // Even admin cannot edit another user's or own moderation fields directly via client SDK
  await assertFails(updateDoc(doc(adm, 'users/u1'), { role: 'moderator' }));
  await assertFails(updateDoc(doc(adm, 'users/u1'), { banned: true }));
  await assertFails(updateDoc(doc(adm, 'users/adm'), { role: 'user' }));

  // Normal profile field edit still succeeds
  await assertSucceeds(updateDoc(doc(u1, 'users/u1'), { bio: 'Обновлено' }));
});

test('banned users: can read own profile for /appeal, blocked from all client writes', async () => {
  await seed('users/banned1', {
    id: 'banned1',
    uid: 'banned1',
    username: 'banned_u',
    name: 'Banned',
    role: 'user',
    status: 'active',
    banned: true,
    banReason: 'Спам',
    bannedUntil: null,
  });
  await seed('users/other', { id: 'other', uid: 'other', username: 'other_u', name: 'Other', role: 'user', status: 'active' });
  await seed('karaokes/pub1', {
    id: 'pub1',
    authorId: 'other',
    title: 'Public Track',
    artist: 'Artist',
    status: 'active',
    visibility: 'public',
    viewsCount: 0,
    likesCount: 0,
  });

  const db = userDb('banned1');
  // Allowed reads (own profile + public catalog)
  await assertSucceeds(getDoc(doc(db, 'users/banned1')));
  await assertSucceeds(getDoc(doc(db, 'karaokes/pub1')));

  // Denied all writes (tracks, playlists, likes increment, comments, follows, downloads)
  await assertFails(
    setDoc(doc(db, 'karaokes/new1'), {
      id: 'new1',
      authorId: 'banned1',
      title: 'T',
      artist: 'A',
      status: 'active',
      visibility: 'public',
    })
  );
  await assertFails(
    setDoc(doc(db, 'playlists/pl1'), {
      id: 'pl1',
      ownerId: 'banned1',
      name: 'My List',
      karaokeIds: [],
      createdAt: '2026-01-01T00:00:00Z',
    })
  );
  await assertFails(updateDoc(doc(db, 'karaokes/pub1'), { likesCount: 1 }));
  await assertFails(updateDoc(doc(db, 'users/banned1'), { bio: 'Trying to edit' }));
});

test('karaokes visibility: restricted hidden from guests/others (readable by owner & staff); removed hidden even from owner', async () => {
  await seed('users/owner', { id: 'owner', uid: 'owner', username: 'owner_u', name: 'Owner', role: 'user', status: 'active' });
  await seed('users/mod1', { id: 'mod1', uid: 'mod1', username: 'mod_one', name: 'Mod', role: 'moderator', status: 'active' });
  await seed('users/other', { id: 'other', uid: 'other', username: 'other_u', name: 'Other', role: 'user', status: 'active' });

  await seed('karaokes/k_rest', {
    id: 'k_rest',
    authorId: 'owner',
    title: 'Restricted',
    artist: 'Artist',
    status: 'active',
    visibility: 'restricted',
    restrictedReason: 'copyright_claim:r1',
  });
  await seed('karaokes/k_rem', {
    id: 'k_rem',
    authorId: 'owner',
    title: 'Removed',
    artist: 'Artist',
    status: 'blocked',
    visibility: 'removed',
  });

  const guest = env.unauthenticatedContext().firestore();
  const other = userDb('other');
  const owner = userDb('owner');
  const mod = userDb('mod1');

  await assertFails(getDoc(doc(guest, 'karaokes/k_rest')));
  await assertFails(getDoc(doc(other, 'karaokes/k_rest')));
  await assertSucceeds(getDoc(doc(owner, 'karaokes/k_rest')));
  await assertSucceeds(getDoc(doc(mod, 'karaokes/k_rest')));

  await assertFails(getDoc(doc(guest, 'karaokes/k_rem')));
  await assertFails(getDoc(doc(owner, 'karaokes/k_rem')));
  await assertSucceeds(getDoc(doc(mod, 'karaokes/k_rem')));

  // Owner cannot change visibility or moderation fields via client SDK
  await assertFails(updateDoc(doc(owner, 'karaokes/k_rest'), { visibility: 'public' }));
  await assertFails(updateDoc(doc(owner, 'karaokes/k_rest'), { restrictedReason: null }));
  await assertFails(updateDoc(doc(owner, 'karaokes/k_rest'), { audioSha256: 'abc' }));
  await assertFails(updateDoc(doc(owner, 'karaokes/k_rem'), { title: 'Hacked' }));
});

test('upload & review restrictions in rules: future blocks create, past allows create', async () => {
  const future = Timestamp.fromMillis(Date.now() + 86_400_000);
  const past = Timestamp.fromMillis(Date.now() - 86_400_000);

  await seed('users/u_blocked', {
    id: 'u_blocked',
    uid: 'u_blocked',
    username: 'ublocked',
    name: 'Blocked Author',
    role: 'user',
    status: 'active',
    restrictions: { upload: future, review: future },
  });
  await seed('users/u_ok', {
    id: 'u_ok',
    uid: 'u_ok',
    username: 'uok_user',
    name: 'Ok Author',
    role: 'user',
    status: 'active',
    restrictions: { upload: past, review: past },
  });
  await seed('karaokes/pub1', {
    id: 'pub1',
    authorId: 'u_ok',
    title: 'Active Song',
    artist: 'A',
    status: 'active',
    visibility: 'public',
  });
  await seed('karaokes/rest1', {
    id: 'rest1',
    authorId: 'u_ok',
    title: 'Restricted Song',
    artist: 'A',
    status: 'active',
    visibility: 'restricted',
  });

  const blocked = userDb('u_blocked');
  const ok = userDb('u_ok');

  await assertFails(
    setDoc(doc(blocked, 'karaokes/new_b'), {
      id: 'new_b',
      authorId: 'u_blocked',
      title: 'Blocked Upload',
      artist: 'A',
      lyrics: [],
      status: 'active',
      visibility: 'public',
      viewsCount: 0,
      likesCount: 0,
      recommendationScore: 10,
      isFeatured: false,
    })
  );
  await assertFails(
    setDoc(doc(blocked, 'comments/c_b'), {
      id: 'c_b',
      karaokeId: 'pub1',
      userId: 'u_blocked',
      userName: 'Blocked Author',
      userAvatar: '',
      content: 'Nice',
      createdAt: '2026-01-01T00:00:00Z',
      parentId: null,
      visibility: 'public',
    })
  );

  // Expired restrictions allow creating track and comment on public track, never on restricted track
  await assertSucceeds(
    setDoc(doc(ok, 'karaokes/new_ok'), {
      id: 'new_ok',
      authorId: 'u_ok',
      title: 'Allowed Upload',
      artist: 'A',
      lyrics: [],
      status: 'active',
      visibility: 'public',
      viewsCount: 0,
      likesCount: 0,
      recommendationScore: 10,
      isFeatured: false,
    })
  );
  await assertSucceeds(
    setDoc(doc(ok, 'comments/c_ok'), {
      id: 'c_ok',
      karaokeId: 'pub1',
      userId: 'u_ok',
      userName: 'Ok Author',
      userAvatar: '',
      content: 'Great!',
      createdAt: '2026-01-01T00:00:00Z',
      parentId: null,
      visibility: 'public',
    })
  );
  await assertFails(
    setDoc(doc(ok, 'comments/c_on_rest'), {
      id: 'c_on_rest',
      karaokeId: 'rest1',
      userId: 'u_ok',
      userName: 'Ok Author',
      userAvatar: '',
      content: 'Comment on restricted',
      createdAt: '2026-01-01T00:00:00Z',
      parentId: null,
      visibility: 'public',
    })
  );
});

test('comments visibility: removed comment hidden from non-staff and cannot be altered by client', async () => {
  await seed('users/u1', { id: 'u1', uid: 'u1', username: 'user1_u', name: 'U1', role: 'user', status: 'active' });
  await seed('users/mod1', { id: 'mod1', uid: 'mod1', username: 'mod1_u', name: 'Mod1', role: 'moderator', status: 'active' });
  await seed('comments/cm_rem', {
    id: 'cm_rem',
    karaokeId: 'pub1',
    userId: 'u1',
    userName: 'U1',
    userAvatar: '',
    content: 'Removed comment',
    createdAt: '2026-01-01T00:00:00Z',
    parentId: null,
    visibility: 'removed',
  });

  const guest = env.unauthenticatedContext().firestore();
  const u1 = userDb('u1');
  const mod = userDb('mod1');

  await assertFails(getDoc(doc(guest, 'comments/cm_rem')));
  await assertFails(getDoc(doc(u1, 'comments/cm_rem')));
  await assertSucceeds(getDoc(doc(mod, 'comments/cm_rem')));
  await assertFails(updateDoc(doc(u1, 'comments/cm_rem'), { visibility: 'public' }));
});

test('moderation collections: reports, counterNotices, appeals, moderationLog, blockedAudioHashes access boundaries', async () => {
  await seed('users/u1', { id: 'u1', uid: 'u1', username: 'rep_u', name: 'Reporter', role: 'user', status: 'active' });
  await seed('users/u2', { id: 'u2', uid: 'u2', username: 'own_u', name: 'Owner', role: 'user', status: 'active' });
  await seed('users/mod1', { id: 'mod1', uid: 'mod1', username: 'mod_u', name: 'Mod', role: 'moderator', status: 'active' });
  await seed('users/adm', { id: 'adm', uid: 'adm', username: 'adm_u', name: 'Admin', role: 'admin', status: 'active' });

  await seed('reports/r1', { reporterId: 'u1', targetOwnerId: 'u2', status: 'open' });
  await seed('counterNotices/cn1', { authorId: 'u2', reportId: 'r1', status: 'pending' });
  await seed('appeals/ap1', { userId: 'u2', subjectType: 'ban', subjectId: 'u2', status: 'open' });
  await seed('moderationLog/ml1', { actorId: 'adm', action: 'user_banned' });
  await seed('blockedAudioHashes/deadbeef', { sha256: 'deadbeef' });

  const u1 = userDb('u1');
  const u2 = userDb('u2');
  const mod = userDb('mod1');
  const adm = userDb('adm');

  // reports: only reporter reads/lists own; nobody else reads; no client write
  await assertSucceeds(getDoc(doc(u1, 'reports/r1')));
  await assertSucceeds(getDocs(query(collection(u1, 'reports'), where('reporterId', '==', 'u1'))));
  await assertFails(getDoc(doc(u2, 'reports/r1')));
  await assertFails(getDoc(doc(mod, 'reports/r1')));
  await assertFails(getDoc(doc(adm, 'reports/r1')));
  await assertFails(setDoc(doc(u1, 'reports/r2'), { reporterId: 'u1', status: 'open' }));

  // counterNotices: only author reads/lists own; no client write
  await assertSucceeds(getDoc(doc(u2, 'counterNotices/cn1')));
  await assertFails(getDoc(doc(u1, 'counterNotices/cn1')));
  await assertFails(setDoc(doc(u2, 'counterNotices/cn2'), { authorId: 'u2' }));

  // appeals: only owner reads/lists own; no client write
  await assertSucceeds(getDoc(doc(u2, 'appeals/ap1')));
  await assertFails(getDoc(doc(mod, 'appeals/ap1')));
  await assertFails(setDoc(doc(u2, 'appeals/ap2'), { userId: 'u2' }));

  // moderationLog & blockedAudioHashes: completely denied to everyone (even admin)
  await assertFails(getDoc(doc(adm, 'moderationLog/ml1')));
  await assertFails(setDoc(doc(adm, 'moderationLog/ml2'), { actorId: 'adm' }));
  await assertFails(getDoc(doc(adm, 'blockedAudioHashes/deadbeef')));
  await assertFails(setDoc(doc(adm, 'blockedAudioHashes/abcd'), { sha256: 'abcd' }));
});

test('notifications: social-only from client, moderation notifications server-only and non-deletable until account deletion', async () => {
  await seed('users/u1', { id: 'u1', uid: 'u1', username: 'u1_u', name: 'Sender', role: 'user', status: 'active' });
  await seed('users/u2', { id: 'u2', uid: 'u2', username: 'u2_u', name: 'Recipient', role: 'user', status: 'active' });
  await seed('notifications/mod_n', {
    id: 'mod_n',
    userId: 'u2',
    kind: 'ban',
    title: 'Бан',
    body: 'Причина',
    relatedId: null,
    read: false,
  });

  const u1 = userDb('u1');
  const u2 = userDb('u2');

  // Client cannot create moderation notification
  await assertFails(
    setDoc(doc(u1, 'notifications/n_mod'), {
      id: 'n_mod',
      userId: 'u2',
      type: 'ban',
      kind: 'ban',
      text: 'Fake ban',
      createdAt: '2026-01-01T00:00:00Z',
      read: false,
      actorId: 'u1',
      actorName: 'Sender',
    })
  );

  // Client can create valid social notification
  await assertSucceeds(
    setDoc(doc(u1, 'notifications/n_like'), {
      id: 'n_like',
      userId: 'u2',
      type: 'like',
      text: 'Лайк',
      createdAt: '2026-01-01T00:00:00Z',
      read: false,
      actorId: 'u1',
      actorName: 'Sender',
    })
  );

  // Recipient can mark read: true, cannot delete moderation notice while profile exists
  await assertSucceeds(updateDoc(doc(u2, 'notifications/mod_n'), { read: true }));
  await assertFails(deleteDoc(doc(u2, 'notifications/mod_n')));
  await assertSucceeds(deleteDoc(doc(u2, 'notifications/n_like')));
});

test('audioAssets: client cannot read, list, create, update or delete even as admin', async () => {
  const hash = 'a'.repeat(64);
  await seed('users/u1', { id: 'u1', uid: 'u1', username: 'u1_audio', name: 'User', role: 'user', status: 'active' });
  await seed('users/adm', { id: 'adm', uid: 'adm', username: 'adm_audio', name: 'Admin', role: 'admin', status: 'active' });
  await seed(`audioAssets/${hash}`, {
    sha256: hash,
    storagePath: `audio/u1/${hash}.mp3`,
    status: 'active',
    isPublic: true,
    uploaderId: 'u1',
  });

  const g = env.unauthenticatedContext().firestore();
  const u1 = userDb('u1');
  const adm = userDb('adm');

  await assertFails(getDoc(doc(g, `audioAssets/${hash}`)));
  await assertFails(getDoc(doc(u1, `audioAssets/${hash}`)));
  await assertFails(getDoc(doc(adm, `audioAssets/${hash}`)));
  await assertFails(getDocs(collection(u1, 'audioAssets')));
  await assertFails(setDoc(doc(u1, `audioAssets/${'b'.repeat(64)}`), { sha256: 'b'.repeat(64) }));
  await assertFails(setDoc(doc(adm, `audioAssets/${'b'.repeat(64)}`), { sha256: 'b'.repeat(64) }));
  await assertFails(updateDoc(doc(adm, `audioAssets/${hash}`), { status: 'removed' }));
  await assertFails(deleteDoc(doc(adm, `audioAssets/${hash}`)));
});

test('karaokes.audioAssetId & audioSha256: server-only, immutable from client SDK on create and update', async () => {
  await seed('users/u1', { id: 'u1', uid: 'u1', username: 'u1_track', name: 'Author', role: 'user', status: 'active' });
  const u1 = userDb('u1');
  const assetId = 'c'.repeat(64);

  // Create without audioAssetId or with audioAssetId: null succeeds
  await assertSucceeds(
    setDoc(doc(u1, 'karaokes/k_ok_null'), {
      id: 'k_ok_null',
      authorId: 'u1',
      title: 'Valid Null Asset',
      artist: 'Artist',
      lyrics: [],
      status: 'active',
      visibility: 'public',
      audioAssetId: null,
    })
  );

  // Create with non-null audioAssetId fails
  await assertFails(
    setDoc(doc(u1, 'karaokes/k_bad_asset'), {
      id: 'k_bad_asset',
      authorId: 'u1',
      title: 'Bad Asset',
      artist: 'Artist',
      lyrics: [],
      status: 'active',
      visibility: 'public',
      audioAssetId: assetId,
    })
  );

  // Update cannot set audioAssetId on track that had null, nor change existing audioAssetId
  await assertFails(updateDoc(doc(u1, 'karaokes/k_ok_null'), { audioAssetId: assetId }));
  await assertFails(updateDoc(doc(u1, 'karaokes/k_ok_null'), { audioSha256: assetId }));

  await seed('karaokes/k_attached', {
    id: 'k_attached',
    authorId: 'u1',
    title: 'Attached Track',
    artist: 'Artist',
    lyrics: [],
    status: 'active',
    visibility: 'public',
    audioAssetId: assetId,
    audioSha256: assetId,
  });

  await assertFails(updateDoc(doc(u1, 'karaokes/k_attached'), { audioAssetId: 'd'.repeat(64) }));
  await assertFails(updateDoc(doc(u1, 'karaokes/k_attached'), { audioAssetId: null }));
  await assertFails(updateDoc(doc(u1, 'karaokes/k_attached'), { audioSha256: 'd'.repeat(64) }));

  // Normal edit preserving audioAssetId succeeds
  await assertSucceeds(updateDoc(doc(u1, 'karaokes/k_attached'), { title: 'Updated Title', audioAssetId: assetId }));
});
