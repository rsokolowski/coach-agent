# Photo two-pass completion — design

Status: design (pre-implementation)
Date: 2026-06-22
Author: project author (with Claude collaboration)

## 1. Overview

The trainer is text-only; it never receives image bytes. Photos reach it through a
two-pass vision pipeline that already exists in part:

- **Pass 1 — auto-describe (built).** When a chat message carrying photos is sent,
  `describePhoto` (`src/server/photos/describe.ts`) runs one vision call per photo,
  seeded with the user's message + recent chat (≤2000 chars). It writes `kind`,
  `agentNote`, and `description` to the `photos` row. This is a *conversation-shallow*
  read — it never sees the goal, profile, training age, or plan.
- **Pass 2 — trainer-directed deep analysis (built, but ephemeral).** The trainer can
  call `ask_about_photo(photo_ids, question)` (`src/server/agent/tools/photos.ts`),
  writing a context-rich question (e.g. "user trained 3mo, struggling with weight —
  how deep is the squat, any mistakes?") and getting back a Polish vision answer.

The pass-2 answer is **not persisted**. It lives only in the live conversation's
tool-result history, so it is lost the moment that history is compacted, and it is
absent when a background job (`close_day`) rebuilds context from scratch. The photo
then silently reverts to its shallow pass-1 description.

This design completes the photo loop: persist pass-2 analyses, resurface them in
context, and tighten the message shape so the trainer can target pass 2 reliably.

## 2. Goals and scope

### In scope
- Persist every `ask_about_photo` result as a durable, dated record tied to its photo.
- Resurface recent analyses in the trainer context so they survive compaction and
  appear in background jobs.
- Pair each current-message photo description with its `photo_id` so the trainer can
  target `ask_about_photo` directly instead of matching by timestamp/kind.
- Prompt guidance so the trainer enriches pass-2 questions with user context and does
  not re-ask what is already in context.

### Out of scope
- **Clips/video.** Handled in a separate client. Storage is deliberately **not**
  generalized across media: clips will get their own `clip_analysis` table with their
  own knobs (fps, fidelity, timestamped-frame artifacts). Photos and clips stay
  separate by decision.
- Changes to pass 1 (the describer). It stays conversation-shallow on purpose — that
  is precisely what pass 2 exists to deepen, and light context keeps pass 2 the
  exception rather than the rule.
- Any new UI surface for analyses. They are agent-context only for now.

## 3. Storage — `photo_analysis` child table

A photo can be asked about multiple times (different questions, different days), so
analyses are a one-to-many child table, not columns on `photos`:

```
photo_analysis
  id          uuid pk          default gen_random_uuid()
  photo_id    uuid not null    FK → photos.id  ON DELETE CASCADE
  question    text not null    -- the trainer's contextual prompt (an answer is meaningless without it)
  answer      text not null    -- Polish vision answer
  model       text not null    -- model id that produced the answer
  created_at  timestamptz not null default now()
```

Index: `(photo_id, created_at desc)` to make per-photo "most recent N" cheap.

Rationale for a child table over columns on `photos`: a column holds only the latest
answer (or forces a jsonb-array read-modify-write), and the resurfacing query wants
`ORDER BY created_at DESC LIMIT 2` per photo, which is a clean child-table query. The
FK with `ON DELETE CASCADE` means deleting a photo drops its analyses automatically
(consistent with the existing `photos`→user cascade and the account-deletion flow).

## 4. `ask_about_photo` becomes a writing tool

After the tool obtains its vision answer (`answerPhotoQuestion`, which returns a
single combined Polish string for the photo set and is produced by
`PHOTO_DESCRIBER_MODEL`), it inserts one `photo_analysis` row per answered (`sent`)
photo, recording the shared `question`, the combined `answer`, and the model id
(`PHOTO_DESCRIBER_MODEL`).

- **Auditing is already handled centrally** by the agent loop, which writes an
  `agent_audit` row for every tool call (`src/server/agent/loop.ts`). The tool must
  NOT write its own audit row — that would double-audit. Architectural rule #3 is
  satisfied structurally by the loop.
- Persistence is **best-effort and non-blocking**: if the insert fails, the trainer
  still receives its answer (same discipline as the describer, which never blocks the
  chat). A failed persist is logged, not surfaced.
- `missing` photo ids (not owned / not `sent`) are not persisted.
- Multi-photo calls: each `sent` photo gets its own row sharing the same question and
  the same combined answer (most calls are single-photo; the combined answer naturally
  references the set, and the stored question preserves the comparison intent).

## 5. Resurface analyses in context

Extend the photo section of the context preamble (`src/server/agent/context.ts`,
around the `[PHOTOS_INDEX]` builder). For each photo in the existing recent window,
hang its stored analyses beneath the index line:

```
[PHOTOS_INDEX]
- {id} {date} [{kind}] {agentNote}
    · analiza {date}: {answer↓120}  (pyt: {question↓80})
    · analiza {date}: {answer↓120}  (pyt: {question↓80})
```

- **Cap: the 2 most recent analyses per photo.** Older detail is recoverable — the
  trainer can re-ask.
- **Global guard:** a total character budget for the analyses block so a single
  heavily-analyzed photo cannot crowd out the rest of the index; oldest-beyond-budget
  lines are dropped first.
- Truncation lengths (answer ≤120, question ≤80) are starting values, tunable in
  implementation.

This is the actual durability fix: analyses now survive context compaction and are
present when `close_day` and other background jobs rebuild context, where today they
are absent.

## 6. Message-shape fix — pair `photo_id` with its description

Today the current-message photo descriptions are injected by `neutralPhotoDescParts`
as anonymous text parts, while the ids live separately in `[PHOTOS_INDEX]`; the
trainer must match them by timestamp/kind to call `ask_about_photo` on a just-sent
photo. Prefix each inline description with its `photo_id`, e.g.:

```
[Zdjęcie od użytkownika — id {photoId} — opis na podstawie fotografii:
{description}]
```

Small change; removes a real targeting failure mode for pass 2.

## 7. Prompt guidance

Update the system prompt's photo section and the `ask_about_photo` tool description:

- State that the pass-1 description is **conversation-shallow** — it never saw the
  goal, profile, training age, or plan — so `ask_about_photo` questions should be
  enriched with that context (the squat example is the model).
- State that prior analyses now appear in the photo section of context, so the trainer
  should consult them and not re-ask what is already answered.

Keep the English-meta / Polish-content split: instructions in English, the stored
`question`/`answer` content in Polish.

## 8. Testing

- **Unit:** `ask_about_photo` writes a `photo_analysis` row per `sent` photo; a failed
  persist does not block the returned answer; `missing` ids are not stored. (Auditing
  is the loop's job and already covered by the loop's tests — not re-tested here.)
- **Unit:** the context builder renders stored analyses under the matching index line,
  honoring the 2-per-photo cap and the global char guard.
- **Mock:** the trainer mock already routes `porownaj zdjecia` → `ask_about_photo`
  (`src/server/llm/providers/mock.ts`); extend the corresponding test to assert a
  `photo_analysis` row lands.
- **e2e:** optional — the existing photo walkthrough already exercises the tool path.

## 9. Migration & rollout

- One Drizzle migration creating `photo_analysis` + its index
  (`pnpm db:generate` → inspect SQL → applied on app boot by `scripts/migrate.ts`).
- No backfill: pre-existing photos simply have no analyses until the trainer asks.
- No env flags; behavior is always on.

## 10. Open questions

None blocking. Truncation lengths and the global char budget in §5 are tunable during
implementation; the 2-per-photo cap is the design default.
