import { NextResponse } from 'next/server';
import { buildInitialMessages } from '@/server/agent/context';
import { auth } from '@/server/auth';
import { getConfig } from '@/server/config';

export const runtime = 'nodejs';

// Dev-only probe that returns the agent's built initial-message text (the working-memory
// preamble + the turn's messages) as plain text, so e2e can assert deterministically on
// context blocks like [OTHER_GOALS] that the LLM mock never echoes back.
export async function GET() {
  if (!getConfig().auth.devLogin) return new NextResponse('Disabled', { status: 404 });
  const session = await auth();
  if (!session?.user?.id) return new NextResponse('Unauthorized', { status: 401 });

  const messages = await buildInitialMessages({
    userId: session.user.id,
    userMessage: 'probe',
    recentMessages: [],
    invocationContext: 'chat',
  });

  // LlmMessage is a union: user turns carry `parts` (text parts), assistant turns carry
  // a single `text`, tool turns carry neither. Concatenate every text fragment into one
  // string for the assertion.
  const text = messages
    .map((m) => {
      if ('parts' in m) return m.parts.map((p) => p.text).join('\n');
      if ('text' in m) return m.text;
      return '';
    })
    .join('\n\n');

  return new NextResponse(text, { headers: { 'content-type': 'text/plain; charset=utf-8' } });
}
