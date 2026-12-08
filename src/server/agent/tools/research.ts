import { Type, type Schema } from '@google/genai';
import { z } from 'zod';
import type { ToolDef } from '@/server/agent/types';
import { genai, researchProModelId } from '@/server/llm/gemini';
import { recordLlmCall } from '@/server/llm/cost';

const MAX_CONTEXT_CHARS = 40_000; // ~10k tokens

export const ResearchInput = z
  .object({
    question: z.string().min(1, 'question is required'),
    context: z.string().optional(),
  })
  .strict();

const parameters: Schema = {
  type: Type.OBJECT,
  properties: {
    question: {
      type: Type.STRING,
      description:
        'The question to escalate. Be specific. Frame it as if asking a senior coach: include the user goal, current state, and what you have already tried.',
    },
    context: {
      type: Type.STRING,
      description:
        'Optional relevant context (workbook excerpt, recent session data, hypothesis you want validated). Max ~40k chars; longer is truncated.',
    },
  },
  required: ['question'],
};

export const researchTool: ToolDef = {
  name: 'research',
  description:
    "Escalate a hard reasoning question to Gemini Pro (slow + expensive). Use when Flash isn't confident or the question needs deep synthesis. ALWAYS persist the findings to KB afterwards so the answer is reusable next time.",
  parameters,
  async execute(input, ctx) {
    const parsed = ResearchInput.parse(input);

    let context = parsed.context ?? '';
    if (context.length > MAX_CONTEXT_CHARS) {
      context = context.slice(0, MAX_CONTEXT_CHARS) + '\n\n[truncated]';
    }

    const promptText = context
      ? `Pytanie:\n${parsed.question}\n\nKontekst:\n${context}`
      : `Pytanie:\n${parsed.question}`;

    const resp = await genai.models.generateContent({
      model: researchProModelId(),
      contents: [{ role: 'user', parts: [{ text: promptText }] }],
      config: { thinkingConfig: { thinkingLevel: 'high' as never } },
    });

    const answer = resp.text ?? '(no answer)';
    const usage = resp.usageMetadata ?? { promptTokenCount: 0, candidatesTokenCount: 0 };
    await recordLlmCall({
      userId: ctx.userId,
      model: researchProModelId(),
      inTokens: usage.promptTokenCount ?? 0,
      outTokens: usage.candidatesTokenCount ?? 0,
      source: 'research',
    });

    return { answer, model: researchProModelId() };
  },
};
