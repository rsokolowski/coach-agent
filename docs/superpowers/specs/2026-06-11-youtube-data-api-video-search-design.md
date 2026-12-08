# YouTube Data API as the video-research candidate source — design

Date: 2026-06-11. Follow-up to second-playtest feedback item 3
(`docs/superpowers/feedback/2026-06-11-second-playtest.md`): after the
multi-candidate pipeline shipped, hit rate moved 3/8 → 4/8 and every remaining
miss was Gemini grounded search **hallucinating video IDs wholesale**
(`watch?v=NerdFitness`). Candidate redundancy is exhausted as a lever; the fix
is a candidate source that cannot hallucinate.

## Decision

Replace Gemini grounded search with YouTube Data API v3 `search.list` as the
**only** candidate source (user-chosen over hybrid/fallback variants). Search
results carry real video IDs by construction, which kills the dead-URL bucket
entirely and removes 1–2 grounded Gemini calls per exercise. The rest of the
pipeline is deliberately untouched: oEmbed existence check, 60s low-res
watch-gate (+60–180s retry window), confirm-gated `demo_start_sec`, status
guard, reconciler queue.

oEmbed is **kept** even though search now returns real IDs: it is free, fast,
double-checks embeddability/availability, and remains the source of the
title/author we store (search snippets are HTML-escaped and redundant).

## New module: `src/server/video/youtube-search.ts`

```ts
searchYoutubeVideos(query: string, opts?: {
  maxResults?: number;        // default 3
  relevanceLanguage?: string; // 'pl' | 'en'
}): Promise<string[]>         // canonical https://www.youtube.com/watch?v=<id> URLs
```

- Plain `fetch` to `https://www.googleapis.com/youtube/v3/search` with
  `part=snippet&type=video&videoEmbeddable=true&q=...&maxResults=...&relevanceLanguage=...&key=$YOUTUBE_API_KEY`.
- Builds URLs from `items[].id.videoId` — never from free text.
- **Error policy: throw, don't verdict.** Missing `YOUTUBE_API_KEY`, non-200
  (incl. 403 `quotaExceeded`), or malformed JSON → `log.error` + throw. A throw
  leaves the exercise row `pending`; the existing reconciler retry → `failed`
  path absorbs config/quota problems without crashing the runner. Infrastructure
  failures must never produce a false-definitive `no_video`.

## Pipeline changes: `src/server/exercises/research.ts`

- `findVideoCandidates(userId, query)` → thin wrapper over
  `searchYoutubeVideos` (no LLM call). The `grounded` option of
  `generateOnceText` becomes dead code and is removed.
- `searchQueriesFor(name)` gains a **third leg** — the parenthetical content as
  its own English query:
  `"Uginanie ramion z hantlami chwytem młotkowym (Hammer Curls)"` →
  `["<full>", "Uginanie ramion z hantlami chwytem młotkowym", "Hammer Curls"]`.
  Queries are now literal keyword search, so the English canonical name must be
  a standalone query, not a hint inside a prose prompt. Polish legs pass
  `relevanceLanguage=pl`, the English leg `en`. Degenerate cases (no
  parenthetical, empty inner text) collapse to the existing 1–2 variants.
- Caps: `maxResults=3` per query; cross-query dedup by video ID stays; new
  **global budget of 6 unique watch-gated candidates per exercise** (counted
  when a candidate enters the gate, i.e. passes dedup). Worst case stays 12
  watch windows — the same Gemini cost ceiling as today — while searches drop
  from Gemini calls to ~free API units.

## Ops

- New env var `YOUTUBE_API_KEY`: add to `.env.example` and compose
  `environment:` passthrough. Real value in `.env.local`.
- User setup (one-time, manual): Google Cloud console → enable
  **YouTube Data API v3** → create an API key → restrict it to that API.
- Quota: 10,000 free units/day; `search.list` = 100 units → worst case 3
  searches/exercise → ~33 exercises/day. Ample for n=1.
- The e2e stack has no key: research jobs there fail softly
  (logged throw → pending → reconciler → `failed`), never crash the runner,
  and no e2e assertion touches research output.

## Rollout

- New script `scripts/requeue-no-video.ts` (one-off chosen over a
  pipeline-version column): resets `no_video` rows to `pending`,
  `research_attempts=0`, backdated `updated_at` so the reconciler sweeps them
  immediately. Run once after deploy; smoke-test the 4 current misses against
  real Gemini.

## Testing

- `tests/server/video/youtube-search.test.ts` with stubbed `fetch`: request
  URL construction (params, key, language), `items[].id.videoId` → canonical
  URL mapping, throw on missing key / non-200 / malformed body.
- `searchQueriesFor`: third-variant cases incl. degenerate names.
- `tests/server/exercises/research.test.ts`: candidate source rewired from the
  grounded genMock to the fetch stub; walk/dedup/budget behavior re-pinned.
- No real network in tests (project rule 9).
