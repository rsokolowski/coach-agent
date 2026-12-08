# Item 10 Part 3: Exercise DB + Video Research Pipeline — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Semi-curated per-user exercise library: plan mutations automatically research a technique video per new exercise (grounded search → code-enforced allowlist + oEmbed → Gemini watches a 60 s clip and must say "match" → confirmed demo timestamp), stored `verified: false` for one-tap human blessing; /Dziś renders deep links (`&t=<sec>s`); the chat agent gets read-only `exercise_lookup`.

**Architecture:** The research pipeline is a DETERMINISTIC job handler — plain code with 3-4 direct LLM calls via the `generateAgentStream` wrapper (recorded in `llm_calls`), NOT an agent-loop run. There is no upsert tool anywhere, so "the main agent can never write URLs" is structural. Resilience (user requirement, replaces backfill): the `exercises` row, created synchronously at trigger time with `research_status='pending'`, is the durable queue entry; a reconciler sweep on the job-runner tick re-enqueues stale pending rows (≤3 attempts), so a crash mid-pipeline, a failed Gemini call, or an app restart self-heals. NO backfill — only exercises flowing through plan mutations get researched.

**Tech stack:** Drizzle/Postgres, `@google/genai` 2.4.0 (`fileData.fileUri` YouTube input, `videoMetadata` clip offsets, `MediaResolution.MEDIA_RESOLUTION_LOW` — all verified working in `scripts/video-verify-experiment.ts`), existing async job runner, Vitest, Playwright.

**Experimental ground truth (read both reports before implementing the pipeline):**
- `docs/experiments/2026-06-10-video-verification.md`: 60 s low-res watch-gate ~$0.008/video; title-only checking is UNSAFE (passed a real mismatch at 0.95 confidence); only `verdict=="match"` is acceptable; first-60s talking intros cause false negatives → retry window 60–180 s.
- `docs/experiments/2026-06-10-video-timestamps.md`: timestamps are ABSOLUTE video time even from offset clips; 8/9 confirm rate; store `demo_start_sec` ONLY when the confirm call (re-watch `[start, start+15s]`) returns `performing_now: true`, else store 0.

**Decisions already made with the user (do not re-litigate):**
- No backfill. Resilience via pending-row reconciler queue.
- Main agent: read-only `exercise_lookup` only. Population: deterministic trigger in `add_plan_item`/`update_plan_item`.
- Verification stays human (flips `verified`); UI marks unverified links.
- v1 UI scope: video links on /Dziś (SessionLogger). /Plan readonly view: deferred.

---

## File structure

```
src/server/db/schema.ts                       MOD  exercises table
drizzle/NNNN_*.sql                            GEN  pnpm db:generate
src/server/exercises/store.ts                 NEW  data access + sanitizeVideo guard (pure)
src/server/exercises/research.ts              NEW  the deterministic pipeline (LLM calls)
src/server/exercises/trigger.ts               NEW  plan-mutation hook: create pending rows + enqueue
src/server/exercises/reconcile.ts             NEW  stale-pending sweep (the "queue heals itself" piece)
src/server/jobs/enqueue.ts                    MOD  enqueueExerciseResearch
src/server/jobs/runner.ts                     MOD  exercise_research branch + periodic reconcile call
src/server/agent/tools/exercises.ts           NEW  exercise_lookup (read-only)
src/server/agent/tools/plan.ts                MOD  call trigger after add/update writes
src/server/agent/tools/index.ts               MOD  register exercise_lookup
src/server/agent/prompts/system.en.md         MOD  exercise library section
src/app/api/exercises/[id]/verify/route.ts    NEW  POST flips verified (human-only path)
src/app/(app)/today/page.tsx                  MOD  load video map for today's exercises
src/ui/today/TodayList.tsx                    MOD  videos prop + onVerifyVideo
src/ui/today/PlanItemCard.tsx                 MOD  thread videos through
src/ui/today/SessionLogger.tsx                MOD  render video link + verify control
src/app/api/dev/seed-plan-item/route.ts       MOD  optional withVideo seed for e2e
messages/pl.json                              MOD  new keys (listed per task)
e2e/walkthrough.spec.ts                       MOD  video link e2e
```

Tests: `tests/server/exercises/{store,research,trigger,reconcile}.test.ts`, `tests/server/agent/tools/exercises.test.ts`, `tests/server/jobs/runner.test.ts` (extend), `tests/ui/today/SessionLogger.test.tsx` (extend).

**Conventions for every task:** TDD; mock `@/server/db/client`, `@/server/llm/gemini`, `@/server/log`, global `fetch` at module boundary (see `tests/server/agent/loop.test.ts` and `tests/server/jobs/runner.test.ts` for canonical patterns); Polish UI strings only in `messages/pl.json`; commits imperative with scope prefix; `pnpm test && pnpm exec tsc --noEmit && pnpm lint` green before each commit.

---

### Task 1: exercises table + migration

**Files:**
- Modify: `src/server/db/schema.ts`
- Generate: `drizzle/` migration

