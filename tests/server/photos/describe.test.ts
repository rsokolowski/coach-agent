import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockStream = vi.fn();
vi.mock('@/server/llm/gemini', () => ({
  generateAgentStream: (...a: unknown[]) => mockStream(...a),
  eyesModelId: () => 'test-describer',
}));
vi.mock('@/server/llm/cost', () => ({
  recordLlmCall: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@/server/photos/fs', () => ({ readPhotoFile: vi.fn() }));
vi.mock('@/server/kb/fs', () => ({ getDataRoot: () => '/tmp/x' }));

import { readPhotoFile } from '@/server/photos/fs';
import { describeNewPhoto, answerPhotoQuestion } from '@/server/photos/describe';

function stream(text: string) {
  return Promise.resolve({
    async *[Symbol.asyncIterator]() {
      yield {
        candidates: [{ content: { parts: [{ text }] } }],
        usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 5 },
      };
    },
  });
}

const REF = { id: '0d9c8f9a-3a51-4d9e-8a2b-1c2d3e4f5a6b', mime: 'image/jpeg' };

beforeEach(() => {
  mockStream.mockReset();
  vi.mocked(readPhotoFile).mockReset();
});

describe('describeNewPhoto', () => {
  it('parses kind/indexNote/description from JSON (even fenced)', async () => {
    vi.mocked(readPhotoFile).mockResolvedValue(Buffer.from('img'));
    mockStream.mockReturnValue(
      stream('```json\n{"kind":"form","indexNote":"forma","description":"opis zdjęcia"}\n```'),
    );
    const out = await describeNewPhoto({ userId: 'u1', photo: REF, userMessage: 'sprawdź formę' });
    expect(out).toEqual({ kind: 'form', indexNote: 'forma', description: 'opis zdjęcia' });
    expect(mockStream.mock.calls[0]![0].model).toBe('test-describer');
  });

  it('returns null when the file is missing', async () => {
    vi.mocked(readPhotoFile).mockResolvedValue(null);
    const out = await describeNewPhoto({ userId: 'u1', photo: REF, userMessage: 'x' });
    expect(out).toBeNull();
    expect(mockStream).not.toHaveBeenCalled();
  });

  it('returns null on unparseable / invalid output', async () => {
    vi.mocked(readPhotoFile).mockResolvedValue(Buffer.from('img'));
    mockStream.mockReturnValue(stream('not json at all'));
    expect(await describeNewPhoto({ userId: 'u1', photo: REF, userMessage: 'x' })).toBeNull();
  });
});

const REF2 = { id: '1d9c8f9a-3a51-4d9e-8a2b-1c2d3e4f5a6b', mime: 'image/png' };

describe('answerPhotoQuestion', () => {
  it('returns the model text answer', async () => {
    vi.mocked(readPhotoFile).mockResolvedValue(Buffer.from('img'));
    mockStream.mockReturnValue(stream('Łokcie lekko zgięte.'));
    const ans = await answerPhotoQuestion({ userId: 'u1', photos: [REF], question: 'kąt łokcia?' });
    expect(ans).toBe('Łokcie lekko zgięte.');
  });

  it('does not call the model and reports failure when no photo file can be read', async () => {
    vi.mocked(readPhotoFile).mockResolvedValue(null);
    const ans = await answerPhotoQuestion({ userId: 'u1', photos: [REF], question: 'co widać?' });
    expect(ans).toContain('Nie udało się odczytać');
    expect(mockStream).not.toHaveBeenCalled();
  });

  it('skips an over-budget photo (placeholder, no bytes) but still answers from a smaller one', async () => {
    vi.mocked(readPhotoFile)
      .mockResolvedValueOnce(Buffer.alloc(13 * 1024 * 1024)) // > 12MB cap → skipped
      .mockResolvedValueOnce(Buffer.from('small'));
    mockStream.mockReturnValue(stream('Widać tylko drugie.'));
    const ans = await answerPhotoQuestion({
      userId: 'u1',
      photos: [REF, REF2],
      question: 'co widać?',
    });
    expect(ans).toBe('Widać tylko drugie.');
    const parts = mockStream.mock.calls[0]![0].contents[0].parts as Array<Record<string, unknown>>;
    expect(parts.some((p) => p.text === '[zdjęcie pominięte — limit rozmiaru]')).toBe(true);
    // Exactly one image survived the budget.
    expect(parts.filter((p) => 'inlineData' in p)).toHaveLength(1);
  });
});
