# Calm tool chips + reply-top scroll — design

Date: 2026-07-11
Status: approved (brainstormed with the user; triggered by a real user's screenshot of the
onboarding working card showing "Układam plan Błąd / Błąd / poprawiam…" chips during the
empty-args `set_plan_day` storm, plus general chip pile-up during plan-building turns).

## Problem

The live working card (`Message.tsx` `showWorkingCard`) appends one `ToolUseChip` per
`tool_use` event and stamps each with `OK` / `Błąd` / `poprawiam…` from its `tool_result`.
Two UX failures on real turns:

1. **Recovered errors look like failures.** The empty-args storm (bounded 2026-07-03) is
   invisible in the final reply but paints red "Błąd" chips the user stares at for minutes.
   Surfacing per-call status brings the user nothing — the turn either ends with a good
   reply or with the existing failed-turn notice.
2. **Repeated tools flood the card.** A plan build calls `set_plan_day` 6+ times → 6+
   identical chips. The card becomes a log, not a liveness indicator.

Additionally, when the reply finally lands (`final`), `useStickToBottom` pins the thread to
the **bottom**, so the user starts reading a long reply from its end.

## Design

All client-side; no server/protocol/DB change.

### 1. Consecutive-deduped chip trace

In `applyEvent` (`src/ui/chat/chatClient.ts`), on `tool_use`: if the incoming tool `name`
equals the **last** chip's name, reuse that chip (reset it to running) instead of appending.
Otherwise append. So A,A,A,B,A renders three chips: A, B, A — true chronology, no repeats.
Retries of a failed tool re-animate the existing chip.

### 2. No per-call status surfaced

`ToolUseChip` drops the trailing status text and colors (`OK`, red `Błąd`, amber
`poprawiam…`); remove `toolErrorStatus`/`toolRetryStatus` from `messages/pl.json` and the
`summary: 'OK'` stamp. `tool_result` is still consumed, but only to mark the chip settled
(stop the spinner). The chip's `status` field stays internal state (settled vs running);
nothing about success/failure is rendered. Hard end-of-turn failures are unchanged — the
existing failed-turn notice + retry affordance covers them.

### 3. Only the newest chip animates

Keep the merged spinner-gear treatment (`running` prop) but it can only ever apply to the
last chip; earlier chips sit as a quiet done-trace with a static gear.

### 4. Chips vanish when the reply lands

On `final` (and `error`), clear `toolChips` on the assistant item. The settled bubble
renders exactly as it will after a reload (history rows already carry `toolChips: []`).
Chips are strictly a transient "while you wait" affordance; no turn internals survive into
the conversation record.

### 5. Reply-arrival scroll: top of the message, not bottom

When the last assistant item transitions from working-card to real reply (text arrives at
`final` — the only moment large content appears, since replies are not token-streamed),
scroll the thread so the **top of that message bubble** is at the top of the viewport
(instant, not smooth — same rationale as the hook's existing pins). After this scroll, the
hook's `atBottomRef` reflects the real position so the ResizeObserver doesn't yank the user
back to the bottom when below content (videos, forms) loads.

Everything else keeps pin-to-bottom: sending a user message, working card appearing,
history load, below-thread layout shifts, streamed proactive messages. Short replies
degrade gracefully (the container can't over-scroll, so the whole message is visible).

Applies to both `useStickToBottom` surfaces: ChatPanel and ExerciseChatSheet.

## Touched files

- `src/ui/chat/chatClient.ts` — collapse + internal-only status + clear-on-final.
- `src/ui/chat/ToolUseChip.tsx` — remove status span/colors; keep label + spinner.
- `src/ui/chat/Message.tsx` — types/plumbing only (drop `summary`/status rendering).
- `src/ui/chat/useStickToBottom.ts` (+ call sites `ChatPanel.tsx`, `ExerciseChatSheet`) —
  reply-top scroll on final.
- `messages/pl.json` — remove dead status strings.
- Tests: `tests/ui/chat/chatClient.test.ts`, `ToolUseChip.test.tsx`, `Message.test.tsx`,
  stick-to-bottom/ChatPanel suites, and the working-card e2e assertions that expect
  `OK`/`Błąd` chips.

## Testing

- Unit: applyEvent collapse semantics (repeat vs distinct, retry re-runs, clear on final);
  ToolUseChip renders no status text for error/transient/ok results; scroll hook aligns to
  the last message top on the empty→text transition and stays pinned-to-bottom otherwise.
- e2e: working-card flow still shows chips while streaming and a clean reply after; no
  "Błąd"/"OK" text ever visible.
