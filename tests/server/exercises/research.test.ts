import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const genMock = vi.fn();
vi.mock('@/server/llm/gemini', () => ({
  generateAgentStream: (...a: unknown[]) => genMock(...a),
  researchModelId: () => 'gemini-3.5-flash',
}));
vi.mock('@/server/llm/cost', () => ({
  recordLlmCall: vi.fn(),
}));
vi.mock('@/server/db/client', () => ({ db: {} }));
const markVideoResearched = vi.fn();
const markVideoResearchStarted = vi.fn();
const getVideoBySlug = vi.fn();
vi.mock('@/server/exercises/store', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  markVideoResearched: (...a: unknown[]) => markVideoResearched(...a),
  markVideoResearchStarted: (...a: unknown[]) => markVideoResearchStarted(...a),
  getVideoBySlug: (...a: unknown[]) => getVideoBySlug(...a),
}));
vi.mock('@/server/log', () => ({ log: { info: vi.fn(), error: vi.fn(), warn: vi.fn() } }));
const searchMock = vi.fn();
vi.mock('@/server/video/youtube-search', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  searchYoutubeVideos: (...a: unknown[]) => searchMock(...a),
}));

import { researchExercise, searchQueriesFor } from '@/server/exercises/research';

// Build a pending exercise_videos row whose namePl drives the search/judging input.
// The slug defaults to the value the suite's researchExercise calls pass ('podciaganie')
// so getVideoBySlug returns a row whose slug matches the lookup key.
function pendingRow(namePl: string, slug = 'podciaganie') {
  return { slug, namePl, researchStatus: 'pending' };
}

describe('searchQueriesFor', () => {
  it('returns a single Polish query for names without a trailing parenthetical', () => {
    expect(searchQueriesFor('podciąganie nachwytem')).toEqual([
      { query: 'podciąganie nachwytem', lang: 'pl' },
    ]);
  });

  it('adds the stripped Polish variant and the English parenthetical leg', () => {
    expect(searchQueriesFor('uginanie ramion (hammer curls)')).toEqual([
      { query: 'uginanie ramion (hammer curls)', lang: 'pl' },
      { query: 'uginanie ramion', lang: 'pl' },
      { query: 'hammer curls', lang: 'en' },
    ]);
  });

  it('skips the English leg when it duplicates the stripped name (case-insensitive)', () => {
    expect(searchQueriesFor('Hammer Curls (hammer curls)')).toEqual([
      { query: 'Hammer Curls (hammer curls)', lang: 'pl' },
      { query: 'Hammer Curls', lang: 'pl' },
    ]);
  });

  it('does not strip internal parentheticals or all-parenthetical names', () => {
    expect(searchQueriesFor('podciąganie (szeroko) nachwytem')).toEqual([
      { query: 'podciąganie (szeroko) nachwytem', lang: 'pl' },
    ]);
    expect(searchQueriesFor('(tylko nawias)')).toEqual([
      { query: '(tylko nawias)', lang: 'pl' },
    ]);
  });
});

function streamOf(text: string) {
  return (async function* () {
    yield {
      candidates: [{ content: { parts: [{ text }] } }],
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
    };
  })();
}

