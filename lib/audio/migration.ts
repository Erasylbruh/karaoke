/**
 * Sequential, resumable migration of legacy `karaokes.audioUrl` tracks into shared `audioAssets/{sha256}` (Section 9).
 */
import { FieldPath, Timestamp, type Firestore, type QueryDocumentSnapshot } from 'firebase-admin/firestore';
import { objectFromPublicUrl } from '../server/storage.ts';
import { buildAssetSearchFields } from './search.ts';
import { defaultStorageServerOps, publicUrlFromStoragePath, type StorageServerOps } from './supabase-server.ts';

export interface MigrationManualReviewItem {
  karaokeId: string;
  sha256: string;
  audioUrl: string;
  title: string;
}

export interface MigrationErrorItem {
  karaokeId: string;
  error: string;
}

export interface AudioMigrationOptions {
  apply?: boolean;
  limit?: number | null;
  deleteDuplicates?: boolean;
  pageSize?: number;
  ops?: StorageServerOps;
  nowMs?: number;
  log?: (line: string) => void;
}

export interface AudioMigrationSummary {
  dryRun: boolean;
  scanned: number;
  processed: number;
  createdAssets: number;
  deduplicatedLinks: number;
  deletedDuplicateFiles: number;
  skippedAlreadyLinked: number;
  skippedNoAudio: number;
  skippedExternalUrl: number;
  skippedBlocked: number;
  errors: number;
  manualReview: MigrationManualReviewItem[];
  failedTracks: MigrationErrorItem[];
}

/**
 * Migrates legacy `karaokes` docs to `audioAssets` page by page (strictly sequential per track).
 * Safe to re-run after interruptions: docs with `audioAssetId` already set are skipped.
 */
