import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// The real SSRF guard (DNS resolution + IP-range checks) is covered in ssrf.test.ts.
// Here we stub it with a synchronous internal-IP heuristic so fetch.test stays
// network-free while still exercising that fetchAndExtract calls the guard on every hop.
vi.mock('@/server/web/ssrf', () => ({
  SsrfError: class SsrfError extends Error {},
  assertPublicUrl: vi.fn(async (url: string) => {
    if (/127\.0\.0\.1|169\.254|(^|\/\/)10\.|192\.168|\[?::1\]?/.test(url)) {
      throw new Error(`SSRF blocked: ${url}`);
    }
  }),
}));

import { fetchAndExtract } from '@/server/web/fetch';
import { assertPublicUrl } from '@/server/web/ssrf';

const mockFetch = vi.fn();
const originalFetch = global.fetch;

beforeEach(() => {
  mockFetch.mockReset();
  vi.mocked(assertPublicUrl).mockClear();
  global.fetch = mockFetch as unknown as typeof global.fetch;
});

afterEach(() => {
  global.fetch = originalFetch;
});

describe('fetchAndExtract', () => {
  it('extracts article body and converts to markdown', async () => {
    const html = `<!doctype html><html><head><title>Test Page</title></head><body>
      <header>NAVIGATION CRUFT</header>
      <article>
        <h1>One Arm Pull-up Progressions</h1>
        <p>Use towel rows to build asymmetric strength.</p>
        <ul><li>Step 1</li><li>Step 2</li></ul>
      </article>
      <footer>SITE FOOTER</footer>
    </body></html>`;
    mockFetch.mockResolvedValueOnce(new Response(html, { headers: { 'content-type': 'text/html' } }));
    const r = await fetchAndExtract('http://example.com/oac');
    expect(r.title).toBe('One Arm Pull-up Progressions');
    expect(r.markdown).toContain('Use towel rows');
    expect(r.markdown).toContain('Step 1');
    expect(r.markdown).not.toContain('NAVIGATION CRUFT');
    expect(r.markdown).not.toContain('SITE FOOTER');
  });

  it('truncates markdown when over 20k characters', async () => {
    const long = 'lorem ipsum '.repeat(3000); // ~36k chars
    const html = `<html><body><article><h1>Long</h1><p>${long}</p></article></body></html>`;
    mockFetch.mockResolvedValueOnce(new Response(html, { headers: { 'content-type': 'text/html' } }));
    const r = await fetchAndExtract('http://example.com/long');
    expect(r.markdown.length).toBeLessThanOrEqual(20_000 + 200);
    expect(r.markdown).toMatch(/\[truncated\]/);
  });

  it('throws on HTTP errors', async () => {
    mockFetch.mockResolvedValueOnce(new Response('Not Found', { status: 404 }));
    await expect(fetchAndExtract('http://example.com/missing')).rejects.toThrow(/404/);
  });

  it('upgrades http:// to https://', async () => {
    mockFetch.mockResolvedValueOnce(new Response('<html><body><p>ok</p></body></html>', { headers: { 'content-type': 'text/html' } }));
    await fetchAndExtract('http://example.com/x').catch(() => {});
    const url = mockFetch.mock.calls[0]?.[0] as string | URL;
    expect(String(url)).toMatch(/^https:\/\//);
  });

  it('runs the SSRF guard before fetching and blocks an internal initial URL', async () => {
    await expect(fetchAndExtract('http://127.0.0.1:3000/admin')).rejects.toThrow(/SSRF blocked/);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('re-checks each redirect hop and blocks a redirect into an internal host', async () => {
    mockFetch.mockResolvedValueOnce(
      new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest/' } }),
    );
    await expect(fetchAndExtract('https://example.com/start')).rejects.toThrow(/SSRF blocked/);
    // The internal hop must be rejected BEFORE a second fetch goes out.
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('follows a safe redirect to a public host', async () => {
    mockFetch.mockResolvedValueOnce(
      new Response(null, { status: 301, headers: { location: 'https://example.com/final' } }),
    );
    mockFetch.mockResolvedValueOnce(
      new Response('<html><body><article><h1>Final</h1><p>landed here</p></article></body></html>', {
        headers: { 'content-type': 'text/html' },
      }),
    );
    const r = await fetchAndExtract('https://example.com/start');
    expect(r.url).toBe('https://example.com/final');
    expect(r.markdown).toContain('landed here');
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('stops after too many redirects', async () => {
    mockFetch.mockResolvedValue(
      new Response(null, { status: 302, headers: { location: 'https://example.com/next' } }),
    );
    await expect(fetchAndExtract('https://example.com/loop')).rejects.toThrow(/redirect/i);
  });
});
