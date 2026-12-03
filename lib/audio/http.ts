/**
 * Shared L1/L2 auth, rate-limiting and `{ error, code }` JSON response helper for `/api/audio/*` routes.
 */
import { z } from 'zod';
import type { AuthContext } from '@/lib/moderation/auth';
import { authenticateRequest } from '@/lib/moderation/auth';
import { checkAudioRateLimit, type AudioRateBucket } from '@/lib/audio/rate-limit';

export const detachBodySchema = z.object({
  karaokeId: z.string().trim().min(1, 'Укажите karaokeId').max(200),
});

export function audioErrorJson(error: string, code: string, status: number): Response {
  return Response.json({ error, code }, { status });
}

export async function requireAudioAccess(
  request: Request,
  level: 'L1' | 'L2',
  bucket?: AudioRateBucket
): Promise<{ ok: true; ctx: AuthContext } | { ok: false; response: Response }> {
  const auth = await authenticateRequest(
    request,
    level === 'L2'
      ? { requireVerifiedEmail: true, requireUploadAllowed: true }
      : {}
  );
  if (!auth.ok) {
    const mappedCode =
      auth.status === 401
        ? 'unauthorized'
        : auth.code === 'email_unverified'
          ? 'forbidden'
          : auth.code;
    return {
      ok: false,
      response: audioErrorJson(auth.error, mappedCode, auth.status),
    };
  }

  if (bucket) {
    const limit = checkAudioRateLimit(bucket, auth.ctx.uid);
    if (!limit.allowed) {
      return {
        ok: false,
        response: audioErrorJson(limit.error, limit.code, limit.status),
      };
    }
  }

  return { ok: true, ctx: auth.ctx };
}
