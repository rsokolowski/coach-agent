// @vitest-environment node
// Route handlers parse multipart bodies via undici's Request.formData(); jsdom's
// fetch shim hangs on a FormData-derived body, so this file runs in the node env.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { __setConfigForTests } from '@/server/config';
import { testConfig } from '../../helpers/config';

vi.mock('@/server/auth', () => ({ auth: vi.fn() }));
vi.mock('@/server/db/queries', () => ({ getActiveGoal: vi.fn().mockResolvedValue(null) }));
vi.mock('@/server/kb/fs', () => ({ getDataRoot: vi.fn(() => '/tmp/photos-route-test') }));
vi.mock('@/server/photos/fs', () => ({
  writePhotoFile: vi.fn().mockResolvedValue(undefined),
  readPhotoFile: vi.fn(),
  deletePhotoFile: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@/server/photos/store', () => ({
  insertDraftPhoto: vi.fn(),
  getOwnedPhotos: vi.fn(),
  deleteDraftPhoto: vi.fn(),
  reapStaleDrafts: vi.fn().mockResolvedValue([]),
  getUserPhotoBytes: vi.fn().mockResolvedValue(0),
}));

import { auth } from '@/server/auth';
import { readPhotoFile, writePhotoFile } from '@/server/photos/fs';
import {
  deleteDraftPhoto,
  getOwnedPhotos,
  getUserPhotoBytes,
  insertDraftPhoto,
  reapStaleDrafts,
} from '@/server/photos/store';
import { POST } from '@/app/api/photos/route';
import { DELETE, GET } from '@/app/api/photos/[id]/route';
import { __resetRateLimit } from '@/server/ratelimit';

const PID = '0d9c8f9a-3a51-4d9e-8a2b-1c2d3e4f5a6b';
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);

function uploadRequest(bytes: Buffer | Uint8Array): Request {
  const fd = new FormData();
  fd.append('file', new Blob([new Uint8Array(bytes)]), 'photo.jpg');
  fd.append('width', '100');
  fd.append('height', '60');
  return new Request('http://test/api/photos', { method: 'POST', body: fd });
}

const session = { user: { id: 'u1' } };
const params = (id: string) => ({ params: Promise.resolve({ id }) });

beforeEach(() => {
  __setConfigForTests(testConfig()); // photos.maxBytesPerUser = 0 (quota disabled) by default
  __resetRateLimit();
  vi.mocked(auth).mockReset();
  vi.mocked(auth).mockResolvedValue(session as never);
  vi.mocked(insertDraftPhoto).mockReset().mockResolvedValue(PID);
  vi.mocked(getUserPhotoBytes).mockReset().mockResolvedValue(0);
  vi.mocked(getOwnedPhotos).mockReset();
  vi.mocked(deleteDraftPhoto).mockReset();
  vi.mocked(readPhotoFile).mockReset();
  vi.mocked(writePhotoFile).mockClear();
  vi.mocked(reapStaleDrafts).mockClear();
});

afterEach(() => {
  __setConfigForTests(null);
});

