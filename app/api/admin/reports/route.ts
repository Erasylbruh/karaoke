import { getAdminDb } from '@/lib/firebase/admin';
import { authErrorResponse, requireStaff } from '@/lib/moderation/auth';
import { queryAdminReports } from '@/lib/moderation/admin-queries';

/** GET /api/admin/reports — staff queue (Active grouped + Archive cursor-paginated) with filters & counters. */
export async function GET(request: Request) {
  const auth = await requireStaff(request);
  if (!auth.ok) return authErrorResponse(auth);

  const { searchParams } = new URL(request.url);
  const tab = searchParams.get('tab') === 'archive' ? 'archive' : 'active';
  const result = await queryAdminReports(getAdminDb(), {
    tab,
    type: searchParams.get('type') ?? undefined,
    targetType: searchParams.get('targetType') ?? undefined,
    status: searchParams.get('status') ?? undefined,
    resolution: searchParams.get('resolution') ?? undefined,
    cursor: searchParams.get('cursor') ?? undefined,
    limit: 25,
  });

  return Response.json(result);
}
