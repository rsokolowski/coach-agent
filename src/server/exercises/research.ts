import { MediaResolution, ThinkingLevel as SdkThinkingLevel, type Part } from '@google/genai';
import { generateAgentStream, researchModelId } from '@/server/llm/gemini';
import { recordLlmCall } from '@/server/llm/cost';
import { withRetry, isTransientLlmError } from '@/server/llm/retry';
import {
  fetchYoutubeOembed,
  youtubeVideoId,
  type OembedInfo,
} from '@/server/video/validate';
import { searchYoutubeVideos } from '@/server/video/youtube-search';
import {
  getVideoBySlug,
  markVideoResearched,
  markVideoResearchStarted,
  type ExerciseVideo,
} from '@/server/exercises/store';
import { log } from '@/server/log';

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

// Per-call retry for the watch-gate. Gemini returns short-lived 5xx/429s (and dropped
// connections) on the video-watching calls; without a retry a single blip aborted the
// whole run and (after 3 such runs) permanently poisoned the slug to 'failed'. Read at
// call-time so a stray non-numeric env value can't NaN-poison the policy, and so tests can
// stub the backoff to zero. baseMs defaults to 500ms with exponential backoff.
const envInt = (name: string, fallback: number): number => {
  const n = Number(process.env[name]);
  return Number.isFinite(n) ? n : fallback;
};
const RETRY_BASE_MS = () => envInt('EXERCISE_RESEARCH_RETRY_BASE_MS', 500);
const RETRIES = () => envInt('EXERCISE_RESEARCH_RETRIES', 3);

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// Consume the (mockable) stream wrapper into text + record cost. Thinking is set to
// minimal: these are classification calls, not coaching. Transient Gemini errors are
// retried in-call; a non-transient error (or a transient one that outlives the retries)
// propagates to the per-candidate isolation in researchExercise.
async function generateOnceText(
  userId: string,
  parts: Part[],
  opts?: { lowRes?: boolean },
): Promise<string> {
  return withRetry(
    async () => {
      const stream = await generateAgentStream({
        model: researchModelId(),
        contents: [{ role: 'user', parts }],
        config: {
          ...(opts?.lowRes ? { mediaResolution: MediaResolution.MEDIA_RESOLUTION_LOW } : {}),
          thinkingConfig: { thinkingLevel: SdkThinkingLevel.MINIMAL },
        },
      });
      let text = '';
      let usage = { promptTokenCount: 0, candidatesTokenCount: 0, cachedContentTokenCount: 0 };
      for await (const chunk of stream as AsyncIterable<{
        candidates?: { content?: { parts?: { text?: string; thought?: boolean }[] } }[];
        usageMetadata?: {
          promptTokenCount?: number;
          candidatesTokenCount?: number;
          cachedContentTokenCount?: number;
        };
      }>) {
        for (const part of chunk.candidates?.[0]?.content?.parts ?? []) {
          if (!part.thought && part.text) text += part.text;
        }
        if (chunk.usageMetadata) {
          usage = {
            promptTokenCount: chunk.usageMetadata.promptTokenCount ?? usage.promptTokenCount,
            candidatesTokenCount:
              chunk.usageMetadata.candidatesTokenCount ?? usage.candidatesTokenCount,
            cachedContentTokenCount:
              chunk.usageMetadata.cachedContentTokenCount ?? usage.cachedContentTokenCount,
          };
        }
      }
      await recordLlmCall({
        userId,
        model: researchModelId(),
        inTokens: usage.promptTokenCount,
        outTokens: usage.candidatesTokenCount,
        cachedInTokens: usage.cachedContentTokenCount,
        source: 'exercise_research',
      });
      return text;
    },
    {
      retries: RETRIES(),
      baseMs: RETRY_BASE_MS(),
      isRetryable: isTransientLlmError,
      onRetry: (err, attempt, delayMs) =>
        log.warn(
          { attempt, delayMs, err: errMsg(err) },
          'exercise research: transient Gemini error, retrying watch-gate call',
        ),
    },
  );
}

function parseJson<T>(text: string): T | null {
  // Models sometimes wrap JSON in a fence and/or surround it with prose. Strip all
  // fences globally, then extract the JSON object. This is the parser the experiments
  // measured "0 parse errors" through (jsonObj() in scripts/video-verify-experiment.ts);
  // a position-0-only strip nulls a "Here is the JSON: ```json...```" preamble.
  const cleaned = text.replace(/```json\s*/gi, '').replace(/```/g, '').trim();
  const m = cleaned.match(/\{[\s\S]*\}/);
  if (!m) return null;
  try {
    return JSON.parse(m[0]) as T;
  } catch {
    return null;
  }
}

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

