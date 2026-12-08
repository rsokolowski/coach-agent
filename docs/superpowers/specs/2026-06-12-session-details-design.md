# Structured session details: technique notes, rest, warmup/cooldown

**Date:** 2026-06-12
**Status:** approved

## Problem

The trainer's chat answers contain valuable session detail — technique/tempo cues,
rest intervals between sets, a warmup and cooldown with time budgets — but the
session plan shown in `/today` and `/plan` does not. Investigation of prod data
showed the gap is half rendering, half generation:

- Per-exercise `target.notes` (tempo, cues like "zacznij od lewej ręki") and
  `estimated_duration_min` are **already stored** in `plan_items.planned` but never
  rendered by `SessionLogger.tsx` or `PlanItemReadonly.tsx`.
- `target.rest_sec` exists in the schema but the agent is never told to fill it,
  and the UI would not show it anyway.
- Warmup/cooldown are not modeled at all; the agent improvises them in chat.

## Decisions (user-approved)

1. **Full scope**: render stored detail, prompt the agent to fill `rest_sec`,
   and model warmup/cooldown.
2. **Warmup/cooldown are guidance only** — no set logging, no entry in `actual`,
   no chart pollution.
3. **Modeled as top-level optional fields** on `PlannedPayload`, not as blocks:
   `warmup` / `cooldown`: `{ duration_min?: number, notes: string }` (free-text
   Polish guidance, newline-separated). Blocks remain strictly loggable work.
4. **No per-block time budget** — total duration + warmup/cooldown minutes +
   visible rest intervals convey pacing.

## Changes

### Data model — `src/server/agent/shapes.ts`

Add to `PlannedPayloadSchema` (both optional, `.strict()` objects):

```ts
warmup?: { duration_min?: number; notes: string }
cooldown?: { duration_min?: number; notes: string }
```

No other schema changes. All new fields optional → existing prod rows keep
parsing and rendering unchanged.

### Agent — prompt + tool declaration

- `src/server/agent/prompts/system.en.md` (plan-authoring section): every `work`
  session should include `warmup` and `cooldown` with a time budget; fill
  `target.rest_sec` for strength exercises; keep writing per-exercise
  `target.notes` (tempo/technique cues) — now user-visible.
  `estimated_duration_min` covers warmup + work + rest + cooldown.
- `src/server/agent/tools/plan.ts`: extend the hand-written Gemini
  `plannedSchema` function declaration with `warmup`/`cooldown` properties
  (zod validation comes free from shapes.ts).

### UI — `/today` (`SessionLogger.tsx`)

- Duration chip near the title from `estimated_duration_min` (`~45 min`).
- Warmup card above the blocks, cooldown card below: muted styled box,
  `Rozgrzewka · ~10 min` header + `notes` text. No inputs.
- Under each exercise name: `target.notes` as small muted text and
  `Przerwa: 2 min` from `rest_sec` (via existing `formatDuration`).

### UI — `/plan` (`PlanItemReadonly.tsx`)

Compact form of the same: duration on the title row, exercise `notes` line,
`rest_sec` appended to `describeTarget` (`3 × 8 · RPE 8 · przerwa 2 min`),
warmup/cooldown as one-line entries. Strings in `messages/pl.json`.

### Existing data

No backfill. Already-generated sessions gain visible `target.notes` for free;
new sessions get the full structure. The user can ask the coach to enrich
remaining items in chat.

## Testing

- Unit: shapes accept/reject warmup variants; SessionLogger renders
  notes/rest/warmup and keeps them out of submitted `actual`;
  PlanItemReadonly render test.
- E2E: extend `gemini-mock.ts` `add_plan_item` payload and the dev seed route
  (`/api/dev/seed-plan-item`) with warmup/rest fields so the walkthrough covers
  rendering.
