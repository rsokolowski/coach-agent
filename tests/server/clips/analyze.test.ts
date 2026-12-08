import { describe, it, expect, vi, beforeEach } from 'vitest';

const gen = vi.fn();
vi.mock('@/server/llm/gemini', () => ({ generateAgentStream: (...a: unknown[]) => gen(...a), clipsModelId: () => 'gemini-3.5-flash' }));
const record = vi.fn();
vi.mock('@/server/llm/cost', () => ({ recordLlmCall: (...a: unknown[]) => record(...a), estimateCostUsd: () => 0.044 }));
const insertAnalysis = vi.fn().mockResolvedValue(undefined);
vi.mock('@/server/clips/store', () => ({ insertClipAnalysis: (...a: unknown[]) => insertAnalysis(...a) }));
const insertFrame = vi.fn();
vi.mock('@/server/photos/store', () => ({ insertSentPhotoRow: (...a: unknown[]) => insertFrame(...a) }));
const writeFrame = vi.fn().mockResolvedValue(undefined);
vi.mock('@/server/photos/fs', () => ({ writePhotoFile: (...a: unknown[]) => writeFrame(...a) }));
// The per-highlight verify+refine pass is mocked here; its own logic is covered in refine.test.ts.
const refineMock = vi.fn();
vi.mock('@/server/clips/refine', () => ({ refineHighlightFrame: (...a: unknown[]) => refineMock(...a) }));
vi.mock('@/server/clips/fs', () => ({ clipAbsPath: () => '/data/users/u1/clips/c1.mp4' }));
vi.mock('@/server/kb/fs', () => ({ getDataRoot: () => '/data' }));
vi.mock('@/server/log', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { analyzeClip } from '@/server/clips/analyze';

async function* streamOf(text: string) {
  yield { candidates: [{ content: { parts: [{ text }] } }], usageMetadata: { promptTokenCount: 500, candidatesTokenCount: 200, thoughtsTokenCount: 100 } };
}

const RESULT = JSON.stringify({
  exercise: 'pike push-up', reps: 6, confidence: 0.8, analysis: 'Solidny zakres ruchu, łokcie uciekają.',
  highlights: [
    { t: 1.3, label: 'dobra pozycja', kind: 'good', description: 'Stabilny tripod na starcie.' },
    { t: 4.8, label: 'łokcie na bok', kind: 'fault', description: 'Łokcie odchylają się od tułowia.' },
  ],
});

const ARGS = { userId: 'u1', clipId: 'c1', mime: 'video/mp4', focus: 'f', segment: { start: 0, end: 20 }, fps: 10, fileUri: 'https://g/abc', fileMime: 'video/mp4' } as const;

beforeEach(() => {
  gen.mockReset().mockResolvedValue(streamOf(RESULT));
  record.mockReset(); insertAnalysis.mockClear();
  insertFrame.mockReset().mockResolvedValueOnce('frame-photo-1').mockResolvedValueOnce('frame-photo-2');
  writeFrame.mockReset().mockResolvedValue(undefined);
  // Default: the gate confirms and snaps to the raw frame (offset 0).
  refineMock.mockReset().mockResolvedValue({ action: 'snap', data: Buffer.from([1, 2, 3]), offsetMs: 0, confidence: 0.9 });
});

describe('analyzeClip', () => {
  it('windows via videoMetadata, refines a frame per highlight, persists one analysis, returns photo_ids', async () => {
    const res = await analyzeClip({ ...ARGS, focus: 'lewy łokieć, cel: OAC' });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.highlights).toHaveLength(2);
    expect(res.highlights[0]!.photo_id).toBe('frame-photo-1');
    expect(res.highlights[1]!.photo_id).toBe('frame-photo-2');
    // windowed call: startOffset/endOffset are strings "<n>s"; fps numeric
    const contents = gen.mock.calls[0]![0].contents[0].parts;
    expect(contents[0].videoMetadata).toEqual({ startOffset: '0s', endOffset: '20s', fps: 10 });
    expect(insertAnalysis).toHaveBeenCalledWith(expect.objectContaining({ clipId: 'c1', fps: 10 }));
    expect(insertAnalysis.mock.calls[0]![0].highlights[0].photoId).toBe('frame-photo-1');
    // out = candidates(200) + thoughts(100) = 300
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ source: 'clip_analyze', outTokens: 300 }));
  });

  it('persists the refined frame bytes under the photo id (so /api/photos/<id> can serve it)', async () => {
    const res = await analyzeClip(ARGS);
    expect(res.ok).toBe(true);
    expect(writeFrame).toHaveBeenCalledTimes(2);
    expect(writeFrame).toHaveBeenNthCalledWith(1, '/data', 'u1', 'frame-photo-1', 'image/jpeg', Buffer.from([1, 2, 3]));
    expect(writeFrame).toHaveBeenNthCalledWith(2, '/data', 'u1', 'frame-photo-2', 'image/jpeg', Buffer.from([1, 2, 3]));
  });

  it('drops the frame reference (photo_id null) when persisting the JPEG fails', async () => {
    writeFrame.mockReset().mockRejectedValueOnce(new Error('ENOSPC')).mockResolvedValue(undefined);
    const res = await analyzeClip(ARGS);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.highlights[0]!.photo_id).toBeNull();
    expect(res.highlights[1]!.photo_id).toBe('frame-photo-2');
    expect(insertAnalysis).toHaveBeenCalled();
  });

  it('snap shifts the highlight timestamp by the picked offset', async () => {
    refineMock.mockReset().mockResolvedValue({ action: 'snap', data: Buffer.from([1]), offsetMs: 80, confidence: 0.9 });
    gen.mockResolvedValueOnce(streamOf(JSON.stringify({ exercise: 'x', reps: 1, confidence: 0.5, analysis: 'a', highlights: [{ t: 1.3, label: 'l', kind: 'good', description: 'd' }] })));
    insertFrame.mockReset().mockResolvedValue('fp');
    const res = await analyzeClip(ARGS);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.highlights[0]!.t).toBeCloseTo(1.38, 3); // 1.3 + 0.08
  });

  it('clamps a snapped timestamp to clip bounds (no negative t near the clip start)', async () => {
    // highlight at t=0.1, snap picks offset -250ms → naive t+offset = -0.15s (invalid). Must clamp.
    refineMock.mockReset().mockResolvedValue({ action: 'snap', data: Buffer.from([1]), offsetMs: -250, confidence: 0.9 });
    gen.mockResolvedValueOnce(streamOf(JSON.stringify({ exercise: 'x', reps: 1, confidence: 0.5, analysis: 'a', highlights: [{ t: 0.1, label: 'l', kind: 'good', description: 'd' }] })));
    insertFrame.mockReset().mockResolvedValue('fp');
    const res = await analyzeClip(ARGS);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.highlights[0]!.t).toBe(0);
  });

  it('flags an unconfirmed highlight: no frame, surfaces `verified` for the trainer', async () => {
    refineMock.mockReset().mockResolvedValue({ action: 'flag', verified: 'czoło nie dotyka podłogi', confidence: 0.95 });
    const res = await analyzeClip(ARGS);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.highlights[0]!.photo_id).toBeNull();
    expect(res.highlights[0]!.verified).toContain('podłog');
    expect(insertFrame).not.toHaveBeenCalled();
    expect(writeFrame).not.toHaveBeenCalled();
    // the contradiction is persisted on the clip_analysis row too
    expect(insertAnalysis.mock.calls[0]![0].highlights[0].verified).toContain('podłog');
  });

  it('caps highlights at MAX_HIGHLIGHTS and clamps t into the segment before refining', async () => {
    const many = { exercise: 'x', reps: 1, confidence: 0.5, analysis: 'a', highlights: Array.from({ length: 9 }, (_, i) => ({ t: i === 0 ? 99 : i, label: 'l', kind: 'good', description: 'd' })) };
    gen.mockResolvedValueOnce(streamOf(JSON.stringify(many)));
    insertFrame.mockReset().mockResolvedValue('fp');
    const res = await analyzeClip(ARGS);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.highlights).toHaveLength(6); // capped
    expect(refineMock).toHaveBeenCalledTimes(6);
    expect(refineMock.mock.calls[0]![0]).toMatchObject({ t: 20 }); // t=99 clamped to segment.end
  });

  it('skips a malformed highlight but keeps the valid one + the analysis prose', async () => {
    const mixed = {
      exercise: 'pike push-up', reps: 6, confidence: 0.8, analysis: 'Solidny zakres ruchu.',
      highlights: [
        { t: 1.3, label: 'dobra pozycja', kind: 'good', description: 'Stabilny tripod.' },
        { label: 'brak t', kind: 'fault', description: 'Bez timestampu.' },
      ],
    };
    gen.mockResolvedValueOnce(streamOf(JSON.stringify(mixed)));
    insertFrame.mockReset().mockResolvedValue('frame-photo-1');
    const res = await analyzeClip(ARGS);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.analysis).toBe('Solidny zakres ruchu.');
    expect(res.highlights).toHaveLength(1);
    expect(res.highlights[0]!.label).toBe('dobra pozycja');
    expect(refineMock).toHaveBeenCalledTimes(1);
  });

  it('returns ok:false when a core field is missing (no half-shipped result)', async () => {
    gen.mockResolvedValueOnce(streamOf(JSON.stringify({ exercise: 'x', reps: 1, confidence: 0.5, highlights: [{ t: 1, label: 'l', kind: 'good', description: 'd' }] })));
    const res = await analyzeClip(ARGS);
    expect(res.ok).toBe(false);
    expect(insertAnalysis).not.toHaveBeenCalled();
    expect(refineMock).not.toHaveBeenCalled();
  });

  it('returns ok:false on unparseable output (no analysis row, no refine)', async () => {
    gen.mockResolvedValueOnce(streamOf('not json'));
    const res = await analyzeClip(ARGS);
    expect(res.ok).toBe(false);
    expect(insertAnalysis).not.toHaveBeenCalled();
  });

  it('still returns the result when the clip_analysis persist throws (best-effort)', async () => {
    insertAnalysis.mockRejectedValueOnce(new Error('db down'));
    const res = await analyzeClip(ARGS);
    expect(res.ok).toBe(true);
  });
});