const MAX_CANDIDATES_PER_QUERY = 3;
// Global budget: at most 6 unique candidates enter the gates per exercise, across all
// query variants (counted after dedup). Worst case stays 12 watch windows — the same
// Gemini cost ceiling as the previous pipeline.
const MAX_GATED_CANDIDATES = 6;

type WatchVerdict = {
  verdict: 'match' | 'partial' | 'no_match';
  confidence: number;
  demo_start_sec: number;
  video_shows: string;
};

async function watchWindow(
  userId: string,
  exerciseName: string,
  url: string,
  startSec: number,
  endSec: number,
): Promise<WatchVerdict | null> {
  const text = await generateOnceText(
    userId,
    [
      {
        fileData: { fileUri: url, mimeType: 'video/*' },
        videoMetadata: { startOffset: `${startSec}s`, endOffset: `${endSec}s` },
      },
      {
        text:
          `Watch this video and judge whether it demonstrates/teaches the exercise ` +
          `"${exerciseName}" well enough for a beginner to learn proper technique.\n\n` +
          `Timestamps must be ABSOLUTE video time as shown on the YouTube progress bar ` +
          `(from the very start of the full video), NOT relative to the clip you were given. ` +
          `demo_start_sec is the first moment the exercise is physically performed, in whole ` +
          `seconds; if it is never physically performed in this clip, set demo_start_sec=0.\n\n` +
          `Reply with STRICT JSON ONLY (no markdown, no prose), exactly this shape:\n` +
          `{"verdict":"match"|"partial"|"no_match","confidence":0..1,` +
          `"demo_start_sec":<int>,"video_shows":"<=20 words"}\n` +
          `"verdict" rule: "match" = the video clearly demonstrates/teaches THIS exercise — ` +
          `grip/stance/tempo/assistance variations of the same movement count as a match; ` +
          `"partial" = a different movement from the same family, or unclear; "no_match" = ` +
          `different content. "video_shows" = <=20 words describing what the video depicts.`,
      },
    ],
    { lowRes: true },
  );
  return parseJson<WatchVerdict>(text);
}

async function confirmTimestamp(
  userId: string,
  exerciseName: string,
  url: string,
  demoStartSec: number,
): Promise<boolean> {
  const text = await generateOnceText(
    userId,
    [
      {
        fileData: { fileUri: url, mimeType: 'video/*' },
        videoMetadata: {
          startOffset: `${demoStartSec}s`,
          endOffset: `${demoStartSec + 15}s`,
        },
      },
      {
        text:
          `Is the exercise "${exerciseName}" being physically PERFORMED (a person actually ` +
          `doing the movement) at any point in THIS clip?\n\n` +
          `Reply with STRICT JSON ONLY (no markdown, no prose), exactly:\n` +
          `{"performing_now":true|false,"seen":"<=15 words"}`,
      },
    ],
    { lowRes: true },
  );
  const parsed = parseJson<{ performing_now: boolean }>(text);
  return parsed?.performing_now === true;
}

