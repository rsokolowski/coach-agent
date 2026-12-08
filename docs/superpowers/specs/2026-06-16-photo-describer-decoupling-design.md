# Photo describer decoupling — design

Status: design (pre-implementation)
Date: 2026-06-16
Author: project author (with Claude collaboration)

## 1. Motivation

The trainer LLM (Gemini 3.5 Flash) is materially priced ($1.50/Mtok in, $9.00/Mtok
out). Cost matters once the app opens to more than the author. Two things follow:

1. We may eventually want to run a cheaper, possibly **non-multimodal** trainer model
   (DeepSeek, Grok, …). The hard blockers to that are Polish coaching quality, 20-tool
   reliability, and the lack of any provider abstraction — but multimodal support is one
   real blocker, and it's the cheapest to remove ahead of time.
2. Independent of any model swap, today's image handling is wasteful: user photos are
   inlined as base64 `inlineData` parts and **re-sent on every turn the message sits in
   the recent-message window** (and again on every `view_photos` recall). Image input
   tokens are not cheap.

This design **decouples image understanding from the trainer**. It is worth doing on its
own merits (lower cost, cleaner boundary) and, as a side effect, makes the trainer
text-only — a prerequisite for any future swap to a text-only model. It does **not**
commit us to such a swap.

Chosen scope (from brainstorming): *"just the image refactor"* — the lowest-risk concrete
step, valuable regardless of future model decisions.

## 2. Goals and non-goals

### Goals
- The trainer LLM never receives image bytes again — not at ingest, not on recall, not
  even via the escape-hatch tool. It works purely from text.
- When a user sends a photo, a dedicated describer model produces a **contextual** Polish
  description (informed by the user's message + recent chat), stored permanently.
- From the user's perspective the coach still feels like it can see the photo.
- Real vision stays available on demand via a tool, so we don't permanently lose fidelity
  to a lossy ingest-time description.
- Net LLM cost goes **down** versus today, even before any trainer swap.

### Non-goals
- Swapping the trainer to DeepSeek/Grok, or building a provider-abstraction layer.
  Separate, later decisions.
- A cheaper-Gemini-*trainer* tier (e.g. running the trainer itself on 2.5 Flash).
  Orthogonal; can be decided independently.
- Video handling (`src/server/exercises/research.ts`, `fileUri` path) — untouched; a
  different pipeline.

## 3. The boundary

One new module owns **all** image-byte access for the LLM:
**`src/server/photos/describe.ts`**. Nothing else in the system passes pixels to a model
after this change.

```
// ingest mode — single photo, runs once when a photo is first sent
describeNewPhoto({ userId, photo: { id, mime }, userMessage, recentContext })
  → { kind: 'equipment'|'progress'|'form'|'other', indexNote: string, description: string }

// question mode — the escape hatch; one or more photos + a targeted question
answerPhotoQuestion({ userId, photoIds, question, recentContext })
  → { answer: string }
```

Both read bytes via the existing `readPhotoFile(getDataRoot(), userId, id, mime)`
(`src/server/agent/context.ts:153`), share one internal `runVisionCall(parts, prompt)`
helper that calls the describer model through the `gemini.ts` wrapper, and record cost to
`llm_calls` with the describer model id. Both return **text only**.

As a consequence, the trainer hot path is simplified by deletion:
- `buildPhotoParts` (base64 `inlineData`) is removed from the trainer path
  (`context.ts:153-179`).
- The `PhotoBudget` machinery (the 12 MB aggregate base64 cap, `context.ts:138-145`) is
  removed from the trainer path. The describer makes single-image calls well under model
  limits and needs no shared budget.
- The `__viewPhotos` marker-injection block in `loop.ts:177-209` is removed — the loop no
  longer injects image parts into the conversation.

## 4. Data flow

### Path A — ingest (synchronous, in `src/app/api/chat/route.ts`)

After the chat route marks the message's photos `sent` and records `metadata.photos`
(`route.ts:114-122`), and **before** building trainer context / launching the loop:

1. For each newly-sent photo that has no `description` yet, call `describeNewPhoto` —
   in parallel across the ≤4 photos (`Promise.all`).
2. Each call gets the image + the user's current message text + a trimmed recent-chat
   text context, so the description leads with what the user actually asked
   (e.g. message "sprawdź czy nie zaokrąglam pleców" → description foregrounds back
   rounding rather than generic "person doing a row").
3. Persist `kind`, `indexNote` (→ `agentNote` column), `description`, `describedAt`,
   `describerModel` on the photo row.
4. **Then** build trainer context and stream the trainer turn.

This blocks the SSE stream start by one describer round-trip on image-bearing turns only
(occasional). Emit a lightweight status event (e.g. `"patrzę na zdjęcie…"`) before the
describe `await` so the wait isn't dead air.

**Failure / not-yet-described fallback:** if `describeNewPhoto` fails, store no
description and inject a placeholder (`[zdjęcie — opis chwilowo niedostępny]`) at the
message position. The trainer can still call `ask_about_photo` to recover. Ingest failure
never blocks the trainer turn.

### Path B — trainer turn (`src/server/agent/context.ts`)

- At each message position that carries photos (the current message and any in-window
  historical message), inject a **text** part instead of image parts:
  ```
  [Zdjęcie od użytkownika — opis na podstawie fotografii:
  <description>]
  ```
  (one block per photo; explicitly framed as derived from a user photo).
- `[PHOTOS_INDEX]` (`context.ts:325-334`) is kept and now fed by `kind` + `indexNote`
  (the `agentNote` column). It remains the persistent, every-turn recall surface after a
  message scrolls out of the recent window.
- A test asserts that **zero `inlineData` parts** are produced anywhere in the trainer
  `Content[]`.

### Path C — escape hatch (`ask_about_photo` tool)

- New tool `ask_about_photo({ photo_ids: string[] (1–6), question: string })`.
- `execute` calls `answerPhotoQuestion`, which runs the describer model against the
  **original pixels** of those photos with the specific question, and returns the model's
  text answer as the tool result.
- The trainer receives that **text** as the `functionResponse` — it never sees bytes,
  even here. This is what keeps the trainer swap-ready while preserving real vision.
- Replaces today's `view_photos` (which re-injected image bytes). Photo ids still come
  from `[PHOTOS_INDEX]`; the 6-photo cap reuses today's `MAX_VIEW_PHOTOS`.
- Every tool call appends to `agent_audit` per the project's mutation/tool rule (the
  audit row stores the question + ids + a truncated answer, never bytes).

