import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@/server/llm/gemini', () => ({
  genai: {
    models: {
      generateContent: vi.fn(),
    },
  },
  researchModelId: () => 'gemini-3.5-flash',
}));
vi.mock('@/server/llm/cost', () => ({
  recordLlmCall: vi.fn().mockResolvedValue(undefined),
}));

import { genai } from '@/server/llm/gemini';
import { recordLlmCall } from '@/server/llm/cost';
import { webSearchTool } from '@/server/agent/tools/web-search';
import { __setConfigForTests } from '@/server/config';
import { testConfig } from '../../../helpers/config';

beforeEach(() => {
  (genai.models.generateContent as ReturnType<typeof vi.fn>).mockReset();
  vi.mocked(recordLlmCall).mockReset();
  __setConfigForTests(testConfig({ llm: { mock: { enabled: false } } }));
});
afterEach(() => {
  __setConfigForTests(null);
});

describe('web_search', () => {
  it('requires a non-empty query', async () => {
    await expect(
      webSearchTool.execute({}, { userId: 'u1', invocationContext: 'chat' }),
    ).rejects.toThrow();
  });

  it('mock enabled → canned result, no genai/cost call', async () => {
    __setConfigForTests(testConfig({ llm: { mock: { enabled: true } } }));
    const r = await webSearchTool.execute(
      { query: 'jak progresować podciąganie' },
      { userId: 'u1', invocationContext: 'chat' },
    );

    expect(r).toEqual({
      summary: '[MOCK] wynik wyszukiwania dla: jak progresować podciąganie',
      citations: [{ uri: 'https://example.com/mock', title: '[MOCK] źródło' }],
    });
    expect(genai.models.generateContent).not.toHaveBeenCalled();
    expect(recordLlmCall).not.toHaveBeenCalled();
  });

  it('real path → grounding response mapped to { summary, citations }; records cost', async () => {
    (genai.models.generateContent as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      text: 'wynik',
      candidates: [
        {
          groundingMetadata: {
            groundingChunks: [
              { web: { uri: 'https://x', title: 'X' } },
              { web: { uri: 'https://x', title: 'X duplicate' } }, // dedup by uri
              { web: { title: 'no uri' } }, // skipped
            ],
          },
        },
      ],
      usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 8 },
    });

    const r = await webSearchTool.execute(
      { query: 'q' },
      { userId: 'u1', invocationContext: 'chat' },
    );

    expect(r).toEqual({ summary: 'wynik', citations: [{ uri: 'https://x', title: 'X' }] });
    expect(recordLlmCall).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'u1',
        model: 'gemini-3.5-flash',
        inTokens: 12,
        outTokens: 8,
      }),
    );
    const call = (genai.models.generateContent as ReturnType<typeof vi.fn>).mock.calls[0]?.[0];
    expect(call.model).toBe('gemini-3.5-flash');
    expect(call.config.tools).toEqual([{ googleSearch: {} }]);
  });

  it('real path with no grounding → empty citations', async () => {
    (genai.models.generateContent as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      text: 'no sources',
      candidates: [{}],
      usageMetadata: {},
    });

    const r = await webSearchTool.execute(
      { query: 'q' },
      { userId: 'u1', invocationContext: 'chat' },
    );
    expect(r).toEqual({ summary: 'no sources', citations: [] });
    expect(recordLlmCall).toHaveBeenCalledWith(
      expect.objectContaining({ inTokens: 0, outTokens: 0 }),
    );
  });
});
