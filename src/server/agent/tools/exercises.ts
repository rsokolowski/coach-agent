import { Type, type Schema } from '@google/genai';
import { z } from 'zod';
import {
  getVideosBySlugs,
  getVideoByNamePl,
  normalizeExerciseName,
  type ExerciseVideoRow,
} from '@/server/exercises/store';
import { effectiveSlug } from '@/server/exercises/slug';
import { triggerOnDemandResearch } from '@/server/exercises/trigger';
import { isAllowedVideoUrl, youtubeVideoId } from '@/server/video/validate';
import type { ToolContext, ToolDef, InlineVideoRef } from '@/server/agent/types';

// Cap the batch so one tool call can't fan out into an unbounded number of poll reads /
// research jobs. The whole batch shares a single timeout window (below), so the cost is
// bounded by MAX_FETCH_EXERCISES reads per poll tick.
export const MAX_FETCH_EXERCISES = 8;

// NaN-guarded env getters, read at call-time so a stray non-numeric value can't poison the
// policy and tests can override per-run. Same envInt style as exercises/research.ts.
const envInt = (name: string, fallback: number): number => {
  const n = Number(process.env[name]);
  return Number.isFinite(n) ? n : fallback;
};
const FETCH_TIMEOUT_MS = () => envInt('EXERCISE_VIDEO_FETCH_TIMEOUT_MS', 15000);
const FETCH_POLL_MS = () => envInt('EXERCISE_VIDEO_FETCH_POLL_MS', 1000);

export const FetchExerciseVideosInputSchema = z
  .object({
    exercises: z
      .array(
        z
          .object({
            name: z.string().min(1).max(300),
            slug: z.string().max(100).optional(),
          })
          .strict(),
      )
      .min(1)
      .max(MAX_FETCH_EXERCISES),
  })
  .strict();

type ResultStatus = 'ready' | 'preparing' | 'unavailable';

// Each requested exercise, resolved to the slug we read the library under. namePl is the
// normalized Polish name (the research input + the embed caption). row tracks the latest
// read for status partitioning.
type Resolved = {
  name: string;
  slug: string;
  namePl: string;
  row: ExerciseVideoRow | null;
};

// The slug to research + poll under. When a row exists (even one found via the namePl
// fallback under a divergent agent-authored slug), use the ROW's canonical key — otherwise
// research/poll would key on the slugify(name) miss, inserting a duplicate row, enqueuing a
// second research job for the same movement, and polling a slug that never resolves.
function keySlug(r: Resolved): string {
  return r.row?.slug ?? r.slug;
}

function isHit(row: ExerciseVideoRow | null): boolean {
  return !!row && row.researchStatus === 'done' && row.videoUrl != null;
}

function isTerminalMiss(row: ExerciseVideoRow | null): boolean {
  return !!row && (row.researchStatus === 'no_video' || row.researchStatus === 'failed');
}

// A done hit with a usable, allowlisted URL → a server-authoritative embed object. Returns
// null when the row's URL fails re-validation (defense in depth — the pipeline already
// enforces the allowlist on write) so a tampered/legacy row can't embed. The video's `slug`
// is the ROW's canonical library key (it may differ from the requested slug when the row was
// found via the namePl fallback); namePl is the requested exercise's normalized Polish name.
function toInlineVideo(namePl: string, row: ExerciseVideoRow): InlineVideoRef | null {
  if (!row.videoUrl || !isAllowedVideoUrl(row.videoUrl)) return null;
  const videoId = youtubeVideoId(row.videoUrl);
  if (!videoId) return null;
  return {
    slug: row.slug,
    namePl,
    videoId,
    startSec: clampStartSec(row.demoStartSec),
    title: row.videoTitle ?? '',
    author: row.videoAuthor ?? '',
  };
}

// demoStartSec is clamped to [0, 28800) on write (sanitizeVideo), but re-clamp on read so a
// legacy / migration / hand-edited row can't push a negative or absurd offset into the embed
// `?start=` / deep-link `&t=` — mirrors the URL re-validation above (defense in depth).
function clampStartSec(sec: number): number {
  return Number.isInteger(sec) && sec >= 0 && sec < 28800 ? sec : 0;
}

export type FetchDeps = { now: () => number; sleep: (ms: number) => Promise<void> };

const defaultDeps: FetchDeps = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
};

