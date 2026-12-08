# YouTube Data API Video Search Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace Gemini grounded search with YouTube Data API v3 `search.list` as the only candidate source in the exercise-video research pipeline.

**Architecture:** A new fetch-based module `src/server/video/youtube-search.ts` returns canonical watch URLs built from real `items[].id.videoId` (cannot hallucinate). `research.ts` walks language-tagged query variants (Polish full/stripped + English parenthetical) through the unchanged oEmbed + watch-gate + confirm pipeline, with a global budget of 6 unique gated candidates. Infrastructure failures throw (row stays `pending`, reconciler owns retry); they never produce a false `no_video`.

**Tech Stack:** TypeScript (strict), plain `fetch`, Vitest (all mocked, no network), pg for the one-off requeue script.

**Spec:** `docs/superpowers/specs/2026-06-11-youtube-data-api-video-search-design.md`

**Conventions that bite:** tests are host-side with `globals: false`; `.gitignore` swallows `.env.example` (use `git add -f`); commits use scoped prefixes, imperative mood, no emoji.

---

## File map

- Create: `src/server/video/youtube-search.ts` — Data API search, error policy
- Create: `tests/server/video/youtube-search.test.ts`
- Create: `scripts/requeue-no-video.ts` — one-off rollout script
- Modify: `src/server/exercises/research.ts` — query variants with language tags, candidate walk rewired, grounded option removed, header comment rewritten
- Modify: `tests/server/exercises/research.test.ts` — candidate source mocked at the module boundary
- Modify: `.env.example` — `YOUTUBE_API_KEY` entry (compose needs NO change: `env_file: .env.local` already passes it through on container recreate)

`extractAllowedVideoUrls` in `src/server/video/validate.ts` stays (used by `scripts/video-link-experiment.ts`); nothing else in `src/` uses it after this change — that is expected and fine.

---

### Task 1: `searchYoutubeVideos` module

**Files:**
- Create: `src/server/video/youtube-search.ts`
- Test: `tests/server/video/youtube-search.test.ts`

- [ ] **Step 1: Write the failing tests**

Create `tests/server/video/youtube-search.test.ts`:

```ts
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@/server/log', () => ({ log: { info: vi.fn(), error: vi.fn(), warn: vi.fn() } }));

import { searchYoutubeVideos, YoutubeSearchError } from '@/server/video/youtube-search';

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
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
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
    const url = new URL(String(fetchMock.mock.calls[0]?.[0]));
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
    const url = new URL(String(fetchMock.mock.calls[0]?.[0]));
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
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `pnpm test tests/server/video/youtube-search.test.ts`
Expected: FAIL — cannot resolve `@/server/video/youtube-search`.

- [ ] **Step 3: Implement the module**

Create `src/server/video/youtube-search.ts`:

```ts
import { log } from '@/server/log';

// YouTube Data API v3 search: the candidate source for the exercise-video research
// pipeline. URLs are built from items[].id.videoId, so they cannot be hallucinated —
// this is the whole point (grounded LLM search invented dead IDs; see the spec).
//
// Error policy: throw YoutubeSearchError on ANY infrastructure problem (missing key,
// non-200 incl. 403 quotaExceeded, malformed body, network failure). The caller leaves
// the exercise row 'pending' and the reconciler owns retry/failed — an infra failure
// must never become a definitive 'no_video' verdict.
//
// Quota: search.list costs 100 of the free 10,000 units/day → ~100 searches/day.

const SEARCH_ENDPOINT = 'https://www.googleapis.com/youtube/v3/search';
const VIDEO_ID_RE = /^[A-Za-z0-9_-]{6,20}$/;

export class YoutubeSearchError extends Error {}