- [ ] **Step 1: Add the table** (after the `charts` table; extend the drizzle-orm/pg-core import with `integer`, `boolean`, `uniqueIndex` as needed — check what's already imported):

```ts
// ---- P4.5 exercise video library (feedback item 10 part 3) ----

// One row per (user, exercise name) ever referenced by a plan item. Created
// synchronously by the plan-mutation trigger with research_status='pending' —
// the row IS the durable research-queue entry; the reconciler sweep re-enqueues
// stale pending rows, so a crash mid-research self-heals. Videos are written
// ONLY by the deterministic research job (code-enforced allowlist + oEmbed +
// watch-gate); no agent tool can write here.
export const exercises = pgTable(
  'exercises',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    descriptionPl: text('description_pl'),
    videoUrl: text('video_url'),
    videoTitle: text('video_title'),
    videoAuthor: text('video_author'),
    // Absolute seconds where the demo starts; 0 unless the confirm pass succeeded.
    demoStartSec: integer('demo_start_sec').notNull().default(0),
    verified: boolean('verified').notNull().default(false),
    researchStatus: text('research_status').notNull().default('pending'), // 'pending'|'done'|'no_video'|'failed'
    researchAttempts: integer('research_attempts').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('exercises_user_name_uq').on(t.userId, t.name)],
);
```

- [ ] **Step 2: Generate + inspect the migration**

Run: `pnpm db:generate`
Inspect the new SQL file in `drizzle/` — one CREATE TABLE + unique index, nothing destructive. `pnpm exec tsc --noEmit` clean.

- [ ] **Step 3: Apply locally**

Run: `docker compose -f compose.dev.yml exec app pnpm db:migrate` (or restart app). Verify: `docker compose -f compose.dev.yml exec -T db psql -U app -d fitness -c '\d exercises'` shows the table.

- [ ] **Step 4: Commit**

```bash
git add src/server/db/schema.ts drizzle/
git commit -m "db: exercises table for the video research library"
```

### Task 2: store module (data access + pure video guard)

**Files:**
- Create: `src/server/exercises/store.ts`
- Test: `tests/server/exercises/store.test.ts`

- [ ] **Step 1: Failing tests for the pure parts**

```ts
import { describe, it, expect, vi } from 'vitest';

vi.mock('@/server/db/client', () => ({ db: {} }));

import { normalizeExerciseName, sanitizeVideo } from '@/server/exercises/store';

describe('normalizeExerciseName', () => {
  it('trims and collapses internal whitespace', () => {
    expect(normalizeExerciseName('  Podciąganie   klasyczne ')).toBe('Podciąganie klasyczne');
  });
});

describe('sanitizeVideo', () => {
  const good = {
    url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    title: 'Tutorial',
    author: 'Coach',
    demoStartSec: 42,
  };

  it('passes a valid video through', () => {
    expect(sanitizeVideo(good)).toEqual(good);
  });

  it('rejects a non-allowlisted url', () => {
    expect(sanitizeVideo({ ...good, url: 'https://vimeo.com/123456' })).toBeNull();
  });

  it('zeroes a non-integer or out-of-range demoStartSec', () => {
    expect(sanitizeVideo({ ...good, demoStartSec: 12.5 })?.demoStartSec).toBe(0);
    expect(sanitizeVideo({ ...good, demoStartSec: -3 })?.demoStartSec).toBe(0);
    expect(sanitizeVideo({ ...good, demoStartSec: 99999 })?.demoStartSec).toBe(0);
  });

  it('truncates absurdly long title/author', () => {
    const v = sanitizeVideo({ ...good, title: 'x'.repeat(1000), author: 'y'.repeat(1000) });
    expect(v?.title.length).toBeLessThanOrEqual(500);
    expect(v?.author.length).toBeLessThanOrEqual(500);
  });
});
```

Run: `pnpm test tests/server/exercises/store.test.ts` → FAIL (module not found).

- [ ] **Step 2: Implement**

```ts
import { and, eq, inArray, lt, sql } from 'drizzle-orm';
import { db } from '@/server/db/client';
import { exercises } from '@/server/db/schema';
import { isAllowedVideoUrl } from '@/server/video/validate';

export function normalizeExerciseName(name: string): string {
  return name.trim().replace(/\s+/g, ' ');
}

export type ExerciseVideo = {
  url: string;
  title: string;
  author: string;
  demoStartSec: number;
};

// Last line of defense before a video lands in the DB — the pipeline already
// enforces these, but the write path re-checks so no future caller can slip
// an off-platform URL or a bogus timestamp through. 28800s = 8h, YouTube's max.
export function sanitizeVideo(v: ExerciseVideo): ExerciseVideo | null {
  if (!isAllowedVideoUrl(v.url)) return null;
  const demoStartSec =
    Number.isInteger(v.demoStartSec) && v.demoStartSec >= 0 && v.demoStartSec < 28800
      ? v.demoStartSec
      : 0;
  return {
    url: v.url,
    title: v.title.slice(0, 500),
    author: v.author.slice(0, 500),
    demoStartSec,
  };
}

export type ExerciseRow = typeof exercises.$inferSelect;

export async function getExercisesByNames(
  userId: string,
  names: string[],
): Promise<ExerciseRow[]> {
  const normalized = [...new Set(names.map(normalizeExerciseName))].filter((n) => n.length > 0);
  if (normalized.length === 0) return [];
  return db
    .select()
    .from(exercises)
    .where(and(eq(exercises.userId, userId), inArray(exercises.name, normalized)));
}

// Insert pending rows for names that don't exist yet; returns the names actually
// inserted (conflicts are skipped — the reconciler owns retries for those).
export async function createPendingExercises(
  userId: string,
  names: string[],
): Promise<string[]> {
  const normalized = [...new Set(names.map(normalizeExerciseName))].filter((n) => n.length > 0);
  if (normalized.length === 0) return [];
  const inserted = await db
    .insert(exercises)
    .values(normalized.map((name) => ({ userId, name })))
    .onConflictDoNothing()
    .returning({ name: exercises.name });
  return inserted.map((r) => r.name);
}

export async function markResearchStarted(userId: string, name: string): Promise<void> {
  await db
    .update(exercises)
    .set({
      researchAttempts: sql`${exercises.researchAttempts} + 1`,
      updatedAt: new Date(),
    })
    .where(and(eq(exercises.userId, userId), eq(exercises.name, name)));
}

export async function markResearched(args: {
  userId: string;
  name: string;
  video: ExerciseVideo | null;
  descriptionPl?: string;
}): Promise<void> {
  const video = args.video ? sanitizeVideo(args.video) : null;
  await db
    .update(exercises)
    .set({
      researchStatus: video ? 'done' : 'no_video',
      videoUrl: video?.url ?? null,
      videoTitle: video?.title ?? null,
      videoAuthor: video?.author ?? null,
      demoStartSec: video?.demoStartSec ?? 0,
      descriptionPl: args.descriptionPl ?? null,
      verified: false,
      updatedAt: new Date(),
    })
    .where(and(eq(exercises.userId, args.userId), eq(exercises.name, args.name)));
}

export async function markResearchFailed(userId: string, name: string): Promise<void> {
  await db
    .update(exercises)
    .set({ researchStatus: 'failed', updatedAt: new Date() })
    .where(and(eq(exercises.userId, userId), eq(exercises.name, name)));
}

export async function setExerciseVerified(userId: string, id: string): Promise<boolean> {
  const rows = await db
    .update(exercises)
    .set({ verified: true, updatedAt: new Date() })
    .where(and(eq(exercises.id, id), eq(exercises.userId, userId)))
    .returning({ id: exercises.id });
  return rows.length > 0;
}

const MAX_RESEARCH_ATTEMPTS = 3;

// Reconciler query: pending rows whose last update is older than maxAgeMs and that
// still have attempts left. The runner re-enqueues these (the row's updatedAt bumps
// on attempt start, so an in-flight job won't be double-enqueued within the window).
export async function listStalePendingExercises(
  maxAgeMs: number,
): Promise<Array<{ userId: string; name: string; researchAttempts: number }>> {
  const cutoff = new Date(Date.now() - maxAgeMs);
  return db
    .select({
      userId: exercises.userId,
      name: exercises.name,
      researchAttempts: exercises.researchAttempts,
    })
    .from(exercises)
    .where(
      and(
        eq(exercises.researchStatus, 'pending'),
        lt(exercises.updatedAt, cutoff),
        lt(exercises.researchAttempts, MAX_RESEARCH_ATTEMPTS),
      ),
    );
}

// Exhausted rows: pending but out of attempts → flip to failed so the sweep stops
// returning them and the lookup tool can report the terminal state.
export async function failExhaustedPendingExercises(maxAgeMs: number): Promise<number> {
  const cutoff = new Date(Date.now() - maxAgeMs);
  const rows = await db
    .update(exercises)
    .set({ researchStatus: 'failed', updatedAt: new Date() })
    .where(
      and(
        eq(exercises.researchStatus, 'pending'),
        lt(exercises.updatedAt, cutoff),
        sql`${exercises.researchAttempts} >= ${MAX_RESEARCH_ATTEMPTS}`,
      ),
    )
    .returning({ id: exercises.id });
  return rows.length;
}
```

- [ ] **Step 3: Tests pass, suite green**

Run: `pnpm test && pnpm exec tsc --noEmit` → green.

- [ ] **Step 4: Commit**

```bash
git add src/server/exercises/store.ts tests/server/exercises/store.test.ts
git commit -m "exercises: store module with sanitize guard and reconciler queries"
```

### Task 3: research pipeline

**Files:**
- Create: `src/server/exercises/research.ts`
- Test: `tests/server/exercises/research.test.ts`

The pipeline composes pieces already proven in `scripts/video-link-experiment.ts` and `scripts/video-verify-experiment.ts` — READ BOTH before implementing; reuse their prompts and SDK call shapes (clip offsets, low resolution) rather than inventing new ones.

- [ ] **Step 1: Failing tests** — mock `@/server/llm/gemini` (`generateAgentStream` returning canned single-chunk streams + `recordLlmCall` spy + `MODEL_ID`), mock global fetch for oEmbed, mock `@/server/db/client` and `@/server/exercises/store` functions. Test cases:

```ts
import { describe, it, expect, vi, beforeEach } from 'vitest';

const genMock = vi.fn();
vi.mock('@/server/llm/gemini', () => ({
  generateAgentStream: (...a: unknown[]) => genMock(...a),
  recordLlmCall: vi.fn(),
  MODEL_ID: 'gemini-3.5-flash',
}));
vi.mock('@/server/db/client', () => ({ db: {} }));
const markResearched = vi.fn();
const markResearchStarted = vi.fn();
const markResearchFailed = vi.fn();
vi.mock('@/server/exercises/store', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  markResearched: (...a: unknown[]) => markResearched(...a),
  markResearchStarted: (...a: unknown[]) => markResearchStarted(...a),
  markResearchFailed: (...a: unknown[]) => markResearchFailed(...a),
}));
vi.mock('@/server/log', () => ({ log: { info: vi.fn(), error: vi.fn(), warn: vi.fn() } }));

import { researchExercise } from '@/server/exercises/research';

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
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({
      ok: true,
      json: async () => ({ title: 'Archer Tutorial', author_name: 'Coach' }),
    })),
  );
});

describe('researchExercise', () => {
  it('happy path: search → watch match → confirm → stores video with timestamp', async () => {
    genMock
      .mockResolvedValueOnce(streamOf('https://www.youtube.com/watch?v=dQw4w9WgXcQ'))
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

  it('confirm fails → video stored with demoStartSec 0', async () => {
    genMock
      .mockResolvedValueOnce(streamOf('https://youtu.be/dQw4w9WgXcQ'))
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
    genMock
      .mockResolvedValueOnce(streamOf('https://youtu.be/dQw4w9WgXcQ'))
      .mockResolvedValueOnce(
        streamOf('{"verdict":"no_match","confidence":0.8,"demo_start_sec":0,"video_shows":"intro talk"}'),
      )
      .mockResolvedValueOnce(
        streamOf('{"verdict":"match","confidence":0.9,"demo_start_sec":95,"video_shows":"demo"}'),
      )
      .mockResolvedValueOnce(streamOf('{"performing_now":true,"seen":"the exercise"}'));
    await researchExercise({ userId: 'u1', exerciseName: 'podciąganie' });
    expect(genMock).toHaveBeenCalledTimes(4);
    expect(markResearched).toHaveBeenCalledWith(
      expect.objectContaining({ video: expect.objectContaining({ demoStartSec: 95 }) }),
    );
  });

  it('both windows no_match → stored as no_video', async () => {
    genMock
      .mockResolvedValueOnce(streamOf('https://youtu.be/dQw4w9WgXcQ'))
      .mockResolvedValueOnce(
        streamOf('{"verdict":"no_match","confidence":0.8,"demo_start_sec":0,"video_shows":"x"}'),
      )
      .mockResolvedValueOnce(
        streamOf('{"verdict":"partial","confidence":0.5,"demo_start_sec":0,"video_shows":"y"}'),
      );
    await researchExercise({ userId: 'u1', exerciseName: 'podciąganie' });
    expect(markResearched).toHaveBeenCalledWith(expect.objectContaining({ video: null }));
  });

  it('no URL found by search → no_video, no watch calls', async () => {
    genMock.mockResolvedValueOnce(streamOf('Nie znalazłem dobrego filmu.'));
    await researchExercise({ userId: 'u1', exerciseName: 'trucht' });
    expect(genMock).toHaveBeenCalledTimes(1);
    expect(markResearched).toHaveBeenCalledWith(expect.objectContaining({ video: null }));
  });

  it('dead oEmbed (404) → no_video, no watch calls', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 404 })));
    genMock.mockResolvedValueOnce(streamOf('https://youtu.be/dQw4w9WgXcQ'));
    await researchExercise({ userId: 'u1', exerciseName: 'podciąganie' });
    expect(genMock).toHaveBeenCalledTimes(1);
    expect(markResearched).toHaveBeenCalledWith(expect.objectContaining({ video: null }));
  });

  it('LLM throw propagates (caller owns retry) after marking attempt start', async () => {
    genMock.mockRejectedValueOnce(new Error('rate limited'));
    await expect(
      researchExercise({ userId: 'u1', exerciseName: 'podciąganie' }),
    ).rejects.toThrow('rate limited');
    expect(markResearchStarted).toHaveBeenCalled();
    expect(markResearched).not.toHaveBeenCalled();
  });

  it('malformed watch JSON is treated as no_match for that window', async () => {
    genMock
      .mockResolvedValueOnce(streamOf('https://youtu.be/dQw4w9WgXcQ'))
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

Run → FAIL (module not found).

- [ ] **Step 2: Implement `research.ts`**

```ts
import { MediaResolution, ThinkingLevel as SdkThinkingLevel, type Part } from '@google/genai';
import { generateAgentStream, recordLlmCall, MODEL_ID } from '@/server/llm/gemini';
import { extractAllowedVideoUrl } from '@/server/video/validate';
import { fetchYoutubeOembed } from '@/server/video/validate';
import {
  markResearched,
  markResearchStarted,
  type ExerciseVideo,
} from '@/server/exercises/store';
import { log } from '@/server/log';

// Deterministic research pipeline (NOT an agent-loop run): grounded search finds a
// candidate URL, code-enforced gates (allowlist + oEmbed) prove it exists, a cheap
// 60s low-res watch-gate proves it shows THIS exercise, and a confirm pass anchors
// the demo timestamp. Empirical basis: docs/experiments/2026-06-10-video-verification.md
// and 2026-06-10-video-timestamps.md. Only `verdict=="match"` is acceptable; title-only
// judgments are NOT (they confidently pass real mismatches). Cost ≈ $0.03/exercise.

// Consume the (mockable) stream wrapper into text + record cost. Thinking is set to
// minimal: these are classification calls, not coaching.
async function generateOnceText(
  userId: string,
  parts: Part[],
  opts?: { grounded?: boolean; lowRes?: boolean },
): Promise<string> {
  const stream = await generateAgentStream({
    model: MODEL_ID,
    contents: [{ role: 'user', parts }],
    config: {
      ...(opts?.grounded
        ? {
            tools: [{ googleSearch: {} } as never],
            toolConfig: { includeServerSideToolInvocations: true },
          }
        : {}),
      ...(opts?.lowRes ? { mediaResolution: MediaResolution.MEDIA_RESOLUTION_LOW } : {}),
      thinkingConfig: { thinkingLevel: SdkThinkingLevel.MINIMAL },
    },
  });
  let text = '';
  let usage = { promptTokenCount: 0, candidatesTokenCount: 0 };
  for await (const chunk of stream as AsyncIterable<{
    candidates?: { content?: { parts?: { text?: string; thought?: boolean }[] } }[];
    usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
  }>) {
    for (const part of chunk.candidates?.[0]?.content?.parts ?? []) {
      if (!part.thought && part.text) text += part.text;
    }
    if (chunk.usageMetadata) {
      usage = {
        promptTokenCount: chunk.usageMetadata.promptTokenCount ?? usage.promptTokenCount,
        candidatesTokenCount:
          chunk.usageMetadata.candidatesTokenCount ?? usage.candidatesTokenCount,
      };
    }
  }
  await recordLlmCall({
    userId,
    model: MODEL_ID,
    inTokens: usage.promptTokenCount,
    outTokens: usage.candidatesTokenCount,
  });
  return text;
}

function parseJson<T>(text: string): T | null {
  // Models sometimes wrap JSON in a fence; strip it before parsing.
  const cleaned = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '');
  try {
    return JSON.parse(cleaned) as T;
  } catch {
    return null;
  }
}

