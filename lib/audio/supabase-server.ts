/**
 * Server-only Supabase Storage helpers for Audio Library:
 * public URL construction, signed download URL creation, streaming SHA-256 verification and safe object removal.
 */
import { createHash } from 'node:crypto';
import { SUPABASE_BUCKET, SUPABASE_URL } from '../server/storage.ts';

export const MAX_AUDIO_BYTES = 40 * 1024 * 1024;

function serviceKey(): string {
  return process.env.SUPABASE_SERVICE_ROLE_KEY?.trim() || '';
}

function serviceHeaders(key: string): Record<string, string> {
  return key.startsWith('sb_') ? { apikey: key } : { apikey: key, Authorization: `Bearer ${key}` };
}

export function publicUrlFromStoragePath(storagePath: string): string {
  const clean = storagePath.replace(/^\/+/, '');
  return `${SUPABASE_URL}/storage/v1/object/public/${SUPABASE_BUCKET}/${clean}`;
}

export function isOwnAudioStoragePath(storagePath: unknown, uid: string): storagePath is string {
  if (typeof storagePath !== 'string' || !uid) return false;
  const expectedPrefix = `audio/${uid}/`;
  if (!storagePath.startsWith(expectedPrefix)) return false;
  const name = storagePath.slice(expectedPrefix.length);
  return /^[A-Za-z0-9._-]{1,200}$/.test(name) && !name.includes('..');
}

export type SignedDownloadResult =
  | { ok: true; url: string }
  | { ok: false; status: number; code: string; error: string };

export async function createSignedDownloadUrl(
  storagePath: string,
  expiresInSec = 60,
  fetchFn: typeof fetch = fetch
): Promise<SignedDownloadResult> {
  const key = serviceKey();
  if (!key) {
    return { ok: false, status: 501, code: 'service_key_not_configured', error: 'Серверный ключ хранилища не настроен' };
  }
  const clean = storagePath.replace(/^\/+/, '');
  let res: Response;
  try {
    res = await fetchFn(`${SUPABASE_URL}/storage/v1/object/sign/${SUPABASE_BUCKET}/${clean}`, {
      method: 'POST',
      headers: { ...serviceHeaders(key), 'Content-Type': 'application/json' },
      body: JSON.stringify({ expiresIn: expiresInSec }),
      cache: 'no-store',
    });
  } catch {
    return { ok: false, status: 502, code: 'storage_error', error: 'Хранилище недоступно, попробуйте позже' };
  }
  if (res.status === 404 || res.status === 400) {
    return { ok: false, status: 404, code: 'not_found', error: 'Файл не найден в хранилище' };
  }
  if (!res.ok) {
    return { ok: false, status: 502, code: 'storage_error', error: `Хранилище отказало (${res.status})` };
  }
  const data = (await res.json().catch(() => ({}))) as { signedURL?: unknown; signedUrl?: unknown; url?: unknown };
  const raw = typeof data.signedURL === 'string' ? data.signedURL : typeof data.signedUrl === 'string' ? data.signedUrl : typeof data.url === 'string' ? data.url : '';
  if (!raw) {
    return { ok: false, status: 502, code: 'storage_error', error: 'Хранилище не вернуло ссылку для чтения' };
  }
  const origin = new URL(SUPABASE_URL).origin;
  let signed: URL;
  try {
    if (/^https?:\/\//.test(raw)) signed = new URL(raw);
    else if (raw.startsWith('/storage/v1/')) signed = new URL(origin + raw);
    else signed = new URL(`${SUPABASE_URL}/storage/v1${raw.startsWith('/') ? '' : '/'}${raw}`);
  } catch {
    return { ok: false, status: 502, code: 'storage_error', error: 'Некорректная ссылка хранилища' };
  }
  return { ok: true, url: signed.toString() };
}

export type StreamHashResult =
  | { ok: true; sha256: string; sizeBytes: number; mimeType: string }
  | { ok: false; status: number; code: string; error: string };

/**
 * Fetches an uploaded object via signed URL and streams chunks through SHA-256 without buffering the full file in RAM.
 */
export async function streamHashSupabaseObject(
  storagePath: string,
  options: { maxBytes?: number; fetchFn?: typeof fetch } = {}
): Promise<StreamHashResult> {
  const maxBytes = options.maxBytes ?? MAX_AUDIO_BYTES;
  const fetchFn = options.fetchFn ?? fetch;

  const signed = await createSignedDownloadUrl(storagePath, 60, fetchFn);
  if (!signed.ok) return signed;

  let res: Response;
  try {
    res = await fetchFn(signed.url, { cache: 'no-store' });
  } catch {
    return { ok: false, status: 502, code: 'storage_error', error: 'Не удалось прочитать файл из хранилища' };
  }
  if (res.status === 404) {
    await res.body?.cancel().catch(() => undefined);
    return { ok: false, status: 404, code: 'not_found', error: 'Файл не найден в хранилище' };
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    return { ok: false, status: 502, code: 'storage_error', error: `Не удалось прочитать файл (${res.status})` };
  }

  const contentLengthRaw = res.headers.get('content-length');
  if (contentLengthRaw !== null) {
    const declared = Number(contentLengthRaw);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await res.body?.cancel().catch(() => undefined);
      return { ok: false, status: 413, code: 'too_large', error: 'Файл слишком большой (максимум 40 МБ)' };
    }
  }

  const rawContentType = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (!rawContentType.startsWith('audio/')) {
    await res.body?.cancel().catch(() => undefined);
    return { ok: false, status: 415, code: 'not_audio', error: 'Файл не является аудиозаписью' };
  }

  const hash = createHash('sha256');
  let sizeBytes = 0;

  if (!res.body) {
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      return { ok: false, status: 413, code: 'too_large', error: 'Файл слишком большой (максимум 40 МБ)' };
    }
    hash.update(buf);
    sizeBytes = buf.byteLength;
  } else {
    const reader = res.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          sizeBytes += value.byteLength;
          if (sizeBytes > maxBytes) {
            await reader.cancel().catch(() => undefined);
            return { ok: false, status: 413, code: 'too_large', error: 'Файл слишком большой (максимум 40 МБ)' };
          }
          hash.update(value);
        }
      }
    } finally {
      reader.releaseLock();
    }
  }

  return {
    ok: true,
    sha256: hash.digest('hex'),
    sizeBytes,
    mimeType: rawContentType,
  };
}

export async function removeSupabaseObject(
  storagePath: string,
  fetchFn: typeof fetch = fetch
): Promise<boolean> {
  const key = serviceKey();
  if (!key || !storagePath) return false;
  try {
    const res = await fetchFn(`${SUPABASE_URL}/storage/v1/object/${SUPABASE_BUCKET}`, {
      method: 'DELETE',
      headers: { ...serviceHeaders(key), 'Content-Type': 'application/json' },
      body: JSON.stringify({ prefixes: [storagePath.replace(/^\/+/, '')] }),
      cache: 'no-store',
    });
    return res.ok;
  } catch {
    return false;
  }
}

export interface StorageServerOps {
  streamHash: (storagePath: string) => Promise<StreamHashResult>;
  removeObject: (storagePath: string) => Promise<boolean>;
}

export const defaultStorageServerOps: StorageServerOps = {
  streamHash: (storagePath) => streamHashSupabaseObject(storagePath),
  removeObject: (storagePath) => removeSupabaseObject(storagePath),
};
