'use client';

/**
 * Client-side helper for authenticated calls to moderation & visibility API routes.
 */
import { auth } from '../firebase.ts';

export interface ApiResult<T = Record<string, unknown>> {
  ok: boolean;
  status: number;
  data?: T;
  error?: string;
  code?: string;
}

export async function authedFetch<T = Record<string, unknown>>(
  url: string,
  init: RequestInit = {}
): Promise<ApiResult<T>> {
  const user = auth.currentUser;
  if (!user) {
    return { ok: false, status: 401, error: 'Требуется вход в аккаунт', code: 'unauthenticated' };
  }
  let token = '';
  try {
    token = await user.getIdToken();
  } catch {
    return { ok: false, status: 401, error: 'Не удалось получить токен входа', code: 'invalid_token' };
  }

  const headers = new Headers(init.headers);
  headers.set('Authorization', `Bearer ${token}`);
  if (init.body && !(init.body instanceof FormData) && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  let res: Response;
  try {
    res = await fetch(url, { ...init, headers });
  } catch {
    return { ok: false, status: 0, error: 'Сеть недоступна', code: 'network_error' };
  }

  const body = (await res.json().catch(() => ({}))) as T & { error?: string; code?: string };
  if (!res.ok) {
    return {
      ok: false,
      status: res.status,
      data: body,
      error: body?.error || `Ошибка сервера (${res.status})`,
      code: body?.code,
    };
  }
  return { ok: true, status: res.status, data: body };
}

export async function syncDeletedTarget(targetType: 'karaoke' | 'comment', targetId: string): Promise<void> {
  await authedFetch('/api/reports/sync-target', {
    method: 'POST',
    body: JSON.stringify({ targetType, targetId }),
  }).catch(() => undefined);
}