async function findVideoUrl(userId: string, exerciseName: string): Promise<string | null> {
  const text = await generateOnceText(
    userId,
    [
      {
        text:
          `Find ONE high-quality instructional YouTube video showing correct technique for ` +
          `the exercise "${exerciseName}" (strength/fitness training context; Polish or ` +
          `English video). Reply with ONLY the canonical watch URL ` +
          `(https://www.youtube.com/watch?v=VIDEOID), nothing else.`,
      },
    ],
    { grounded: true },
  );
  return extractAllowedVideoUrl(text);
}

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
        fileData: { fileUri: url },
        videoMetadata: { startOffset: `${startSec}s`, endOffset: `${endSec}s` },
      },
      {
        text:
          `Does this video demonstrate/teach the exercise "${exerciseName}" such that a ` +
          `beginner could learn proper technique from it? Timestamps must be ABSOLUTE ` +
          `video time as shown on YouTube, not relative to the clip. Reply with STRICT ` +
          `JSON only: {"verdict":"match"|"partial"|"no_match","confidence":0..1,` +
          `"demo_start_sec":<int, first moment the exercise is physically performed>,` +
          `"video_shows":"<=20 words"}`,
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
        fileData: { fileUri: url },
        videoMetadata: {
          startOffset: `${demoStartSec}s`,
          endOffset: `${demoStartSec + 15}s`,
        },
      },
      {
        text:
          `Is the exercise "${exerciseName}" being physically performed in this clip? ` +
          `Reply with STRICT JSON only: {"performing_now":true|false,"seen":"<=15 words"}`,
      },
    ],
    { lowRes: true },
  );
  const parsed = parseJson<{ performing_now: boolean }>(text);
  return parsed?.performing_now === true;
}

