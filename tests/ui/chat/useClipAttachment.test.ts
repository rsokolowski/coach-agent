import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import { useClipAttachment } from '@/ui/chat/useClipAttachment';

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({ id: 'cl1' }) }));
  // jsdom lacks createObjectURL/revokeObjectURL; the hook mints a preview URL.
  (URL as unknown as { createObjectURL: () => string }).createObjectURL = vi.fn(() => 'blob:clip');
  (URL as unknown as { revokeObjectURL: () => void }).revokeObjectURL = vi.fn();
  // Stub duration probing so addFile resolves deterministically: the throwaway <video>
  // never fires loadedmetadata in jsdom, so force the event + a duration getter.
  vi.spyOn(HTMLMediaElement.prototype, 'duration', 'get').mockReturnValue(12);
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(function (this: HTMLMediaElement) {
    queueMicrotask(() => this.dispatchEvent(new Event('loadedmetadata')));
  });
});

afterEach(() => {
  delete (URL as unknown as { createObjectURL?: () => string }).createObjectURL;
  delete (URL as unknown as { revokeObjectURL?: () => void }).revokeObjectURL;
});

function fakeClip(bytes = 1000) {
  return new File([new Uint8Array(bytes)], 'clip.mp4', { type: 'video/mp4' });
}

describe('useClipAttachment', () => {
  it('rejects an over-long clip before upload', async () => {
    vi.spyOn(HTMLMediaElement.prototype, 'duration', 'get').mockReturnValue(120);
    const onError = vi.fn();
    const { result } = renderHook(() => useClipAttachment(onError));
    await act(async () => {
      await result.current.addFile(fakeClip());
    });
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ code: 'clipTooLong' }));
    expect(result.current.clip).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('rejects an over-large clip before upload', async () => {
    const onError = vi.fn();
    const { result } = renderHook(() => useClipAttachment(onError));
    await act(async () => {
      await result.current.addFile(fakeClip(101 * 1024 * 1024));
    });
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ code: 'clipTooLarge' }));
    expect(result.current.clip).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('uploads a valid clip and exposes readyClipId', async () => {
    const { result } = renderHook(() => useClipAttachment(vi.fn()));
    await act(async () => {
      await result.current.addFile(fakeClip());
    });
    await waitFor(() => expect(result.current.readyClipId).toBe('cl1'));
    expect(result.current.uploading).toBe(false);
    expect(result.current.clip?.status).toBe('ready');
    expect(fetch).toHaveBeenCalledWith('/api/clips', expect.objectContaining({ method: 'POST' }));
  });

  it('reports an upload failure and exposes no readyClipId', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, json: async () => ({}) }));
    const onError = vi.fn();
    const { result } = renderHook(() => useClipAttachment(onError));
    await act(async () => {
      await result.current.addFile(fakeClip());
    });
    await waitFor(() => expect(result.current.clip?.status).toBe('error'));
    expect(result.current.readyClipId).toBeNull();
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ code: 'uploadFailed' }));
  });

  it('remove() deletes a ready clip and clears the slot', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ id: 'cl1' }) });
    vi.stubGlobal('fetch', fetchMock);
    const { result } = renderHook(() => useClipAttachment(vi.fn()));
    await act(async () => {
      await result.current.addFile(fakeClip());
    });
    await waitFor(() => expect(result.current.readyClipId).toBe('cl1'));
    act(() => {
      result.current.remove();
    });
    expect(result.current.clip).toBeNull();
    expect(fetchMock).toHaveBeenCalledWith('/api/clips/cl1', { method: 'DELETE' });
  });
});
