# Second Playtest Fixes Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Fix all 4 items from `docs/superpowers/feedback/2026-06-11-second-playtest.md`: adaptive kg/RPE logger columns, non-overlapping close-day card, video research hit rate, and the contradictory verify affordance.

**Architecture:** Items 1/2/4 are contained UI changes in `src/ui/today/` + i18n. Item 3 restructures the deterministic research pipeline in `src/server/exercises/research.ts` to walk multiple search candidates and query variants through the existing code-enforced gates (allowlist → oEmbed → watch-gate), plus a plural URL extractor in `src/server/video/validate.ts`. No schema changes. After code lands, existing `no_video` rows are reset to `pending` so the reconciler re-runs them through the improved pipeline.

**Tech Stack:** Next.js 16 / React 19 client components, Vitest 4 + Testing Library (all mocked, host-side), Gemini via `src/server/llm/gemini.ts` wrapper (mocked in tests).

**Decisions made (user out, lean options from the feedback log):**
- Item 1: kg/RPE columns driven by target presence; per-exercise "+ kg" / "+ RPE" reveal links; system prompt told to prescribe `rpe` where effort control matters (keeps `avg_rpe` chart fed).
- Item 2: option (a) — drop `sticky` entirely. Simplest, zero overlap ever; users scroll to "Zapisz sesję" anyway and the card sits right after it.
- Item 3: options (a)+(b) — up to 3 candidates per search walked through oEmbed + watch-gate; second search with the parenthetical-stripped name; search prompt itself asks for Polish AND English search terms. No YouTube Data API (separate infra discussion).
- Item 4: verify button becomes a labeled text action "Potwierdź" (keeps `verifyVideo` aria-label).

---

### Task 1: SessionLogger — kg/RPE columns only when the target prescribes them, with per-exercise reveal

**Files:**
- Modify: `src/ui/today/SessionLogger.tsx`
- Modify: `messages/pl.json` (Today namespace)
- Test: `tests/ui/today/SessionLogger.test.tsx`

- [ ] **Step 1: Update tests to the new contract**

In `tests/ui/today/SessionLogger.test.tsx`:

1. Add to the `wrap` messages `Today` object:
```ts
        addWeightCol: '+ kg',
        addRpeCol: '+ RPE',
```

2. Change the main fixture's target so the header-row test still sees all three columns (RPE now needs a target to show):
```ts
const planned = {
  title: 'Heavy Pull',
  blocks: [
    {
      name: 'Główna praca',
      exercises: [
        {
          exercise_name: 'podciąganie z obciążeniem',
          target: { sets: 3, reps: 5, weight_kg: 12, rpe: 8 },
        },
      ],
    },
  ],
  estimated_duration_min: 45,
  coach_notes: 'Skup się na fazie ekscentrycznej.',
};
```
(RPE inputs must stay UNprefilled — target rpe is a prescription, not an observation.)

3. REPLACE the test `'always offers a weight input, even for duration-only targets'` with:
```tsx
  it('hides weight and RPE for duration-only targets until revealed', () => {
    const timed = {
      title: 'Plank',
      blocks: [
        {
          name: 'Core',
          exercises: [{ exercise_name: 'Plank', target: { sets: 3, duration_sec: 60 } }],
        },
      ],
      estimated_duration_min: 10,
    };
    render(wrap(<SessionLogger planItemId="pi-5" planned={timed} onSubmit={vi.fn()} />));
    expect(screen.queryByPlaceholderText('kg')).not.toBeInTheDocument();
    expect(screen.queryByPlaceholderText('RPE')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '+ kg' }));
    expect(screen.getAllByPlaceholderText('kg')).toHaveLength(3);
    fireEvent.click(screen.getByRole('button', { name: '+ RPE' }));
    expect(screen.getAllByPlaceholderText('RPE')).toHaveLength(3);
  });
```

