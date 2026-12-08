# Turn activity feedback — design

**Date:** 2026-07-11
**Status:** approved

## Problem

Trainer turns can take 1–2+ minutes (onboarding, plan changes). During a turn the user sees only a static
working card: three pulsing dots, a fixed label ("Trener pisze odpowiedź…"), and tool-use chips that appear
at tool boundaries. Because the reply lands all-at-once on the terminal `send_user_message` (reply-at-final)
and `thinking`/text deltas are dropped in `loop.ts`, the longest phase of a turn — the model generating the
final answer — produces **zero** browser-visible events. Nothing communicates that a long wait is normal.
Users can't tell "working" from "hung".

A second, structural gap: the OpenRouter adapter accumulates tool-call **argument** deltas silently
(`openrouter.ts`, `delta.tool_calls` branch) and never surfaces them as stream events. Since the final reply
IS the `send_user_message` args, even the agent loop itself observes no token flow during that phase.

## Goals

- The working card visibly reacts to *real* model activity (honest signal, no fake progress).
- The user learns, adaptively, that a long wait is expected ("this can take up to 2 minutes") — but only
  when the wait actually gets long (turn times vary from 10s to 2min+, so no upfront static note).
- No reply-text streaming (out of scope; reply-at-final stays).
- No thinking content shown (trainer UI deliberately hides thoughts; only *that* thinking is happening).

## Design

### 1. Provider contract: expose tool-arg flow

`LlmStreamEvent` (`src/server/llm/provider.ts`) gains:

```ts
| { type: 'tool_delta'; name?: string }
```

Emitted whenever tool-call argument chunks arrive; `name` is the tool's name (known from the first
fragment of that call; subsequent fragments reuse the tracked name for their index). Carries no content —
pure liveness.

- **openrouter**: yield in the `delta.tool_calls` branch (per fragment, with the resolved name).
- **xai**: analogous hook where function-call args stream.
- **gemini** (trainer-lane use): streams function calls whole — never emits `tool_delta`. Graceful
  degradation: text/thinking deltas still drive activity there.
- **mock**: emits `thinking` and `tool_delta` in its scripted streams so tests/e2e exercise the path.

### 2. Loop: throttled `activity` events

`AgentEvent` (`src/server/agent/types.ts`) gains:

```ts
| { type: 'activity'; phase: 'thinking' | 'writing' }
```

In the provider-stream loop (`loop.ts`), incoming deltas map to a phase:

- `thinking` delta → `thinking`
- `text` delta → `writing`
- `tool_delta` → `writing` when `name === 'send_user_message'`, else `thinking`

The loop yields at most one `activity` event per **2.5s** (monotonic throttle; a phase *change* does not
bypass the throttle — 2.5s granularity is fine). The loop persists nothing; it stays a pure generator.
`activity` is never a terminal event and must not disturb existing terminal/error handling.

### 3. Transports

**Legacy in-request SSE** (`streamAgentSse`, durable turns OFF): forward `activity` frames as-is
(`data: {"type":"activity","phase":"thinking"}`). Ephemeral — nothing persisted.

**Durable path** (`chat-turn.ts` runner, prod): `activity` events are **not** appended to
`agent_job_events` (no event-log bloat, no stale replay). Instead the runner updates two new nullable
columns on `agent_jobs` in place:

- `activity_at timestamptz`
- `activity_phase text`

Migration via `drizzle-kit generate`. Loop-side throttling (2.5s) bounds the write rate.

`streamTurnEvents` (`turn-stream.ts`) already re-reads the job row on its 1s poll: when `activity_at`
differs from the last one it emitted, enqueue a **control frame** (no `id:` line — never advances the
resume cursor):

```
data: {"type":"activity","payload":{"phase":"thinking","at":"<iso>"}}
```

On stream open, if the row's `activity_at` is fresh (< 10s old), emit one immediately so a reopened tab
shows life at once.

### 4. Client state + working card

- `applyEvent` (`chatClient.ts`) handles `activity` → stores `{ phase, at }` on the stream state (both
  transports; the turn-stream reader forwards the new control frame like other control frames, and
  `turnEventToServerEvent`-adjacent plumbing maps it into the same `applyEvent`).
- Working card (`Message.tsx`):
  - **Phase label** (replaces the static label while streaming): no pulse yet → "Trener czyta wiadomość…";
    `thinking` → "Trener myśli…"; `writing` → "Trener pisze odpowiedź…". Tool chips keep owning the
    tool-execution phase as today.
  - **Alive vs idle animation**: last pulse < **6s** old → dots run a brighter/faster variant; otherwise
    the current calm pulse. A 1s client interval re-evaluates freshness while streaming (interval exists
    only while the card is mounted+streaming). `prefers-reduced-motion` keeps the static fallback.
  - **Escalating copy**, a secondary muted line: after **~20s** "To może chwilę potrwać…"; after **~60s**
    "Większe zmiany planu potrafią zająć nawet 2 minuty." Timer anchors to when the turn went busy; on a
    mid-turn reopen, to the running job's `createdAt` from the jobs poll when available, else rehydrate
    time. No visible stopwatch.

### 5. Adjacent fixes (in scope)

- **Active tool chip**: a chip whose `tool_result` hasn't arrived renders a spinning gear (in-motion state)
  instead of the static one.
- **Send button busy state**: small spinner on the composer send button while `busy`.
- **`watch_clip` label**: add `Chat.toolLabels.watch_clip` = "Oglądam nagranie" to `messages/pl.json`.

### Out of scope

- Streaming the reply text (tool-arg content streaming).
- Showing thinking content.
- Upfront duration notes (onboarding pre-send copy) — rejected: turn times vary too much.
- Background-strip changes (`close_day`/`comeback_turn` labels stay as-is).

## Error handling

- `activity` events are best-effort everywhere: a failed `agent_jobs` activity UPDATE must not fail the
  turn (log and continue).
- Unknown event types remain ignored by older/other consumers (client `applyEvent` default-ignores;
  `turnEventToServerEvent` returns null for unmapped payloads) — additive change.
- The composer-unlock backstop, terminal-frame handling, reset/attempt semantics are untouched.

## Testing

Unit (mock at module boundaries, no DB/LLM, as per project rules):

- loop: activity throttling + phase mapping (fake provider stream, fake timers).
- openrouter: `tool_delta` emission with resolved names across fragments.
- turn-stream: activity control frame emitted when `activity_at` changes; none when unchanged; fresh-open
  emission; control frame carries no id.
- chat-turn runner: activity → in-place UPDATE, not `appendJobEvent`.
- chatClient: `applyEvent` activity handling on both transport shapes.
- Message: phase labels, alive/idle switch, escalating copy thresholds (fake timers).
- ToolUseChip: running-spinner state; composer busy spinner; pl.json label present.

E2e: existing walkthrough stays green. The mock provider's new `thinking`/`tool_delta` emissions exercise
the pipeline without new e2e assertions (per the gemini-mock staleness gotcha, no new e2e branch
dependencies).