export async function migrateLegacyAudioAssets(
  db: Firestore,
  options: AudioMigrationOptions = {}
): Promise<AudioMigrationSummary> {
  const apply = Boolean(options.apply);
  const deleteDuplicates = Boolean(options.deleteDuplicates);
  if (deleteDuplicates && !apply) {
    throw new Error('--delete-duplicates requires --apply');
  }

  const limit = typeof options.limit === 'number' && options.limit > 0 ? Math.floor(options.limit) : null;
  const pageSize = Math.max(1, Math.min(500, options.pageSize ?? 100));
  const ops = options.ops ?? defaultStorageServerOps;
  const nowTs = Timestamp.fromMillis(options.nowMs ?? Date.now());
  const log = options.log ?? (() => undefined);

  const summary: AudioMigrationSummary = {
    dryRun: !apply,
    scanned: 0,
    processed: 0,
    createdAssets: 0,
    deduplicatedLinks: 0,
    deletedDuplicateFiles: 0,
    skippedAlreadyLinked: 0,
    skippedNoAudio: 0,
    skippedExternalUrl: 0,
    skippedBlocked: 0,
    errors: 0,
    manualReview: [],
    failedTracks: [],
  };

  // Track SHA-256 -> canonical storagePath encountered during a dry-run so dry-run metrics mirror live runs.
  const dryRunCreated = new Map<string, string>();
  let lastDoc: QueryDocumentSnapshot | null = null;
  let reachedLimit = false;

  while (!reachedLimit) {
    let query = db
      .collection('karaokes')
      .orderBy(FieldPath.documentId(), 'asc')
      .limit(pageSize);
    if (lastDoc) {
      query = query.startAfter(lastDoc);
    }

    const pageSnap = await query.get();
    if (pageSnap.empty) break;

    for (const docSnap of pageSnap.docs) {
      if (limit !== null && summary.processed >= limit) {
        reachedLimit = true;
        break;
      }

      summary.scanned++;
      lastDoc = docSnap;
      const d = docSnap.data();

      if (typeof d.audioAssetId === 'string' && d.audioAssetId.trim()) {
        summary.skippedAlreadyLinked++;
        continue;
      }

      const audioUrl = typeof d.audioUrl === 'string' ? d.audioUrl.trim() : '';
      if (!audioUrl) {
        summary.skippedNoAudio++;
        continue;
      }

      const parsed = objectFromPublicUrl(audioUrl);
      if (!parsed) {
        summary.skippedExternalUrl++;
        log(`[skip:external] ${docSnap.id} (${audioUrl})`);
        continue;
      }

      summary.processed++;

      const hashRes = await ops.streamHash(parsed.path);
      if (!hashRes.ok) {
        summary.errors++;
        summary.failedTracks.push({ karaokeId: docSnap.id, error: `${hashRes.code}: ${hashRes.error}` });
        log(`[error] ${docSnap.id}: ${hashRes.code} (${hashRes.error})`);
        continue;
      }

      const { sha256, sizeBytes, mimeType } = hashRes;
      const ownerUid = typeof d.authorId === 'string' && d.authorId.trim() ? d.authorId.trim() : '';
      const rawTitle = String(d.title || '').trim() || 'Без названия';
      const title = rawTitle.slice(0, 120);
      const artist = String(d.artist || '').trim().slice(0, 120);

      if (!apply) {
        const [blockedSnap, assetSnap] = await Promise.all([
          db.collection('blockedAudioHashes').doc(sha256).get(),
          db.collection('audioAssets').doc(sha256).get(),
        ]);
        const existingStatus = assetSnap.exists ? assetSnap.data()!.status : null;
        if (blockedSnap.exists || existingStatus === 'removed') {
          summary.skippedBlocked++;
          summary.manualReview.push({ karaokeId: docSnap.id, sha256, audioUrl, title });
          log(`[dry-run:blocked] ${docSnap.id} sha=${sha256}`);
          continue;
        }
        if (assetSnap.exists || dryRunCreated.has(sha256)) {
          summary.deduplicatedLinks++;
          log(`[dry-run:dedup] ${docSnap.id} -> ${sha256}`);
        } else {
          dryRunCreated.set(sha256, parsed.path);
          summary.createdAssets++;
          log(`[dry-run:create] ${docSnap.id} -> ${sha256}`);
        }
        continue;
      }

      const txOutcome = await db.runTransaction(async (tx) => {
        const kRef = db.collection('karaokes').doc(docSnap.id);
        const aRef = db.collection('audioAssets').doc(sha256);
        const bRef = db.collection('blockedAudioHashes').doc(sha256);

        const [kSnap, aSnap, bSnap] = await Promise.all([tx.get(kRef), tx.get(aRef), tx.get(bRef)]);
        if (!kSnap.exists) return { kind: 'missing' as const };

        const kCur = kSnap.data()!;
        if (typeof kCur.audioAssetId === 'string' && kCur.audioAssetId.trim()) {
          return { kind: 'already_linked' as const };
        }
        if (bSnap.exists || (aSnap.exists && aSnap.data()!.status === 'removed')) {
          return { kind: 'blocked' as const };
        }

        let canonicalPath = parsed.path;
        let created = false;

        if (!aSnap.exists) {
          const { searchTokens, searchKeys } = buildAssetSearchFields(title, artist);
          tx.set(aRef, {
            sha256,
            storagePath: parsed.path,
            sizeBytes,
            mimeType,
            durationSec: null,
            title,
            artist,
            searchTokens,
            searchKeys,
            uploaderId: ownerUid || null,
            registeredBy: ownerUid ? [ownerUid] : [],
            isPublic: false,
            publicConsentAt: null,
            status: 'active',
            restrictedReportIds: [],
            staffRestricted: false,
            removedAt: null,
            removedReason: null,
            usageCount: 1,
            zeroSince: null,
            lastRecountAt: nowTs,
            createdAt: nowTs,
            updatedAt: nowTs,
          });
          created = true;
        } else {
          const existing = aSnap.data()!;
          canonicalPath = String(existing.storagePath || parsed.path);
          const reg = Array.isArray(existing.registeredBy) ? existing.registeredBy.map(String) : [];
          const nextReg = ownerUid && !reg.includes(ownerUid) && reg.length < 200 ? [...reg, ownerUid] : reg;
          tx.update(aRef, {
            registeredBy: nextReg,
            usageCount: Number(existing.usageCount || 0) + 1,
            zeroSince: null,
            updatedAt: nowTs,
          });
        }

        const canonicalUrl = publicUrlFromStoragePath(canonicalPath);
        const kPatch: Record<string, unknown> = {
          audioAssetId: sha256,
          audioSha256: sha256,
        };
        if (deleteDuplicates && canonicalUrl && canonicalUrl !== audioUrl) {
          kPatch.audioUrl = canonicalUrl;
        }
        tx.update(kRef, kPatch);

        return {
          kind: created ? ('created' as const) : ('dedup' as const),
          canonicalPath,
          canonicalUrl,
          rewroteUrl: Boolean(deleteDuplicates && canonicalUrl && canonicalUrl !== audioUrl),
        };
      });

      if (txOutcome.kind === 'already_linked' || txOutcome.kind === 'missing') {
        summary.skippedAlreadyLinked++;
        continue;
      }
      if (txOutcome.kind === 'blocked') {
        summary.skippedBlocked++;
        summary.manualReview.push({ karaokeId: docSnap.id, sha256, audioUrl, title });
        log(`[blocked] ${docSnap.id} sha=${sha256}`);
        continue;
      }
      if (txOutcome.kind === 'created') {
        summary.createdAssets++;
        log(`[created] ${docSnap.id} -> ${sha256}`);
      } else {
        summary.deduplicatedLinks++;
        log(`[dedup] ${docSnap.id} -> ${sha256}`);
        if (deleteDuplicates && txOutcome.rewroteUrl && txOutcome.canonicalPath !== parsed.path) {
          const stillUsed = await db.collection('karaokes').where('audioUrl', '==', audioUrl).limit(1).get();
          if (stillUsed.empty) {
            try {
              const removed = await ops.removeObject(parsed.path);
              if (removed) {
                summary.deletedDuplicateFiles++;
              } else {
                console.warn('[migrate-audio] failed to delete duplicate Supabase file:', parsed.path);
              }
            } catch (e) {
              console.warn('[migrate-audio] Supabase delete threw:', parsed.path, e);
            }
          }
        }
      }
    }

    if (pageSnap.docs.length < pageSize) break;
  }

  return summary;
}