4. Add a test that bodyweight rep work shows neither kg nor RPE by default:
```tsx
  it('shows only reps for a bodyweight reps-only target', () => {
    const bw = {
      title: 'Pull day',
      blocks: [
        {
          name: 'Główne ciągnięcie',
          exercises: [
            { exercise_name: 'podciąganie na kółkach', target: { sets: 3, reps: 8 } },
          ],
        },
      ],
      estimated_duration_min: 30,
    };
    render(wrap(<SessionLogger planItemId="pi-6" planned={bw} onSubmit={vi.fn()} />));
    expect(screen.getAllByPlaceholderText('powt.')).toHaveLength(3);
    expect(screen.queryByPlaceholderText('kg')).not.toBeInTheDocument();
    expect(screen.queryByPlaceholderText('RPE')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '+ kg' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '+ RPE' })).toBeInTheDocument();
  });
```

5. Add a test that an entered revealed value is submitted:
```tsx
  it('submits weight entered through the reveal affordance', () => {
    const onSubmit = vi.fn();
    const bw = {
      title: 'Pull day',
      blocks: [
        {
          name: 'Główne ciągnięcie',
          exercises: [{ exercise_name: 'podciąganie', target: { sets: 1, reps: 8 } }],
        },
      ],
      estimated_duration_min: 30,
    };
    render(wrap(<SessionLogger planItemId="pi-7" planned={bw} onSubmit={onSubmit} />));
    fireEvent.click(screen.getByRole('button', { name: '+ kg' }));
    fireEvent.change(screen.getByPlaceholderText('kg'), { target: { value: '5' } });
    fireEvent.click(screen.getByRole('button', { name: 'Zapisz' }));
    const actual = onSubmit.mock.calls[0]![0];
    expect(actual.blocks[0].exercises[0].sets[0]).toEqual(
      expect.objectContaining({ reps: 8, weight_kg: 5 }),
    );
  });
```

6. The existing test `'renders duration input instead of reps for time-based targets and submits duration_sec'` asserts duration inputs only — it still passes. The header-row test (`'shows a labeled column header row'`) passes via the fixture change. The reveal buttons must NOT render when the column is already shown — covered implicitly by `'shows a labeled column header row'`? No — add the assertion to that test:
```tsx
    expect(screen.queryByRole('button', { name: '+ kg' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '+ RPE' })).not.toBeInTheDocument();
```

- [ ] **Step 2: Run tests to verify the new ones fail**

Run: `pnpm test -- tests/ui/today/SessionLogger.test.tsx`
Expected: FAIL — new tests can't find `+ kg`/`+ RPE` buttons; duration-only test finds kg inputs that should be absent.

- [ ] **Step 3: Implement in SessionLogger.tsx**

Replace the `Columns` type + `columnsForTarget`:
```ts
// Which inputs a set row shows, derived from the exercise's planned target.
// Every field that gets prefilled MUST have a visible column (a hidden prefill
// would be silently submitted as data the user never saw). Weight and RPE only
// when prescribed — bodyweight rep work otherwise drowns in irrelevant inputs;
// a per-exercise reveal covers "I added load anyway".
type Columns = {
  reps: boolean;
  weight: boolean;
  rpe: boolean;
  duration: boolean;
  distance: boolean;
};

function columnsForTarget(target: Record<string, unknown>): Columns {
  const duration = target.duration_sec !== undefined;
  const distance = target.distance_m !== undefined;
  return {
    reps: target.reps !== undefined || (!duration && !distance),
    weight: target.weight_kg !== undefined,
    rpe: target.rpe !== undefined,
    duration,
    distance,
  };
}
```

Add reveal state inside the component (after the `blocks` useState):
```ts
  // Per-exercise user-revealed optional columns, keyed `${bIdx}:${eIdx}`.
  const [revealed, setRevealed] = useState<Record<string, { weight?: boolean; rpe?: boolean }>>(
    {},
  );
  const reveal = (key: string, col: 'weight' | 'rpe') =>
    setRevealed((prev) => ({ ...prev, [key]: { ...prev[key], [col]: true } }));
```

In the exercise render, merge planned-derived and revealed columns:
```ts
            const exKey = `${bIdx}:${eIdx}`;
            const base = columnsForTarget(
              (planned.blocks[bIdx]?.exercises[eIdx]?.target ?? {}) as Record<string, unknown>,
            );
            const cols: Columns = {
              ...base,
              weight: base.weight || !!revealed[exKey]?.weight,
              rpe: base.rpe || !!revealed[exKey]?.rpe,
            };
```

