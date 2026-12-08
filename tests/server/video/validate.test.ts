import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  isAllowedVideoUrl,
  fetchYoutubeOembed,
  extractAllowedVideoUrls,
  youtubeVideoId,
  OembedLookupError,
} from '@/server/video/validate';

afterEach(() => vi.unstubAllGlobals());

describe('isAllowedVideoUrl', () => {
  it.each([
    'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    'https://youtube.com/watch?v=dQw4w9WgXcQ',
    'https://youtu.be/dQw4w9WgXcQ',
  ])('accepts canonical YouTube URL %s', (url) => {
    expect(isAllowedVideoUrl(url)).toBe(true);
  });

  it.each([
    'http://www.youtube.com/watch?v=dQw4w9WgXcQ',
    'https://vimeo.com/12345678',
    'https://www.youtube.com/embed/dQw4w9WgXcQ',
    'https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PLxyz',
    'https://evil.example/watch?v=dQw4w9WgXcQ',
    'javascript:alert(1)',
  ])('rejects %s', (url) => {
    expect(isAllowedVideoUrl(url)).toBe(false);
  });
});

describe('fetchYoutubeOembed', () => {
  it('returns title/author from the oEmbed response', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        json: async () => ({ title: 'Archer Pull-up Tutorial', author_name: 'CoachX' }),
      })),
    );
    const info = await fetchYoutubeOembed('https://youtu.be/dQw4w9WgXcQ');
    expect(info).toEqual({ title: 'Archer Pull-up Tutorial', authorName: 'CoachX' });
  });

  it('returns null when the video does not exist (non-200)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 404 })));
    expect(await fetchYoutubeOembed('https://youtu.be/dQw4w9WgXcQ')).toBeNull();
  });

  it('throws OembedLookupError on a 200 with a non-JSON body', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        json: async () => {
          throw new SyntaxError('bad json');
        },
      })),
    );
    await expect(fetchYoutubeOembed('https://youtu.be/dQw4w9WgXcQ')).rejects.toBeInstanceOf(
      OembedLookupError,
    );
  });

  it('returns null without fetching for a disallowed URL', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    expect(await fetchYoutubeOembed('https://vimeo.com/12345678')).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('throws OembedLookupError when fetch rejects (timeout / network failure)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('fetch failed');
      }),
    );
    await expect(fetchYoutubeOembed('https://youtu.be/dQw4w9WgXcQ')).rejects.toBeInstanceOf(
      OembedLookupError,
    );
  });
});

describe('youtubeVideoId', () => {
  it('extracts the id from both allowlisted URL shapes', () => {
    expect(youtubeVideoId('https://www.youtube.com/watch?v=dQw4w9WgXcQ')).toBe('dQw4w9WgXcQ');
    expect(youtubeVideoId('https://youtu.be/dQw4w9WgXcQ')).toBe('dQw4w9WgXcQ');
  });

  it('returns null for non-video URLs', () => {
    expect(youtubeVideoId('https://vimeo.com/12345678')).toBeNull();
  });
});

describe('extractAllowedVideoUrls', () => {
  it('finds a clean watch URL embedded in prose', () => {
    expect(
      extractAllowedVideoUrls('Obejrzyj https://www.youtube.com/watch?v=dQw4w9WgXcQ dla techniki.'),
    ).toEqual(['https://www.youtube.com/watch?v=dQw4w9WgXcQ']);
  });

  it('finds a youtu.be URL in parentheses with trailing )', () => {
    expect(extractAllowedVideoUrls('Zobacz (https://youtu.be/dQw4w9WgXcQ).')).toEqual([
      'https://youtu.be/dQw4w9WgXcQ',
    ]);
  });

  it('rejects a param-laden URL instead of truncating-and-accepting it', () => {
    expect(
      extractAllowedVideoUrls('https://www.youtube.com/watch?v=abcdef12345&pp=xyz'),
    ).toEqual([]);
  });

  it('dedupes the same video across watch?v= and youtu.be forms', () => {
    const text =
      'https://www.youtube.com/watch?v=aaaaaaaaaaa\n' +
      'https://youtu.be/aaaaaaaaaaa\n' +
      'https://www.youtube.com/watch?v=bbbbbbbbbbb';
    expect(extractAllowedVideoUrls(text, 2)).toEqual([
      'https://www.youtube.com/watch?v=aaaaaaaaaaa',
      'https://www.youtube.com/watch?v=bbbbbbbbbbb',
    ]);
  });

  it('returns multiple allowlisted URLs in order, deduped', () => {
    const text =
      'Best: https://www.youtube.com/watch?v=aaaaaaaaaaa\n' +
      'Alt: https://youtu.be/bbbbbbbbbbb.\n' +
      'Dupe: https://www.youtube.com/watch?v=aaaaaaaaaaa\n' +
      'Bad: https://vimeo.com/123456';
    expect(extractAllowedVideoUrls(text)).toEqual([
      'https://www.youtube.com/watch?v=aaaaaaaaaaa',
      'https://youtu.be/bbbbbbbbbbb',
    ]);
  });

  it('caps the result at max', () => {
    const text = [
      'https://www.youtube.com/watch?v=aaaaaaaaaaa',
      'https://www.youtube.com/watch?v=bbbbbbbbbbb',
      'https://www.youtube.com/watch?v=ccccccccccc',
    ].join('\n');
    expect(extractAllowedVideoUrls(text, 2)).toHaveLength(2);
  });

  it('returns [] when nothing passes the allowlist', () => {
    expect(extractAllowedVideoUrls('no links here')).toEqual([]);
  });
});
