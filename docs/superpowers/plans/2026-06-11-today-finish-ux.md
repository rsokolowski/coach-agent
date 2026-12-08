# /today Finish-Flow Overhaul Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Per-exercise "Gotowe" drafts saved via `PATCH /api/sessions`, a combined "Zapisz i zamknij dzień" CTA for the day's last session, RPE prefill from the planned target, and an RPE explainer — per the approved spec `docs/superpowers/specs/2026-06-11-today-finish-ux-design.md`.

**Architecture:** The backend keeps plan item = session; drafts are partial `actual` payloads written to `plan_items.actual` while `status` stays `planned` (new PATCH handler, no migration — payloads are jsonb). The /today page gets a thin client wrapper (`TodayClient`) that owns shared close-day state via a new `useCloseDay` hook, so both the standalone close card and the combined CTA drive one drawer. `SessionLogger` becomes granular: per-exercise completed toggle + notes, state seeded from the stored draft.

**Tech Stack:** Next.js 16 App Router, React 19, Drizzle, zod, Vitest 4 + Testing Library (jsdom, `globals: false` — import from `vitest`, cleanup handled by `tests/setup.ts`), Playwright e2e against the dev stack.

**Worktree:** All work happens in `<repo>/.claude/worktrees/today-finish-ux` (branch `worktree-today-finish-ux`). Run all commands from that directory. Do NOT touch `.claude/worktrees/chat-photos` (someone else's concurrent work).

**Conventions that bite:** TypeScript strict + `noUncheckedIndexedAccess` (index access yields `T | undefined` — guard or `!` deliberately). Polish UI strings ONLY in `messages/pl.json` (English keys). No real DB/LLM in tests — mock `@/server/db/client` etc. at module boundary. Commits: imperative, scoped prefix, no emoji.

---

### Task 1: Draft schema fields + `PATCH /api/sessions`

**Files:**
- Modify: `src/server/agent/shapes.ts` (ActualExerciseSchema, ~line 121)
- Modify: `src/app/api/sessions/route.ts` (add PATCH export)
- Test: `tests/server/api/sessions.test.ts` (new file, new directory)

- [ ] **Step 1: Write the failing route test**

Create `tests/server/api/sessions.test.ts`:

```tsx
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { NextRequest } from 'next/server';

const { authMock, getActiveGoalMock, selectRows, updateCalls, enqueueMock } = vi.hoisted(() => ({
  authMock: vi.fn(),
  getActiveGoalMock: vi.fn(),
  selectRows: { current: [] as unknown[] },
  updateCalls: [] as Array<Record<string, unknown>>,
  enqueueMock: vi.fn(),
}));

vi.mock('@/server/auth', () => ({ auth: (...a: unknown[]) => authMock(...a) }));
vi.mock('@/server/db/queries', () => ({
  getActiveGoal: (...a: unknown[]) => getActiveGoalMock(...a),
}));
vi.mock('@/server/jobs/enqueue', () => ({
  enqueueSessionReview: (...a: unknown[]) => enqueueMock(...a),
}));
vi.mock('@/server/log', () => ({ log: { error: vi.fn(), info: vi.fn(), warn: vi.fn() } }));
vi.mock('@/server/db/client', () => ({
  db: {
    select: () => ({
      from: () => ({ where: () => ({ limit: () => Promise.resolve(selectRows.current) }) }),
    }),
    update: () => ({
      set: (vals: Record<string, unknown>) => ({
        where: () => {
          updateCalls.push(vals);
          return Promise.resolve();
        },
      }),
    }),
  },
}));

import { PATCH } from '@/app/api/sessions/route';

const UUID = '11111111-2222-4333-8444-555555555555';

// completed + notes are the new ActualExerciseSchema fields — the strict zod
// schema rejects unknown keys, so this payload passing validation IS the schema test.
const VALID_ACTUAL = {
  blocks: [
    {
      name: 'Główna praca',
      exercises: [
        { exercise_name: 'podciąganie', sets: [{ reps: 5 }], completed: true, notes: 'łatwe' },
      ],
    },
  ],
};

function patchReq(body: unknown): NextRequest {
  return new Request('http://test.local/api/sessions', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }) as unknown as NextRequest;
}

beforeEach(() => {
  authMock.mockReset();
  getActiveGoalMock.mockReset();
  enqueueMock.mockReset();
  selectRows.current = [];
  updateCalls.length = 0;
  authMock.mockResolvedValue({ user: { id: 'user-1' } });
  getActiveGoalMock.mockResolvedValue({ id: 'goal-1' });
});

describe('PATCH /api/sessions (draft save)', () => {
  it('401 without a session', async () => {
    authMock.mockResolvedValue(null);
    const res = await PATCH(patchReq({ plan_item_id: UUID, actual: VALID_ACTUAL }));
    expect(res.status).toBe(401);
  });

  it('400 on invalid body', async () => {
    const res = await PATCH(patchReq({ plan_item_id: 'not-a-uuid', actual: VALID_ACTUAL }));
    expect(res.status).toBe(400);
  });

  it('409 without an active goal', async () => {
    getActiveGoalMock.mockResolvedValue(null);
    const res = await PATCH(patchReq({ plan_item_id: UUID, actual: VALID_ACTUAL }));
    expect(res.status).toBe(409);
  });

  it('404 when the item belongs to another goal', async () => {
    selectRows.current = [{ id: UUID, goalId: 'other-goal', status: 'planned' }];
    const res = await PATCH(patchReq({ plan_item_id: UUID, actual: VALID_ACTUAL }));
    expect(res.status).toBe(404);
  });

  it('409 once the item is no longer planned', async () => {
    selectRows.current = [{ id: UUID, goalId: 'goal-1', status: 'done' }];
    const res = await PATCH(patchReq({ plan_item_id: UUID, actual: VALID_ACTUAL }));
    expect(res.status).toBe(409);
  });

  it('saves the draft without touching status and enqueues nothing', async () => {
    selectRows.current = [{ id: UUID, goalId: 'goal-1', status: 'planned' }];
    const res = await PATCH(patchReq({ plan_item_id: UUID, actual: VALID_ACTUAL }));
    expect(res.status).toBe(200);
    expect(updateCalls).toHaveLength(1);
    const vals = updateCalls[0]!;
    expect(vals.actual).toEqual(VALID_ACTUAL);
    expect(vals).not.toHaveProperty('status');
    expect(vals).not.toHaveProperty('completedAt');
    expect(enqueueMock).not.toHaveBeenCalled();
  });
});
```

- [ ] **Step 2: Run it — expect failure**

Run: `pnpm vitest run tests/server/api/sessions.test.ts`
Expected: FAIL — `PATCH` is not exported (and/or zod rejects `completed`/`notes` as unknown strict keys).

- [ ] **Step 3: Add the schema fields**

In `src/server/agent/shapes.ts`, extend `ActualExerciseSchema`:

```ts
export const ActualExerciseSchema = z
  .object({
    exercise_name: z.string().min(1),
    sets: z.array(ActualSetSchema),
    skipped: z.boolean().optional(),
    // Draft-logging fields (second-playtest items 5-7): the "Gotowe" state and
    // per-exercise user notes. Present on drafts AND final payloads.
    completed: z.boolean().optional(),
    notes: z.string().optional(),
  })
  .strict();
```

- [ ] **Step 4: Add the PATCH handler**

In `src/app/api/sessions/route.ts`, after the existing `POST`:

```ts
// Draft save: persists a partial `actual` while the item stays `planned`.
// Deliberately does NOT set status/completedAt and does NOT enqueue
// session_review — finalization is POST's job.
export async function PATCH(req: NextRequest) {
  const session = await auth();
  if (!session?.user?.id) return jsonError(401, 'Unauthorized', { code: 'unauthorized' });
  const userId = session.user.id;

  const json = await req.json().catch(() => null);
  const parsed = bodySchema.safeParse(json);
  if (!parsed.success) {
    return jsonError(400, 'Invalid body', {
      code: 'invalid_body',
      details: parsed.error.flatten(),
    });
  }
  const { plan_item_id, actual } = parsed.data;

  const active = await getActiveGoal(userId);
  if (!active) return jsonError(409, 'No active goal', { code: 'no_active_goal' });

  const rows = await db.select().from(planItems).where(eq(planItems.id, plan_item_id)).limit(1);
  const item = rows[0];
  if (!item || item.goalId !== active.id) {
    return jsonError(404, 'plan_item not found', { code: 'not_found' });
  }
  if (item.status !== 'planned') {
    return jsonError(409, 'plan_item already logged', { code: 'already_logged' });
  }

  await db
    .update(planItems)
    .set({ actual, updatedAt: new Date() })
    .where(eq(planItems.id, plan_item_id));

  return Response.json({ ok: true, plan_item_id });
}
```

- [ ] **Step 5: Run the test again, then the full suite + typecheck**

Run: `pnpm vitest run tests/server/api/sessions.test.ts` → all 6 PASS.
Run: `pnpm test && pnpm exec tsc --noEmit` → everything green.

- [ ] **Step 6: Commit**

```bash
git add src/server/agent/shapes.ts src/app/api/sessions/route.ts tests/server/api/sessions.test.ts
git commit -m "today: draft saves via PATCH /api/sessions; completed/notes on actual exercises"
```

---

### Task 2: RPE prefill + RPE explainer

**Files:**
- Modify: `src/ui/today/SessionLogger.tsx` (`initialBlocks` ~line 57, header row ~line 268)
- Modify: `messages/pl.json` (`Today` namespace)
- Test: `tests/ui/today/SessionLogger.test.tsx`

- [ ] **Step 1: Write the failing tests**

In `tests/ui/today/SessionLogger.test.tsx`, add to the `Today` messages object inside `wrap()`:

```ts
        rpeInfoLabel: 'Co to jest RPE?',
        rpeInfoText: 'RPE to skala 1-10 subiektywnego wysiłku.',
```

Add tests (the existing `planned` fixture already has `rpe: 8` on the target):

```tsx
  it('prefills RPE from target.rpe', () => {
    const onSubmit = vi.fn();
    render(wrap(<SessionLogger planItemId="pi-1" planned={planned} onSubmit={onSubmit} />));
    const rpeInputs = screen.getAllByPlaceholderText('RPE');
    expect(rpeInputs).toHaveLength(3);
    expect((rpeInputs[0] as HTMLInputElement).value).toBe('8');
  });

  it('toggles the RPE explainer from the column header', () => {
    const onSubmit = vi.fn();
    render(wrap(<SessionLogger planItemId="pi-1" planned={planned} onSubmit={onSubmit} />));
    expect(screen.queryByText(/skala 1-10/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Co to jest RPE?' }));
    expect(screen.getByText(/skala 1-10/)).toBeInTheDocument();
  });
```

- [ ] **Step 2: Run — expect failure**

Run: `pnpm vitest run tests/ui/today/SessionLogger.test.tsx`
Expected: FAIL — RPE input value is `''`, explainer button doesn't exist.

- [ ] **Step 3: Prefill RPE in `initialBlocks`**

In `SessionLogger.tsx`, inside `initialBlocks`, after the `distance` const add:

```ts
      const rpe =
        typeof target.rpe === 'number'
          ? target.rpe
          : target.rpe && typeof target.rpe === 'object'
            ? (target.rpe as { min: number }).min
            : undefined;
```

and include it in the per-set object:

```ts
        sets: Array.from({ length: setCount }, () => ({
          reps,
          weight_kg: weight === undefined ? undefined : Number(weight),
          rpe,
          duration_sec: duration,
          distance_m: distance,
        })),
```

- [ ] **Step 4: Add the explainer component and use it in the header row**

In `SessionLogger.tsx` (module scope, above `SessionLogger`):

```tsx
// Tap-friendly disclosure, not a hover tooltip — mobile is the primary surface.
function RpeHeader({ label, infoLabel, infoText }: { label: string; infoLabel: string; infoText: string }) {
  const [open, setOpen] = useState(false);
  return (
    <span className="w-20 relative inline-flex items-center gap-1">
      {label}
      <button
        type="button"
        aria-label={infoLabel}
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="rounded-full border border-neutral-600 text-neutral-400 size-3.5 leading-none text-[9px] inline-flex items-center justify-center hover:text-neutral-200"
      >
        ?
      </button>
      {open && (
        <span className="absolute bottom-full left-0 mb-1 z-10 w-56 normal-case tracking-normal rounded border border-neutral-700 bg-neutral-900 p-2 text-[11px] text-neutral-300 shadow-lg">
          {infoText}
        </span>
      )}
    </span>
  );
}
```

Replace the header span `{cols.rpe && <span className="w-20">{t('colRpe')}</span>}` with:

```tsx
                  {cols.rpe && (
                    <RpeHeader
                      label={t('colRpe')}
                      infoLabel={t('rpeInfoLabel')}
                      infoText={t('rpeInfoText')}
                    />
                  )}
```

- [ ] **Step 5: Add the Polish strings**

In `messages/pl.json`, `Today` namespace (next to `colRpe`):

```json
    "rpeInfoLabel": "Co to jest RPE?",
    "rpeInfoText": "RPE (Rate of Perceived Exertion) to skala 1-10 subiektywnego wysiłku. 8 oznacza, że na koniec serii zostały ci w zapasie około 2 powtórzenia. 10 to absolutne maksimum.",
```

- [ ] **Step 6: Run the tests + suite**

Run: `pnpm vitest run tests/ui/today/SessionLogger.test.tsx` → PASS (old tests too — the kg/reps prefill assertions are unaffected).
Run: `pnpm test && pnpm exec tsc --noEmit` → green.

- [ ] **Step 7: Commit**

```bash
git add src/ui/today/SessionLogger.tsx messages/pl.json tests/ui/today/SessionLogger.test.tsx
git commit -m "today: prefill RPE from planned target; RPE explainer on column header"
```

---

### Task 3: Granular logger — Gotowe toggle, per-exercise notes, draft restore

**Files:**
- Modify: `src/ui/today/SessionLogger.tsx`
- Modify: `src/ui/today/PlanItemCard.tsx`
- Modify: `src/ui/today/TodayList.tsx`
- Modify: `src/app/(app)/today/page.tsx`
- Modify: `messages/pl.json` (`Today` namespace)
- Test: `tests/ui/today/SessionLogger.test.tsx`

- [ ] **Step 1: Write the failing tests**

Add to the `Today` test messages in `wrap()`:

```ts
        exerciseDone: 'Gotowe',
        addNote: '+ notatka',
        exerciseNotes: 'Notatka do ćwiczenia (opcjonalna)',
```

Add tests:

```tsx
  it('Gotowe toggle fires onDraftSave with completed:true and the current payload', () => {
    const onSubmit = vi.fn();
    const onDraftSave = vi.fn();
    render(
      wrap(
        <SessionLogger
          planItemId="pi-1"
          planned={planned}
          onSubmit={onSubmit}
          onDraftSave={onDraftSave}
        />,
      ),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Gotowe' }));
    expect(onDraftSave).toHaveBeenCalledTimes(1);
    const payload = onDraftSave.mock.calls[0]![0];
    expect(payload.blocks[0].exercises[0].completed).toBe(true);
    expect(payload.blocks[0].exercises[0].sets).toHaveLength(3);
    // Untap removes the flag (strict schema: absent, not false)
    fireEvent.click(screen.getByRole('button', { name: /Gotowe/ }));
    const payload2 = onDraftSave.mock.calls[1]![0];
    expect(payload2.blocks[0].exercises[0]).not.toHaveProperty('completed');
  });

  it('per-exercise notes hide behind a reveal and land in the submitted payload', () => {
    const onSubmit = vi.fn();
    render(wrap(<SessionLogger planItemId="pi-1" planned={planned} onSubmit={onSubmit} />));
    expect(screen.queryByPlaceholderText('Notatka do ćwiczenia (opcjonalna)')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '+ notatka' }));
    fireEvent.change(screen.getByPlaceholderText('Notatka do ćwiczenia (opcjonalna)'), {
      target: { value: 'ławka za wysoko' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Zapisz' }));
    const actual = onSubmit.mock.calls[0]![0];
    expect(actual.blocks[0].exercises[0].notes).toBe('ławka za wysoko');
  });

  it('seeds state from a stored draft (sets, completed, notes, top-level fields)', () => {
    const onSubmit = vi.fn();
    const draft = {
      blocks: [
        {
          name: 'Główna praca',
          exercises: [
            {
              exercise_name: 'podciąganie z obciążeniem',
              sets: [{ reps: 4, weight_kg: 14, rpe: 9 }],
              completed: true,
              notes: 'ciężko',
            },
          ],
        },
      ],
      felt: 'good' as const,
      duration_min: 38,
      user_notes: 'dobra sesja',
    };
    render(
      wrap(<SessionLogger planItemId="pi-1" planned={planned} onSubmit={onSubmit} draft={draft} />),
    );
    // Draft wins over plan prefills: 1 set with the drafted values, not 3 planned sets.
    const repsInputs = screen.getAllByPlaceholderText('powt.');
    expect(repsInputs).toHaveLength(1);
    expect((repsInputs[0] as HTMLInputElement).value).toBe('4');
    expect(screen.getByRole('button', { name: /Gotowe/ })).toHaveAttribute('aria-pressed', 'true');
    expect((screen.getByPlaceholderText('Notatka do ćwiczenia (opcjonalna)') as HTMLTextAreaElement).value).toBe('ciężko');
    expect((screen.getByDisplayValue('38') as HTMLInputElement).value).toBe('38');
    expect((screen.getByDisplayValue('dobra sesja') as HTMLTextAreaElement).value).toBe('dobra sesja');
  });
```

- [ ] **Step 2: Run — expect failure**

Run: `pnpm vitest run tests/ui/today/SessionLogger.test.tsx`
Expected: FAIL — no `onDraftSave`/`draft` props, no Gotowe button, no notes reveal.

- [ ] **Step 3: Implement in `SessionLogger.tsx`**

3a. Extend `ExerciseState` and add a shared deep-clone helper (replace the three inline clones in `updateSet`/`addSet`/`removeSet` with it):

```ts
type ExerciseState = {
  exercise_name: string;
  sets: SetRow[];
  completed: boolean;
  notes: string;
};

const cloneBlocks = (src: BlockState[]): BlockState[] =>
  src.map((b) => ({ ...b, exercises: b.exercises.map((ex) => ({ ...ex, sets: ex.sets.slice() })) }));
```

3b. `initialBlocks` gains a draft overlay. Signature `initialBlocks(planned: PlannedPayload, draft?: ActualPayload | null)`. At the top of the per-exercise map callback (`(ex, eIdx)` — also add `bIdx` to the block map callback):

```ts
      // Draft overlay: drafts are written from this same planned structure, so
      // index-match and verify by name; on mismatch (plan edited since the
      // draft) fall back to plan-derived defaults for that exercise.
      const dEx = draft?.blocks[bIdx]?.exercises[eIdx];
      if (dEx && dEx.exercise_name === ex.exercise_name) {
        return {
          exercise_name: ex.exercise_name,
          sets: dEx.sets.map((s) => ({ ...s })),
          completed: dEx.completed === true,
          notes: dEx.notes ?? '',
        };
      }
```

The existing plan-default return gets `completed: false, notes: ''` added.

3c. New props + state seeding:

```ts
export function SessionLogger({
  planItemId: _planItemId,
  planned,
  draft,
  onSubmit,
  onDraftSave,
  busy = false,
  onAskCoach,
  videos,
  onVerifyVideo,
}: {
  planItemId: string;
  planned: PlannedPayload;
  draft?: ActualPayload | null;
  onSubmit: (actual: ActualPayload) => void;
  onDraftSave?: (actual: ActualPayload) => void;
  busy?: boolean;
  onAskCoach?: (exerciseName: string) => void;
  videos?: Record<string, ExerciseVideoInfo>;
  onVerifyVideo?: (id: string) => void;
}) {
```

```ts
  const [blocks, setBlocks] = useState<BlockState[]>(() => initialBlocks(planned, draft));
  ...
  const [mood, setMood] = useState<Mood | undefined>(draft?.felt);
  const [durationMin, setDurationMin] = useState<string>(
    draft?.duration_min !== undefined ? String(draft.duration_min) : '',
  );
  const [userNotes, setUserNotes] = useState<string>(draft?.user_notes ?? '');
  // Per-exercise notes reveal; a non-empty note keeps its textarea visible without this.
  const [notesOpen, setNotesOpen] = useState<Record<string, boolean>>({});
```

(`Mood` is `'great' | 'good' | 'meh' | 'bad'` — identical to the `felt` enum, no cast needed.)

3d. Extract the payload builder out of `submit` so the draft path reuses it:

```ts
  const buildActual = (src: BlockState[]): ActualPayload => ({
    blocks: src.map((b) => ({
      name: b.name,
      exercises: b.exercises.map((ex) => {
        const sets = ex.sets.map((s) => {
          const out: SetRow = {};
          if (s.reps !== undefined) out.reps = s.reps;
          if (s.weight_kg !== undefined) out.weight_kg = s.weight_kg;
          if (s.rpe !== undefined) out.rpe = s.rpe;
          if (s.duration_sec !== undefined) out.duration_sec = s.duration_sec;
          if (s.distance_m !== undefined) out.distance_m = s.distance_m;
          if (s.notes && s.notes.length > 0) out.notes = s.notes;
          return out;
        });
        return {
          exercise_name: ex.exercise_name,
          sets,
          ...(ex.completed ? { completed: true } : {}),
          ...(ex.notes.trim() ? { notes: ex.notes.trim() } : {}),
        };
      }),
    })),
    ...(mood ? { felt: mood } : {}),
    ...(durationMin ? { duration_min: Number(durationMin) } : {}),
    ...(userNotes ? { user_notes: userNotes } : {}),
  });

  const submit = () => onSubmit(buildActual(blocks));

  const toggleCompleted = (bIdx: number, eIdx: number) => {
    const next = cloneBlocks(blocks);
    const ex = next[bIdx]?.exercises[eIdx];
    if (!ex) return;
    ex.completed = !ex.completed;
    setBlocks(next);
    onDraftSave?.(buildActual(next));
  };

  const setExerciseNotes = (bIdx: number, eIdx: number, value: string) => {
    setBlocks((prev) => {
      const next = cloneBlocks(prev);
      const ex = next[bIdx]?.exercises[eIdx];
      if (!ex) return prev;
      ex.notes = value;
      return next;
    });
  };
```

3e. Exercise card header becomes name + Gotowe toggle (replace the bare `<p className="font-medium">`):

```tsx
              <div className="flex items-center justify-between gap-2">
                <p className="font-medium">{ex.exercise_name}</p>
                <button
                  type="button"
                  aria-pressed={ex.completed}
                  onClick={() => toggleCompleted(bIdx, eIdx)}
                  className={
                    ex.completed
                      ? 'text-xs rounded-full border border-emerald-600 bg-emerald-500/15 text-emerald-300 px-2.5 py-1'
                      : 'text-xs rounded-full border border-neutral-700 text-neutral-400 px-2.5 py-1 hover:border-neutral-500'
                  }
                >
                  {ex.completed ? `✓ ${t('exerciseDone')}` : t('exerciseDone')}
                </button>
              </div>
```

3f. Notes reveal — in the action row next to `addSet` / `addWeightCol` / `addRpeCol` add:

```tsx
                {!(ex.notes || notesOpen[exKey]) && (
                  <button
                    type="button"
                    onClick={() => setNotesOpen((prev) => ({ ...prev, [exKey]: true }))}
                    className="text-xs text-neutral-500 hover:text-neutral-300"
                  >
                    {t('addNote')}
                  </button>
                )}
```

and below the action row, inside the exercise card:

```tsx
              {(ex.notes || notesOpen[exKey]) && (
                <Textarea
                  placeholder={t('exerciseNotes')}
                  value={ex.notes}
                  onChange={(e) => setExerciseNotes(bIdx, eIdx, e.target.value)}
                  rows={2}
                  className="text-sm"
                />
              )}
```

- [ ] **Step 4: Wire the draft through page → TodayList → PlanItemCard**

4a. `PlanItemCard.tsx` — extend the row type and pass-through:

```ts
export type PlanItemRow = {
  id: string;
  type: string;
  status: string;
  planned: PlannedPayload;
  actual?: ActualPayload | null;
};
```

Props gain `onDraftSave: (planItemId: string, actual: ActualPayload) => void`; pass to the logger:

```tsx
        <SessionLogger
          planItemId={item.id}
          planned={item.planned}
          draft={item.actual}
          onSubmit={handleSubmit}
          onDraftSave={(actual) => onDraftSave(item.id, actual)}
          ...
```

4b. `TodayList.tsx` — add the PATCH caller and pass it down:

```ts
  const saveDraft = async (planItemId: string, actual: ActualPayload) => {
    try {
      const resp = await fetch('/api/sessions', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ plan_item_id: planItemId, actual }),
      });
      if (!resp.ok) {
        // eslint-disable-next-line no-alert
        alert(t('saveError') + ': ' + (await resp.text()));
      }
    } catch (err) {
      // eslint-disable-next-line no-alert
      alert(t('saveError') + ': ' + (err instanceof Error ? err.message : String(err)));
    }
    // No router.refresh(): a refresh would re-seed nothing (state is client-held)
    // and risks clobbering in-flight typing on slow connections.
  };
```

`<PlanItemCard ... onDraftSave={saveDraft} />`.

4c. `src/app/(app)/today/page.tsx` — include the draft in the row mapping:

```ts
  const items: PlanItemRow[] = rows.map((r) => ({
    id: r.id,
    type: r.type,
    status: r.status,
    planned: r.planned as PlannedPayload,
    actual: r.status === 'planned' ? (r.actual as ActualPayload | null) : null,
  }));
```

(import `ActualPayload` type alongside `PlannedPayload`.)

4d. `messages/pl.json`, `Today` namespace:

```json
    "exerciseDone": "Gotowe",
    "addNote": "+ notatka",
    "exerciseNotes": "Notatka do ćwiczenia (opcjonalna)",
```

- [ ] **Step 5: Run tests + suite + typecheck**

Run: `pnpm vitest run tests/ui/today/SessionLogger.test.tsx` → all PASS.
Run: `pnpm test && pnpm exec tsc --noEmit` → green.

- [ ] **Step 6: Commit**

```bash
git add src/ui/today/SessionLogger.tsx src/ui/today/PlanItemCard.tsx src/ui/today/TodayList.tsx 'src/app/(app)/today/page.tsx' messages/pl.json tests/ui/today/SessionLogger.test.tsx
git commit -m "today: per-exercise Gotowe drafts with server PATCH, per-exercise notes, draft restore"
```

---

### Task 4: `useCloseDay` + `TodayClient` + combined "Zapisz i zamknij dzień" CTA

**Files:**
- Create: `src/ui/today/useCloseDay.ts`
- Create: `src/ui/today/TodayClient.tsx`
- Modify: `src/ui/today/CloseDayCard.tsx` (presentational refactor)
- Modify: `src/ui/today/TodayList.tsx`, `src/ui/today/PlanItemCard.tsx`, `src/ui/today/SessionLogger.tsx` (CTA plumbing)
- Modify: `src/ui/today/index.ts` (export TodayClient if the barrel exports the others)
- Modify: `src/app/(app)/today/page.tsx`
- Modify: `messages/pl.json` (`Today` namespace)
- Test: `tests/ui/today/TodayClient.test.tsx` (new), DELETE `tests/ui/today/CloseDayCard.test.tsx` (superseded — same coverage moves to TodayClient)

- [ ] **Step 1: Write the failing tests**

Create `tests/ui/today/TodayClient.test.tsx`:

```tsx
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import messages from '@/../messages/pl.json';
import { TodayClient } from '@/ui/today/TodayClient';
import type { PlanItemRow } from '@/ui/today/PlanItemCard';

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
// The drawer wraps an SSE stream; stub it — drawer-open is what we assert.
vi.mock('@/ui/today/CloseDayDrawer', () => ({
  CloseDayDrawer: ({ jobId }: { jobId: string }) => <div role="dialog">drawer:{jobId}</div>,
}));

function withIntl(node: React.ReactNode) {
  return (
    <NextIntlClientProvider locale="pl" messages={messages}>
      {node}
    </NextIntlClientProvider>
  );
}

const plannedItem: PlanItemRow = {
  id: 'a1b2c3d4-1111-4222-8333-444455556666',
  type: 'session',
  status: 'planned',
  planned: {
    title: 'Heavy Pull',
    blocks: [
      {
        name: 'Główna praca',
        exercises: [{ exercise_name: 'podciąganie', target: { sets: 1, reps: 5 } }],
      },
    ],
    estimated_duration_min: 45,
  },
};

const okJson = (body: unknown) =>
  new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });

beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/sessions' && init?.method === 'POST') return okJson({ ok: true });
      if (url === '/api/day/close') return okJson({ ok: true, job_id: 'job-abc' });
      throw new Error(`unexpected fetch ${url}`);
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('TodayClient', () => {
  it('manual close: card posts /api/day/close and opens the drawer', async () => {
    render(withIntl(<TodayClient items={[]} today="2026-06-11" />));
    fireEvent.click(screen.getByRole('button', { name: 'Zamknij dzień' }));
    await waitFor(() =>
      expect(vi.mocked(fetch)).toHaveBeenCalledWith(
        '/api/day/close',
        expect.objectContaining({ method: 'POST', body: JSON.stringify({ date: '2026-06-11' }) }),
      ),
    );
    await waitFor(() => expect(screen.getByRole('dialog')).toBeInTheDocument());
  });

  it('last planned item shows the combined CTA: save then close, drawer opens', async () => {
    render(withIntl(<TodayClient items={[plannedItem]} today="2026-06-11" />));
    fireEvent.click(screen.getByRole('button', { name: 'Zapisz i zamknij dzień' }));
    await waitFor(() => expect(screen.getByRole('dialog')).toBeInTheDocument());
    const calls = vi.mocked(fetch).mock.calls.map(([u, i]) => `${(i as RequestInit)?.method} ${u}`);
    expect(calls).toEqual(['POST /api/sessions', 'POST /api/day/close']);
  });

  it('secondary link saves without closing', async () => {
    render(withIntl(<TodayClient items={[plannedItem]} today="2026-06-11" />));
    fireEvent.click(screen.getByRole('button', { name: 'Zapisz bez zamykania dnia' }));
    await waitFor(() => expect(vi.mocked(fetch)).toHaveBeenCalledWith('/api/sessions', expect.anything()));
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('plain save label when other planned items remain', () => {
    const second: PlanItemRow = { ...plannedItem, id: 'b1b2c3d4-1111-4222-8333-444455556666' };
    render(withIntl(<TodayClient items={[plannedItem, second]} today="2026-06-11" />));
    expect(screen.getAllByRole('button', { name: 'Zapisz sesję' })).toHaveLength(2);
    expect(screen.queryByRole('button', { name: 'Zapisz i zamknij dzień' })).not.toBeInTheDocument();
  });
});
```

- [ ] **Step 2: Run — expect failure**

Run: `pnpm vitest run tests/ui/today/TodayClient.test.tsx`
Expected: FAIL — module `@/ui/today/TodayClient` doesn't exist.

- [ ] **Step 3: Create `src/ui/today/useCloseDay.ts`** (logic lifted from CloseDayCard)

```ts
'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';

export type CloseDayState = {
  jobId: string | null;
  busy: boolean;
  error: string | null;
  drawerOpen: boolean;
  start: (date: string) => Promise<void>;
  openDrawer: () => void;
  closeDrawer: () => void;
};

// One close_day per page visit: a second start() while a job exists just
// re-opens the drawer for the existing job.
export function useCloseDay(): CloseDayState {
  const t = useTranslations('CloseDay');
  const [jobId, setJobId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);

  const start = async (date: string) => {
    if (busy) return;
    if (jobId) {
      setDrawerOpen(true);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const resp = await fetch('/api/day/close', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ date }),
      });
      if (!resp.ok) {
        let msg = `${t('failedStatus')} (HTTP ${resp.status})`;
        try {
          const body = (await resp.json()) as { error?: string };
          if (body?.error) msg = `${t('failedStatus')}: ${body.error}`;
        } catch {
          /* response wasn't JSON — keep status fallback */
        }
        setError(msg);
        return;
      }
      const data = (await resp.json()) as { job_id?: string };
      if (data.job_id) {
        setJobId(data.job_id);
        setDrawerOpen(true);
      }
    } catch (err) {
      setError(`${t('failedStatus')}: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  return {
    jobId,
    busy,
    error,
    drawerOpen,
    start,
    openDrawer: () => setDrawerOpen(true),
    closeDrawer: () => setDrawerOpen(false),
  };
}
```

- [ ] **Step 4: Make `CloseDayCard` presentational**

Replace the component body — props become `{ today, closeDay }`, all state comes from the hook owner, the drawer moves out:

```tsx
'use client';

