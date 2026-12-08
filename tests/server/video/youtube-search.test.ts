import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@/server/log', () => ({ log: { info: vi.fn(), error: vi.fn(), warn: vi.fn() } }));

import {
  searchYoutubeVideos,
  YoutubeSearchError,
  __resetYoutubeUnitBudget,
} from '@/server/video/youtube-search';
import { __setConfigForTests } from '@/server/config';
import { testConfig } from '../../helpers/config';

function okResponse(videoIds: (string | undefined)[]) {
  return {
    ok: true,
    json: async () => ({
      items: videoIds.map((id) => ({ id: { kind: 'youtube#video', videoId: id } })),
    }),
  };
}

beforeEach(() => {
  vi.stubEnv('YOUTUBE_API_KEY', 'test-key');
  __resetYoutubeUnitBudget();
  __setConfigForTests(testConfig({ llm: { mock: { enabled: false } } }));
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  __resetYoutubeUnitBudget();
  __setConfigForTests(null);
});

describe('searchYoutubeVideos', () => {
  it('maps items[].id.videoId to canonical watch URLs', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => okResponse(['dQw4w9WgXcQ', 'aaaaaaaaaaa'])));
    await expect(searchYoutubeVideos('hammer curls')).resolves.toEqual([
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      'https://www.youtube.com/watch?v=aaaaaaaaaaa',
    ]);
  });

  it('builds the request URL with part/type/embeddable/maxResults/q/key and language', async () => {
    const fetchMock = vi.fn(async () => okResponse(['dQw4w9WgXcQ']));
    vi.stubGlobal('fetch', fetchMock);
    await searchYoutubeVideos('uginanie ramion', { maxResults: 5, relevanceLanguage: 'pl' });
    const url = new URL(String((fetchMock.mock.calls[0] as unknown[])?.[0]));
    expect(url.origin + url.pathname).toBe('https://www.googleapis.com/youtube/v3/search');
    expect(url.searchParams.get('part')).toBe('snippet');
    expect(url.searchParams.get('type')).toBe('video');
    expect(url.searchParams.get('videoEmbeddable')).toBe('true');
    expect(url.searchParams.get('maxResults')).toBe('5');
    expect(url.searchParams.get('q')).toBe('uginanie ramion');
    expect(url.searchParams.get('relevanceLanguage')).toBe('pl');
    expect(url.searchParams.get('key')).toBe('test-key');
  });

  it('defaults maxResults to 3 and omits relevanceLanguage when not given', async () => {
    const fetchMock = vi.fn(async () => okResponse([]));
    vi.stubGlobal('fetch', fetchMock);
    await searchYoutubeVideos('x');
    const url = new URL(String((fetchMock.mock.calls[0] as unknown[])?.[0]));
    expect(url.searchParams.get('maxResults')).toBe('3');
    expect(url.searchParams.has('relevanceLanguage')).toBe(false);
  });

  it('skips items with missing or malformed videoId', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => okResponse([undefined, 'bad id with spaces', 'dQw4w9WgXcQ'])),
    );
    await expect(searchYoutubeVideos('x')).resolves.toEqual([
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    ]);
  });

  it('throws YoutubeSearchError when YOUTUBE_API_KEY is missing, without fetching', async () => {
    vi.stubEnv('YOUTUBE_API_KEY', '');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(searchYoutubeVideos('x')).rejects.toBeInstanceOf(YoutubeSearchError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('throws YoutubeSearchError when YOUTUBE_API_KEY is undefined (env var absent)', async () => {
    vi.stubEnv('YOUTUBE_API_KEY', undefined);
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(searchYoutubeVideos('x')).rejects.toBeInstanceOf(YoutubeSearchError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('throws YoutubeSearchError on non-200 (e.g. 403 quotaExceeded)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: false, status: 403, text: async () => 'quotaExceeded' })),
    );
    await expect(searchYoutubeVideos('x')).rejects.toBeInstanceOf(YoutubeSearchError);
  });

  it('throws YoutubeSearchError on malformed JSON body', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        json: async () => {
          throw new SyntaxError('bad json');
        },
      })),
    );
    await expect(searchYoutubeVideos('x')).rejects.toBeInstanceOf(YoutubeSearchError);
  });

  it('throws YoutubeSearchError when fetch rejects (network failure)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('fetch failed');
      }),
    );
    await expect(searchYoutubeVideos('x')).rejects.toBeInstanceOf(YoutubeSearchError);
  });

  it('returns [] for a response with no items', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({}) })));
    await expect(searchYoutubeVideos('x')).resolves.toEqual([]);
  });

  it('throws YoutubeSearchError on a 200 whose body parses to null', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => null })));
    await expect(searchYoutubeVideos('x')).rejects.toBeInstanceOf(YoutubeSearchError);
  });

  it('returns [] without fetching when the mock is enabled (offline/test mode)', async () => {
    __setConfigForTests(testConfig({ llm: { mock: { enabled: true } } }));
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(searchYoutubeVideos('x')).resolves.toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  describe('app-level daily search-unit budget', () => {
    it('skips search.list (returns []) once the daily unit budget is exhausted', async () => {
      // Budget of 250 units / 100 per search ⇒ 2 searches allowed, the 3rd is skipped.
      __setConfigForTests(testConfig({ llm: { mock: { enabled: false } }, research: { youtubeDailyUnitBudget: 250 } }));
      const fetchMock = vi.fn(async () => okResponse(['dQw4w9WgXcQ']));
      vi.stubGlobal('fetch', fetchMock);

      await searchYoutubeVideos('a');
      await searchYoutubeVideos('b');
      expect(fetchMock).toHaveBeenCalledTimes(2);

      // Budget exhausted: degrade gracefully to "no candidates", no fetch.
      await expect(searchYoutubeVideos('c')).resolves.toEqual([]);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('does not enforce a budget when youtubeDailyUnitBudget is 0 (disabled)', async () => {
      __setConfigForTests(testConfig({ llm: { mock: { enabled: false } }, research: { youtubeDailyUnitBudget: 0 } }));
      const fetchMock = vi.fn(async () => okResponse(['dQw4w9WgXcQ']));
      vi.stubGlobal('fetch', fetchMock);
      for (let i = 0; i < 200; i++) await searchYoutubeVideos(`q${i}`);
      expect(fetchMock).toHaveBeenCalledTimes(200);
    });
  });
});
