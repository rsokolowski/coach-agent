import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const upload = vi.fn();
const get = vi.fn();
const del = vi.fn();
vi.mock('@/server/llm/gemini', () => ({
  genai: {
    files: {
      upload: (...a: unknown[]) => upload(...a),
      get: (...a: unknown[]) => get(...a),
      delete: (...a: unknown[]) => del(...a),
    },
  },
}));
vi.mock('@/server/log', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { uploadClipToFilesApi, deleteGeminiFile } from '@/server/clips/files-api';
import { __setConfigForTests } from '@/server/config';
import { testConfig } from '../../helpers/config';

beforeEach(() => {
  upload.mockReset();
  get.mockReset();
  del.mockReset();
  vi.useFakeTimers();
  __setConfigForTests(testConfig({ llm: { mock: { enabled: false } } }));
});
afterEach(() => {
  vi.useRealTimers();
  __setConfigForTests(null);
});

const file = (state: string, extra: Record<string, unknown> = {}) => ({
  name: 'files/abc',
  uri: 'https://g/abc',
  mimeType: 'video/mp4',
  state,
  ...extra,
});

describe('uploadClipToFilesApi', () => {
  it('uploads then polls PROCESSING→ACTIVE and returns a handle', async () => {
    upload.mockResolvedValue(file('PROCESSING'));
    get
      .mockResolvedValueOnce(file('PROCESSING'))
      .mockResolvedValueOnce(file('ACTIVE', { expirationTime: '2026-06-25T00:00:00Z' }));

    const promise = uploadClipToFilesApi('/x/clip.mp4', 'video/mp4');
    // Drive the polling loop without real waits: two 1.5s intervals → two get() calls.
    await vi.runAllTimersAsync();
    const h = await promise;

    expect(h.fileName).toBe('files/abc');
    expect(h.fileUri).toBe('https://g/abc');
    expect(h.mimeType).toBe('video/mp4');
    expect(h.expiresAt.toISOString()).toBe('2026-06-25T00:00:00.000Z');
    expect(upload).toHaveBeenCalledWith({ file: '/x/clip.mp4', config: { mimeType: 'video/mp4' } });
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('returns immediately when the upload is already ACTIVE (no polling)', async () => {
    upload.mockResolvedValue(file('ACTIVE', { expirationTime: '2026-06-25T00:00:00Z' }));

    const h = await uploadClipToFilesApi('/x/clip.mp4', 'video/mp4');

    expect(h.fileName).toBe('files/abc');
    expect(h.expiresAt.toISOString()).toBe('2026-06-25T00:00:00.000Z');
    expect(get).not.toHaveBeenCalled();
  });

  it('falls back to a conservative TTL when expirationTime is absent', async () => {
    vi.setSystemTime(new Date('2026-06-23T00:00:00Z'));
    upload.mockResolvedValue(file('ACTIVE'));

    const h = await uploadClipToFilesApi('/x/clip.mp4', 'video/mp4');

    // now + 47h
    expect(h.expiresAt.toISOString()).toBe('2026-06-24T23:00:00.000Z');
  });

  it('throws when the file ends in a FAILED state', async () => {
    upload.mockResolvedValue(file('PROCESSING'));
    get.mockResolvedValue(file('FAILED'));

    const promise = uploadClipToFilesApi('/x/clip.mp4', 'video/mp4');
    const assertion = expect(promise).rejects.toThrow(/FAILED|not active/i);
    await vi.runAllTimersAsync();
    await assertion;
  });

  it('throws when the file never becomes ACTIVE before the deadline', async () => {
    upload.mockResolvedValue(file('PROCESSING'));
    get.mockResolvedValue(file('PROCESSING'));

    const promise = uploadClipToFilesApi('/x/clip.mp4', 'video/mp4');
    // Match the deadline message specifically, not the generic non-ACTIVE throw.
    const assertion = expect(promise).rejects.toThrow(/within deadline/i);
    // Run far past the 5-min deadline; every poll stays PROCESSING.
    await vi.advanceTimersByTimeAsync(6 * 60 * 1000);
    await assertion;
    // It polled across roughly the whole 5-min window (1.5s interval ≈ 200 polls),
    // not just a couple times — guards against an accidentally-shortened deadline.
    expect(get.mock.calls.length).toBeGreaterThan(100);
  });
});

describe('deleteGeminiFile', () => {
  it('deletes the file by name', async () => {
    del.mockResolvedValue(undefined);
    await deleteGeminiFile('files/abc');
    expect(del).toHaveBeenCalledWith({ name: 'files/abc' });
  });

  it('swallows errors (best effort)', async () => {
    del.mockRejectedValue(new Error('gone'));
    await expect(deleteGeminiFile('files/abc')).resolves.toBeUndefined();
  });
});

// The e2e harness runs with the mock enabled and no GEMINI_API_KEY. Both functions must
// short-circuit to a deterministic fake handle / no-op so the clip stays analyzable and
// no network call is made (mirrors generateAgentStream's mock check in gemini.ts).
describe('mock short-circuit', () => {
  beforeEach(() => {
    vi.setSystemTime(new Date('2026-06-23T00:00:00Z'));
    __setConfigForTests(testConfig({ llm: { mock: { enabled: true } } }));
  });

  it('uploadClipToFilesApi returns a deterministic fake handle without any network call', async () => {
    const h = await uploadClipToFilesApi('/x/clip.mp4', 'video/webm');

    expect(upload).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
    expect(h.fileName).toBe('files/mock-clip');
    expect(h.fileUri).toContain('files/mock-clip');
    // mimeType passes through the caller's value.
    expect(h.mimeType).toBe('video/webm');
    // Expiry is in the future so the cached handle never reads as already-expired.
    expect(h.expiresAt.getTime()).toBeGreaterThan(Date.now());
  });

  it('deleteGeminiFile is a no-op (never calls the SDK)', async () => {
    await expect(deleteGeminiFile('files/mock-clip')).resolves.toBeUndefined();
    expect(del).not.toHaveBeenCalled();
  });
});