## 5. Schema

One migration on the `photos` table (`src/server/db/schema.ts:218-240`):

- **add** `description text` — the fuller description injected at the message position.
- **add** `describedAt timestamptz` — when the describer ran (observability + backfill).
- **add** `describerModel text` — which model produced it.
- **reuse** `kind` — now written by the describer at ingest (was `set_photo_meta`).
- **reuse** `agentNote` — holds `indexNote` (the short `[PHOTOS_INDEX]` line).
- `caption` stays reserved/unused.

## 6. Tool & prompt changes

- **Remove `set_photo_meta`** entirely (`src/server/agent/tools/photos.ts`) and its
  registration in `tools/index.ts`. The describer now owns `kind`/note at ingest; if it
  misclassifies, that's acceptable at n=1 and the trainer simply discusses it. Cutting it
  reduces tool-catalog bloat.
- **Remove `view_photos`**; **add `ask_about_photo`** (Path C) in the same file +
  `tools/index.ts`.
- **`src/server/agent/prompts/system.en.md`:** new short section, in spirit:
  > You do not see pixels. When the user sends a photo, an image describer gives you a
  > Polish description derived from that photo, marked as such. Speak to the user as if you
  > saw the photo. When you need a detail the description didn't cover (a specific joint
  > angle, a number on a plate, which rep looks off), call `ask_about_photo` with the
  > photo id(s) and your question.

  Remove `view_photos` / `set_photo_meta` documentation.

## 7. Describer model & cost

- Default **`gemini-3.5-flash`**, overridable via `PHOTO_DESCRIBER_MODEL` (so it can drop
  to `gemini-3.1-flash-lite` later — already priced in `PRICE_PER_MTOK` — if describer cost
  ever matters).
- Minimal/low thinking, short output. Structured output via `responseMimeType:
  application/json` + a zod parse into `{ kind, indexNote, description }` (ingest) or
  `{ answer }` (question mode).
- Cost shape: one cheap, **one-time** describe per photo at ingest, plus one per
  `ask_about_photo`, replacing base64 image input re-sent on every in-window turn. Net
  trainer-path cost decreases even with no model swap.

## 8. Backfill

Prod is effectively n=1, so the data is tiny. Provide a one-shot script
(`scripts/backfill-photo-descriptions.ts`) that reuses `describeNewPhoto` over existing
`sent` photos lacking a `description`. Without it, an old photo message still inside the
recent window after deploy would lose its inline content (since base64 is no longer sent).
Run once after migrate.

## 9. Mock & testing

- **`src/server/llm/gemini-mock.ts`:** add a describer branch — a request containing an
  image part destined for the describer returns fake `{ kind, indexNote, description }`
  JSON; add an `ask_about_photo`/`answerPhotoQuestion` path returning a fake Polish answer.
  Update the existing `porownaj zdjecia` keyword (today → fake `view_photos`) to drive
  `ask_about_photo` instead.
- **Unit:** describer parses + stores; ingest is synchronous-before-stream; context
  injects description **text** and asserts no `inlineData` reaches the trainer;
  `ask_about_photo` returns text and audits.
- **E2e:** photo upload → chat → trainer references the description; `ask_about_photo`
  path exercised via the mock keyword. Update the photo walkthrough in
  `e2e/walkthrough.spec.ts`.

## 10. Risks

- **Lossy ingest description.** The describer decides what's salient before the trainer
  knows what it needs. Mitigated by Path C (`ask_about_photo` against original pixels) and
  by feeding the user's message into the ingest describer so it foregrounds the asked-about
  detail.
- **"Speak as if you saw it" vs. honesty.** The framing risks the coach overclaiming
  certainty about a photo it only read a description of. The system prompt should keep the
  coach's confidence proportionate and lean on `ask_about_photo` rather than guessing.
- **Latency on image turns.** One extra round-trip before the trainer replies. Acceptable
  (occasional, user is in "look at this" mode); softened by the status event.
- **Describer misclassification of `kind`.** Acceptable at n=1; no correction tool ships
  in v1 (we removed `set_photo_meta`). Revisit only if it proves noisy in practice.

## 11. Out of scope (restated)

Trainer model swap, provider abstraction, cheaper-trainer-tier, video. Each is a separate
decision; this change deliberately makes the first of them *easier* without making it.
