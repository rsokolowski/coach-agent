// Dev-only Playwright helper: insert an assistant chat message carrying two technique videos
// (metadata.videos) — one linked inline in the prose via [..](#video:pull-up), one NOT linked
// (drives the fallback group) — so an e2e can assert the collapsed/expand-in-place toggles +
// reload rehydration without driving the agent/LLM mock. Seeded with goal_id = NULL so a fresh
// (no-goal) user's /chat (which reads goalId IS NULL when no goal is active) shows it. Gated by
// auth.devLogin so production responds 404.

import { auth } from '@/server/auth';
import { db } from '@/server/db/client';
import { chatMessages } from '@/server/db/schema';
import type { InlineVideoRef } from '@/server/agent/types';
import { getConfig } from '@/server/config';

export const runtime = 'nodejs';

export async function POST() {
  if (!getConfig().auth.devLogin) {
    return new Response('Disabled', { status: 404 });
  }
  const session = await auth();
  if (!session?.user?.id) return new Response('Unauthorized', { status: 401 });

  const videos: InlineVideoRef[] = [
    {
      slug: 'pull-up',
      namePl: 'podciąganie',
      videoId: 'dQw4w9WgXcQ',
      startSec: 42,
      title: 'Mock technique video',
      author: 'Mock channel',
    },
    {
      slug: 'hip-bridge',
      namePl: 'mostek biodrowy',
      videoId: 'oHg5SJYRHA0',
      startSec: 10,
      title: 'Mock bridge video',
      author: 'Mock channel',
    },
  ];

  await db.insert(chatMessages).values({
    userId: session.user.id,
    role: 'assistant',
    source: 'chat',
    content: 'Rozgrzewka — [podciąganie](#video:pull-up) na rozruch, potem reszta. 👇',
    goalId: null,
    metadata: { videos },
  });

  return Response.json({ ok: true });
}
