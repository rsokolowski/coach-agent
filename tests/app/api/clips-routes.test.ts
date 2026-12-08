// @vitest-environment node
// Route handlers parse multipart bodies via undici's Request.formData(); jsdom's
// fetch shim hangs on a FormData-derived body, so this file runs in the node env.
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/server/auth', () => ({ auth: vi.fn() }));
vi.mock('@/server/db/queries', () => ({ getActiveGoal: vi.fn().mockResolvedValue(null) }));
vi.mock('@/server/kb/fs', () => ({ getDataRoot: vi.fn(() => '/tmp/clips-route-test') }));
vi.mock('@/server/clips/fs', () => ({
  writeClipFile: vi.fn().mockResolvedValue(undefined),
  readClipFile: vi.fn(),
  deleteClipFile: vi.fn().mockResolvedValue(undefined),
  clipAbsPath: vi.fn(() => '/tmp/clips-route-test/x.mp4'),
  probeDurationSec: vi.fn(),
}));
vi.mock('@/server/clips/store', () => ({
  insertDraftClip: vi.fn(),
  setClipDuration: vi.fn().mockResolvedValue(undefined),
  getOwnedClips: vi.fn(),
  deleteDraftClip: vi.fn(),
  reapStaleDraftClips: vi.fn().mockResolvedValue([]),
}));

import { auth } from '@/server/auth';
import { probeDurationSec, readClipFile, deleteClipFile } from '@/server/clips/fs';
import { insertDraftClip, setClipDuration, getOwnedClips, deleteDraftClip } from '@/server/clips/store';
import { POST } from '@/app/api/clips/route';
import { GET, DELETE } from '@/app/api/clips/[id]/route';

const CID = '0d9c8f9a-3a51-4d9e-8a2b-1c2d3e4f5a6b';
// mp4 ftyp@4
const MP4 = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32]);
function upload(bytes: Buffer): Request {
  const fd = new FormData();
  fd.append('file', new Blob([new Uint8Array(bytes)]), 'clip.mp4');
  return new Request('http://t/api/clips', { method: 'POST', body: fd });
}
const params = (id: string) => ({ params: Promise.resolve({ id }) });

beforeEach(() => {
  vi.mocked(auth).mockReset().mockResolvedValue({ user: { id: 'u1' } } as never);
  vi.mocked(insertDraftClip).mockReset().mockResolvedValue(CID);
  vi.mocked(setClipDuration).mockClear();
  vi.mocked(probeDurationSec).mockReset().mockResolvedValue(12);
  vi.mocked(getOwnedClips).mockReset();
  vi.mocked(deleteDraftClip).mockReset();
  vi.mocked(readClipFile).mockReset();
  vi.mocked(deleteClipFile).mockClear();
});

describe('POST /api/clips', () => {
  it('401 unauthenticated', async () => {
    vi.mocked(auth).mockResolvedValueOnce(null as never);
    expect((await POST(upload(MP4))).status).toBe(401);
  });
  it('413 when the content-length header far exceeds the cap (pre-flight)', async () => {
    const req = upload(MP4);
    Object.defineProperty(req, 'headers', {
      value: new Headers({ 'content-length': String(200 * 1024 * 1024) }),
    });
    const r = await POST(req);
    expect(r.status).toBe(413);
    expect((await r.json()).code).toBe('too_large');
    // Pre-flight rejection happens before any draft is inserted.
    expect(insertDraftClip).not.toHaveBeenCalled();
  });
  it('400 on non-video bytes', async () => {
    const r = await POST(upload(Buffer.from('not a video at all xx')));
    expect(r.status).toBe(400);
    expect((await r.json()).code).toBe('bad_type');
  });
  it('stores a valid mp4, persists the ffprobe duration, returns id', async () => {
    const r = await POST(upload(MP4));
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ id: CID });
    // Draft row inserted with null duration; the true ffprobe duration is written after probing.
    expect(insertDraftClip).toHaveBeenCalledWith(expect.objectContaining({ mime: 'video/mp4', durationSec: null }));
    // The draft is scoped to the authed user (route-level ownership), not a caller-supplied id.
    expect(insertDraftClip).toHaveBeenCalledWith(expect.objectContaining({ userId: 'u1' }));
    expect(setClipDuration).toHaveBeenCalledWith({ userId: 'u1', clipId: CID, durationSec: 12 });
  });
  it('400 + cleanup when ffprobe duration exceeds the cap', async () => {
    vi.mocked(probeDurationSec).mockResolvedValueOnce(91);
    const r = await POST(upload(MP4));
    expect(r.status).toBe(400);
    expect((await r.json()).code).toBe('too_long');
    expect(deleteClipFile).toHaveBeenCalled();
    expect(deleteDraftClip).toHaveBeenCalledWith('u1', CID);
    expect(setClipDuration).not.toHaveBeenCalled();
  });
  it('400 when ffprobe cannot read the file (untrusted duration)', async () => {
    vi.mocked(probeDurationSec).mockResolvedValueOnce(null);
    const r = await POST(upload(MP4));
    expect(r.status).toBe(400);
    expect((await r.json()).code).toBe('bad_duration');
    expect(deleteClipFile).toHaveBeenCalled();
    expect(deleteDraftClip).toHaveBeenCalledWith('u1', CID);
  });
});