import { useTranslations } from 'next-intl';
import { Sparkles } from 'lucide-react';
import { Button } from '@/components/ui/button';
import type { CloseDayState } from './useCloseDay';

export function CloseDayCard({ today, closeDay }: { today: string; closeDay: CloseDayState }) {
  const t = useTranslations('CloseDay');
  return (
    {/* Deliberately NOT sticky: a pinned card floats over the session logger while
        scrolling (second-playtest item 2). It sits after the logger instead — the
        user ends up here anyway after "Zapisz sesję". */}
    <article className="rounded-lg border border-amber-500/40 bg-[#221b0a] shadow-lg shadow-black/50 p-3 flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Sparkles className="size-5 text-amber-300" aria-hidden />
          <div className="flex flex-col">
            <p className="text-sm font-semibold text-amber-100">{t('cardTitle')}</p>
            <p className="text-xs text-amber-200/70">{t('cardSubtitle')}</p>
          </div>
        </div>
        {closeDay.jobId ? (
          <Button type="button" onClick={closeDay.openDrawer} className="bg-amber-500/30 hover:bg-amber-500/40">
            {t('openExisting')}
          </Button>
        ) : (
          <Button
            type="button"
            onClick={() => void closeDay.start(today)}
            disabled={closeDay.busy}
            className="bg-amber-500/30 hover:bg-amber-500/40"
          >
            {closeDay.busy ? t('starting') : t('start')}
          </Button>
        )}
      </div>
      {closeDay.error && (
        <p role="alert" className="text-xs text-rose-300 border border-rose-500/30 bg-rose-500/10 rounded px-2 py-1">
          {closeDay.error}
        </p>
      )}
    </article>
  );
}
```

(Note: JSX comments can't sit directly inside the return parens before the element — keep the existing comment ABOVE the `return` statement instead. The `cardSubtitle` string already explains what closing does — that's the spec's microcopy, no string change needed.)

- [ ] **Step 5: Create `src/ui/today/TodayClient.tsx`**

```tsx
'use client';