Header row: wrap the RPE header in `{cols.rpe && ...}` like the others:
```tsx
                  {cols.weight && <span className="w-24">{t('colWeight')}</span>}
                  {cols.rpe && <span className="w-20">{t('colRpe')}</span>}
```

Set row: wrap the RPE `<Input>` in `{cols.rpe && ( ... )}` (same pattern as weight).

Footer: replace the single add-set button with a row of small actions:
```tsx
              <div className="flex items-center gap-3">
                <button
                  type="button"
                  onClick={() => addSet(bIdx, eIdx)}
                  className="text-xs text-sky-400"
                >
                  {t('addSet')}
                </button>
                {!cols.weight && (
                  <button
                    type="button"
                    onClick={() => reveal(exKey, 'weight')}
                    className="text-xs text-neutral-500 hover:text-neutral-300"
                  >
                    {t('addWeightCol')}
                  </button>
                )}
                {!cols.rpe && (
                  <button
                    type="button"
                    onClick={() => reveal(exKey, 'rpe')}
                    className="text-xs text-neutral-500 hover:text-neutral-300"
                  >
                    {t('addRpeCol')}
                  </button>
                )}
              </div>
```

In `messages/pl.json` Today namespace add:
```json
  "addWeightCol": "+ kg",
  "addRpeCol": "+ RPE",
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `pnpm test -- tests/ui/today/SessionLogger.test.tsx`
Expected: PASS (all).

- [ ] **Step 5: Commit**

```bash
git add src/ui/today/SessionLogger.tsx messages/pl.json tests/ui/today/SessionLogger.test.tsx
git commit -m "ui: show kg/RPE logger columns only when the target prescribes them"
```

---

### Task 2: System prompt — prescribe `rpe` where effort control matters

**Files:**
- Modify: `src/server/agent/prompts/system.en.md` (Plan tools section, after the `update_plan_item` line ~137)

- [ ] **Step 1: Add the guidance line**

After the `add_plan_item` / `update_plan_item` bullet lines, add:
```markdown
- Set targets: include `rpe` in set targets for strength work where effort control matters. The /today logger only shows an RPE input when the target carries one, and the `avg_rpe` chart depends on logged RPE. Same for `weight_kg` — prescribe it whenever load is part of the exercise, or the user gets no weight input.
```

- [ ] **Step 2: Sanity check tests still pass (prompt is data, no code path)**

Run: `pnpm test`
Expected: PASS.

- [ ] **Step 3: Commit**

```bash
git add src/server/agent/prompts/system.en.md
git commit -m "agent: prescribe rpe/weight targets so the logger offers the inputs"
```

---

### Task 3: CloseDayCard — drop sticky positioning

**Files:**
- Modify: `src/ui/today/CloseDayCard.tsx:51-52`

- [ ] **Step 1: Remove the sticky classes**

Replace:
```tsx
      {/* Opaque bg required: the card floats over scrolling plan items while sticky. */}
      <article className="sticky bottom-[var(--bottom-nav-clearance)] rounded-lg border border-amber-500/40 bg-[#221b0a] shadow-lg shadow-black/50 p-3 flex flex-col gap-2">
```
with:
```tsx
      {/* Deliberately NOT sticky: a pinned card floats over the session logger while
          scrolling (second-playtest item 2). It sits after the logger instead — the
          user ends up here anyway after "Zapisz sesję". */}
      <article className="rounded-lg border border-amber-500/40 bg-[#221b0a] shadow-lg shadow-black/50 p-3 flex flex-col gap-2">
