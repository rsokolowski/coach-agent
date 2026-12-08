import { Type, type Schema } from '@google/genai';
import { z } from 'zod';
import type { ToolDef } from '@/server/agent/types';
import { fetchAndExtract } from '@/server/web/fetch';
import { genai, researchModelId } from '@/server/llm/gemini';
import { recordLlmCall } from '@/server/llm/cost';

export const WebFetchInput = z
  .object({
    url: z.string().url(),
    prompt: z.string().min(1, 'prompt is required — what should be extracted?'),
  })
  .strict()
  .refine((v) => /^https?:\/\//i.test(v.url), {
    message: 'url must be http(s)',
    path: ['url'],
  });

const parameters: Schema = {
  type: Type.OBJECT,
  properties: {
    url: { type: Type.STRING, description: 'Fully-formed URL (https preferred; http auto-upgrades).' },
    prompt: {
      type: Type.STRING,
      description:
        'What to extract or summarise from the page. Be specific — the cleaner the prompt, the better the extract. Example: "Find the exact set/rep scheme this author recommends for the negative phase of one-arm pull-ups."',
    },
  },
  required: ['url', 'prompt'],
};

export const webFetchTool: ToolDef = {
  name: 'web_fetch',
  description:
    'Fetch a web page, strip nav/footer cruft via Readability, convert to markdown, then ask Flash to extract the parts relevant to your prompt. Returns { url, title, summary, fetched_at }. Costs ~1¢ per call. Cache the takeaway in KB if it is generally useful.',
  parameters,
  async execute(input, ctx) {
    const parsed = WebFetchInput.parse(input);
    const extracted = await fetchAndExtract(parsed.url);

    const extractPrompt =
      `You are extracting content from a web page for a Polish fitness coaching agent. ` +
      `The agent's question:\n"${parsed.prompt}"\n\n` +
      `Page title: ${extracted.title}\nPage URL: ${extracted.url}\n\n` +
      `Page content (markdown):\n${extracted.markdown}\n\n` +
      `Extract the answer concisely in Polish. If the page does not answer the question, say so.`;

    const resp = await genai.models.generateContent({
      model: researchModelId(),
      contents: [{ role: 'user', parts: [{ text: extractPrompt }] }],
      config: { thinkingConfig: { thinkingLevel: 'minimal' as never } },
    });
    const summary = resp.text ?? '(no summary returned)';
    const usage = resp.usageMetadata ?? { promptTokenCount: 0, candidatesTokenCount: 0 };
    await recordLlmCall({
      userId: ctx.userId,
      model: researchModelId(),
      inTokens: usage.promptTokenCount ?? 0,
      outTokens: usage.candidatesTokenCount ?? 0,
      source: 'web_fetch',
    });

    return {
      url: extracted.url,
      title: extracted.title,
      summary,
      fetched_at: extracted.fetchedAt.toISOString(),
    };
  },
};
