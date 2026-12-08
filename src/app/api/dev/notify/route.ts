import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { runMissedReportSweep } from '@/server/notifications/sweep';
import { jsonError } from '@/lib/api-errors';
import { getConfig } from '@/server/config';

export const runtime = 'nodejs';

const bodySchema = z
  .object({
    kind: z.enum(['missed_report_evening', 'missed_report_morning']),
    missedDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'missedDate must be YYYY-MM-DD'),
  })
  .strict();

// Dev/e2e only: fire a sweep on demand for a given (kind, missedDate) so the flow is
// testable without waiting for 20:00. Fenced by auth.devLogin; never enabled in prod.
export async function POST(req: NextRequest) {
  if (!getConfig().auth.devLogin) {
    return jsonError(404, 'Not found', { code: 'not_found' });
  }
  const json = await req.json().catch(() => null);
  const parsed = bodySchema.safeParse(json);
  if (!parsed.success) {
    return jsonError(400, 'Invalid body', { code: 'invalid_body', details: parsed.error.flatten() });
  }
  await runMissedReportSweep({ kind: parsed.data.kind, missedDate: parsed.data.missedDate });
  return Response.json({ ok: true });
}
