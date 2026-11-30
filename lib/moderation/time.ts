/**
 * Timestamp conversion helpers compatible with Firestore Admin Timestamps, Client Timestamps,
 * plain `{ seconds, nanoseconds }` objects, ISO strings and epoch milliseconds.
 */

export type TimestampLike =
  | { toMillis: () => number; toDate?: () => Date }
  | { seconds: number; nanoseconds?: number }
  | { _seconds: number; _nanoseconds?: number }
  | Date
  | string
  | number
  | null
  | undefined;

export function toMillis(value: TimestampLike): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof (value as { toMillis?: unknown }).toMillis === 'function') {
    return (value as { toMillis: () => number }).toMillis();
  }
  if (typeof (value as { seconds?: unknown }).seconds === 'number') {
    const obj = value as { seconds: number; nanoseconds?: number };
    return obj.seconds * 1000 + Math.floor((obj.nanoseconds ?? 0) / 1_000_000);
  }
  if (typeof (value as { _seconds?: unknown })._seconds === 'number') {
    const obj = value as { _seconds: number; _nanoseconds?: number };
    return obj._seconds * 1000 + Math.floor((obj._nanoseconds ?? 0) / 1_000_000);
  }
  return null;
}

export function toIso(value: TimestampLike): string | null {
  const ms = toMillis(value);
  return ms === null ? null : new Date(ms).toISOString();
}
