import { ThinkingLevel as SdkThinkingLevel } from '@google/genai';
import { generateAgentStream, researchModelId } from '@/server/llm/gemini';
import { recordLlmCall } from '@/server/llm/cost';
import { isTrainerOverBudget } from '@/server/llm/budget';
import { log } from '@/server/log';

export type NagKind = 'missed_report_evening' | 'missed_report_morning';

// Sentinel so LLM_MOCK (gemini-mock.ts) can recognise this single-shot request.
const NAG_SENTINEL = 'ZADANIE: PRZYPOMNIENIE O RAPORCIE';
const MAX_BODY = 180;

export function nagTitle(): string {
  return 'Brakuje raportu z treningu';
}

export function nagFallbackBody(itemTitle: string): string {
  // Cap like the LLM path: an unusually long plan-item title shouldn't bloat the push body.
  return `Nie mam raportu z treningu (${itemTitle}). Wskocz na chwilę i go uzupełnij 💪`.slice(0, MAX_BODY);
}

async function runNagCall(args: {
  userId: string;
  goalName: string;
  itemTitle: string;
  kind: NagKind;
}): Promise<string> {
  const when = args.kind === 'missed_report_morning' ? 'przedwczoraj' : 'wczoraj';
  const prompt = [
    NAG_SENTINEL,
    'Jesteś osobistym trenerem (po polsku). Napisz JEDNO krótkie, ciepłe zdanie-przypomnienie',
    '(maks. ~140 znaków), że użytkownik nie zaraportował treningu i warto go uzupełnić.',
    'Bez markdown, bez listy, najwyżej jedno emoji.',
    `Cel: ${args.goalName}.`,
    `Trening (${when}): ${args.itemTitle}.`,
  ].join('\n');

  const streamResult = await generateAgentStream({
    model: researchModelId(),
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    config: { thinkingConfig: { thinkingLevel: SdkThinkingLevel.MINIMAL } },
  });

  let text = '';
  let usage = { promptTokenCount: 0, candidatesTokenCount: 0, cachedContentTokenCount: 0 };
  for await (const chunk of streamResult as AsyncIterable<{
    candidates?: { content?: { parts?: { text?: string; thought?: boolean }[] } }[];
    usageMetadata?: {
      promptTokenCount?: number;
      candidatesTokenCount?: number;
      cachedContentTokenCount?: number;
    };
  }>) {
    for (const p of chunk.candidates?.[0]?.content?.parts ?? []) {
      if (!p.thought && p.text) text += p.text;
    }
    if (chunk.usageMetadata) {
      usage = {
        promptTokenCount: chunk.usageMetadata.promptTokenCount ?? usage.promptTokenCount,
        candidatesTokenCount: chunk.usageMetadata.candidatesTokenCount ?? usage.candidatesTokenCount,
        cachedContentTokenCount:
          chunk.usageMetadata.cachedContentTokenCount ?? usage.cachedContentTokenCount,
      };
    }
  }
  await recordLlmCall({
    userId: args.userId,
    model: researchModelId(),
    inTokens: usage.promptTokenCount,
    outTokens: usage.candidatesTokenCount,
    cachedInTokens: usage.cachedContentTokenCount,
    source: 'proactive',
  });
  return text;
}

// Coach-voice nag body, with a guaranteed static fallback (over budget / LLM error / empty).
export async function generateNagCopy(args: {
  userId: string;
  goalName: string;
  itemTitle: string;
  kind: NagKind;
}): Promise<{ title: string; body: string }> {
  const title = nagTitle();
  if (await isTrainerOverBudget(args.userId)) {
    return { title, body: nagFallbackBody(args.itemTitle) };
  }
  try {
    const raw = (await runNagCall(args)).trim();
    if (!raw) return { title, body: nagFallbackBody(args.itemTitle) };
    return { title, body: raw.slice(0, MAX_BODY) };
  } catch (err) {
    log.warn({ err, userId: args.userId }, 'generateNagCopy: LLM failed; using fallback');
    return { title, body: nagFallbackBody(args.itemTitle) };
  }
}