import { TodayList } from './TodayList';
import type { ExerciseVideoInfo } from './TodayList';
import type { PlanItemRow } from './PlanItemCard';
import { CloseDayCard } from './CloseDayCard';
import { CloseDayDrawer } from './CloseDayDrawer';
import { useCloseDay } from './useCloseDay';

// Owns the shared close-day state so the combined save+close CTA (inside
// TodayList) and the standalone card drive the same job/drawer.
export function TodayClient({
  items,
  videos,
  today,
}: {
  items: PlanItemRow[];
  videos?: Record<string, ExerciseVideoInfo>;
  today: string;
}) {
  const closeDay = useCloseDay();
  return (
    <>
      <TodayList items={items} videos={videos} today={today} closeDay={closeDay} />
      <CloseDayCard today={today} closeDay={closeDay} />
      {closeDay.drawerOpen && closeDay.jobId && (
        <CloseDayDrawer jobId={closeDay.jobId} onClose={closeDay.closeDrawer} />
      )}
    </>
  );
}
```

- [ ] **Step 6: CTA plumbing through TodayList → PlanItemCard → SessionLogger**

6a. `TodayList.tsx` props gain `today: string` and `closeDay: CloseDayState` (import the type from `./useCloseDay`). The save handler gains the close leg, and the only-remaining-planned predicate feeds each card:

```ts
  const log = async (planItemId: string, actual: ActualPayload, andClose: boolean) => {
    const resp = await fetch('/api/sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ plan_item_id: planItemId, actual }),
    });
    if (!resp.ok) {
      // eslint-disable-next-line no-alert
      alert(t('saveError') + ': ' + (await resp.text()));
      return;
    }
    if (andClose) await closeDay.start(today);
    router.refresh();
  };
