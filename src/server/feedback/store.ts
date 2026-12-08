import { db } from '@/server/db/client';
import { feedback } from '@/server/db/schema';

export async function insertFeedback(input: {
  userId: string;
  text: string;
  url: string;
  viewport: string;
  userAgent: string;
  screenshot: Buffer | null;
}): Promise<string> {
  const [row] = await db.insert(feedback).values(input).returning({ id: feedback.id });
  if (!row) throw new Error('feedback insert returned no row');
  return row.id;
}
