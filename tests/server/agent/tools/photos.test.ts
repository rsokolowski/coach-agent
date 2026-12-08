import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/server/photos/store', () => ({ getOwnedPhotos: vi.fn(), insertPhotoAnalysis: vi.fn() }));
vi.mock('@/server/photos/describe', () => ({ answerPhotoQuestion: vi.fn() }));
vi.mock('@/server/llm/gemini', () => ({ eyesModelId: () => 'mock-vision-model' }));

import { getOwnedPhotos, insertPhotoAnalysis } from '@/server/photos/store';
import { answerPhotoQuestion } from '@/server/photos/describe';
import { askAboutPhotoTool } from '@/server/agent/tools/photos';
import type { ToolContext } from '@/server/agent/types';

const ctx: ToolContext = { userId: 'u1', invocationContext: 'chat' };
const PID = '0d9c8f9a-3a51-4d9e-8a2b-1c2d3e4f5a6b';
const PID2 = '1d9c8f9a-3a51-4d9e-8a2b-1c2d3e4f5a6b';

beforeEach(() => {
  vi.mocked(getOwnedPhotos).mockReset();
  vi.mocked(answerPhotoQuestion).mockReset();
  vi.mocked(insertPhotoAnalysis).mockReset();
});

describe('ask_about_photo', () => {
  it('answers from the describer for owned sent photos and lists missing ids', async () => {
    vi.mocked(getOwnedPhotos).mockResolvedValueOnce([
      { id: PID, mime: 'image/jpeg', status: 'sent' } as never,
    ]);
    vi.mocked(answerPhotoQuestion).mockResolvedValueOnce('Łokcie lekko zgięte.');
    const result = (await askAboutPhotoTool.execute(
      { photo_ids: [PID, PID2], question: 'kąt łokcia?' },
      ctx,
    )) as Record<string, unknown>;
    expect(result.ok).toBe(true);
    expect(result.answer).toBe('Łokcie lekko zgięte.');
    expect(result.missing).toEqual([PID2]);
    expect(answerPhotoQuestion).toHaveBeenCalledWith({
      userId: 'u1',
      photos: [{ id: PID, mime: 'image/jpeg' }],
      question: 'kąt łokcia?',
    });
  });

  it('errors when nothing is found (draft photos are not viewable)', async () => {
    vi.mocked(getOwnedPhotos).mockResolvedValueOnce([
      { id: PID, mime: 'image/jpeg', status: 'draft' } as never,
    ]);
    const result = (await askAboutPhotoTool.execute(
      { photo_ids: [PID], question: 'co widać?' },
      ctx,
    )) as Record<string, unknown>;
    expect(result.ok).toBe(false);
    expect(answerPhotoQuestion).not.toHaveBeenCalled();
  });

  it('rejects more than 6 ids and a missing question', async () => {
    const ids = Array.from({ length: 7 }, (_, i) => PID.replace('0d', `${i}d`));
    await expect(askAboutPhotoTool.execute({ photo_ids: ids, question: 'q' }, ctx)).rejects.toThrow();
    await expect(askAboutPhotoTool.execute({ photo_ids: [PID] }, ctx)).rejects.toThrow();
  });

  it('persists one analysis per sent photo, tagged with the model', async () => {
    vi.mocked(getOwnedPhotos).mockResolvedValueOnce([
      { id: PID, mime: 'image/jpeg', status: 'sent' } as never,
      { id: PID2, mime: 'image/png', status: 'sent' } as never,
    ]);
    vi.mocked(answerPhotoQuestion).mockResolvedValueOnce('Głęboki przysiad.');
    await askAboutPhotoTool.execute({ photo_ids: [PID, PID2], question: 'głębokość?' }, ctx);
    expect(insertPhotoAnalysis).toHaveBeenCalledWith({
      photoIds: [PID, PID2],
      question: 'głębokość?',
      answer: 'Głęboki przysiad.',
      model: 'mock-vision-model',
    });
  });

  it('returns the answer even if persistence throws', async () => {
    vi.mocked(getOwnedPhotos).mockResolvedValueOnce([{ id: PID, mime: 'image/jpeg', status: 'sent' } as never]);
    vi.mocked(answerPhotoQuestion).mockResolvedValueOnce('OK.');
    vi.mocked(insertPhotoAnalysis).mockRejectedValueOnce(new Error('db down'));
    const result = (await askAboutPhotoTool.execute({ photo_ids: [PID], question: 'q' }, ctx)) as Record<string, unknown>;
    expect(result.ok).toBe(true);
    expect(result.answer).toBe('OK.');
  });

  it('does not persist when nothing viewable is found', async () => {
    vi.mocked(getOwnedPhotos).mockResolvedValueOnce([{ id: PID, mime: 'image/jpeg', status: 'draft' } as never]);
    await askAboutPhotoTool.execute({ photo_ids: [PID], question: 'q' }, ctx);
    expect(insertPhotoAnalysis).not.toHaveBeenCalled();
  });
});