```

```tsx
  const plannedItems = items.filter((i) => i.status === 'planned');
  ...
        <PlanItemCard
          key={it.id}
          item={it}
          onLog={log}
          saveAndClose={plannedItems.length === 1 && plannedItems[0]?.id === it.id}
          ...
```

6b. `PlanItemCard.tsx`:

```ts
  onLog: (planItemId: string, actual: ActualPayload, andClose: boolean) => Promise<void>;
  saveAndClose?: boolean;
```

```ts
  const handleSubmit = async (actual: ActualPayload, andClose: boolean) => {
    if (busy) return;
    setBusy(true);
    try {
      await onLog(item.id, actual, andClose);
    } finally {
      setBusy(false);
    }
  };
```

Pass `saveAndClose={saveAndClose}` and `onSubmit={handleSubmit}` to `SessionLogger`.

6c. `SessionLogger.tsx` — `onSubmit` signature becomes `(actual: ActualPayload, andClose: boolean) => void`, new optional prop `saveAndClose?: boolean`, `submit` takes the flag, and the footer button block becomes:

```tsx
  const submit = (andClose: boolean) => onSubmit(buildActual(blocks), andClose);
```

```tsx
      <div className="flex flex-col items-end gap-1.5">
        <Button onClick={() => submit(saveAndClose === true)} disabled={busy}>
          {busy ? t('saving') : saveAndClose ? t('saveAndClose') : t('save')}
        </Button>
        {saveAndClose && (
          <button
            type="button"
            onClick={() => submit(false)}
            disabled={busy}
            className="text-xs text-neutral-500 hover:text-neutral-300"
          >
            {t('saveOnly')}
          </button>
        )}
      </div>