export async function searchYoutubeVideos(
  query: string,
  opts?: { maxResults?: number; relevanceLanguage?: string },
): Promise<string[]> {
  const key = process.env.YOUTUBE_API_KEY;
  if (!key) throw new YoutubeSearchError('YOUTUBE_API_KEY is not configured');

  const params = new URLSearchParams({
    part: 'snippet',
    type: 'video',
    videoEmbeddable: 'true',
    maxResults: String(opts?.maxResults ?? 3),
    q: query,
    key,
  });
  if (opts?.relevanceLanguage) params.set('relevanceLanguage', opts.relevanceLanguage);

  let res: Awaited<ReturnType<typeof fetch>>;
  try {
    res = await fetch(`${SEARCH_ENDPOINT}?${params.toString()}`, {
      signal: AbortSignal.timeout(10_000),
    });
  } catch (err) {
    log.error({ query, err: String(err) }, 'youtube search: fetch failed');
    throw new YoutubeSearchError(`youtube search fetch failed: ${String(err)}`);
  }
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    log.error({ query, status: res.status, body: body.slice(0, 500) }, 'youtube search: non-200');
    throw new YoutubeSearchError(`youtube search returned ${res.status}`);
  }

  let json: { items?: { id?: { videoId?: string } }[] };
  try {
    json = (await res.json()) as typeof json;
  } catch (err) {
    log.error({ query, err: String(err) }, 'youtube search: malformed body');
    throw new YoutubeSearchError('youtube search returned malformed JSON');
  }

  return (json.items ?? [])
    .map((item) => item.id?.videoId)
    .filter((id): id is string => typeof id === 'string' && VIDEO_ID_RE.test(id))
    .map((id) => `https://www.youtube.com/watch?v=${id}`);
}
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `pnpm test tests/server/video/youtube-search.test.ts`
Expected: 9 passing.

- [ ] **Step 5: Type-check and commit**

```bash
pnpm exec tsc --noEmit
git add src/server/video/youtube-search.ts tests/server/video/youtube-search.test.ts
git commit -m "exercises: add YouTube Data API search module"
```

---

### Task 2: language-tagged query variants

**Files:**
- Modify: `src/server/exercises/research.ts:96-101` (`searchQueriesFor`)
- Test: `tests/server/exercises/research.test.ts:23-41`

`searchQueriesFor` changes return type from `string[]` to `SearchQuery[]` with a language tag, and gains a third leg: the trailing parenthetical's inner text as a standalone English query. The Data API is literal keyword search, so "Hammer Curls" must be its own query, not a hint inside an LLM prompt.

- [ ] **Step 1: Rewrite the `searchQueriesFor` describe block**

Replace the `describe('searchQueriesFor', ...)` block in `tests/server/exercises/research.test.ts` (lines 23–41) with:

```ts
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
```

- [ ] **Step 2: Run to verify the new expectations fail**

Run: `pnpm test tests/server/exercises/research.test.ts -t searchQueriesFor`
Expected: FAIL — current implementation returns plain strings.

- [ ] **Step 3: Implement**

In `src/server/exercises/research.ts`, replace the `searchQueriesFor` function (and its comment) with:

```ts
// Query variants for literal keyword search. Agent-authored names are often
// "polish name (common/english name)": the full compound, the stripped Polish base,
// and the English parenthetical each get their own search, language-tagged so the
// Data API ranks results in the right locale. Exported for tests.
export type SearchQuery = { query: string; lang: 'pl' | 'en' };

export function searchQueriesFor(exerciseName: string): SearchQuery[] {
  const stripped = exerciseName.replace(/\s*\([^)]*\)\s*$/, '').trim();
  if (!stripped || stripped === exerciseName) return [{ query: exerciseName, lang: 'pl' }];
  const out: SearchQuery[] = [
    { query: exerciseName, lang: 'pl' },
    { query: stripped, lang: 'pl' },
  ];
  const inner = /\(([^)]+)\)\s*$/.exec(exerciseName)?.[1]?.trim() ?? '';
  if (inner && inner.toLowerCase() !== stripped.toLowerCase()) {
    out.push({ query: inner, lang: 'en' });
  }
  return out;
}
```

