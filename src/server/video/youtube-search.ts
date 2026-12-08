import { log } from '@/server/log';
import { getConfig } from '@/server/config';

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
// Exactly 11 chars (stable since 2005). validate.ts deliberately keeps a looser
// {6,20} range because it parses IDs out of arbitrary LLM text; here the ID comes
// straight from the API, so strict length is safe and catches truncation.
const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;

export class YoutubeSearchError extends Error {}

// App-level daily search-unit budget. Each search.list costs ~100 of the shared free
// 10,000-unit/day quota; this process-wide counter degrades research to "no candidates"
// once the day's estimated spend reaches research.youtubeDailyUnitBudget (default 8000, leaving
// headroom under 10k). One greedy user can otherwise drain the quota for everyone. The day
// key is the Pacific calendar date — YouTube's quota resets at midnight PT — so the counter
// rolls over in lockstep with the real quota window. 0 disables the budget.
const SEARCH_UNIT_COST = 100;
const budget = { day: '', units: 0 };

function pacificDayKey(now = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

// Returns true and reserves SEARCH_UNIT_COST units when the search may proceed; false
// (no reservation) when the day's budget is exhausted. Rolls the counter on day change.
function reserveSearchUnits(): boolean {
  const limit = getConfig().research.youtubeDailyUnitBudget;
  if (limit <= 0) return true; // disabled
  const today = pacificDayKey();
  if (budget.day !== today) {
    budget.day = today;
    budget.units = 0;
  }
  if (budget.units + SEARCH_UNIT_COST > limit) return false;
  budget.units += SEARCH_UNIT_COST;
  return true;
}

// Test hook: reset the process-wide unit counter between cases.
export function __resetYoutubeUnitBudget(): void {
  budget.day = '';
  budget.units = 0;
}

if (!process.env.YOUTUBE_API_KEY) log.warn('YOUTUBE_API_KEY not set; exercise video research will fail');

export async function searchYoutubeVideos(
  query: string,
  opts?: { maxResults?: number; relevanceLanguage?: string },
): Promise<string[]> {
  // LLM_MOCK marks the whole stack as offline/test mode (see gemini.ts): never hit
  // the real Data API from e2e — research walks an empty candidate list instead.
  if (getConfig().llm.mock.enabled) return [];

  const key = process.env.YOUTUBE_API_KEY;
  if (!key) throw new YoutubeSearchError('YOUTUBE_API_KEY is not configured');

  // App-level quota guard at the actual search.list call site (every search path is
  // counted here). When the shared daily unit budget is spent, degrade to "no candidates"
  // — the same safe path the caller already takes when no key is configured. NOT an error:
  // the row resolves to 'no_video' rather than looping the reconciler against a dry quota.
  if (!reserveSearchUnits()) {
    log.warn({ query }, 'youtube search: daily unit budget exhausted, skipping search.list');
    return [];
  }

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

  let json: { items?: { id?: { videoId?: string } }[] } | null;
  try {
    json = (await res.json()) as typeof json;
  } catch (err) {
    log.error({ query, err: String(err) }, 'youtube search: malformed body');
    throw new YoutubeSearchError('youtube search returned malformed JSON');
  }

  if (json === null || (json.items !== undefined && !Array.isArray(json.items))) {
    log.error({ query }, 'youtube search: unexpected response shape');
    throw new YoutubeSearchError('youtube search returned unexpected response shape');
  }

  return (json.items ?? [])
    .map((item) => item.id?.videoId)
    .filter((id): id is string => typeof id === 'string' && VIDEO_ID_RE.test(id))
    .map((id) => `https://www.youtube.com/watch?v=${id}`);
}
