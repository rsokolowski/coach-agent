// @vitest-environment node
// Route handlers parse multipart bodies via undici's Request.formData(); jsdom's
// fetch shim hangs on a FormData-derived body, so this file runs in the node env.
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/server/auth', () => ({ auth: vi.fn() }));
vi.mock('@/server/feedback/store', () => ({ insertFeedback: vi.fn() }));
vi.mock('@/server/log', () => ({ log: { warn: vi.fn() } }));

import { auth } from '@/server/auth';
import { insertFeedback } from '@/server/feedback/store';
import { POST } from '@/app/api/feedback/route';
import { __resetRateLimit } from '@/server/ratelimit';

// Minimal valid PNG magic bytes for the sniffer.
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);

function feedbackRequest(opts: {
  text?: string;
  screenshot?: Buffer;
  screenshotName?: string;
} = {}): Request {
  const fd = new FormData();
  if (opts.text !== undefined) fd.append('text', opts.text);
  fd.append('url', '/today?x=1');
  fd.append('viewport', '390x844');
  if (opts.screenshot) {
    fd.append('screenshot', new Blob([new Uint8Array(opts.screenshot)]), opts.screenshotName ?? 'screenshot.png');
  }
  return new Request('http://test/api/feedback', {
    method: 'POST',
    body: fd,
    headers: { 'user-agent': 'test-agent' },
  });
}

beforeEach(() => {
  __resetRateLimit();
  vi.mocked(auth).mockReset().mockResolvedValue({ user: { id: 'u1' } } as never);
  vi.mocked(insertFeedback).mockReset().mockResolvedValue('f-1');
});

describe('POST /api/feedback', () => {
  it('401 when unauthenticated', async () => {
    vi.mocked(auth).mockResolvedValueOnce(null as never);
    expect((await POST(feedbackRequest({ text: 'x' }))).status).toBe(401);
    expect(insertFeedback).not.toHaveBeenCalled();
  });

  it('400 when text is missing or blank', async () => {
    expect((await POST(feedbackRequest())).status).toBe(400);
    expect((await POST(feedbackRequest({ text: '   ' }))).status).toBe(400);
    expect(insertFeedback).not.toHaveBeenCalled();
  });

  it('400 when the body is not multipart', async () => {
    const req = new Request('http://test/api/feedback', { method: 'POST', body: 'nope' });
    expect((await POST(req)).status).toBe(400);
  });

  it('413 when content-length exceeds the cap', async () => {
    const req = new Request('http://test/api/feedback', {
      method: 'POST',
      body: 'x',
      headers: { 'content-length': String(20 * 1024 * 1024) },
    });
    expect((await POST(req)).status).toBe(413);
  });

  it('201 with screenshot: stores trimmed text, metadata, and PNG bytes', async () => {
    const res = await POST(feedbackRequest({ text: '  za mały przycisk  ', screenshot: PNG }));
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ id: 'f-1' });
    expect(insertFeedback).toHaveBeenCalledWith({
      userId: 'u1',
      text: 'za mały przycisk',
      url: '/today?x=1',
      viewport: '390x844',
      userAgent: 'test-agent',
      screenshot: expect.any(Buffer),
    });
    expect((vi.mocked(insertFeedback).mock.calls[0]?.[0]?.screenshot as Buffer).equals(PNG)).toBe(true);
  });

  it('201 with an oversized screenshot: drops the image, keeps the feedback', async () => {
    const big = Buffer.concat([PNG, Buffer.alloc(5 * 1024 * 1024)]);
    const res = await POST(feedbackRequest({ text: 'za duży obrazek', screenshot: big }));
    expect(res.status).toBe(201);
    expect(vi.mocked(insertFeedback).mock.calls[0]?.[0]?.screenshot).toBeNull();
  });

  it('201 without screenshot: stores null', async () => {
    const res = await POST(feedbackRequest({ text: 'bez zrzutu' }));
    expect(res.status).toBe(201);
    expect(vi.mocked(insertFeedback).mock.calls[0]?.[0]?.screenshot).toBeNull();
  });

  it('201 with a non-PNG screenshot: drops the image, keeps the feedback', async () => {
    const res = await POST(feedbackRequest({ text: 'zły obrazek', screenshot: Buffer.from('not a png') }));
    expect(res.status).toBe(201);
    expect(vi.mocked(insertFeedback).mock.calls[0]?.[0]?.screenshot).toBeNull();
  });

  it('429 on the 6th in-window submission (5/10min per user)', async () => {
    for (let i = 0; i < 5; i++) {
      expect((await POST(feedbackRequest({ text: 'spam' }))).status).toBe(201);
    }
    const res = await POST(feedbackRequest({ text: 'spam' }));
    expect(res.status).toBe(429);
    expect((await res.json()).code).toBe('rate_limited');
    // The 6th never reached the store.
    expect(insertFeedback).toHaveBeenCalledTimes(5);
  });

  it('rate limits per user: a second user is unaffected by the first hitting the cap', async () => {
    for (let i = 0; i < 5; i++) await POST(feedbackRequest({ text: 'spam' }));
    expect((await POST(feedbackRequest({ text: 'spam' }))).status).toBe(429);
    vi.mocked(auth).mockResolvedValue({ user: { id: 'u2' } } as never);
    expect((await POST(feedbackRequest({ text: 'fresh' }))).status).toBe(201);
  });
});