```

6d. Update existing `SessionLogger.test.tsx` assertions that read `onSubmit.mock.calls[0][0]` — the payload stays arg 0; any test that asserts the full call args list must expect the new second arg `false`.

6e. `src/app/(app)/today/page.tsx` — replace the `TodayList` + `CloseDayCard` siblings with:

```tsx
      <TodayClient items={items} videos={videos} today={todayIso} />
```

(import `TodayClient` from `@/ui/today` — add it to `src/ui/today/index.ts` if `TodayList` is exported there; drop the now-unused `CloseDayCard` import.)

6f. `messages/pl.json`, `Today` namespace:

```json
    "saveAndClose": "Zapisz i zamknij dzień",
    "saveOnly": "Zapisz bez zamykania dnia",
```

- [ ] **Step 7: Delete the superseded card test**

```bash
git rm tests/ui/today/CloseDayCard.test.tsx
```

Its coverage (button → POST /api/day/close → drawer) now lives in `TodayClient.test.tsx` test 1.

- [ ] **Step 8: Run tests + suite + typecheck**

Run: `pnpm vitest run tests/ui/today/` → all PASS.
Run: `pnpm test && pnpm exec tsc --noEmit && pnpm lint` → green.

- [ ] **Step 9: Commit**

```bash
git add -A src/ui/today src/app/'(app)'/today/page.tsx messages/pl.json tests/ui/today
git commit -m "today: combined save+close CTA via shared useCloseDay state in TodayClient"
```

---

### Task 5: Charts regression pin, e2e coverage, docs

**Files:**
- Test: `tests/server/charts/resolver.test.ts` (add one test)
- Modify: `e2e/walkthrough.spec.ts`
- Modify: `docs/superpowers/feedback/2026-06-11-second-playtest.md` (triage entries 5–7)

- [ ] **Step 1: Pin the charts done-filter**

The spec requires drafts on `planned` items never to pollute charts. `src/server/charts/resolver.ts` already filters `pi.status = 'done'` in both query paths (lines ~55 and ~83) — pin it. Add to `tests/server/charts/resolver.test.ts`:

```ts
  it("filters to status='done' so drafts on planned items never reach charts", async () => {
    mockExecute.mockResolvedValueOnce({ rows: [] });
    await resolveChartData('goal-1', baseSpec());
    const q = mockExecute.mock.calls[0]?.[0];
    // Drizzle sql`` object: serialize and look for the literal filter chunk.
    expect(JSON.stringify(q)).toContain("pi.status = 'done'");

    mockExecute.mockResolvedValueOnce({ rows: [] });
    await resolveChartData('goal-1', baseSpec({ metric: 'session_count', bucket: 'day' }));
    expect(JSON.stringify(mockExecute.mock.calls[1]?.[0])).toContain("pi.status = 'done'");
  });
