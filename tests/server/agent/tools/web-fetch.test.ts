import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/server/web/fetch', () => ({
  fetchAndExtract: vi.fn(),
}));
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

import { fetchAndExtract } from '@/server/web/fetch';
import { genai } from '@/server/llm/gemini';
import { recordLlmCall } from '@/server/llm/cost';
import { webFetchTool } from '@/server/agent/tools/web-fetch';

beforeEach(() => {
  vi.mocked(fetchAndExtract).mockReset();
  (genai.models.generateContent as ReturnType<typeof vi.fn>).mockReset();
  vi.mocked(recordLlmCall).mockReset();
});

describe('web_fetch', () => {
  it('requires url and prompt', async () => {
    await expect(
      webFetchTool.execute({ url: 'https://x.com' }, { userId: 'u1', invocationContext: 'chat' }),
    ).rejects.toThrow();
  });

  it('rejects non-http(s) URLs', async () => {
    await expect(
      webFetchTool.execute(
        { url: 'file:///etc/passwd', prompt: 'extract' },
        { userId: 'u1', invocationContext: 'chat' },
      ),
    ).rejects.toThrow(/http/);
  });

  it('returns extractor markdown + Flash summary; records cost', async () => {
    vi.mocked(fetchAndExtract).mockResolvedValueOnce({
      url: 'https://example.com/oac',
      title: 'OAC',
      markdown: '## OAC\n\nUse towel rows',
      fetchedAt: new Date(),
    });
    (genai.models.generateContent as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      text: 'The article describes towel rows as the progression toward OAC.',
      usageMetadata: { promptTokenCount: 200, candidatesTokenCount: 30 },
    });

    const r = await webFetchTool.execute(
      { url: 'https://example.com/oac', prompt: 'What does the article say about OAC progression?' },
      { userId: 'u1', invocationContext: 'chat' },
    );

    expect(r).toMatchObject({
      url: 'https://example.com/oac',
      title: 'OAC',
      summary: expect.stringContaining('towel rows'),
    });
    expect(recordLlmCall).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'u1', model: 'gemini-3.5-flash', inTokens: 200, outTokens: 30 }),
    );
  });
});