beforeEach(() => {
  vi.clearAllMocks();
  // Zero the watch-gate retry backoff so the transient-error tests don't actually sleep.
  vi.stubEnv('EXERCISE_RESEARCH_RETRY_BASE_MS', '0');
  // clearAllMocks does NOT drain an unconsumed mockResolvedValueOnce queue; a test
  // that queues more search results than it consumes would otherwise leak the
  // remainder into the next test's first search. Reset wipes the queue too. The same
  // applies to genMock now that the watch-gate retries (a transient-error test that
  // queues a fallback success it never reaches would leak it into the next test).
  searchMock.mockReset();
  genMock.mockReset();
  searchMock.mockResolvedValue([]);
  getVideoBySlug.mockResolvedValue(pendingRow('podciąganie'));
  markVideoResearchStarted.mockResolvedValue(true);
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({
      ok: true,
      json: async () => ({ title: 'Archer Tutorial', author_name: 'Coach' }),
    })),
  );
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('researchExercise', () => {
  it('happy path: search → watch match → confirm → stores video with timestamp', async () => {
    searchMock.mockResolvedValueOnce(['https://www.youtube.com/watch?v=dQw4w9WgXcQ']);
    genMock
      .mockResolvedValueOnce(
        streamOf('{"verdict":"match","confidence":0.9,"demo_start_sec":42,"video_shows":"demo"}'),
      )
      .mockResolvedValueOnce(streamOf('{"performing_now":true,"seen":"the exercise"}'));
    await researchExercise({ userId: 'u1', slug: 'podciaganie' });
    expect(getVideoBySlug).toHaveBeenCalledWith('podciaganie');
    expect(markVideoResearchStarted).toHaveBeenCalledWith('podciaganie');
    expect(markVideoResearched).toHaveBeenCalledWith(
      expect.objectContaining({
        slug: 'podciaganie',
        video: expect.objectContaining({
          url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
          demoStartSec: 42,
        }),
      }),
    );
  });

  it('passes the row.namePl as the query and language tag through to the search module', async () => {
    getVideoBySlug.mockResolvedValue(pendingRow('uginanie ramion z hantlami (hammer curls)', 'uginanie'));
    searchMock.mockResolvedValue([]);
    await researchExercise({ userId: 'u1', slug: 'uginanie' });
    expect(searchMock).toHaveBeenNthCalledWith(
      1,
      'uginanie ramion z hantlami (hammer curls)',
      { maxResults: 3, relevanceLanguage: 'pl' },
    );
    expect(searchMock).toHaveBeenNthCalledWith(2, 'uginanie ramion z hantlami', {
      maxResults: 3,
      relevanceLanguage: 'pl',
    });
    expect(searchMock).toHaveBeenNthCalledWith(3, 'hammer curls', {
      maxResults: 3,
      relevanceLanguage: 'en',
    });
    expect(markVideoResearched).toHaveBeenCalledWith(expect.objectContaining({ video: null }));
  });

  it('happy path with fenced JSON + model preamble/suffix: parsed, video stored', async () => {
    searchMock.mockResolvedValueOnce(['https://www.youtube.com/watch?v=dQw4w9WgXcQ']);
    genMock
      .mockResolvedValueOnce(
        streamOf(
          'Here is the JSON:\n```json\n{"verdict":"match","confidence":0.9,"demo_start_sec":42,"video_shows":"demo"}\n```\nHope this helps!',
        ),
      )
      .mockResolvedValueOnce(streamOf('\n```json\n{"performing_now":true,"seen":"demo"}\n```'));
    await researchExercise({ userId: 'u1', slug: 'podciaganie' });
    expect(markVideoResearched).toHaveBeenCalledWith(
      expect.objectContaining({ video: expect.objectContaining({ demoStartSec: 42 }) }),
    );
  });

  it('confirm fails → video stored with demoStartSec 0', async () => {
    searchMock.mockResolvedValueOnce(['https://youtu.be/dQw4w9WgXcQ']);
    genMock
      .mockResolvedValueOnce(
        streamOf('{"verdict":"match","confidence":0.9,"demo_start_sec":42,"video_shows":"demo"}'),
      )
      .mockResolvedValueOnce(streamOf('{"performing_now":false,"seen":"talking head"}'));
    await researchExercise({ userId: 'u1', slug: 'podciaganie' });
    expect(markVideoResearched).toHaveBeenCalledWith(
      expect.objectContaining({ video: expect.objectContaining({ demoStartSec: 0 }) }),
    );
  });

  it('first window no_match → retries 60-180 window → match accepted', async () => {
    searchMock.mockResolvedValueOnce(['https://youtu.be/dQw4w9WgXcQ']);
    genMock
      .mockResolvedValueOnce(
        streamOf('{"verdict":"no_match","confidence":0.8,"demo_start_sec":0,"video_shows":"intro talk"}'),
      )
      .mockResolvedValueOnce(
        streamOf('{"verdict":"match","confidence":0.9,"demo_start_sec":95,"video_shows":"demo"}'),
      )
      .mockResolvedValueOnce(streamOf('{"performing_now":true,"seen":"the exercise"}'));
    await researchExercise({ userId: 'u1', slug: 'podciaganie' });
    // 2 windows + 1 confirm — searches are no longer LLM calls.
    expect(genMock).toHaveBeenCalledTimes(3);
    expect(markVideoResearched).toHaveBeenCalledWith(
      expect.objectContaining({ video: expect.objectContaining({ demoStartSec: 95 }) }),
    );
  });

  it('both windows no_match → stored as no_video', async () => {
    searchMock.mockResolvedValueOnce(['https://youtu.be/dQw4w9WgXcQ']);
    genMock
      .mockResolvedValueOnce(
        streamOf('{"verdict":"no_match","confidence":0.8,"demo_start_sec":0,"video_shows":"x"}'),
      )
      .mockResolvedValueOnce(
        streamOf('{"verdict":"partial","confidence":0.5,"demo_start_sec":0,"video_shows":"y"}'),
      );
    await researchExercise({ userId: 'u1', slug: 'podciaganie' });
    expect(markVideoResearched).toHaveBeenCalledWith(expect.objectContaining({ video: null }));
  });

  it('no URL found by any search → no_video, no LLM calls at all', async () => {
    getVideoBySlug.mockResolvedValue(pendingRow('trucht', 'trucht'));
    searchMock.mockResolvedValue([]);
    await researchExercise({ userId: 'u1', slug: 'trucht' });
    expect(genMock).not.toHaveBeenCalled();
    expect(markVideoResearched).toHaveBeenCalledWith(expect.objectContaining({ video: null }));
  });

  it('dead oEmbed (404) → no_video, no watch calls', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 404 })));
    searchMock.mockResolvedValueOnce(['https://youtu.be/dQw4w9WgXcQ']);
    await researchExercise({ userId: 'u1', slug: 'podciaganie' });
    expect(genMock).not.toHaveBeenCalled();
    expect(markVideoResearched).toHaveBeenCalledWith(expect.objectContaining({ video: null }));
  });

  it('search module throw propagates (caller owns retry) after marking attempt start', async () => {
    searchMock.mockRejectedValueOnce(new Error('youtube search returned 403'));
    await expect(researchExercise({ userId: 'u1', slug: 'podciaganie' })).rejects.toThrow('403');
    expect(markVideoResearchStarted).toHaveBeenCalled();
    expect(markVideoResearched).not.toHaveBeenCalled();
  });

  it('oEmbed fetch rejection propagates (caller owns retry) after marking attempt start', async () => {
    searchMock.mockResolvedValueOnce(['https://www.youtube.com/watch?v=dQw4w9WgXcQ']);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('fetch failed');
      }),
    );
    await expect(researchExercise({ userId: 'u1', slug: 'podciaganie' })).rejects.toThrow();
    expect(markVideoResearchStarted).toHaveBeenCalled();
    expect(markVideoResearched).not.toHaveBeenCalled();
  });

  it('retries a transient watch-gate error in-call, then accepts the match', async () => {
    searchMock.mockResolvedValueOnce(['https://youtu.be/dQw4w9WgXcQ']);
    genMock
      // First watch-window attempt 500s; the in-call retry tries again and succeeds.
      .mockRejectedValueOnce({ status: 500, message: 'Internal error encountered.' })
      .mockResolvedValueOnce(
        streamOf('{"verdict":"match","confidence":0.9,"demo_start_sec":0,"video_shows":"demo"}'),
      );
    const r = await researchExercise({ userId: 'u1', slug: 'podciaganie' });
    expect(r.status).toBe('done');
    expect(markVideoResearched).toHaveBeenCalledWith(
      expect.objectContaining({
        video: expect.objectContaining({ url: 'https://youtu.be/dQw4w9WgXcQ' }),
      }),
    );
  });

  it('no candidate watchable (all error): rethrows the error, stays pending, never marks no_video', async () => {
    searchMock.mockResolvedValueOnce(['https://youtu.be/dQw4w9WgXcQ']);
    // The only candidate 500s on every attempt across all in-call retries.
    genMock.mockImplementation(async () => {
      throw { status: 500, message: 'Internal error encountered.' };
    });
    // Rethrows the original error (a likely outage) rather than recording the slug as
    // having no video — so the row stays 'pending' for the reconciler to retry.
    await expect(researchExercise({ userId: 'u1', slug: 'podciaganie' })).rejects.toMatchObject({
      status: 500,
    });
    expect(markVideoResearchStarted).toHaveBeenCalled();
    expect(markVideoResearched).not.toHaveBeenCalled();
    // It retried rather than failing on the first 500.
    expect(genMock.mock.calls.length).toBeGreaterThan(1);
  });

  it('one candidate errors but another is cleanly watched-and-refused: records no_video (no throw)', async () => {
    // The reviewer's scenario: a single un-watchable video must NOT keep the run from
    // reaching a verdict. Candidate 1 errors on every retry; candidate 2 is watched and
    // refused on both windows → we cleanly established "no usable video" → no_video.
    searchMock.mockResolvedValueOnce([
      'https://www.youtube.com/watch?v=badbadbad00',
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    ]);
    let call = 0;
    genMock.mockImplementation(async () => {
      call += 1;
      if (call <= 4) throw { status: 503, message: 'unavailable' }; // candidate 1: 4 retried attempts
      // candidate 2: both windows refuse (no_match).
      return streamOf('{"verdict":"no_match","confidence":0.8,"demo_start_sec":0,"video_shows":"x"}');
    });
    const r = await researchExercise({ userId: 'u1', slug: 'podciaganie' });
    expect(r.status).toBe('no_video');
    expect(markVideoResearched).toHaveBeenCalledWith(expect.objectContaining({ video: null }));
  });

  it('isolates a persistently-erroring candidate: skips it and accepts the next one', async () => {
    searchMock.mockResolvedValueOnce([
      'https://www.youtube.com/watch?v=badbadbad00',
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    ]);
    let call = 0;
    genMock.mockImplementation(async () => {
      call += 1;
      // First candidate's watch-gate always 500s (across its retries); once we move on,
      // the second candidate matches.
      if (call <= 4) throw { status: 503, message: 'unavailable' };
      return streamOf('{"verdict":"match","confidence":0.9,"demo_start_sec":0,"video_shows":"demo"}');
    });
    const r = await researchExercise({ userId: 'u1', slug: 'podciaganie' });
    expect(r.status).toBe('done');
    expect(markVideoResearched).toHaveBeenCalledWith(
      expect.objectContaining({
        video: expect.objectContaining({ url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' }),
      }),
    );
  });

  it('counts a candidate as watched when window 1 responds, even if window 2 errors → no_video', async () => {
    // window 1 cleanly refuses (no_match) so window 2 runs and then errors. We DID watch the
    // candidate (window 1 responded), so the run reaches a genuine verdict → no_video, not a
    // retry-forcing rethrow.
    searchMock.mockResolvedValueOnce(['https://youtu.be/dQw4w9WgXcQ']);
    let call = 0;
    genMock.mockImplementation(async () => {
      call += 1;
      if (call === 1) {
        return streamOf('{"verdict":"no_match","confidence":0.8,"demo_start_sec":0,"video_shows":"intro"}');
      }
      throw { status: 500, message: 'Internal error encountered.' }; // window 2 (+ its retries)
    });
    const r = await researchExercise({ userId: 'u1', slug: 'podciaganie' });
    expect(r.status).toBe('no_video');
    expect(markVideoResearched).toHaveBeenCalledWith(expect.objectContaining({ video: null }));
  });

  it('a deterministic 4xx watch-gate error is not retried; with no other candidate it surfaces', async () => {
    searchMock.mockResolvedValueOnce(['https://youtu.be/dQw4w9WgXcQ']);
    genMock.mockRejectedValueOnce({ status: 400, message: 'invalid argument' });
    // 400 is non-transient → no in-call retry. The only candidate is un-watchable, so the
    // run can't reach a verdict and surfaces the original error (stays pending).
    await expect(researchExercise({ userId: 'u1', slug: 'podciaganie' })).rejects.toMatchObject({
      status: 400,
    });
    expect(genMock).toHaveBeenCalledTimes(1);
    expect(markVideoResearched).not.toHaveBeenCalled();
  });

  it('any error confirming the timestamp does not sink an accepted match (stored at sec 0)', async () => {
    searchMock.mockResolvedValueOnce(['https://youtu.be/dQw4w9WgXcQ']);
    let call = 0;
    genMock.mockImplementation(async () => {
      call += 1;
      // Window 1 matches with a non-zero start; the confirm call then fails non-transiently
      // (a 400) — the unconditional confirm guard must still store the (valid) video at sec 0.
      if (call === 1) {
        return streamOf(
          '{"verdict":"match","confidence":0.9,"demo_start_sec":42,"video_shows":"demo"}',
        );
      }
      throw { status: 400, message: 'invalid argument' };
    });
    const r = await researchExercise({ userId: 'u1', slug: 'podciaganie' });
    expect(r.status).toBe('done');
    expect(markVideoResearched).toHaveBeenCalledWith(
      expect.objectContaining({ video: expect.objectContaining({ demoStartSec: 0 }) }),
    );
  });

  it('missing row is skipped: no search, no LLM calls, no claim', async () => {
    getVideoBySlug.mockResolvedValueOnce(null);
    const r = await researchExercise({ userId: 'u1', slug: 'podciaganie' });
    expect(r).toEqual({ status: 'skipped' });
    expect(searchMock).not.toHaveBeenCalled();
    expect(genMock).not.toHaveBeenCalled();
    expect(markVideoResearchStarted).not.toHaveBeenCalled();
    expect(markVideoResearched).not.toHaveBeenCalled();
  });

  it('duplicate job on a done row is skipped: no search, no LLM calls, no claim', async () => {
    getVideoBySlug.mockResolvedValueOnce({ slug: 'slug', namePl: 'podciąganie', researchStatus: 'done' });
    const r = await researchExercise({ userId: 'u1', slug: 'podciaganie' });
    expect(r).toEqual({ status: 'skipped' });
    expect(searchMock).not.toHaveBeenCalled();
    expect(genMock).not.toHaveBeenCalled();
    expect(markVideoResearchStarted).not.toHaveBeenCalled();
    expect(markVideoResearched).not.toHaveBeenCalled();
  });

  it('lost atomic claim (concurrent job won) is skipped after the claim attempt', async () => {
    markVideoResearchStarted.mockResolvedValueOnce(false);
    const r = await researchExercise({ userId: 'u1', slug: 'podciaganie' });
    expect(r).toEqual({ status: 'skipped' });
    expect(markVideoResearchStarted).toHaveBeenCalledWith('podciaganie');
    expect(searchMock).not.toHaveBeenCalled();
    expect(genMock).not.toHaveBeenCalled();
    expect(markVideoResearched).not.toHaveBeenCalled();
  });

  it('walks to the second candidate when the first fails oEmbed', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown) => {
        const dead = String(input).includes(encodeURIComponent('watch?v=deadbeef000'));
        return dead
          ? { ok: false, status: 404 }
          : { ok: true, json: async () => ({ title: 'Good', author_name: 'Coach' }) };
      }),
    );
    searchMock.mockResolvedValueOnce([
      'https://www.youtube.com/watch?v=deadbeef000',
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    ]);
    genMock.mockResolvedValueOnce(
      streamOf('{"verdict":"match","confidence":0.9,"demo_start_sec":0,"video_shows":"demo"}'),
    );
    const r = await researchExercise({ userId: 'u1', slug: 'podciaganie' });
    expect(r.status).toBe('done');
    expect(markVideoResearched).toHaveBeenCalledWith(
      expect.objectContaining({
        video: expect.objectContaining({ url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' }),
      }),
    );
  });

  it('walks to the second candidate when the watch-gate refuses the first', async () => {
    searchMock.mockResolvedValueOnce([
      'https://www.youtube.com/watch?v=aaaaaaaaaaa',
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    ]);
    genMock
      .mockResolvedValueOnce(
        streamOf('{"verdict":"no_match","confidence":0.8,"demo_start_sec":0,"video_shows":"anatomy"}'),
      )
      .mockResolvedValueOnce(
        streamOf('{"verdict":"no_match","confidence":0.8,"demo_start_sec":0,"video_shows":"anatomy"}'),
      )
      .mockResolvedValueOnce(
        streamOf('{"verdict":"match","confidence":0.9,"demo_start_sec":0,"video_shows":"demo"}'),
      );
    const r = await researchExercise({ userId: 'u1', slug: 'podciaganie' });
    expect(r.status).toBe('done');
    // 2 refused windows + 1 matched window: refusal costs exactly 2 windows.
    expect(genMock).toHaveBeenCalledTimes(3);
    expect(markVideoResearched).toHaveBeenCalledWith(
      expect.objectContaining({
        video: expect.objectContaining({ url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' }),
      }),
    );
  });

  it('retries with the stripped query, then the English leg, when earlier searches yield nothing', async () => {
    getVideoBySlug.mockResolvedValue(pendingRow('uginanie ramion z hantlami (hammer curls)', 'uginanie'));
    searchMock
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce(['https://www.youtube.com/watch?v=dQw4w9WgXcQ']);
    genMock.mockResolvedValueOnce(
      streamOf('{"verdict":"match","confidence":0.9,"demo_start_sec":0,"video_shows":"demo"}'),
    );
    const r = await researchExercise({ userId: 'u1', slug: 'uginanie' });
    expect(r.status).toBe('done');
    expect(searchMock).toHaveBeenCalledTimes(3);
  });

  it('does not re-gate a video returned by two query variants', async () => {
    getVideoBySlug.mockResolvedValue(pendingRow('uginanie ramion z hantlami (hammer curls)', 'uginanie'));
    searchMock
      // full name and stripped name return the SAME video in different URL shapes —
      // dedup is by video id, not raw URL.
      .mockResolvedValueOnce(['https://www.youtube.com/watch?v=dQw4w9WgXcQ'])
      .mockResolvedValueOnce(['https://youtu.be/dQw4w9WgXcQ'])
      .mockResolvedValueOnce([]);
    genMock
      .mockResolvedValueOnce(
        streamOf('{"verdict":"no_match","confidence":0.8,"demo_start_sec":0,"video_shows":"x"}'),
      )
      .mockResolvedValueOnce(
        streamOf('{"verdict":"no_match","confidence":0.8,"demo_start_sec":0,"video_shows":"x"}'),
      );
    const r = await researchExercise({ userId: 'u1', slug: 'uginanie' });
    expect(r.status).toBe('no_video');
    // 2 watch windows for the single distinct candidate — no re-watch.
    expect(genMock).toHaveBeenCalledTimes(2);
  });

  it('stops after 6 gated candidates across queries (global budget)', async () => {
    getVideoBySlug.mockResolvedValue(pendingRow('uginanie ramion z hantlami (hammer curls)', 'uginanie'));
    const oembedMock = vi.fn(async () => ({ ok: false, status: 404 }));
    vi.stubGlobal('fetch', oembedMock);
    searchMock
      .mockResolvedValueOnce([
        'https://www.youtube.com/watch?v=aaaaaaaaaaa',
        'https://www.youtube.com/watch?v=bbbbbbbbbbb',
        'https://www.youtube.com/watch?v=ccccccccccc',
      ])
      .mockResolvedValueOnce([
        'https://www.youtube.com/watch?v=ddddddddddd',
        'https://www.youtube.com/watch?v=eeeeeeeeeee',
        'https://www.youtube.com/watch?v=fffffffffff',
      ])
      .mockResolvedValueOnce(['https://www.youtube.com/watch?v=ggggggggggg']);
    const r = await researchExercise({ userId: 'u1', slug: 'uginanie' });
    expect(r.status).toBe('no_video');
    // Budget hits 6 at the end of query 2 → query 3 never searched, candidate 7 never gated.
    expect(oembedMock).toHaveBeenCalledTimes(6);
    expect(searchMock).toHaveBeenCalledTimes(2);
  });

  it('budget holds exactly at 6 when dedup shrinks an earlier query', async () => {
    getVideoBySlug.mockResolvedValue(pendingRow('uginanie ramion z hantlami (hammer curls)', 'uginanie'));
    const oembedMock = vi.fn(async () => ({ ok: false, status: 404 }));
    vi.stubGlobal('fetch', oembedMock);
    searchMock
      .mockResolvedValueOnce([
        'https://www.youtube.com/watch?v=aaaaaaaaaaa',
        'https://www.youtube.com/watch?v=bbbbbbbbbbb',
        'https://www.youtube.com/watch?v=ccccccccccc',
      ])
      // query 2: two dupes of query 1 + one fresh → gated only reaches 4 here,
      // so the query-3 boundary check passes and the exact ceiling must kick in.
      .mockResolvedValueOnce([
        'https://youtu.be/aaaaaaaaaaa',
        'https://youtu.be/bbbbbbbbbbb',
        'https://www.youtube.com/watch?v=ddddddddddd',
      ])
      .mockResolvedValueOnce([
        'https://www.youtube.com/watch?v=eeeeeeeeeee',
        'https://www.youtube.com/watch?v=fffffffffff',
        'https://www.youtube.com/watch?v=ggggggggggg',
      ]);
    const r = await researchExercise({ userId: 'u1', slug: 'uginanie' });
    expect(r.status).toBe('no_video');
    // a,b,c,d gated in queries 1-2; e,f exhaust the budget in query 3; g never gated.
    expect(oembedMock).toHaveBeenCalledTimes(6);
    expect(searchMock).toHaveBeenCalledTimes(3);
  });

  it('malformed watch JSON is treated as no_match for that window', async () => {
    searchMock.mockResolvedValueOnce(['https://youtu.be/dQw4w9WgXcQ']);
    genMock
      .mockResolvedValueOnce(streamOf('not json at all'))
      .mockResolvedValueOnce(
        streamOf('{"verdict":"match","confidence":0.9,"demo_start_sec":70,"video_shows":"demo"}'),
      )
      .mockResolvedValueOnce(streamOf('{"performing_now":true,"seen":"demo"}'));
    await researchExercise({ userId: 'u1', slug: 'podciaganie' });
    expect(markVideoResearched).toHaveBeenCalledWith(
      expect.objectContaining({ video: expect.objectContaining({ demoStartSec: 70 }) }),
    );
  });
});