describe('GET /api/clips/[id]', () => {
  it('401 unauthenticated', async () => {
    vi.mocked(auth).mockResolvedValueOnce(null as never);
    expect((await GET(new Request('http://t'), params(CID))).status).toBe(401);
  });
  it('404 for non-uuid + not-owned', async () => {
    expect((await GET(new Request('http://t'), params('nope'))).status).toBe(404);
    vi.mocked(getOwnedClips).mockResolvedValueOnce([]);
    expect((await GET(new Request('http://t'), params(CID))).status).toBe(404);
    // Ownership is enforced by passing the authed userId to the store, not a no-arg lookup.
    expect(getOwnedClips).toHaveBeenCalledWith('u1', [CID]);
  });
  it('404 when the file is missing (no broken stream)', async () => {
    vi.mocked(getOwnedClips).mockResolvedValueOnce([{ id: CID, mime: 'video/mp4' } as never]);
    vi.mocked(readClipFile).mockResolvedValueOnce(null);
    const r = await GET(new Request('http://t'), params(CID));
    expect(r.status).toBe(404);
  });
  it('streams full body with mime + immutable cache + Accept-Ranges', async () => {
    vi.mocked(getOwnedClips).mockResolvedValueOnce([{ id: CID, mime: 'video/mp4' } as never]);
    vi.mocked(readClipFile).mockResolvedValueOnce(MP4);
    const r = await GET(new Request('http://t'), params(CID));
    expect(r.status).toBe(200);
    expect(r.headers.get('Content-Type')).toBe('video/mp4');
    expect(r.headers.get('Accept-Ranges')).toBe('bytes');
    expect(r.headers.get('Cache-Control')).toContain('immutable');
    expect(r.headers.get('X-Content-Type-Options')).toBe('nosniff');
  });
  it('honors a Range header with 206 + Content-Range', async () => {
    vi.mocked(getOwnedClips).mockResolvedValueOnce([{ id: CID, mime: 'video/mp4' } as never]);
    vi.mocked(readClipFile).mockResolvedValueOnce(MP4);
    const req = new Request('http://t', { headers: { Range: 'bytes=0-3' } });
    const r = await GET(req, params(CID));
    expect(r.status).toBe(206);
    expect(r.headers.get('Content-Range')).toBe(`bytes 0-3/${MP4.length}`);
    expect(r.headers.get('Accept-Ranges')).toBe('bytes');
    expect((await r.arrayBuffer()).byteLength).toBe(4);
  });
  it('416 on an unsatisfiable Range', async () => {
    vi.mocked(getOwnedClips).mockResolvedValueOnce([{ id: CID, mime: 'video/mp4' } as never]);
    vi.mocked(readClipFile).mockResolvedValueOnce(MP4);
    const req = new Request('http://t', { headers: { Range: `bytes=${MP4.length}-${MP4.length + 10}` } });
    const r = await GET(req, params(CID));
    expect(r.status).toBe(416);
    expect(r.headers.get('Content-Range')).toBe(`bytes */${MP4.length}`);
  });
  it('ignores a malformed Range and serves the full body (200)', async () => {
    vi.mocked(getOwnedClips).mockResolvedValueOnce([{ id: CID, mime: 'video/mp4' } as never]);
    vi.mocked(readClipFile).mockResolvedValueOnce(MP4);
    const req = new Request('http://t', { headers: { Range: 'pages=1-2' } });
    const r = await GET(req, params(CID));
    expect(r.status).toBe(200);
    expect((await r.arrayBuffer()).byteLength).toBe(MP4.length);
  });
});

describe('DELETE /api/clips/[id]', () => {
  it('401 unauthenticated', async () => {
    vi.mocked(auth).mockResolvedValueOnce(null as never);
    expect((await DELETE(new Request('http://t'), params(CID))).status).toBe(401);
  });
  it('404 when not a draft owned by the user', async () => {
    vi.mocked(deleteDraftClip).mockResolvedValueOnce(null);
    expect((await DELETE(new Request('http://t'), params(CID))).status).toBe(404);
    // Draft delete is scoped to the authed user, not a no-arg call.
    expect(deleteDraftClip).toHaveBeenCalledWith('u1', CID);
  });
  it('deletes draft row + file', async () => {
    vi.mocked(deleteDraftClip).mockResolvedValueOnce({ id: CID, mime: 'video/mp4' } as never);
    expect((await DELETE(new Request('http://t'), params(CID))).status).toBe(200);
    expect(deleteClipFile).toHaveBeenCalled();
  });
});