export async function researchExercise(args: {
  userId: string;
  slug: string;
}): Promise<{ status: 'done' | 'no_video' | 'skipped'; videoUrl?: string }> {
  const { userId, slug } = args;
  // Status guard: a duplicate job (reconciler re-enqueue while the runner is busy,
  // or a manual re-trigger) must not re-research an already-resolved row — doing so
  // could downgrade a 'done' video to 'no_video'.
  // Only 'pending' rows are eligible for (re)search.
  const row = await getVideoBySlug(slug);
  if (!row || row.researchStatus !== 'pending') {
    log.info({ slug, status: row?.researchStatus ?? 'missing' }, 'exercise research skipped (not pending)');
    return { status: 'skipped' };
  }
  const exerciseName = row.namePl; // YouTube search + watch-gate judging input
  // Atomic claim: bumps attempts only while still pending. Losing the claim means the
  // row was resolved between the read above and this UPDATE — skip, don't retry.
  const claimed = await markVideoResearchStarted(slug);
  if (!claimed) {
    log.info({ slug }, 'exercise research skipped (lost claim)');
    return { status: 'skipped' };
  }

  let accepted: { url: string; oembed: OembedInfo; verdict: WatchVerdict } | null = null;
  // How many candidates we managed to actually watch (Gemini returned a response — match,
  // refusal, or even unparseable). Distinguishes "looked and found nothing" (record the
  // near-terminal 'no_video') from "couldn't look at all" (a likely outage — throw so the
  // row stays 'pending' for the reconciler). The error from the last un-watchable candidate
  // is what we rethrow in that case, for a useful job-failure message.
  let cleanVerdicts = 0;
  let lastCandidateError: unknown = null;
  // Overlapping query variants often return the same video — never pay the gates twice.
  // Keyed by video id as defense in depth: today every URL is canonical-by-construction
  // from youtube-search.ts, but the dedup must not silently break if that shape changes.
  const seen = new Set<string>();

  let gated = 0;
  outer: for (const sq of searchQueriesFor(exerciseName)) {
    // Already exhausted at the query boundary: skip the 100-quota-unit search too.
    if (gated >= MAX_GATED_CANDIDATES) {
      log.info({ slug, gated, source: 'boundary' }, 'exercise research: candidate budget exhausted');
      break;
    }
    const candidates = await searchYoutubeVideos(sq.query, {
      maxResults: MAX_CANDIDATES_PER_QUERY,
      relevanceLanguage: sq.lang,
    });
    if (candidates.length === 0) {
      log.info(
        { slug, query: sq.query },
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
        log.info({ slug, gated, source: 'mid_query' }, 'exercise research: candidate budget exhausted');
        break outer;
      }
      gated += 1;
      const oembed = await fetchYoutubeOembed(url);
      if (!oembed) {
        log.info({ slug, url }, 'exercise research: candidate failed oEmbed');
        continue;
      }
      // Watch-gate: first 60s; talking intros cause false negatives, so retry 60-180s.
      // The watch calls retry transient errors in-call; if a candidate STILL throws (a
      // persistent blip, or a deterministic error on that specific video — region-locked,
      // age-gated, a bad request), isolate it: skip and move on rather than discarding the
      // other candidates. Only a run where NO candidate could be watched is treated as a
      // likely outage (rethrown below).
      let first: WatchVerdict | null = null;
      let verdict: WatchVerdict | null = null;
      try {
        first = await watchWindow(userId, exerciseName, url, 0, 60);
        // Gemini responded for this candidate (match, refusal, or unparseable) — count it as
        // a clean watch now, so a later throw on the optional second window doesn't make the
        // candidate look un-watchable and skew the terminal decision toward retry.
        cleanVerdicts += 1;
        verdict = first;
        if (!verdict || verdict.verdict !== 'match') {
          verdict = await watchWindow(userId, exerciseName, url, 60, 180);
        }
      } catch (err) {
        lastCandidateError = err;
        log.warn(
          { slug, url, err: errMsg(err), transient: isTransientLlmError(err) },
          'exercise research: watch-gate errored after retries, skipping candidate',
        );
        continue;
      }
      if (!verdict || verdict.verdict !== 'match') {
        // Logged at warn: refusals are the main thing to diagnose ("why no video for X?").
        log.warn(
          {
            slug,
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
        { slug, query: sq.query },
        'exercise research: all candidates already gated under an earlier query',
      );
    }
  }

  if (!accepted) {
    if (cleanVerdicts === 0 && lastCandidateError !== null) {
      // We had candidates but couldn't watch a single one — every gated candidate errored,
      // which looks like a Gemini outage. Rethrow so the job fails, the row stays 'pending',
      // and the reconciler retries (then 'failed' → resurrectFailedVideos revives it). Do
      // NOT record 'no_video' here — that near-terminal state would lie. (A run that DID
      // watch ≥1 candidate and found no match, or found no candidates at all, falls through
      // to the genuine 'no_video' below.)
      throw lastCandidateError;
    }
    await markVideoResearched({ slug, video: null });
    return { status: 'no_video' };
  }

  const { url, oembed, verdict } = accepted;

  const candidateStart =
    Number.isInteger(verdict.demo_start_sec) && verdict.demo_start_sec > 0
      ? verdict.demo_start_sec
      : 0;
  // An error confirming the timestamp must not throw away an already-accepted, validated
  // match — the video is good; only its precise start is in doubt. Any failure here falls
  // back to demoStartSec 0 (still fully usable).
  let confirmed = false;
  if (candidateStart > 0) {
    try {
      confirmed = await confirmTimestamp(userId, exerciseName, url, candidateStart);
    } catch (err) {
      log.warn(
        { slug, url, err: errMsg(err) },
        'exercise research: timestamp confirm errored, storing without precise start',
      );
    }
  }

  const video: ExerciseVideo = {
    url,
    title: oembed.title,
    author: oembed.authorName,
    demoStartSec: confirmed ? candidateStart : 0,
  };
  await markVideoResearched({ slug, video });
  log.info({ slug, url, demoStartSec: video.demoStartSec }, 'exercise researched');
  return { status: 'done', videoUrl: url };
}