export async function researchExercise(args: {
  userId: string;
  exerciseName: string;
}): Promise<{ status: 'done' | 'no_video'; videoUrl?: string }> {
  const { userId, exerciseName } = args;
  // Bump attempts + updatedAt FIRST so the reconciler won't double-enqueue while
  // this run is in flight; a throw after this point leaves the row 'pending' and
  // the reconciler retries it after the staleness window.
  await markResearchStarted(userId, exerciseName);

  const url = await findVideoUrl(userId, exerciseName);
  if (!url) {
    await markResearched({ userId, name: exerciseName, video: null });
    return { status: 'no_video' };
  }

  const oembed = await fetchYoutubeOembed(url);
  if (!oembed) {
    await markResearched({ userId, name: exerciseName, video: null });
    return { status: 'no_video' };
  }

  // Watch-gate: first 60s; talking intros cause false negatives, so retry 60-180s.
  let verdict = await watchWindow(userId, exerciseName, url, 0, 60);
  if (!verdict || verdict.verdict !== 'match') {
    verdict = await watchWindow(userId, exerciseName, url, 60, 180);
  }
  if (!verdict || verdict.verdict !== 'match') {
    await markResearched({ userId, name: exerciseName, video: null });
    return { status: 'no_video' };
  }

  const candidateStart =
    Number.isInteger(verdict.demo_start_sec) && verdict.demo_start_sec > 0
      ? verdict.demo_start_sec
      : 0;
  const confirmed =
    candidateStart > 0 && (await confirmTimestamp(userId, exerciseName, url, candidateStart));

  const video: ExerciseVideo = {
    url,
    title: oembed.title,
    author: oembed.authorName,
    demoStartSec: confirmed ? candidateStart : 0,
  };
  await markResearched({ userId, name: exerciseName, video });
  log.info({ userId, exerciseName, url, demoStartSec: video.demoStartSec }, 'exercise researched');
  return { status: 'done', videoUrl: url };
}
```

- [ ] **Step 3: Run tests** → all research tests + full suite green; tsc clean. Note: if `MediaResolution` or `videoMetadata` typings differ in the installed SDK, mirror EXACTLY what `scripts/video-verify-experiment.ts` does (it ran against the real API with 0 rejections).

- [ ] **Step 4: Commit**

```bash
git add src/server/exercises/research.ts tests/server/exercises/research.test.ts
git commit -m "exercises: deterministic video research pipeline with watch-gate and timestamp confirm"
```

### Task 4: job type, runner branch, reconciler

**Files:**
- Modify: `src/server/jobs/enqueue.ts`, `src/server/jobs/runner.ts`, `src/server/db/schema.ts` (comment only: add `'exercise_research'` to the type comment on `agentJobs.type`)
- Create: `src/server/exercises/reconcile.ts`
- Test: extend `tests/server/jobs/runner.test.ts` (read it first — follow its claim/mock pattern), create `tests/server/exercises/reconcile.test.ts`

- [ ] **Step 1: enqueue helper** (append to `enqueue.ts`):

```ts
export async function enqueueExerciseResearch(args: {
  userId: string;
  exerciseName: string;
}): Promise<string> {
  return enqueueJob({
    userId: args.userId,
    goalId: null,
    type: 'exercise_research',
    payload: { exerciseName: args.exerciseName },
  });
}
```

Check `enqueueJob` in `src/server/db/queries.ts` — if its signature requires `goalId: string`, widen to `string | null` (the column is nullable by design).

- [ ] **Step 2: runner branch** (in `processOneJob`, before the unknown-type else):

```ts
    } else if (job.type === 'exercise_research') {
      const payload = job.payload as { exerciseName?: string };
      if (!payload?.exerciseName) throw new Error('exercise_research job missing exerciseName');
      const result = await researchExercise({
        userId: job.userId,
        exerciseName: payload.exerciseName,
      });
      await appendJobEvent(job.id, 'final', {
        type: 'final',
        text: `exercise_research ${payload.exerciseName}: ${result.status}`,
      });
      await markJobDone(job.id);
    } else {
```

On throw, the existing catch marks the JOB failed — that's fine: the EXERCISE row stays `pending` and the reconciler re-enqueues (that's the queue-heals-itself requirement; do not add job-level retries).

- [ ] **Step 3: reconciler** (`src/server/exercises/reconcile.ts`):

```ts
import { listStalePendingExercises, failExhaustedPendingExercises } from '@/server/exercises/store';
import { enqueueExerciseResearch } from '@/server/jobs/enqueue';
import { log } from '@/server/log';

// The exercises row (research_status='pending') is the durable queue entry; this sweep
// is what makes the pipeline survive crashes mid-research, failed Gemini calls, and app
// restarts: any pending row untouched for STALE_MS gets re-enqueued (attempts capped in
// the store query), and rows that exhausted their attempts flip to 'failed'.
const STALE_MS = 5 * 60_000;

export async function reconcileExerciseResearch(): Promise<number> {
  const exhausted = await failExhaustedPendingExercises(STALE_MS);
  if (exhausted > 0) log.warn({ exhausted }, 'exercise research attempts exhausted');
  const stale = await listStalePendingExercises(STALE_MS);
  for (const row of stale) {
    await enqueueExerciseResearch({ userId: row.userId, exerciseName: row.name });
  }
  if (stale.length > 0) log.info({ requeued: stale.length }, 'exercise research reconciled');
  return stale.length;
}
```

Hook into the runner tick (in `startRunner`'s interval, after the job-draining loop, gated to roughly once a minute):

```ts
let tickCount = 0;
```
(module level), and inside the interval after the for-loop:
```ts
      // Reconcile the exercise-research queue ~once a minute (ticks are POLL_INTERVAL_MS).
      tickCount++;
      if (tickCount % Math.max(1, Math.round(60_000 / POLL_INTERVAL_MS)) === 0) {
        await reconcileExerciseResearch();
      }
```

- [ ] **Step 4: Tests.** Runner: one test that a claimed `exercise_research` job calls the (mocked) `researchExercise` and marks done; one that a missing exerciseName marks failed. Reconcile: stale rows → enqueue called per row; empty → no calls; exhausted counted. Mock store + enqueue at module boundary.

- [ ] **Step 5: Full suite + commit**

```bash
git add src/server/jobs src/server/exercises/reconcile.ts src/server/db/schema.ts src/server/db/queries.ts tests/server/jobs tests/server/exercises/reconcile.test.ts
git commit -m "jobs: exercise_research type with pending-row reconciler queue"
```

### Task 5: plan-mutation trigger

**Files:**
- Create: `src/server/exercises/trigger.ts`
- Modify: `src/server/agent/tools/plan.ts` (add + update tools)
- Test: `tests/server/exercises/trigger.test.ts`

- [ ] **Step 1: Failing tests** — mock store (`createPendingExercises`) and enqueue (`enqueueExerciseResearch`); assert: names extracted from a PlannedPayload (deduped across blocks), only newly-inserted names get a job, empty payload → no calls, store/enqueue throw → trigger does NOT throw (it must never break the plan write; assert log.error called).

- [ ] **Step 2: Implement**

```ts
import { createPendingExercises } from '@/server/exercises/store';
import { enqueueExerciseResearch } from '@/server/jobs/enqueue';
import { log } from '@/server/log';
import type { PlannedPayload } from '@/server/agent/shapes';

// Deterministic hook on plan mutations: every exercise entering the plan gets a
// pending exercises row (the durable research-queue entry) + an immediate job for
// the newly created ones. Failures here must never fail the plan write — research
// is best-effort and the reconciler heals missed enqueues.
export async function triggerExerciseResearch(
  userId: string,
  planned: PlannedPayload,
): Promise<void> {
  try {
    const names = planned.blocks.flatMap((b) => b.exercises.map((e) => e.exercise_name));
    const inserted = await createPendingExercises(userId, names);
    for (const name of inserted) {
      await enqueueExerciseResearch({ userId, exerciseName: name });
    }
  } catch (err) {
    log.error({ err, userId }, 'exercise research trigger failed');
  }
}
```

In `plan.ts`: `import { triggerExerciseResearch } from '@/server/exercises/trigger';` and add `await triggerExerciseResearch(ctx.userId, finalPlanned);` after the successful insert in `add_plan_item` and after the successful update in `update_plan_item` (only when `parsed.planned` was provided — coach_notes-only updates change no exercises). Read `update_plan_item`'s execute fully first to place it after the write.

- [ ] **Step 3: Suite green** (existing plan-tool tests must pass — if they don't mock the new module, add `vi.mock('@/server/exercises/trigger', ...)` to THOSE test files rather than weakening assertions). Commit:

```bash
git add src/server/exercises/trigger.ts src/server/agent/tools/plan.ts tests/server/exercises/trigger.test.ts tests/server/agent
git commit -m "exercises: research trigger on plan add/update"
```

### Task 6: exercise_lookup tool + prompt + label

**Files:**
- Create: `src/server/agent/tools/exercises.ts`
- Modify: `src/server/agent/tools/index.ts`, `src/server/agent/prompts/system.en.md`, `messages/pl.json`
- Test: `tests/server/agent/tools/exercises.test.ts`

- [ ] **Step 1: pl.json** — `Chat.toolLabels.exercise_lookup: "Sprawdzam bazę ćwiczeń"` (the toolLabels guard test fails the build without it — that's your red test).

- [ ] **Step 2: Failing tool test** — mock db/store; found row returns fields incl. `video_url`, `demo_start_sec`, `verified`, `research_status`; missing row returns `{ found: false }` with a note that research happens automatically on plan changes.

- [ ] **Step 3: Implement**

```ts
import { Type } from '@google/genai';
import { z } from 'zod';
import { getExercisesByNames } from '@/server/exercises/store';
import type { ToolDef } from '@/server/agent/types';

const InputSchema = z.object({ exercise_name: z.string().min(1).max(300) }).strict();

// Read-only by design: the agent can consult the library but can never write to it.
// Population happens via the deterministic plan-mutation trigger + research job.
export const exerciseLookupTool: ToolDef = {
  name: 'exercise_lookup',
  description:
    'Look up an exercise in the user\'s exercise library: technique-video URL (with demo timestamp), verification state, research status. Read-only; entries are researched automatically when exercises enter the plan.',
  parameters: {
    type: Type.OBJECT,
    properties: {
      exercise_name: { type: Type.STRING, description: 'Exercise name as it appears in the plan.' },
    },
    required: ['exercise_name'],
  },
  async execute(input, ctx) {
    const parsed = InputSchema.parse(input);
    const [row] = await getExercisesByNames(ctx.userId, [parsed.exercise_name]);
    if (!row) {
      return {
        found: false,
        note: 'No entry. Entries are created automatically when an exercise enters the plan; if this exercise is in the plan, research may still be running.',
      };
    }
    return {
      found: true,
      name: row.name,
      description_pl: row.descriptionPl,
      video_url: row.videoUrl,
      video_title: row.videoTitle,
      demo_start_sec: row.demoStartSec,
      verified: row.verified,
      research_status: row.researchStatus,
    };
  },
};
```

Register in `tools/index.ts` (new "Exercises" group before the test-only echo). Add to `system.en.md`'s `# Tools` section: `exercise_lookup(exercise_name)` one-liner + a behaviour note in the in-session exercise questions section: when asked about an exercise, you may look it up and share the video link (mention the `demo_start_sec` moment); if `research_status` is `pending`, say the video is being prepared; NEVER invent video URLs — only ones returned by this tool.

- [ ] **Step 4: Suite green** (toolLabels guard now passes; e2e untouched). Commit:

```bash
git add src/server/agent/tools messages/pl.json src/server/agent/prompts/system.en.md tests/server/agent/tools/exercises.test.ts
git commit -m "agent: read-only exercise_lookup tool"
```

### Task 7: /Dziś video links + verify control

**Files:**
- Create: `src/app/api/exercises/[id]/verify/route.ts`
- Modify: `src/app/(app)/today/page.tsx`, `src/ui/today/TodayList.tsx`, `src/ui/today/PlanItemCard.tsx`, `src/ui/today/SessionLogger.tsx`, `messages/pl.json`
- Test: extend `tests/ui/today/SessionLogger.test.tsx`

- [ ] **Step 1: pl.json** (`Today`): `"videoLink": "wideo: technika"`, `"videoUnverified": "niezweryfikowane"`, `"verifyVideo": "Zatwierdź wideo"`.

- [ ] **Step 2: Failing SessionLogger tests** — with a `videos` map entry for the exercise: renders an anchor whose accessible name contains `videoLink`, `href` is `https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42s`, `target="_blank"`; when `verified: false` shows the `videoUnverified` marker and a `verifyVideo` button that calls `onVerifyVideo('ex-id')`; when `verified: true` no marker/button; when no map entry, no anchor.

- [ ] **Step 3: Implement.** Shared link builder INSIDE SessionLogger (3 lines, not worth a module):

```ts
const videoHref = (v: ExerciseVideoInfo) =>
  v.demoStartSec > 0 ? `${v.url}&t=${v.demoStartSec}s` : v.url;
```

(The stored URL is always canonical `watch?v=...`, so `&t=` is correct; `demoStartSec` is a store-validated integer — the allowlist never sees the suffixed link because it's built client-side at render time.)

Type, exported from TodayList (single shared definition):

```ts
export type ExerciseVideoInfo = {
  id: string;
  url: string;
  demoStartSec: number;
  verified: boolean;
};
```

- `today/page.tsx`: after loading items, collect exercise names from payloads, `getExercisesByNames(session-user-id, names)` — note `requireOnboarded()` must expose userId (check its return; it does return user context — read `src/server/auth-gate.ts`), build `videos: Record<string, ExerciseVideoInfo>` for rows with `videoUrl` non-null AND `researchStatus === 'done'`, pass to `TodayList`.
- `TodayList`: prop `videos?: Record<string, ExerciseVideoInfo>`; `onVerifyVideo = async (id) => { await fetch(`/api/exercises/${id}/verify`, { method: 'POST' }); router.refresh(); }`; thread both through `PlanItemCard` to `SessionLogger`.
- `SessionLogger`: render after the askCoach button row, same row (`flex items-center gap-3`):

```tsx
{video && (
  <span className="inline-flex items-center gap-2 text-xs">
    <a
      href={videoHref(video)}
      target="_blank"
      rel="noopener noreferrer"
      className="text-neutral-400 underline decoration-neutral-600 inline-flex items-center gap-1"
    >
      <Play className="size-3" aria-hidden />
      {t('videoLink')}
    </a>
    {!video.verified && (
      <>
        <span className="text-[10px] uppercase tracking-wider text-amber-300">
          {t('videoUnverified')}
        </span>
        {onVerifyVideo && (
          <button
            type="button"
            onClick={() => onVerifyVideo(video.id)}
            title={t('verifyVideo')}
            aria-label={t('verifyVideo')}
            className="text-emerald-400 hover:text-emerald-300 text-xs"
          >
            ✓
          </button>
        )}
      </>
    )}
  </span>
)}
```

(`Play` from lucide-react; the `✓` is a text glyph, not an emoji.) Look up `video` via `videos?.[normalize?]` — match on the raw `ex.exercise_name` run through the same `normalizeExerciseName` (import from store is server-only — instead match on trimmed name; the store normalizes on write, and plan payload names are the same strings that were normalized, so `ex.exercise_name.trim().replace(/\s+/g, ' ')` inline in page.tsx when BUILDING the map keys keeps SessionLogger dumb: build the map keyed by the EXACT payload names).

- Verify route:

```ts
import { auth } from '@/server/auth';
import { setExerciseVerified } from '@/server/exercises/store';

export const runtime = 'nodejs';

export async function POST(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const session = await auth();
  if (!session?.user?.id) return new Response('Unauthorized', { status: 401 });
  const { id } = await params;
  if (!/^[0-9a-f-]{36}$/.test(id)) return new Response('Bad request', { status: 400 });
  const ok = await setExerciseVerified(session.user.id, id);
  if (!ok) return new Response('Not found', { status: 404 });
  return Response.json({ ok: true });
}
```

- [ ] **Step 4: Suite + tsc + lint green.** Commit:

```bash
git add src/app/api/exercises "src/app/(app)/today/page.tsx" src/ui/today messages/pl.json tests/ui/today
git commit -m "ui: technique-video deep links with verify control on /today"
```

### Task 8: e2e

**Files:**
- Modify: `src/app/api/dev/seed-plan-item/route.ts`, `e2e/walkthrough.spec.ts`

- [ ] **Step 1: Seed extension** — accept optional JSON body `{ withVideo?: boolean }`; when true, after inserting the plan item also upsert an exercises row for the seeded exercise:

```ts
  const body = (await req.json().catch(() => null)) as { withVideo?: boolean } | null;
  if (body?.withVideo) {
    await db
      .insert(exercises)
      .values({
        userId: session.user.id,
        name: 'podciąganie',
        videoUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
        videoTitle: 'Mock technique video',
        videoAuthor: 'Mock channel',
        demoStartSec: 42,
        verified: false,
        researchStatus: 'done',
      })
      .onConflictDoUpdate({
        target: [exercises.userId, exercises.name],
        set: { videoUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', demoStartSec: 42, researchStatus: 'done' },
      });
  }
```

(Change the handler signature to `POST(req: Request)`.)

- [ ] **Step 2: e2e test** (same onboarding pattern as the mini-chat test; seed with `data: { withVideo: true }`):

```ts
  test('today: technique video link renders with timestamp and can be verified', async ({ page }) => {
    await devLogin(page, 'exvideo');

    await page.getByPlaceholder('Napisz wiadomość...').fill('zaktualizuj profil');
    await chatSendButton(page).click();
    await expect(page.getByText('Narzędzie wykonane')).toBeVisible({ timeout: 15_000 });

    await page.getByPlaceholder('Napisz wiadomość...').fill('utworz cel testowy');
    await chatSendButton(page).click();
    await expect(page.getByText('Narzędzie wykonane').nth(1)).toBeVisible({ timeout: 15_000 });

    const seedResp = await page.request.post('/api/dev/seed-plan-item', {
      data: { withVideo: true },
    });
    expect(seedResp.ok()).toBeTruthy();

    await page.goto('/today');
    const link = page.getByRole('link', { name: /wideo: technika/ });
    await expect(link).toBeVisible();
    await expect(link).toHaveAttribute(
      'href',
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42s',
    );
    await expect(page.getByText('niezweryfikowane')).toBeVisible();

    await page.getByRole('button', { name: 'Zatwierdź wideo' }).click();
    await expect(page.getByText('niezweryfikowane')).not.toBeVisible({ timeout: 10_000 });
  });
```

- [ ] **Step 3: Run the FULL e2e with the mandatory mock cycle** (LLM_MOCK=true → force-recreate → wait for 200 → `pnpm test:e2e` → LLM_MOCK=false → force-recreate → verify `printenv LLM_MOCK` is false). NEVER run e2e with the mock off. Note: under the mock, the seeded plan item ALSO fires the research trigger; the job will run with mocked LLM text, find no URL, and mark `no_video` — but the seed's `onConflictDoUpdate` rewrites the row, and ordering between job and upsert is racy. To make the e2e deterministic, the seed upsert must run AFTER the plan insert (it does) and the assertion page-load happens after both; if flake appears, set the seeded exercises row's name to a name NOT present in the plan payload? NO — the link match requires the name to match. Instead: the trigger only enqueues for NEWLY INSERTED exercises rows; making the seed upsert the row FIRST (move the withVideo block BEFORE the planItems insert) means the trigger sees the row existing and never enqueues — race eliminated. Do that and note it in a comment.

- [ ] **Step 4: Commit**

```bash
git add src/app/api/dev/seed-plan-item/route.ts e2e/walkthrough.spec.ts
git commit -m "test: e2e for technique-video link and verify flow"
```

### Task 9: final verification + review + docs

- [ ] Full battery: `pnpm test && pnpm exec tsc --noEmit && pnpm lint && pnpm build`
- [ ] e2e mock cycle green (15 tests)
- [ ] Real-Gemini smoke: with LLM_MOCK=false, as a FRESH dev-login user (seed goal+profile via SQL like the part-1 smoke), seed a plan item, wait for the research job (~30 s), confirm the exercises row has a live URL + sane demo_start_sec, and the link renders on /today. This spends ~$0.03. Check `llm_calls` rows appeared for the pipeline calls.
- [ ] `/code-review` medium on the full diff range; fix critical/major; re-verify.
- [ ] Update `docs/superpowers/feedback/2026-06-10-first-playtest.md` item 10: part 3 done (commits). Update `docs/superpowers/plans/00-roadmap.md` if it tracks item-10 work. Add the exercises table + research pipeline to CLAUDE.md's "Where things live" only if the existing structure section lists server modules at that granularity (it lists `server/agent/*` — add a one-line `exercises/` entry).
