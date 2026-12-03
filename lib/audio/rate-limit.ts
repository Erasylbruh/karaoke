/**
 * Best-effort per-instance in-memory sliding window rate limiter keyed by endpoint bucket + uid.
 */

export type AudioRateBucket =
  | 'check'
  | 'search'
  | 'register'
  | 'attach'
  | 'detach'
  | 'patch';

const BUCKET_LIMITS: Record<AudioRateBucket, { max: number; windowMs: number }> = {
  check: { max: 30, windowMs: 60_000 },
  search: { max: 30, windowMs: 60_000 },
  register: { max: 20, windowMs: 3_600_000 },
  attach: { max: 60, windowMs: 3_600_000 },
  detach: { max: 60, windowMs: 3_600_000 },
  patch: { max: 30, windowMs: 3_600_000 },
};

const globalLimiter = globalThis as typeof globalThis & {
  __karaokeAudioRateLimits?: Map<string, number[]>;
};

function store(): Map<string, number[]> {
  if (!globalLimiter.__karaokeAudioRateLimits) {
    globalLimiter.__karaokeAudioRateLimits = new Map<string, number[]>();
  }
  return globalLimiter.__karaokeAudioRateLimits;
}

export function checkAudioRateLimit(
  bucket: AudioRateBucket,
  uid: string,
  nowMs = Date.now()
): { allowed: true } | { allowed: false; status: 429; code: 'rate_limited'; error: string } {
  const { max, windowMs } = BUCKET_LIMITS[bucket];
  const key = `${bucket}:${uid}`;
  const cutoff = nowMs - windowMs;
  const timestamps = (store().get(key) ?? []).filter((ts) => ts > cutoff);
  if (timestamps.length >= max) {
    store().set(key, timestamps);
    return {
      allowed: false,
      status: 429,
      code: 'rate_limited',
      error: 'Слишком много запросов. Попробуйте через минуту.',
    };
  }
  timestamps.push(nowMs);
  store().set(key, timestamps);
  return { allowed: true };
}

export function resetAudioRateLimits(): void {
  store().clear();
}
