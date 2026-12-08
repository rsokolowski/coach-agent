import { auth } from '@/server/auth';
import { readUserProfile } from '@/server/db/queries';
import { jsonError } from '@/lib/api-errors';

export const runtime = 'nodejs';

// Read-only view of the coach's notes about the user, for the account menu's
// "O mnie". Lazy-fetched so the header stays light and reflects mid-session
// note edits without a full reload. Defensive coercion: a malformed stored
// payload must never break the panel — fall back to empty.
export async function GET() {
  const session = await auth();
  if (!session?.user?.id) return jsonError(401, 'Unauthorized', { code: 'unauthorized' });

  const row = await readUserProfile(session.user.id);
  const data = (row?.data ?? {}) as { notes?: unknown; basics?: unknown };
  const notes = typeof data.notes === 'string' ? data.notes : '';
  const basics =
    data.basics && typeof data.basics === 'object' && !Array.isArray(data.basics) ? data.basics : {};

  return Response.json({
    notes,
    basics,
    updatedAt: row?.updatedAt ? row.updatedAt.toISOString() : null,
  });
}