export async function runFetchExerciseVideos(
  input: unknown,
  ctx: ToolContext,
  deps: FetchDeps = defaultDeps,
): Promise<{ videos: InlineVideoRef[]; results: Array<{ name: string; slug: string; status: ResultStatus }> }> {
  const parsed = FetchExerciseVideosInputSchema.parse(input);

  // Resolve each exercise to its slug + normalized name. Dedup the slugs for the batch read.
  const resolved: Resolved[] = parsed.exercises.map((e) => ({
    name: e.name,
    slug: effectiveSlug(e.slug, e.name),
    namePl: normalizeExerciseName(e.name),
    row: null,
  }));

  const slugs = [...new Set(resolved.map((r) => r.slug))].filter((s) => s.length > 0);
  const initial = await getVideosBySlugs(slugs);
  const bySlug = new Map(initial.map((row) => [row.slug, row]));
  for (const r of resolved) r.row = r.slug ? bySlug.get(r.slug) ?? null : null;
  // Name-only fallback: a row researched under an agent-authored English slug is unreachable
  // via slugify(name) but namePl preserves the Polish name. Only the slug-misses need it, and
  // they're independent reads — run them concurrently rather than serially per exercise.
  await Promise.all(
    resolved
      .filter((r) => !r.row)
      .map(async (r) => {
        r.row = await getVideoByNamePl(r.namePl);
      }),
  );

  // Researchable-misses = missing row OR still pending. Terminal-misses (no_video/failed)
  // are NOT re-researched on demand (bounds cost; the background sweep handles retries).
  const researchable = resolved.filter((r) => !isHit(r.row) && !isTerminalMiss(r.row));

  if (researchable.length > 0) {
    await triggerOnDemandResearch(
      ctx.userId,
      researchable.map((r) => ({ slug: keySlug(r), namePl: r.namePl })),
    );

    // Poll only the still-pending slugs, sharing ONE timeout window across the whole batch.
    // A non-positive interval would make `now() + interval <= deadline` stay true while
    // sleep(<=0) never advances the clock — a tight DB-hammering spin — so guard interval > 0
    // (a misconfigured 0/negative poll just disables in-band polling, same as a 0 timeout).
    const deadline = deps.now() + FETCH_TIMEOUT_MS();
    const interval = FETCH_POLL_MS();
    while (interval > 0 && researchable.some((r) => !isHit(r.row)) && deps.now() + interval <= deadline) {
      await deps.sleep(interval);
      const pendingSlugs = [
        ...new Set(researchable.filter((r) => !isHit(r.row)).map((r) => keySlug(r))),
      ].filter((s) => s.length > 0);
      if (pendingSlugs.length === 0) break;
      const rows = await getVideosBySlugs(pendingSlugs);
      const fresh = new Map(rows.map((row) => [row.slug, row]));
      for (const r of researchable) {
        if (!isHit(r.row)) {
          const row = fresh.get(keySlug(r));
          if (row) r.row = row;
        }
      }
    }
  }

  // Build outputs. A hit whose URL fails re-validation produces no embed → 'unavailable'.
  // Dedup videos[] by SLUG: the chat renderer resolves #video:<slug>, so the array is a slug
  // index. Two requested names that slugify the same (e.g. 'pull up' / 'pull-up') collapse;
  // distinct slugs sharing a video stay separately addressable.
  const videos: InlineVideoRef[] = [];
  const results = resolved.map((r) => {
    if (isHit(r.row)) {
      const video = toInlineVideo(r.namePl, r.row!);
      if (video) {
        if (!videos.some((v) => v.slug === video.slug)) videos.push(video);
        return { name: r.name, slug: r.slug, status: 'ready' as const };
      }
      return { name: r.name, slug: r.slug, status: 'unavailable' as const };
    }
    if (isTerminalMiss(r.row)) {
      return { name: r.name, slug: r.slug, status: 'unavailable' as const };
    }
    // No researchable key (e.g. a whitespace-only name → empty slug AND empty namePl): it was
    // never enqueued and can never resolve, so report 'unavailable' rather than a 'preparing'
    // that hangs forever.
    if (keySlug(r).length === 0 && r.namePl.length === 0) {
      return { name: r.name, slug: r.slug, status: 'unavailable' as const };
    }
    // Researchable but unresolved within the window: keeps researching in the background.
    return { name: r.name, slug: r.slug, status: 'preparing' as const };
  });

  return { videos, results };
}

const parameters: Schema = {
  type: Type.OBJECT,
  properties: {
    exercises: {
      type: Type.ARRAY,
      description: `Up to ${MAX_FETCH_EXERCISES} exercises to fetch videos for.`,
      minItems: '1',
      maxItems: String(MAX_FETCH_EXERCISES),
      items: {
        type: Type.OBJECT,
        properties: {
          name: { type: Type.STRING, description: 'Exercise name (Polish, as shown to the user).' },
          slug: { type: Type.STRING, description: 'Movement slug from the plan payload, if known.' },
        },
        required: ['name'],
      },
    },
  },
  required: ['exercises'],
};

// Replaces the old read-only exercise_lookup. Still library-read-only: it only ever READS
// rows and ENQUEUES research — it never writes exercise_videos directly. The returned
// `videos` are server-authoritative (URL re-validated, id derived here); the loop collects
// them for deterministic inline embedding, so the model never carries a URL.
export const fetchExerciseVideosTool: ToolDef = {
  name: 'fetch_exercise_videos',
  description:
    'Get technique videos for exercises you are introducing or explaining (warmups included). Cache-first; a true miss triggers research and waits briefly. Returns { videos, results }: `videos` are embedded inline automatically (you never write a URL); `results[].status` is ready | preparing | unavailable — write your prose from these (describe the technique yourself for "preparing"/"unavailable"). Call ONCE with the full batch so the wait is shared.',
  parameters,
  execute(input: unknown, ctx: ToolContext) {
    return runFetchExerciseVideos(input, ctx);
  },
};
