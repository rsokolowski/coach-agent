import { Type, type Schema } from '@google/genai';
import { z } from 'zod';
import type { ToolDef } from '@/server/agent/types';
import { coerceNumber } from '@/server/agent/shapes';
import { genai, researchModelId } from '@/server/llm/gemini';
import { getConfig } from '@/server/config';
import { recordLlmCall } from '@/server/llm/cost';

export const WebSearchInput = z
  .object({
    query: z.string().min(1, 'query is required — what should be searched for?'),
    max_results: coerceNumber(z.number().int().positive()).optional(),
  })
  .strict();

const parameters: Schema = {
  type: Type.OBJECT,
  properties: {
    query: {
      type: Type.STRING,
      description: 'What to search for. A focused natural-language query, e.g. "eccentric one-arm pull-up progression set scheme".',
    },
    max_results: {
      type: Type.NUMBER,
      description: 'Optional hint for how many sources to consider. The summary still distils them into one answer.',
    },
  },
  required: ['query'],
};

type WebChunk = { web?: { uri?: string; title?: string } };

export const webSearchTool: ToolDef = {
  name: 'web_search',
  description:
    'Search the web (backed by Google grounding) for current or factual information. Returns { summary, citations: [{uri,title}] } where summary is a Polish answer and citations are the grounding sources. Use after KB has nothing; follow up with web_fetch to dig into a specific result.',
  parameters,
  async execute(input, ctx) {
    const parsed = WebSearchInput.parse(input);

    // Mirror generateAgentStream: stay fully offline under LLM_MOCK so e2e never
    // touches the network. No genai call, no cost recorded.
    if (getConfig().llm.mock.enabled) {
      return {
        summary: `[MOCK] wynik wyszukiwania dla: ${parsed.query}`,
        citations: [{ uri: 'https://example.com/mock', title: '[MOCK] źródło' }],
      };
    }

    const resp = await genai.models.generateContent({
      model: researchModelId(),
      contents: [{ role: 'user', parts: [{ text: parsed.query }] }],
      config: {
        tools: [{ googleSearch: {} }],
        thinkingConfig: { thinkingLevel: 'low' as never },
      },
    });

    const summary = resp.text ?? '(no summary returned)';
    const chunks: WebChunk[] = resp.candidates?.[0]?.groundingMetadata?.groundingChunks ?? [];
    const citations: { uri: string; title?: string }[] = [];
    for (const g of chunks) {
      const uri = g.web?.uri;
      if (!uri || citations.some((c) => c.uri === uri)) continue;
      citations.push({ uri, title: g.web?.title });
    }

    const usage = resp.usageMetadata ?? { promptTokenCount: 0, candidatesTokenCount: 0 };
    await recordLlmCall({
      userId: ctx.userId,
      model: researchModelId(),
      inTokens: usage.promptTokenCount ?? 0,
      outTokens: usage.candidatesTokenCount ?? 0,
      source: 'web_search',
    });

    return { summary, citations };
  },
};