describe('POST /api/photos', () => {
  it('401 when unauthenticated', async () => {
    vi.mocked(auth).mockResolvedValueOnce(null as never);
    expect((await POST(uploadRequest(JPEG))).status).toBe(401);
  });

  it('400 on missing file field', async () => {
    const fd = new FormData();
    const resp = await POST(new Request('http://test/api/photos', { method: 'POST', body: fd }));
    expect(resp.status).toBe(400);
    expect((await resp.json()).code).toBe('missing_file');
  });

  it('400 on non-image bytes', async () => {
    const resp = await POST(uploadRequest(new TextEncoder().encode('not an image at all')));
    expect(resp.status).toBe(400);
    expect((await resp.json()).code).toBe('bad_type');
  });

  it('stores a valid JPEG and returns its id', async () => {
    const resp = await POST(uploadRequest(JPEG));
    expect(resp.status).toBe(200);
    expect(await resp.json()).toEqual({ id: PID });
    expect(insertDraftPhoto).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'u1', mime: 'image/jpeg', width: 100, height: 60, bytes: JPEG.length }),
    );
    expect(writePhotoFile).toHaveBeenCalled();
    expect(reapStaleDrafts).toHaveBeenCalledWith('u1');
  });

  it('413 when Content-Length is obviously oversized', async () => {
    const fd = new FormData();
    fd.append('file', new Blob([new Uint8Array(JPEG)]), 'photo.jpg');
    const req = new Request('http://test/api/photos', { method: 'POST', body: fd });
    const oversized = new Request(req, { headers: { 'content-length': String(20 * 1024 * 1024) } });
    const resp = await POST(oversized);
    expect(resp.status).toBe(413);
    expect((await resp.json()).code).toBe('too_large');
  });

  it('400 when the parsed file exceeds the size cap', async () => {
    const big = new Uint8Array(8 * 1024 * 1024 + 1);
    big.set([0xff, 0xd8, 0xff], 0);
    const resp = await POST(uploadRequest(big));
    expect(resp.status).toBe(400);
    expect((await resp.json()).code).toBe('too_large');
  });

  it('413 when the upload would exceed the per-user byte quota', async () => {
    __setConfigForTests(testConfig({ photos: { maxBytesPerUser: 1000 } }));
    vi.mocked(getUserPhotoBytes).mockResolvedValueOnce(995);
    const resp = await POST(uploadRequest(JPEG)); // already-stored 995 + 8 bytes > 1000
    expect(resp.status).toBe(413);
    expect((await resp.json()).code).toBe('quota_exceeded');
    expect(insertDraftPhoto).not.toHaveBeenCalled();
  });

  it('allows the upload when the cap is unset (quota disabled)', async () => {
    vi.mocked(getUserPhotoBytes).mockResolvedValueOnce(999_999_999);
    const resp = await POST(uploadRequest(JPEG));
    expect(resp.status).toBe(200);
  });

  it('429 on the 21st in-window upload (20/min per user)', async () => {
    for (let i = 0; i < 20; i++) {
      expect((await POST(uploadRequest(JPEG))).status).toBe(200);
    }
    const resp = await POST(uploadRequest(JPEG));
    expect(resp.status).toBe(429);
    expect((await resp.json()).code).toBe('rate_limited');
  });
});

describe('GET /api/photos/[id]', () => {
  it('404 for non-uuid id and for a photo the user does not own', async () => {
    expect((await GET(new Request('http://t'), params('nope'))).status).toBe(404);
    vi.mocked(getOwnedPhotos).mockResolvedValueOnce([]);
    expect((await GET(new Request('http://t'), params(PID))).status).toBe(404);
  });

  it('streams the file with mime + immutable cache header', async () => {
    vi.mocked(getOwnedPhotos).mockResolvedValueOnce([
      { id: PID, mime: 'image/jpeg' } as never,
    ]);
    vi.mocked(readPhotoFile).mockResolvedValueOnce(JPEG);
    const resp = await GET(new Request('http://t'), params(PID));
    expect(resp.status).toBe(200);
    expect(resp.headers.get('Content-Type')).toBe('image/jpeg');
    expect(resp.headers.get('Cache-Control')).toContain('immutable');
    expect(Buffer.compare(Buffer.from(await resp.arrayBuffer()), JPEG)).toBe(0);
  });
});

describe('DELETE /api/photos/[id]', () => {
  it('404 when the row is not a draft owned by the user', async () => {
    vi.mocked(deleteDraftPhoto).mockResolvedValueOnce(null);
    expect((await DELETE(new Request('http://t'), params(PID))).status).toBe(404);
  });

  it('deletes draft row + file', async () => {
    vi.mocked(deleteDraftPhoto).mockResolvedValueOnce({ id: PID, mime: 'image/jpeg' } as never);
    const resp = await DELETE(new Request('http://t'), params(PID));
    expect(resp.status).toBe(200);
  });
});