```

- [ ] **Step 2: Run the component test**

Run: `pnpm test -- tests/ui/today/CloseDayCard.test.tsx`
Expected: PASS (test asserts behavior, not positioning).

- [ ] **Step 3: Commit**

```bash
git add src/ui/today/CloseDayCard.tsx
git commit -m "ui: drop sticky positioning from the close-day card"
```

---

### Task 4: Verify affordance — labeled action instead of a bare green check

**Files:**
- Modify: `src/ui/today/SessionLogger.tsx` (video row, currently the `✓` button)
- Modify: `messages/pl.json` (Today namespace)
- Test: `tests/ui/today/SessionLogger.test.tsx`

- [ ] **Step 1: Extend the unverified-marker test**

In `'shows the unverified marker and a verify button when not verified'`, after the existing assertions add:
```tsx
    expect(screen.getByRole('button', { name: 'Zatwierdź wideo' })).toHaveTextContent(
      'Potwierdź',
    );
```
And add to the `wrap` messages `Today` object:
```ts
        confirmVideo: 'Potwierdź',
```

- [ ] **Step 2: Run to verify it fails**

Run: `pnpm test -- tests/ui/today/SessionLogger.test.tsx`
Expected: FAIL — button content is `✓`.

- [ ] **Step 3: Implement**

In `SessionLogger.tsx` replace the verify button body:
```tsx
                          {onVerifyVideo && (
                            <button
                              type="button"
                              onClick={() => onVerifyVideo(video.id)}
                              title={t('verifyVideo')}
                              aria-label={t('verifyVideo')}
                              className="text-emerald-400 hover:text-emerald-300 text-xs underline decoration-emerald-700"
                            >
                              {t('confirmVideo')}
                            </button>
                          )}
```

In `messages/pl.json` Today namespace add:
```json
  "confirmVideo": "Potwierdź",
```

- [ ] **Step 4: Run tests**

Run: `pnpm test -- tests/ui/today/SessionLogger.test.tsx`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/ui/today/SessionLogger.tsx messages/pl.json tests/ui/today/SessionLogger.test.tsx
git commit -m "ui: label the video verify action instead of a bare check glyph"
```

---

### Task 5: validate.ts — plural allowlisted-URL extractor

**Files:**
- Modify: `src/server/video/validate.ts`
- Test: `tests/server/video/validate.test.ts`

- [ ] **Step 1: Write failing tests**

Append to `tests/server/video/validate.test.ts` (match its existing import style; add `extractAllowedVideoUrls` to the import):
```ts
describe('extractAllowedVideoUrls', () => {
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
```

- [ ] **Step 2: Run to verify failure**

Run: `pnpm test -- tests/server/video/validate.test.ts`
Expected: FAIL — `extractAllowedVideoUrls` not exported.

- [ ] **Step 3: Implement in validate.ts**

Add below `extractAllowedVideoUrl` (keep the singular — other call sites and tests use it):
```ts
// Plural variant for candidate walks: every allowlisted URL in the text, in order,
// deduped, capped. Same trailing-punctuation trim as the singular.
export function extractAllowedVideoUrls(text: string, max = 5): string[] {
  const candidates = text.match(/https:\/\/\S+/g) ?? [];
  const out: string[] = [];
  for (const raw of candidates) {
    const candidate = raw.replace(/[).,;!?]+$/, '');
    if (isAllowedVideoUrl(candidate) && !out.includes(candidate)) out.push(candidate);
    if (out.length >= max) break;
  }
  return out;
}
```

- [ ] **Step 4: Run tests**

Run: `pnpm test -- tests/server/video/validate.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/server/video/validate.ts tests/server/video/validate.test.ts
git commit -m "video: extract multiple allowlisted candidate URLs"
```

---

### Task 6: research.ts — walk multiple candidates and query variants

**Files:**
- Modify: `src/server/exercises/research.ts`
- Test: `tests/server/exercises/research.test.ts`

Pipeline semantics (cost-bounded): up to 2 search queries (full name, then the name with a trailing parenthetical stripped); each search yields up to 3 allowlisted candidates; each candidate goes oEmbed → watch-gate (2 windows); first `match` wins and ends the walk. Worst case ≈ 2 searches + 6 oEmbeds + 12 cheap low-res windows; typical stays 1 search + 1-2 windows.

- [ ] **Step 1: Write failing tests**

In `tests/server/exercises/research.test.ts`:

1. Make the oEmbed fetch mock URL-aware where needed (default stays the resolve-all mock).

2. Add tests:
```ts
  it('walks to the second candidate when the first fails oEmbed', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string) => {
        const dead = String(input).includes(encodeURIComponent('watch?v=deadbeef000'));
        return dead
          ? { ok: false, status: 404 }
          : { ok: true, json: async () => ({ title: 'Good', author_name: 'Coach' }) };
      }),
    );
    genMock
      .mockResolvedValueOnce(
        streamOf(
          'https://www.youtube.com/watch?v=deadbeef000\nhttps://www.youtube.com/watch?v=dQw4w9WgXcQ',
        ),
      )
      .mockResolvedValueOnce(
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
    genMock
      .mockResolvedValueOnce(
        streamOf(
          'https://www.youtube.com/watch?v=aaaaaaaaaaa\nhttps://www.youtube.com/watch?v=dQw4w9WgXcQ',
        ),
      )
      // candidate 1: both windows refuse
      .mockResolvedValueOnce(
        streamOf('{"verdict":"no_match","confidence":0.8,"demo_start_sec":0,"video_shows":"anatomy"}'),
      )
      .mockResolvedValueOnce(
        streamOf('{"verdict":"no_match","confidence":0.8,"demo_start_sec":0,"video_shows":"anatomy"}'),
      )
      // candidate 2: first window matches
      .mockResolvedValueOnce(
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

  it('retries with the parenthetical-stripped query when the first search yields nothing', async () => {
    genMock
      .mockResolvedValueOnce(streamOf('Nie znalazłem.')) // query 1: full name
      .mockResolvedValueOnce(streamOf('https://www.youtube.com/watch?v=dQw4w9WgXcQ')) // query 2
      .mockResolvedValueOnce(
        streamOf('{"verdict":"match","confidence":0.9,"demo_start_sec":0,"video_shows":"demo"}'),
      );
    const r = await researchExercise({
      userId: 'u1',
      exerciseName: 'uginanie ramion z hantlami (hammer curls)',
    });
    expect(r.status).toBe('done');
    expect(genMock).toHaveBeenCalledTimes(3);
  });

  it('no candidates from any query → no_video', async () => {
    genMock
      .mockResolvedValueOnce(streamOf('Nic.'))
      .mockResolvedValueOnce(streamOf('Nadal nic.'));
    const r = await researchExercise({
      userId: 'u1',
      exerciseName: 'uginanie ramion z hantlami (hammer curls)',
    });
    expect(r.status).toBe('no_video');
    expect(genMock).toHaveBeenCalledTimes(2);
    expect(markResearched).toHaveBeenCalledWith(expect.objectContaining({ video: null }));
  });
```

3. Existing tests that must keep passing unchanged: names without parentheticals (`'podciąganie'`, `'trucht'`) produce exactly ONE search query, so `'no URL found by search → no_video, no watch calls'` (1 gen call) and `'both windows no_match → stored as no_video'` (3 gen calls) keep their call counts.

- [ ] **Step 2: Run to verify failures**

Run: `pnpm test -- tests/server/exercises/research.test.ts`
Expected: new tests FAIL (single-candidate pipeline stops at first failure).

- [ ] **Step 3: Implement in research.ts**

