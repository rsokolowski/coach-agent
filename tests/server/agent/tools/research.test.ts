import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/server/llm/gemini', () => ({
  genai: {
    models: {
      generateContent: vi.fn(),
    },
  },
  researchProModelId: () => 'gemini-3.1-pro-preview',
}));
vi.mock('@/server/llm/cost', () => ({
  recordLlmCall: vi.fn().mockResolvedValue(undefined),
}));

import { genai } from '@/server/llm/gemini';
import { recordLlmCall } from '@/server/llm/cost';
import { researchTool } from '@/server/agent/tools/research';

beforeEach(() => {
  (genai.models.generateContent as ReturnType<typeof vi.fn>).mockReset();
  vi.mocked(recordLlmCall).mockReset();
});

describe('research', () => {
  it('requires a question', async () => {
    await expect(
      researchTool.execute({}, { userId: 'u1', invocationContext: 'chat' }),
    ).rejects.toThrow();
  });

  it('delegates to Pro model and returns the answer', async () => {
    (genai.models.generateContent as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      text: 'For the negative phase of OAC, use 5x3 sec eccentrics.',
      usageMetadata: { promptTokenCount: 1500, candidatesTokenCount: 800 },
    });
    const r = await researchTool.execute(
      { question: 'How long should eccentrics be for OAC?', context: 'baseline: 12 weighted pull-ups' },
      { userId: 'u1', invocationContext: 'close_day' },
    );
    expect(r).toMatchObject({ answer: expect.stringContaining('eccentrics') });
    const call = (genai.models.generateContent as ReturnType<typeof vi.fn>).mock.calls[0]?.[0];
    expect(call.model).toBe('gemini-3.1-pro-preview');
    expect(call.config?.thinkingConfig).toMatchObject({ thinkingLevel: 'high' });
    expect(recordLlmCall).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'gemini-3.1-pro-preview', inTokens: 1500, outTokens: 800 }),
    );
  });

  it('truncates context that exceeds 40000 characters (~10k tokens)', async () => {
    const huge = 'context line\n'.repeat(5000);
    (genai.models.generateContent as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      text: 'ok',
      usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 1 },
    });
    await researchTool.execute(
      { question: 'q', context: huge },
      { userId: 'u1', invocationContext: 'chat' },
    );
    const call = (genai.models.generateContent as ReturnType<typeof vi.fn>).mock.calls[0]?.[0];
    const userText = (call.contents?.[0]?.parts?.[0] as { text: string }).text as string;
    expect(userText.length).toBeLessThanOrEqual(40_000 + 1000);
    expect(userText).toMatch(/\[truncated\]/);
  });
});
