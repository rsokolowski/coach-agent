import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { getProvider } from '@/server/llm/registry';
import { recordLlmCall } from '@/server/llm/cost';
import { formatLocalTime } from '@/server/agent/context';

type LiveNote = { createdAt: Date; note: string };

let cachedPrompt: string | null = null;
async function loadCompactionPrompt(): Promise<string> {
  if (cachedPrompt) return cachedPrompt;
  cachedPrompt = await readFile(
    path.join(process.cwd(), 'src/server/agent/prompts/compaction.en.md'),
    'utf8',
  );
  return cachedPrompt;
}

function buildUserMessage(a: string, notes: LiveNote[], profileData: unknown): string {
  const profileText =
    profileData && typeof profileData === 'object' ? JSON.stringify(profileData) : '(brak)';
  const notesText =
    notes.map((n) => `[${formatLocalTime(n.createdAt)}]\n${n.note}`).join('\n\n') || '(brak)';
  return [
    '[USER_PROFILE] (kontekst — nie kopiuj do notatnika)',
    profileText,
    '',
    '[NOTATNIK — część A (obecna)]',
    a || '(pusty)',
    '',
    '[NOWE NOTATKI — część B do zintegrowania]',
    notesText,
    '',
    'Przepisz część A zgodnie z instrukcją systemową. Zwróć tylko dokument.',
  ].join('\n');
}

// Single-shot rewrite on the sensitive-pinned compaction lane. Returns the new part A.
// Records the call to llm_calls (source 'compact_workbook'). Throws on empty output.
export async function runCompaction(args: {
  userId: string;
  a: string;
  notes: LiveNote[];
  profileData: unknown;
  signal?: AbortSignal;
}): Promise<string> {
  const provider = getProvider('compaction');
  const system = await loadCompactionPrompt();
  const user = buildUserMessage(args.a, args.notes, args.profileData);

  let text = '';
  let finalText: string | null = null;
  let usage: { inTokens: number; outTokens: number; cachedInTokens: number; costUsd?: number } | null = null;
  for await (const ev of provider.streamTurn({
    system,
    messages: [{ role: 'user', parts: [{ type: 'text', text: user }] }],
    tools: [],
    thinking: 'low',
    signal: args.signal,
  })) {
    if (ev.type === 'text') text += ev.delta;
    else if (ev.type === 'turn') finalText = ev.assistant.text;
    else if (ev.type === 'usage') usage = { inTokens: ev.inTokens, outTokens: ev.outTokens, cachedInTokens: ev.cachedInTokens, costUsd: ev.costUsd };
  }
  if (usage) {
    await recordLlmCall({
      userId: args.userId,
      model: provider.modelId,
      inTokens: usage.inTokens,
      outTokens: usage.outTokens,
      cachedInTokens: usage.cachedInTokens,
      costUsd: usage.costUsd,
      source: 'compact_workbook',
    });
  }
  const out = (finalText ?? text).trim();
  if (!out) throw new Error('compaction produced empty output');
  return out;
}