Replace the `findVideoUrl` helper with:
```ts
// Query variants: agent-authored names are often "polish name (common/english name)" —
// when the full compound phrase finds nothing, the stripped base name often does.
// Exported for tests.
export function searchQueriesFor(exerciseName: string): string[] {
  const stripped = exerciseName.replace(/\s*\([^)]*\)\s*$/, '').trim();
  return stripped && stripped !== exerciseName ? [exerciseName, stripped] : [exerciseName];
}

const MAX_CANDIDATES_PER_QUERY = 3;

async function findVideoCandidates(userId: string, query: string): Promise<string[]> {
  const text = await generateOnceText(
    userId,
    [
      {
        text:
          `Find up to ${MAX_CANDIDATES_PER_QUERY} high-quality instructional YouTube videos ` +
          `showing correct technique for the exercise "${query}" (strength/fitness training ` +
          `context). Search with both the Polish and the common English name of the exercise. ` +
          `Reply with ONLY canonical watch URLs (https://www.youtube.com/watch?v=...), one per ` +
          `line, best first, nothing else.`,
      },
    ],
    { grounded: true },
  );
  return extractAllowedVideoUrls(text, MAX_CANDIDATES_PER_QUERY);
}
```
(import `extractAllowedVideoUrls` instead of `extractAllowedVideoUrl`.)

Replace the middle of `researchExercise` (everything between `markResearchStarted` and the final `markResearched`/return) with a candidate walk. The accepted-candidate tail (confirm + store) keeps its current code, just receives `url`, `oembed`, `verdict` from the walk:
```ts
  await markResearchStarted(userId, exerciseName);

  let accepted: { url: string; oembed: OembedInfo; verdict: WatchVerdict } | null = null;

  for (const query of searchQueriesFor(exerciseName)) {
    const candidates = await findVideoCandidates(userId, query);
    if (candidates.length === 0) {
      log.info({ userId, exerciseName, query }, 'exercise research: no candidate URL from search');
      continue;
    }
    for (const url of candidates) {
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
      break;
    }
    if (accepted) break;
  }

  if (!accepted) {
    await markResearched({ userId, name: exerciseName, video: null });
    return { status: 'no_video' };
  }

  const { url, oembed, verdict } = accepted;
  // ... existing confirm-timestamp + markResearched tail unchanged ...
```
Import `OembedInfo` type from `@/server/video/validate`.

- [ ] **Step 4: Run tests**

Run: `pnpm test -- tests/server/exercises/research.test.ts tests/server/exercises/`
Expected: PASS (new + all existing).

- [ ] **Step 5: Commit**

```bash
git add src/server/exercises/research.ts tests/server/exercises/research.test.ts
git commit -m "exercises: walk multiple search candidates and query variants"
```

---

### Task 7: Re-queue this session's no_video rows + smoke the improved pipeline

**Files:** none (runtime ops against the dev stack)

- [ ] **Step 1: Verify the dev stack picked up the new code** (`pnpm dev:logs` — Turbopack hot-reloads; for server modules confirm by the next step's behavior)

- [ ] **Step 2: Reset dead-end rows to pending**

```bash
docker compose -f compose.dev.yml exec -T db psql -U app -d fitness -c \
  "UPDATE exercises SET research_status='pending', research_attempts=0, updated_at=now() - interval '10 minutes' WHERE research_status='no_video';"
```
(backdating `updated_at` makes the reconciler's 5-min staleness window pick them up on the next sweep.)

- [ ] **Step 3: Watch the pipeline run (real Gemini, ~$0.05-0.10/exercise worst case)**

```bash
docker compose -f compose.dev.yml logs -f app | grep -iE "exercise research|researched"
```
Expected: each row either `exercise researched` (with URL) or a fully-logged refusal trail. Then:
```bash
docker compose -f compose.dev.yml exec -T db psql -U app -d fitness -c \
  "SELECT name, research_status, video_url IS NOT NULL AS has_video FROM exercises ORDER BY name;"
```
Record the new hit rate in the feedback file's item-3 triage line.

---

### Task 8: Full verification, review, docs

- [ ] **Step 1: Full test suite + types + lint**

```bash
pnpm test && pnpm exec tsc --noEmit && pnpm lint
```
Expected: all green.

- [ ] **Step 2: Code review** — run the `/code-review` skill on the accumulated diff (medium effort); fix critical/major findings; re-run tests after fixes.

- [ ] **Step 3: Update the feedback file** — fill the four `**Triage:**` lines in `docs/superpowers/feedback/2026-06-11-second-playtest.md` with `done — implemented 2026-06-11 (commits <range>)` plus the item-3 measured hit rate.

- [ ] **Step 4: Commit docs**

```bash
git add docs/superpowers/feedback/2026-06-11-second-playtest.md docs/superpowers/plans/2026-06-11-second-playtest-fixes.md
git commit -m "docs: second playtest feedback triage + fixes plan"
```
