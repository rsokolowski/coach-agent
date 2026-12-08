import { sql } from 'drizzle-orm';
import { db } from '@/server/db/client';

export const runtime = 'nodejs';

export async function GET() {
  try {
    await db.execute(sql`select 1`);
    return Response.json({ status: 'ok' });
  } catch {
    return Response.json({ status: 'db_unreachable' }, { status: 503 });
  }
}