```

Run: `pnpm vitest run tests/server/charts/resolver.test.ts` → PASS. (If `JSON.stringify` of the sql object doesn't contain the literal, walk `queryChunks` recursively collecting `StringChunk` values instead — the test must assert the literal `pi.status = 'done'` appears; do not weaken it.)

- [ ] **Step 2: Update the existing "log session" e2e**

In `e2e/walkthrough.spec.ts`, the `log session: posts to /api/sessions...` test clicks `Zapisz sesję` — after Task 4 a single planned item renders the combined CTA instead. Keep this test focused on session_review by using the secondary link. Replace:

```ts
    await page.getByRole('button', { name: 'Zapisz sesję' }).click();
```

with:

```ts
    // Single planned item → combined CTA renders; this test exercises the
    // save-only path so close_day stays out of the session_review timing budget.
    await page.getByRole('button', { name: 'Zapisz bez zamykania dnia' }).click();
```

- [ ] **Step 3: Add the finish-flow e2e**

Append a new test inside the same `describe` (follow the existing onboarding boilerplate exactly):

```ts
  test('finish day: Gotowe draft survives reload; combined CTA saves and opens the drawer', async ({ page }) => {
    await devLogin(page, 'finish');

    await page.getByPlaceholder('Napisz wiadomość...').fill('zaktualizuj profil');
    await chatSendButton(page).click();
    await expect(page.getByText('Narzędzie wykonane')).toBeVisible({ timeout: 15_000 });

    await page.getByPlaceholder('Napisz wiadomość...').fill('utworz cel testowy');
    await chatSendButton(page).click();
    await expect(page.getByText('Narzędzie wykonane').nth(1)).toBeVisible({ timeout: 15_000 });

    const seedResp = await page.request.post('/api/dev/seed-plan-item');
    expect(seedResp.ok()).toBeTruthy();

    await page.goto('/today');
    await expect(page.getByText('Heavy Pull (mock)')).toBeVisible();

    // Mark the first exercise done → PATCH draft; reload proves server-side restore.
    await page.getByRole('button', { name: 'Gotowe' }).first().click();
    await page.reload();
    await expect(page.getByRole('button', { name: /Gotowe/ }).first()).toHaveAttribute(
      'aria-pressed',
      'true',
    );

    // Combined CTA: saves the session and opens the close-day drawer.
    await page.getByRole('button', { name: 'Zapisz i zamknij dzień' }).click();
    await expect(page.getByRole('dialog')).toBeVisible({ timeout: 5_000 });
    await expect(page.getByText('Zamykanie dnia')).toBeVisible();
    await expect(page.getByText('Zamknięto')).toBeVisible({ timeout: 60_000 });
  });
