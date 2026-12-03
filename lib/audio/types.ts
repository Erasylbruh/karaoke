/**
 * Domain types and status computation helper for shared `audioAssets/{sha256}` records.
 */
import type { TimestampLike } from '../moderation/time.ts';

export type AudioAssetStatus = 'active' | 'restricted' | 'removed';

export interface AudioAsset {
  sha256: string;
  storagePath: string;
  sizeBytes: number;
  mimeType: string;
  durationSec: number | null;
  title: string;
  artist: string;
  searchTokens: string[];
  searchKeys: string[];
  uploaderId: string | null;
  registeredBy: string[];
  isPublic: boolean;
  publicConsentAt: TimestampLike | null;
  status: AudioAssetStatus;
  restrictedReportIds: string[];
  staffRestricted: boolean;
  removedAt: TimestampLike | null;
  removedReason: string | null;
  usageCount: number;
  zeroSince: TimestampLike | null;
  lastRecountAt: TimestampLike;
  createdAt: TimestampLike;
  updatedAt: TimestampLike;
}

export interface PublicAsset {
  id: string;
  title: string;
  artist: string;
  durationSec: number | null;
  sizeBytes: number;
  usageCount: number;
  url: string;
  isMine: boolean;
  isPublic: boolean;
}

export interface AdminAudioAssetItem extends PublicAsset {
  uploaderId: string | null;
  status: AudioAssetStatus;
  staffRestricted: boolean;
  restrictedReportIds: string[];
  removedReason: string | null;
  createdAt: string | null;
}

/**
 * Recomputes `audioAssets/{sha256}.status` from removal, claim and staff flags (Section 2.1).
 */
export function recomputeAssetStatus(asset: {
  status?: unknown;
  restrictedReportIds?: unknown;
  staffRestricted?: unknown;
}): AudioAssetStatus {
  if (asset.status === 'removed') return 'removed';
  const claims = Array.isArray(asset.restrictedReportIds) ? asset.restrictedReportIds : [];
  if (claims.length > 0 || asset.staffRestricted === true) {
    return 'restricted';
  }
  return 'active';
}