The call site (`for (const query of searchQueriesFor(exerciseName))`) breaks type-check now; Task 3 fixes it. To keep this task green on its own, run only the unit target in Step 4 and commit Tasks 2+3 together — OR (preferred) do Step 4 below and proceed straight into Task 3 before committing. **Preferred: Tasks 2 and 3 are one commit**; the checkbox split exists for review clarity.

- [ ] **Step 4: Run to verify the searchQueriesFor tests pass**

Run: `pnpm test tests/server/exercises/research.test.ts -t searchQueriesFor`
Expected: 4 passing (other tests in the file may fail until Task 3 — that's expected).

---

### Task 3: rewire the candidate walk in `researchExercise`

**Files:**
- Modify: `src/server/exercises/research.ts` (header comment, imports, `generateOnceText`, `findVideoCandidates`, `researchExercise` loop)
- Test: `tests/server/exercises/research.test.ts` (candidate source mocked at the module boundary)

- [ ] **Step 1: Rewrite the research tests**

In `tests/server/exercises/research.test.ts`:

1. Add the youtube-search mock after the existing `vi.mock` blocks (before the import from research):

```ts
const searchMock = vi.fn();
vi.mock('@/server/video/youtube-search', () => ({
  searchYoutubeVideos: (...a: unknown[]) => searchMock(...a),
  YoutubeSearchError: class YoutubeSearchError extends Error {},
}));
```

2. In `beforeEach`, add a default: `searchMock.mockResolvedValue([]);` (after `vi.clearAllMocks()`).

3. Rewrite the `describe('researchExercise', ...)` block. Every former "search call" moves from `genMock` (a `streamOf(urls)` response) to `searchMock` (a resolved `string[]`); `genMock` now serves ONLY watch windows and confirm calls. Full replacement block:

```ts
describe('researchExercise', () => {
  it('happy path: search → watch match → confirm → stores video with timestamp', async () => {
    searchMock.mockResolvedValueOnce(['https://www.youtube.com/watch?v=dQw4w9WgXcQ']);
    genMock
      .mockResolvedValueOnce(
        streamOf('{"verdict":"match","confidence":0.9,"demo_start_sec":42,"video_shows":"demo"}'),
      )
      .mockResolvedValueOnce(streamOf('{"performing_now":true,"seen":"the exercise"}'));
    await researchExercise({ userId: 'u1', exerciseName: 'podciąganie' });
    expect(markResearched).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'u1',
        name: 'podciąganie',
        video: expect.objectContaining({
          url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
          demoStartSec: 42,
        }),
      }),
    );
  });

  it('passes the query and language tag through to the search module', async () => {
    searchMock.mockResolvedValue([]);
    await researchExercise({
      userId: 'u1',
      exerciseName: 'uginanie ramion z hantlami (hammer curls)',
    });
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
    expect(markResearched).toHaveBeenCalledWith(expect.objectContaining({ video: null }));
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
    await researchExercise({ userId: 'u1', exerciseName: 'podciąganie' });
    expect(markResearched).toHaveBeenCalledWith(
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
    await researchExercise({ userId: 'u1', exerciseName: 'podciąganie' });
    expect(markResearched).toHaveBeenCalledWith(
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
    await researchExercise({ userId: 'u1', exerciseName: 'podciąganie' });
    // 2 windows + 1 confirm — searches are no longer LLM calls.
    expect(genMock).toHaveBeenCalledTimes(3);
    expect(markResearched).toHaveBeenCalledWith(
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
    await researchExercise({ userId: 'u1', exerciseName: 'podciąganie' });
    expect(markResearched).toHaveBeenCalledWith(expect.objectContaining({ video: null }));
  });

  it('no URL found by any search → no_video, no LLM calls at all', async () => {
    searchMock.mockResolvedValue([]);
    await researchExercise({ userId: 'u1', exerciseName: 'trucht' });
    expect(genMock).not.toHaveBeenCalled();
    expect(markResearched).toHaveBeenCalledWith(expect.objectContaining({ video: null }));
  });

  it('dead oEmbed (404) → no_video, no watch calls', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 404 })));
    searchMock.mockResolvedValueOnce(['https://youtu.be/dQw4w9WgXcQ']);
    await researchExercise({ userId: 'u1', exerciseName: 'podciąganie' });
    expect(genMock).not.toHaveBeenCalled();
    expect(markResearched).toHaveBeenCalledWith(expect.objectContaining({ video: null }));
  });

  it('search module throw propagates (caller owns retry) after marking attempt start', async () => {
    searchMock.mockRejectedValueOnce(new Error('youtube search returned 403'));
    await expect(
      researchExercise({ userId: 'u1', exerciseName: 'podciąganie' }),
    ).rejects.toThrow('403');
    expect(markResearchStarted).toHaveBeenCalled();
    expect(markResearched).not.toHaveBeenCalled();
  });

  it('watch-gate LLM throw propagates (caller owns retry)', async () => {
    searchMock.mockResolvedValueOnce(['https://youtu.be/dQw4w9WgXcQ']);
    genMock.mockRejectedValueOnce(new Error('rate limited'));
    await expect(
      researchExercise({ userId: 'u1', exerciseName: 'podciąganie' }),
    ).rejects.toThrow('rate limited');
    expect(markResearchStarted).toHaveBeenCalled();
    expect(markResearched).not.toHaveBeenCalled();
  });

  it('duplicate job on a done row is skipped: no search, no LLM calls', async () => {
    getExerciseStatus.mockResolvedValueOnce('done');
    const r = await researchExercise({ userId: 'u1', exerciseName: 'podciąganie' });
    expect(r).toEqual({ status: 'skipped' });
    expect(searchMock).not.toHaveBeenCalled();
    expect(genMock).not.toHaveBeenCalled();
    expect(markResearchStarted).not.toHaveBeenCalled();
    expect(markResearched).not.toHaveBeenCalled();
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
    const r = await researchExercise({ userId: 'u1', exerciseName: 'podciąganie' });
    expect(r.status).toBe('done');
    expect(markResearched).toHaveBeenCalledWith(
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
    const r = await researchExercise({ userId: 'u1', exerciseName: 'podciąganie' });
    expect(r.status).toBe('done');
    // 2 refused windows + 1 matched window: refusal costs exactly 2 windows.
    expect(genMock).toHaveBeenCalledTimes(3);
    expect(markResearched).toHaveBeenCalledWith(
      expect.objectContaining({
        video: expect.objectContaining({ url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' }),
      }),
    );
  });

  it('retries with the stripped query, then the English leg, when earlier searches yield nothing', async () => {
    searchMock
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce(['https://www.youtube.com/watch?v=dQw4w9WgXcQ']);
    genMock.mockResolvedValueOnce(
      streamOf('{"verdict":"match","confidence":0.9,"demo_start_sec":0,"video_shows":"demo"}'),
    );
    const r = await researchExercise({
      userId: 'u1',
      exerciseName: 'uginanie ramion z hantlami (hammer curls)',
    });
    expect(r.status).toBe('done');
    expect(searchMock).toHaveBeenCalledTimes(3);
  });

  it('does not re-gate a video returned by two query variants', async () => {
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
    const r = await researchExercise({
      userId: 'u1',
      exerciseName: 'uginanie ramion z hantlami (hammer curls)',
    });
    expect(r.status).toBe('no_video');
    // 2 watch windows for the single distinct candidate — no re-watch.
    expect(genMock).toHaveBeenCalledTimes(2);
  });

  it('stops after 6 gated candidates across queries (global budget)', async () => {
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
    const r = await researchExercise({
      userId: 'u1',
      exerciseName: 'uginanie ramion z hantlami (hammer curls)',
    });
    expect(r.status).toBe('no_video');
    // Budget hits 6 at the end of query 2 → query 3 never searched, candidate 7 never gated.
    expect(oembedMock).toHaveBeenCalledTimes(6);
    expect(searchMock).toHaveBeenCalledTimes(2);
  });

  it('malformed watch JSON is treated as no_match for that window', async () => {
    searchMock.mockResolvedValueOnce(['https://youtu.be/dQw4w9WgXcQ']);
    genMock
      .mockResolvedValueOnce(streamOf('not json at all'))
      .mockResolvedValueOnce(
        streamOf('{"verdict":"match","confidence":0.9,"demo_start_sec":70,"video_shows":"demo"}'),
      )
      .mockResolvedValueOnce(streamOf('{"performing_now":true,"seen":"demo"}'));
    await researchExercise({ userId: 'u1', exerciseName: 'podciąganie' });
    expect(markResearched).toHaveBeenCalledWith(
      expect.objectContaining({ video: expect.objectContaining({ demoStartSec: 70 }) }),
    );
  });
});
```

(The old "gates at most 3 candidates per query" test is superseded by the global-budget test: per-query capping now happens via `maxResults: 3` inside the search module, asserted in the pass-through test.)

- [ ] **Step 2: Run to verify the rewired tests fail**

Run: `pnpm test tests/server/exercises/research.test.ts`
Expected: FAIL — research.ts still calls the grounded LLM for candidates.

- [ ] **Step 3: Rewire `research.ts`**

In `src/server/exercises/research.ts`:

1. Replace the header comment (lines 17–24) with:

```ts
// Deterministic research pipeline (NOT an agent-loop run): YouTube Data API search
// finds candidate URLs (3 language-tagged query variants, real video IDs by
// construction — grounded LLM search hallucinated dead IDs, see the spec), a
// code-enforced oEmbed gate proves each exists, a cheap 60s low-res watch-gate proves
// one shows THIS exercise, and a confirm pass anchors the demo timestamp. Empirical
// basis: docs/experiments/2026-06-10-video-verification.md and
// 2026-06-10-video-timestamps.md; spec:
// docs/superpowers/specs/2026-06-11-youtube-data-api-video-search-design.md.
// Only `verdict=="match"` is acceptable; title-only judgments are NOT (they
// confidently pass real mismatches). Cost ≈ $0.02/exercise typical (1-2 windows);
// the hard bound is 3 API searches (100 quota units each) + 12 watch windows
// (6 gated candidates x 2 windows) when every candidate is refused.
```

2. Imports: drop `extractAllowedVideoUrls` from the validate import (keep `fetchYoutubeOembed`, `youtubeVideoId`, `OembedInfo`); add:

```ts
import { searchYoutubeVideos } from '@/server/video/youtube-search';
```

3. In `generateOnceText`, remove the `grounded` option entirely: the `opts` type becomes `{ lowRes?: boolean }` and the `...(opts?.grounded ? {...} : {})` spread is deleted (watch/confirm calls never passed it).

4. Delete the `findVideoCandidates` function and the `MAX_CANDIDATES_PER_QUERY` usage inside it. Keep the constant and add the budget next to it:

```ts
const MAX_CANDIDATES_PER_QUERY = 3;
// Global budget: at most 6 unique candidates enter the gates per exercise, across all
// query variants (counted after dedup). Worst case stays 12 watch windows — the same
// Gemini cost ceiling as the previous pipeline.
const MAX_GATED_CANDIDATES = 6;
```

5. Replace the query/candidate loop in `researchExercise` (the `for (const query of searchQueriesFor(exerciseName))` block) with:

```ts
  let gated = 0;
  outer: for (const sq of searchQueriesFor(exerciseName)) {
    // Already exhausted at the query boundary: skip the 100-quota-unit search too.
    if (gated >= MAX_GATED_CANDIDATES) {
      log.info({ userId, exerciseName, gated }, 'exercise research: candidate budget exhausted');
      break;
    }
    const candidates = await searchYoutubeVideos(sq.query, {
      maxResults: MAX_CANDIDATES_PER_QUERY,
      relevanceLanguage: sq.lang,
    });
    if (candidates.length === 0) {
      log.info(
        { userId, exerciseName, query: sq.query },
        'exercise research: no candidate URL from search',
      );
      continue;
    }
    let fresh = 0;
    for (const url of candidates) {
      const id = youtubeVideoId(url) ?? url;
      if (seen.has(id)) continue;
      seen.add(id);
      fresh += 1;
      // Exact ceiling: cross-query dedup can leave the boundary check under budget
      // while this query still has fresh candidates beyond it.
      if (gated >= MAX_GATED_CANDIDATES) {
        log.info({ userId, exerciseName, gated }, 'exercise research: candidate budget exhausted');
        break outer;
      }
      gated += 1;
      const oembed = await fetchYoutubeOembed(url);
      if (!oembed) {
        log.info({ userId, exerciseName, url }, 'exercise research: candidate failed oEmbed');
        continue;
      }
      // Watch-gate: first 60s; talking intros cause false negatives, so retry 60-180s.
      const first = await watchWindow(userId, exerciseName, url, 0, 60);
      let verdict = first;
      if (!verdict || verdict.verdict !== 'match') {
        verdict = await watchWindow(userId, exerciseName, url, 60, 180);
      }
      if (!verdict || verdict.verdict !== 'match') {
        // Logged at warn: refusals are the main thing to diagnose ("why no video for X?").
        log.warn(
          {
            userId,
            exerciseName,
            url,
            title: oembed.title,
            window1: first ? { verdict: first.verdict, shows: first.video_shows } : 'parse_failed',
            window2: verdict
              ? { verdict: verdict.verdict, shows: verdict.video_shows }
              : 'parse_failed',
          },
          'exercise research: watch-gate refused candidate',
        );
        continue;
      }
      accepted = { url, oembed, verdict };
      break outer;
    }
    if (fresh === 0) {
      // Without this, a query whose candidates were all gated under an earlier
      // variant leaves no trace in the logs at all.
      log.info(
        { userId, exerciseName, query: sq.query },
        'exercise research: all candidates already gated under an earlier query',
      );
    }
  }
```

Note the `accepted` break changes from `break` + `if (accepted) break` to a single labeled `break outer` — delete the old `if (accepted) break;` line after the inner loop.

Budget semantics: `gated` increments after dedup (a duplicate consumes no budget) and before oEmbed, matching the spec ("counted when a candidate enters the gate, i.e. passes dedup"). Two checks enforce it: the top-of-query-loop check skips a pointless search when already exhausted, and the in-loop check enforces the exact ceiling — cross-query dedup means exhaustion is NOT confined to query boundaries.

- [ ] **Step 4: Run the full unit suite + type-check + lint**

```bash
pnpm test
pnpm exec tsc --noEmit
pnpm lint
```

Expected: all green (≈305 tests + the new ones). If `extractAllowedVideoUrls` triggers an unused-import lint error in research.ts, the import removal in Step 3.2 was missed.

- [ ] **Step 5: Commit (Tasks 2+3 together)**

```bash
git add src/server/exercises/research.ts tests/server/exercises/research.test.ts
git commit -m "exercises: source video candidates from YouTube Data API search"
```

---

### Task 4: env template + requeue script

**Files:**
- Modify: `.env.example` (gitignored by `.env*` — must `git add -f`)
- Create: `scripts/requeue-no-video.ts`

- [ ] **Step 1: Add the env entry**

Append to `.env.example` (after the `LLM_MOCK_DELAY_MS` line):

```
# YouTube Data API v3 key for exercise-video research (search.list = 100 of the free
# 10,000 daily quota units). Cloud console: enable "YouTube Data API v3", create an
# API key, restrict it to that API. Missing key => research jobs fail (logged), the
# app itself is unaffected.
YOUTUBE_API_KEY=
```

No compose change: `compose.dev.yml` uses `env_file: .env.local`, so the key reaches the container on the next recreate.

- [ ] **Step 2: Write the requeue script**

Create `scripts/requeue-no-video.ts`:

```ts
import 'dotenv/config';
import { Pool } from 'pg';

// One-off rollout helper (spec: "Rollout"): give definitive no_video rows another
// shot after a pipeline improvement. updated_at is backdated past the reconciler's
// 5-minute staleness window so the next sweep picks them up immediately.
async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is required');
  const pool = new Pool({ connectionString: url, max: 1 });
  const res = await pool.query(
    `UPDATE exercises
     SET research_status = 'pending', research_attempts = 0,
         updated_at = now() - interval '10 minutes'
     WHERE research_status = 'no_video'
     RETURNING user_id, name`,
  );
  console.log(`re-queued ${res.rowCount ?? 0} exercises`);
  for (const row of res.rows) console.log(`- ${row.name} (user ${row.user_id})`);
  await pool.end();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
```

No unit test: it's an ops script with no logic to get wrong, same precedent as `scripts/migrate.ts`. Like migrate.ts it reads `.env` not `.env.local`, so pass `DATABASE_URL` explicitly when running from the host (exact command in Task 5).

- [ ] **Step 3: Type-check and commit**

```bash
pnpm exec tsc --noEmit
git add -f .env.example
git add scripts/requeue-no-video.ts
git commit -m "exercises: requeue script for no_video rows + YOUTUBE_API_KEY env template"
```

---

### Task 5: rollout + live smoke test (controller task — real Gemini, real YouTube quota)

**Files:** none (operational). Prereqs: `.env.local` has `YOUTUBE_API_KEY` (already verified present) and `LLM_MOCK=false`.

- [ ] **Step 1: Recreate the app container so it picks up the key**

```bash
docker compose -f <repo>/compose.dev.yml up -d app
docker compose -f <repo>/compose.dev.yml exec -T app sh -c 'test -n "$YOUTUBE_API_KEY" && echo key-present'
```

Expected: `key-present`. (`docker compose restart` would NOT re-read env_file — known gotcha.)

- [ ] **Step 2: Re-queue the no_video rows**

```bash
DATABASE_URL=postgres://app:dev@localhost:15432/fitness pnpm exec tsx scripts/requeue-no-video.ts
```

Expected: `re-queued 4 exercises` (the current misses) + their names.

- [ ] **Step 3: Wait for the reconciler sweep, watch the logs**

```bash
docker compose -f <repo>/compose.dev.yml logs -f app | grep -i "exercise research\|exercise researched\|youtube search"
```

The reconciler runs on its periodic sweep; rows were backdated so the next sweep takes them. Budget ~5–10 minutes. Each exercise should show search → (oEmbed) → watch-gate lines ending in `exercise researched` (done) or a refusal trail (honest no_video).

- [ ] **Step 4: Verify results in the DB**

```bash
docker compose -f <repo>/compose.dev.yml exec -T db psql -U app -d fitness -c "SELECT name, research_status, video_url IS NOT NULL AS has_video, research_attempts FROM exercises ORDER BY name;"
```

Expected: hit rate strictly better than 4/8; any remaining `no_video` rows should show watch-gate refusals (content judgment) in the logs, NOT oEmbed failures (dead IDs are impossible now — an oEmbed failure spike would mean a bug).

- [ ] **Step 5: Update docs and close out**

- `docs/superpowers/feedback/2026-06-11-second-playtest.md` item 3 triage: append the option-(c) outcome with the new hit rate and commit SHAs.
- `CLAUDE.md` "Where things live": extend the `video/validate.ts` line to mention `video/youtube-search.ts` (Data API candidate source).

```bash
git add docs/superpowers/feedback/2026-06-11-second-playtest.md CLAUDE.md
git commit -m "docs: record YouTube Data API rollout outcome"
```

---

## Verification summary

- Unit: `pnpm test` (all mocked, no network — project rule 9), `pnpm exec tsc --noEmit`, `pnpm lint`.
- e2e: NOT run for this change — no UI, route, or chat-flow changes; the research pipeline is background-only and unasserted in `e2e/walkthrough.spec.ts`, and the e2e stack legitimately runs without a YouTube key (research jobs there fail softly by design).
- Integration: Task 5 live smoke test against real Gemini + real YouTube quota.