```

- [ ] **Step 4: Run the e2e suite**

Pre-flight: confirm `LLM_MOCK=true` in `.env.local`; if it was false, flip it and RECREATE the app container (`docker compose -f compose.dev.yml up -d app` — restart does NOT re-read env_file). Start the stack: `pnpm dev:up`.

Run: `pnpm test:e2e`
Expected: all tests pass (first run after a container recreate can flake on the session-review timing budget while routes cold-compile — rerun once before investigating).

NOTE: the e2e stack runs against the MAIN checkout's containers, not the worktree. The dev container mounts the top-level repo. To e2e-test the worktree code without touching the main checkout's running state, coordinate with the controller (this is the one step that may need to wait until merge — if so, mark the step deferred in the commit message and tell the controller).

- [ ] **Step 5: Update the feedback log triage entries**

In `docs/superpowers/feedback/2026-06-11-second-playtest.md`, set items 5, 6, 7 triage from `open` to done entries following the file's existing style — one short paragraph each naming the implementing commits and the user-confirmed decisions: item 5 (combined CTA, no "ostatni trening" language), item 6 (RPE prefilled from target — reverses the never-prefill decision — plus header explainer), item 7 (item=session kept; logger granular: Gotowe PATCH drafts, per-exercise notes, draft restore).

- [ ] **Step 6: Final suite + commit**

Run: `pnpm test && pnpm exec tsc --noEmit && pnpm lint && pnpm build` → green.

```bash
git add tests/server/charts/resolver.test.ts e2e/walkthrough.spec.ts docs/superpowers/feedback/2026-06-11-second-playtest.md
git commit -m "test: pin charts done-filter; e2e finish-flow; docs: triage items 5-7"
```
