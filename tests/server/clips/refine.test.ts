import { describe, it, expect, vi, beforeEach } from 'vitest';

const gen = vi.fn();
vi.mock('@/server/llm/gemini', () => ({ generateAgentStream: (...a: unknown[]) => gen(...a), clipsModelId: () => 'gemini-3.5-flash' }));
const record = vi.fn();
vi.mock('@/server/llm/cost', () => ({ recordLlmCall: (...a: unknown[]) => record(...a) }));
const execMock = vi.fn((_c: string, _a: string[], cb: (e: unknown) => void) => cb(null));
vi.mock('node:child_process', () => {
  const execFile = (c: string, a: string[], cb: (e: unknown) => void) => execMock(c, a, cb);
  return { execFile, default: { execFile } };
});
// readFile returns the path as bytes so a test can tell WHICH frame buffer came back.
vi.mock('node:fs/promises', () => {
  const readFile = vi.fn(async (p: string) => Buffer.from(String(p)));
  const rm = vi.fn(async () => undefined);
  return { readFile, rm, default: { readFile, rm } };
});
vi.mock('@/server/log', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { refineHighlightFrame } from '@/server/clips/refine';

function streamOf(text: string) {
  return (async function* () {
    yield { candidates: [{ content: { parts: [{ text }] } }], usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20, thoughtsTokenCount: 0 } };
  })();
}
const base = { userId: 'u1', absClipPath: '/x/c.mp4', tmpDir: '/tmp', key: 'c-0', t: 2, maxT: 6, label: 'L', description: 'D' };

beforeEach(() => { gen.mockReset(); record.mockReset(); execMock.mockClear(); });

describe('refineHighlightFrame', () => {
  it('snaps to the gate-picked frame (offset of best index)', async () => {
    // offsets [-250,-160,-80,0,80,160,250]; best=5 → +80ms
    gen.mockResolvedValue(streamOf(JSON.stringify({ confirmed: true, best: 5, confidence: 0.9, verified: 'ok' })));
    const d = await refineHighlightFrame(base);
    expect(d.action).toBe('snap');
    if (d.action !== 'snap') return;
    expect(d.offsetMs).toBe(80);
    expect(Buffer.isBuffer(d.data)).toBe(true);
  });

  it('flags (no frame) when the moment is unconfirmed at high confidence', async () => {
    gen.mockResolvedValue(streamOf(JSON.stringify({ confirmed: false, best: 0, confidence: 0.95, verified: 'czoło nie dotyka podłogi' })));
    const d = await refineHighlightFrame(base);
    expect(d.action).toBe('flag');
    if (d.action !== 'flag') return;
    expect(d.verified).toContain('podłog');
  });

  it('keeps the raw frame when unconfirmed but low confidence (no false drop)', async () => {
    gen.mockResolvedValue(streamOf(JSON.stringify({ confirmed: false, best: 0, confidence: 0.4, verified: 'niepewne' })));
    const d = await refineHighlightFrame(base);
    expect(d.action).toBe('keep');
    if (d.action !== 'keep') return;
    expect(d.data.toString()).toContain('c-0-0.jpg'); // the offset-0 (raw t) frame
  });

  it('degrades to keep-raw when the gate call fails (never breaks analyze)', async () => {
    gen.mockRejectedValue(new Error('boom')); // non-transient → no retry storm
    const d = await refineHighlightFrame(base);
    expect(d.action).toBe('keep');
  });

  it('records the vision cost under source clip_refine', async () => {
    gen.mockResolvedValue(streamOf(JSON.stringify({ confirmed: true, best: 4, confidence: 0.9, verified: '' })));
    await refineHighlightFrame(base);
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ source: 'clip_refine' }));
  });
});
