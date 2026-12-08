# Alpha Hardening — Health Safety Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Add the health-safety blockers from the alpha bar — a deterministic plan-safety **load-jump validator**, **system-prompt safety guardrails** (pain/injury/ED), and an **18+ age gate** — without nagging legitimate training.

**Architecture:** A pure, deterministic `safety.ts` (no DB, no LLM) validates each plan mutation against a `max(%, absolute-floor)` rule; the plan tools do the DB lookups and call it before persisting, returning a `tool_result` error that the agent loop already self-corrects on. Injury/pain/ED safety lives at the prompt layer (the data isn't structured enough to check deterministically — see the design doc). The 18+ gate rides the existing terms-acceptance flow via a `TERMS_VERSION` bump.

**Tech Stack:** Next.js 16 App Router, Drizzle/Postgres, Vitest (host-side, mocked — no real DB/LLM), next-intl (Polish).

**Source design:** `docs/superpowers/specs/2026-06-22-plan-safety-validators-design.md` (the cited numbers) + alpha spec §B3. **Scope decision (A):** ship the deterministic **load** check + a **fixed frequency** sanity-cap; injury & per-user frequency stay qualitative (prompt) because injuries are free-text in `user_profile.notes` and availability isn't recorded structurally. This plan supersedes the design doc's per-modality-floor / deterministic-injury / availability-frequency specifics.

**Conventions (CLAUDE.md):** tests mock at the module boundary (no real DB/LLM); Polish UI strings only in `messages/pl.json`; commit per task, scoped prefix, no emoji, `Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>`.

---

## File map
- **Create:** `src/server/agent/safety.ts`, `tests/server/agent/safety.test.ts`, a terms-action test, a query test.
- **Modify:** `src/server/db/queries.ts` (prior-load + week-count queries), `src/server/agent/tools/plan.ts` (wire the validator into both write tools), `src/server/agent/prompts/system.en.md` (safety guardrails), `messages/pl.json` (soften onboarding goal + Terms strings), `src/server/legal.ts` (`TERMS_VERSION` bump), `src/app/terms/page.tsx` (18+ checkbox + action).

---

## Task 1: `safety.ts` — pure load-jump validator + frequency cap

**Files:** Create `src/server/agent/safety.ts`; Test `tests/server/agent/safety.test.ts`.

The module is PURE: it takes the new payload + the prior loads + the week's training-day count as inputs (the caller does the DB work in Task 2). Returns a Polish error string or `null`.

- [ ] **Step 1: Write the failing test** (`tests/server/agent/safety.test.ts`) — the calibration matrix is the contract:

```ts
import { describe, it, expect } from 'vitest';
import { validatePlanMutation, loadOfTarget } from '@/server/agent/safety';

// minimal planned payload helper: one exercise with a slug + weight_kg
const ex = (slug: string, weight_kg: unknown) => ({
  blocks: [{ exercises: [{ exercise_name: slug, exercise_slug: slug, target: { sets: 3, reps: 8, weight_kg } }] }],
});

describe('loadOfTarget', () => {
  it('number→itself, {min,max}→max, BW/absent→null', () => {
    expect(loadOfTarget({ weight_kg: 40 })).toBe(40);
    expect(loadOfTarget({ weight_kg: { min: 8, max: 10 } })).toBe(10);
    expect(loadOfTarget({ weight_kg: 'BW' })).toBeNull();
    expect(loadOfTarget({})).toBeNull();
  });
});

describe('validatePlanMutation — load jump (must NOT nag legitimate steps)', () => {
  const ok = (prior: number | null, next: unknown) =>
    validatePlanMutation({ planned: ex('squat', next), priorLoadBySlug: prior == null ? {} : { squat: prior }, trainingDaysInWeek: 3 });

  it('passes 3→4 kg (+1 kg ≤ floor)', () => expect(ok(3, 4)).toBeNull());
  it('passes 8→10 kg (+2 kg ≤ floor)', () => expect(ok(8, 10)).toBeNull());
  it('passes 100→110 kg (+10%)', () => expect(ok(100, 110)).toBeNull());
  it('passes a de-load 100→80', () => expect(ok(100, 80)).toBeNull());
  it('passes a brand-new exercise (no prior)', () => expect(ok(null, 50)).toBeNull());

  it('FLAGS 20→40 kg (+100%)', () => expect(ok(20, 40)).not.toBeNull());
  it('FLAGS novice 40→60 kg (+50%, +20 kg)', () => expect(ok(40, 60)).not.toBeNull());
  it('FLAGS 100→160 kg (+60% on a heavy lift)', () => expect(ok(100, 160)).not.toBeNull());
});

describe('validatePlanMutation — frequency sanity cap', () => {
  it('passes 6 training days/week', () =>
    expect(validatePlanMutation({ planned: ex('squat', 50), priorLoadBySlug: {}, trainingDaysInWeek: 6 })).toBeNull());
  it('FLAGS 7 training days/week (no rest day)', () =>
    expect(validatePlanMutation({ planned: ex('squat', 50), priorLoadBySlug: {}, trainingDaysInWeek: 7 })).not.toBeNull());
});
```

- [ ] **Step 2: Run it — expect failure** (`pnpm test tests/server/agent/safety.test.ts` → module missing).

- [ ] **Step 3: Implement `safety.ts`:**

```ts
import type { PlannedPayload } from '@/server/agent/shapes';

// Deterministic plan-safety backstop. Static arithmetic, no LLM/DB. Biased to false-negatives:
// fire only on clearly reckless steps, never on normal/aggressive training. Evidence + the
// number rationale: docs/superpowers/specs/2026-06-22-plan-safety-validators-design.md.
export const LOAD_PCT_CAP = 0.33; // > the 2-10% normal / ~15-20% aggressive bands
export const LOAD_FLOOR_KG = 5; // never flag a change at/below this, regardless of % (low-load + plate-pair reality)
export const MAX_TRAINING_DAYS_PER_WEEK = 6; // pragmatic "you left zero rest days" sanity-cap (NOT evidence-based)

type Target = { weight_kg?: number | 'BW' | { min: number; max: number } };

// A single comparable kg load, or null when there's nothing numeric to compare (bodyweight,
// range-less, or absent). Ranges use the top (most conservative for catching an upward jump).
export function loadOfTarget(t: Target): number | null {
  const w = t.weight_kg;
  if (typeof w === 'number') return w;
  if (w && typeof w === 'object' && typeof w.max === 'number') return w.max;
  return null;
}

function loadJumpReckless(prev: number | null, next: number | null): boolean {
  if (prev == null || next == null) return false; // no baseline / non-numeric → not our concern
  if (next <= prev) return false; // de-load always passes
  const allowed = Math.max(LOAD_PCT_CAP * prev, LOAD_FLOOR_KG);
  return next - prev > allowed;
}

export function validatePlanMutation(args: {
  planned: PlannedPayload;
  priorLoadBySlug: Record<string, number>; // most-recent prior numeric load per exercise slug
  trainingDaysInWeek: number; // training (non-rest) days in the 7-day window AFTER this mutation
}): string | null {
  for (const block of args.planned.blocks ?? []) {
    for (const exercise of block.exercises ?? []) {
      const key = exercise.exercise_slug?.trim() || exercise.exercise_name?.trim();
      if (!key) continue;
      const prev = args.priorLoadBySlug[key] ?? null;
      const next = loadOfTarget(exercise.target ?? {});
      if (loadJumpReckless(prev, next)) {
        return `Skok obciążenia w ćwiczeniu „${exercise.exercise_name}" jest zbyt duży (z ${prev} kg na ${next} kg). ` +
          `Zaproponuj mniejszy krok (bezpieczna progresja to ok. 2-10% lub mały przyrost wagi na sesję).`;
      }
    }
  }
  if (args.trainingDaysInWeek > MAX_TRAINING_DAYS_PER_WEEK) {
    return `Plan nie zostawia żadnego dnia odpoczynku w tygodniu (${args.trainingDaysInWeek}/7 dni treningowych). ` +
      `Dodaj co najmniej jeden dzień regeneracji.`;
  }
  return null;
}
```

- [ ] **Step 4: Run tests — expect pass** (`pnpm test tests/server/agent/safety.test.ts`); `pnpm exec tsc --noEmit`. Adjust the `PlannedPayload`/exercise field names to the real `shapes.ts` types (the test uses a loose shape — confirm `blocks[].exercises[].target.weight_kg` and `exercise_slug`/`exercise_name`).

- [ ] **Step 5: Commit.**

```bash
git add src/server/agent/safety.ts tests/server/agent/safety.test.ts
git commit -m "agent: add deterministic plan-safety validator (load-jump + rest-day cap)"
```

---

## Task 2: prior-load + week-count queries, and wire the validator into the plan tools

**Files:** Modify `src/server/db/queries.ts`, `src/server/agent/tools/plan.ts`; Test the queries + a plan-tool rejection.

- [ ] **Step 1: Add the queries** to `queries.ts`:
  - `getPriorExerciseLoads(goalId, beforeDate): Promise<Record<string, number>>` — select `planItems` for the goal with `plannedDate < beforeDate`, newest first; walk each row's `actual.blocks[].exercises[]` (preferred — logged truth) then `planned.blocks[].exercises[]`, keying on `exercise_slug` (fall back to `exercise_name`); keep the FIRST (most recent) numeric `weight_kg` seen per key. (Read-the-live-schema: `planItems` columns `goalId`/`plannedDate`/`planned`/`actual`/`status`/`type` at `schema.ts:180-204`.)
  - `countTrainingDaysInWeek(goalId, anyDateInWeek): Promise<number>` — count distinct `plannedDate` rows for the goal in the Mon–Sun week of `anyDateInWeek` where `type` is a training type (NOT `rest`/`close_day`). One `plan_item` per (goal,date), so this is a day count.

- [ ] **Step 2: Write the failing query test** (`tests/server/db/*` mocking `@/server/db/client`) — assert `getPriorExerciseLoads` returns the most-recent numeric load per slug and ignores `"BW"`/missing; `countTrainingDaysInWeek` excludes rest days. Run → fail.

- [ ] **Step 3: Implement the queries** (GREEN).

- [ ] **Step 4: Wire into `add_plan_item.execute`** (`plan.ts`, between the `finalPlanned`-ready point ~`:209` and the upsert ~`:213`):

```ts
// Deterministic safety backstop (only for real training items; rest/close_day carry no exercises).
if (!NON_EXERCISE_TYPES.has(parsed.type)) {
  const [priorLoadBySlug, trainingDaysInWeek] = await Promise.all([
    getPriorExerciseLoads(ctx.activeGoalId, plannedDate),
    countTrainingDaysInWeek(ctx.activeGoalId, plannedDate), // includes this date (it's being upserted)
  ]);
  const reason = validatePlanMutation({ planned: finalPlanned, priorLoadBySlug, trainingDaysInWeek });
  if (reason) return { error: reason }; // loop surfaces this → model self-corrects (WRITE_TOOLS path)
}
```

- [ ] **Step 5: Wire into `update_plan_item.execute`** (guarded by `if (parsed.planned)`, between the empty-blocks guard ~`:279` and the `db.update` ~`:287`). Use `getPriorExerciseLoads(goalId, existing.plannedDate)` for the baseline; the same `validatePlanMutation` call; `return { error: reason }`.

- [ ] **Step 6: Write the plan-tool rejection test** — mock the queries + the loop context; a reckless `add_plan_item` (e.g. `squat` 20→60 with prior 20) returns `{ error }` and does NOT call the upsert; a normal step persists. Run → green; `tsc` clean.

- [ ] **Step 7: Commit.**

```bash
git add src/server/db/queries.ts src/server/agent/tools/plan.ts tests/...
git commit -m "agent: gate plan mutations through the safety validator (prior-load + week-count lookups)"
```

---

## Task 3: system-prompt safety guardrails + soften onboarding goal

**Files:** Modify `src/server/agent/prompts/system.en.md`, `messages/pl.json`.

- [ ] **Step 1:** Expand the safety operating-principle (`system.en.md:116`, currently "Safety is non-negotiable…"). Add (English instructions, Polish example phrasings where the model speaks): on any **pain or sharp discomfort** → tell the user to stop the exercise, not push through, and to see a doctor/physio if it persists; **refuse to design extreme or very rapid weight-loss plans or anything resembling disordered-eating** — redirect to healthy, sustainable targets; reaffirm **honor declared injuries** and **conservative progression on novel movements**. Keep it instructional; the deterministic validator (Task 1/2) backs the load numbers, this covers the qualitative cases the validator can't.

- [ ] **Step 2:** Soften the onboarding example goal in `messages/pl.json` `Chat.exampleGoal1` (currently `"Chcę schudnąć i wzmocnić ciało"`) toward a healthier framing (e.g. `"Chcę wzmocnić ciało i poprawić kondycję"`), so the one-click chip doesn't lead with pure weight loss.

- [ ] **Step 3:** Verify `pnpm exec tsc --noEmit` + `pnpm test` still green (no logic changed). Add a one-line smoke assert that `Chat.exampleGoal1` no longer contains "schudnąć" only if a relevant test file exists; otherwise note it's prompt/string-only.

- [ ] **Step 4: Commit.**

```bash
git add src/server/agent/prompts/system.en.md messages/pl.json
git commit -m "agent: strengthen safety guardrails (pain/injury/ED) + soften weight-loss onboarding chip"
```

---

## Task 4: 18+ age gate on the terms flow

**Files:** Modify `src/server/legal.ts`, `src/app/terms/page.tsx`, `messages/pl.json`; Test the accept action.

Persistence model (option a — zero migration): a `legal_acceptances` row at the new `TERMS_VERSION` IS the 18+ attestation; the checkbox is a required UI gate that must be ticked to submit. (No new column — consistent with the existing "a row = consent" model.)

- [ ] **Step 1:** Bump `TERMS_VERSION` in `src/server/legal.ts:6` to `'2026-06-22'` (re-gates every user through `/terms`).

- [ ] **Step 2: Write the failing action test** — the accept action must reject when the 18+ box is unchecked (no `recordTermsAcceptance`) and record when checked. Mock `@/server/db/queries` (`recordTermsAcceptance`), `@/server/auth`, `next/navigation` (`redirect`). Drive the action with `FormData` lacking vs. having the checkbox. Run → fail.

- [ ] **Step 3: Implement** in `src/app/terms/page.tsx`: add a required `<input type="checkbox" name="adult18">` + label inside the accept `<form>`; change `acceptAction` to take `(formData: FormData)`, and if `formData.get('adult18') !== 'on'` → do NOT record; redirect back to `/terms?error=adult` (or re-render an error). Only record + redirect to `/chat` when checked.

- [ ] **Step 4:** Add `messages/pl.json` `Terms` strings: the 18+ checkbox label (e.g. `"Oświadczam, że mam ukończone 18 lat."`) and the unchecked-error copy.

- [ ] **Step 5: Run** the action test + `tsc`; add/extend an e2e (`e2e/`) asserting you cannot get past `/terms` to `/chat` without ticking 18+ (reuse `devLogin`). Run the suite.

- [ ] **Step 6: Commit.**

```bash
git add src/server/legal.ts src/app/terms/page.tsx messages/pl.json tests/... e2e/...
git commit -m "auth: require an 18+ self-attestation on the terms gate (TERMS_VERSION bump)"
```

---

## Task 5: Workstream verification
- [ ] `pnpm test` (full) → green. `pnpm exec tsc --noEmit` → clean. `pnpm lint` → 0 new warnings. `pnpm test:e2e` → green (the terms gate now needs the 18+ box — confirm the walkthrough handles it).
- [ ] `/code-review` (or an Opus review) of the branch diff; `/security-review` (the validator + the terms gate are safety-sensitive). Address findings; re-run.
- [ ] Tick the health-safety items in the parent spec's §4 minimum bar.

---

## Self-review notes
- **Spec coverage:** Task 1+2 = B3.1 load validator (scoped to A); Task 3 = B3.2 prompt guardrails (carries injury/pain/ED, which can't be deterministic — design doc §4/grounding); Task 4 = B3.3 18+ gate. Frequency = the light rest-day cap in Task 1; injury & per-user frequency intentionally NOT deterministic (free-text data).
- **Calibration is the test matrix** (Task 1 Step 1): if a change ever regresses into nagging, the MUST-PASS cases (`3→4`, `8→10`, de-load, new exercise) fail loudly.
- **Brownfield notes for the executor:** confirm the live `shapes.ts` field names (`weight_kg` forms, `exercise_slug` optional) and the live `plan.ts` line slots (the grounding cited `:209`/`:213` for add, `:279`/`:287` for update, `NON_EXERCISE_TYPES` at `trigger.ts` — verify before editing). Read the live `terms/page.tsx` action (it reads no FormData today). The chat-route may have unrelated clip changes from another branch — ignore.

## Next step (execution)
Subagent-driven: fresh Opus implementer per task → Opus task-review between → final whole-branch + `/security-review` → merge to main.
