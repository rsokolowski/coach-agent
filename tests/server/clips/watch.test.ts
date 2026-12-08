import { describe, it, expect, vi, beforeEach } from 'vitest';

const gen = vi.fn();
vi.mock('@/server/llm/gemini', () => ({
  generateAgentStream: (...a: unknown[]) => gen(...a),
  clipsModelId: () => 'gemini-3.5-flash',
}));
const record = vi.fn();
vi.mock('@/server/llm/cost', () => ({ recordLlmCall: (...a: unknown[]) => record(...a) }));
const upload = vi.fn();
vi.mock('@/server/clips/files-api', () => ({ uploadClipToFilesApi: (...a: unknown[]) => upload(...a) }));
const cacheHandle = vi.fn();
const saveOverview = vi.fn().mockResolvedValue(true);
vi.mock('@/server/clips/store', () => ({
  cacheClipGeminiHandle: (...a: unknown[]) => cacheHandle(...a),
  saveClipOverview: (...a: unknown[]) => saveOverview(...a),
}));
vi.mock('@/server/clips/fs', () => ({ clipAbsPath: () => '/x/clip.mp4' }));
vi.mock('@/server/kb/fs', () => ({ getDataRoot: () => '/data' }));
vi.mock('@/server/log', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { watchClip } from '@/server/clips/watch';

async function* streamOf(text: string) {
  yield {
    candidates: [{ content: { parts: [{ text }] } }],
    usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20, thoughtsTokenCount: 30 },
  };
}

const OVERVIEW = JSON.stringify({
  exercise: 'pompki w staniu (pike push-up)', analyzable: true,
  segment: { start: 0, end: 20 }, angle: 'side', angle_note: 'profil pokazuje kąt bioder',
  motion: 'dynamic', reps_estimate: 6, observations: ['kąt bioder', 'głębokość'],
});

beforeEach(() => {
  gen.mockReset(); record.mockReset(); upload.mockReset(); cacheHandle.mockReset(); saveOverview.mockClear();
  upload.mockResolvedValue({ fileName: 'files/abc', fileUri: 'https://g/abc', mimeType: 'video/mp4', expiresAt: new Date('2026-06-25T00:00:00Z') });
  gen.mockResolvedValue(streamOf(OVERVIEW));
});

describe('watchClip', () => {
  it('uploads, caches the handle, writes the overview, records cost with thoughts in out-tokens', async () => {
    const ov = await watchClip({ userId: 'u1', clipId: 'c1', mime: 'video/mp4', userMessage: 'oceń technikę' });
    expect(ov?.exercise).toContain('pike');
    expect(ov?.segment).toEqual({ start: 0, end: 20 });
    expect(ov?.motion).toBe('dynamic');
    expect(cacheHandle).toHaveBeenCalledWith('u1', 'c1', expect.objectContaining({ geminiFileName: 'files/abc', geminiFileUri: 'https://g/abc' }));
    expect(saveOverview).toHaveBeenCalledWith('u1', 'c1', expect.objectContaining({ exercise: expect.any(String), segmentStart: 0, segmentEnd: 20 }));
    // out = candidates(20) + thoughts(30) = 50
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ source: 'clip_watch', inTokens: 100, outTokens: 50 }));
  });

  it('accepts the explosive motion class (ultra-dynamic → drives 25fps analyze)', async () => {
    gen.mockResolvedValueOnce(streamOf(JSON.stringify({
      exercise: 'salto w tył', analyzable: true,
      segment: { start: 1, end: 3 }, angle: 'side', angle_note: 'profil',
      motion: 'explosive', reps_estimate: 1, observations: ['wybicie'],
    })));
    const ov = await watchClip({ userId: 'u1', clipId: 'c1', mime: 'video/mp4', userMessage: 'oceń salto' });
    expect(ov?.motion).toBe('explosive');
    expect(saveOverview).toHaveBeenCalledWith('u1', 'c1', expect.objectContaining({ motion: 'explosive' }));
  });

  it('returns null when the Files API upload fails (degrade, no throw)', async () => {
    upload.mockRejectedValueOnce(new Error('not active'));
    expect(await watchClip({ userId: 'u1', clipId: 'c1', mime: 'video/mp4', userMessage: 'x' })).toBeNull();
  });

  it('returns null on unparseable model output', async () => {
    gen.mockResolvedValueOnce(streamOf('totally not json'));
    expect(await watchClip({ userId: 'u1', clipId: 'c1', mime: 'video/mp4', userMessage: 'x' })).toBeNull();
  });
});
