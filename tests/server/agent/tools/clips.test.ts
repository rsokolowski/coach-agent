import { describe, it, expect, vi, beforeEach } from 'vitest';

const analyze = vi.fn();
vi.mock('@/server/clips/analyze', () => ({ analyzeClip: (...a: unknown[]) => analyze(...a) }));
const getOwned = vi.fn();
const cacheHandle = vi.fn();
vi.mock('@/server/clips/store', () => ({
  getOwnedClips: (...a: unknown[]) => getOwned(...a),
  cacheClipGeminiHandle: (...a: unknown[]) => cacheHandle(...a),
}));
const upload = vi.fn();
vi.mock('@/server/clips/files-api', () => ({ uploadClipToFilesApi: (...a: unknown[]) => upload(...a) }));
// fs path helpers are deterministic; keep them simple so the upload-path arg is predictable.
vi.mock('@/server/clips/fs', () => ({ clipAbsPath: () => '/data/users/u1/clips/abc.mp4' }));
vi.mock('@/server/kb/fs', () => ({ getDataRoot: () => '/data' }));
vi.mock('@/server/log', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { analyzeClipTool } from '@/server/agent/tools/clips';

const CID = '0d9c8f9a-3a51-4d9e-8a2b-1c2d3e4f5a6b';
const ctx = { userId: 'u1', invocationContext: 'chat' as const };
const future = new Date(Date.now() + 3600_000);

// analyzeClip returns highlights with snake_case photo_id (see src/server/clips/analyze.ts:
// HighlightOut). The tool passes that through unchanged.
const okResult = {
  ok: true,
  exercise: 'pompki',
  reps: 6,
  confidence: 0.8,
  analysis: 'a',
  highlights: [{ t: 1.3, label: 'l', kind: 'good', description: 'd', photo_id: 'fp1' }],
};

beforeEach(() => {
  analyze.mockReset();
  getOwned.mockReset();
  upload.mockReset();
  cacheHandle.mockReset();
  analyze.mockResolvedValue(okResult);
});

describe('analyze_clip tool', () => {
  it('errors when the clip is not owned/sent', async () => {
    getOwned.mockResolvedValueOnce([]);
    const r = (await analyzeClipTool.execute({ clip_id: CID, focus: 'f' }, ctx)) as { ok: boolean };
    expect(r.ok).toBe(false);
    expect(analyze).not.toHaveBeenCalled();
  });

  it('reuses a valid cached handle (no re-upload), defaults segment+fps from overview, returns photo_id-bearing highlights', async () => {
    getOwned.mockResolvedValueOnce([
      {
        id: CID,
        userId: 'u1',
        status: 'sent',
        mime: 'video/mp4',
        motion: 'static',
        segmentStart: 0,
        segmentEnd: 20,
        geminiFileName: 'files/abc',
        geminiFileUri: 'https://g/abc',
        geminiFileExpiresAt: future,
      },
    ]);
    const r = (await analyzeClipTool.execute({ clip_id: CID, focus: 'lewy łokieć' }, ctx)) as {
      ok: boolean;
      highlights: { photo_id: string | null }[];
    };
    expect(r.ok).toBe(true);
    expect(upload).not.toHaveBeenCalled(); // cached uri reused
    expect(analyze).toHaveBeenCalledWith(
      expect.objectContaining({ fileUri: 'https://g/abc', segment: { start: 0, end: 20 }, fps: 5 }),
    ); // static→5
    expect(r.highlights[0]!.photo_id).toBe('fp1'); // snake_case in tool result
  });

  it('defaults fps to 24 (Gemini cap) for an explosive (ultra-dynamic) clip', async () => {
    getOwned.mockResolvedValueOnce([
      {
        id: CID,
        userId: 'u1',
        status: 'sent',
        mime: 'video/mp4',
        motion: 'explosive',
        segmentStart: 1,
        segmentEnd: 3,
        geminiFileName: 'files/abc',
        geminiFileUri: 'https://g/abc',
        geminiFileExpiresAt: future,
      },
    ]);
    const r = (await analyzeClipTool.execute({ clip_id: CID, focus: 'salto' }, ctx)) as { ok: boolean };
    expect(r.ok).toBe(true);
    // Gemini rejects video_metadata.fps > 24 (400 INVALID_ARGUMENT), so explosive caps at 24.
    expect(analyze).toHaveBeenCalledWith(expect.objectContaining({ fps: 24 }));
  });

  it('clamps an over-cap agent fps to Gemini’s max of 24', async () => {
    getOwned.mockResolvedValueOnce([
      {
        id: CID,
        userId: 'u1',
        status: 'sent',
        mime: 'video/mp4',
        motion: 'dynamic',
        segmentStart: 0,
        segmentEnd: 10,
        geminiFileName: 'files/abc',
        geminiFileUri: 'https://g/abc',
        geminiFileExpiresAt: future,
      },
    ]);
    const r = (await analyzeClipTool.execute({ clip_id: CID, focus: 'f', fps: 30 }, ctx)) as { ok: boolean };
    expect(r.ok).toBe(true);
    expect(analyze).toHaveBeenCalledWith(expect.objectContaining({ fps: 24 })); // clamped from 30
  });

  it('re-uploads when the cached handle is missing/expired', async () => {
    getOwned.mockResolvedValueOnce([
      {
        id: CID,
        userId: 'u1',
        status: 'sent',
        mime: 'video/mp4',
        motion: 'dynamic',
        segmentStart: 0,
        segmentEnd: 10,
        geminiFileName: null,
        geminiFileUri: null,
        geminiFileExpiresAt: null,
      },
    ]);
    upload.mockResolvedValueOnce({ fileName: 'files/new', fileUri: 'https://g/new', mimeType: 'video/mp4', expiresAt: future });
    const r = (await analyzeClipTool.execute({ clip_id: CID, focus: 'f', fps: 10 }, ctx)) as { ok: boolean };
    expect(r.ok).toBe(true);
    expect(upload).toHaveBeenCalled();
    expect(cacheHandle).toHaveBeenCalledWith(
      'u1',
      CID,
      expect.objectContaining({ geminiFileName: 'files/new', geminiFileUri: 'https://g/new' }),
    );
    expect(analyze).toHaveBeenCalledWith(expect.objectContaining({ fileUri: 'https://g/new', fps: 10 }));
  });

  it('re-uploads + retries ONCE when the cached uri is stale (Files-API not-found)', async () => {
    getOwned.mockResolvedValueOnce([
      {
        id: CID,
        userId: 'u1',
        status: 'sent',
        mime: 'video/mp4',
        motion: 'dynamic',
        segmentStart: 0,
        segmentEnd: 10,
        geminiFileName: 'files/stale',
        geminiFileUri: 'https://g/stale',
        geminiFileExpiresAt: future,
      },
    ]);
    // First (reuse) analyze throws a Files-API not-found; the tool re-uploads + retries.
    analyze
      .mockReset()
      .mockRejectedValueOnce(new Error('PERMISSION_DENIED: file files/stale not found'))
      .mockResolvedValueOnce(okResult);
    upload.mockResolvedValueOnce({ fileName: 'files/fresh', fileUri: 'https://g/fresh', mimeType: 'video/mp4', expiresAt: future });
    const r = (await analyzeClipTool.execute({ clip_id: CID, focus: 'f' }, ctx)) as { ok: boolean };
    expect(r.ok).toBe(true);
    expect(upload).toHaveBeenCalledTimes(1); // single re-upload on the stale-handle retry
    expect(analyze).toHaveBeenCalledTimes(2); // reuse attempt + retry
    expect(analyze.mock.calls[1]![0]).toMatchObject({ fileUri: 'https://g/fresh' });
    expect(cacheHandle).toHaveBeenCalledWith('u1', CID, expect.objectContaining({ geminiFileUri: 'https://g/fresh' }));
  });
});
