# Explicit `send_user_message` — deliberate agent output — design

Date: 2026-06-19
Status: approved (brainstormed interactively; all pivots chosen by the user)

## Goal

Two prod bugs share one root:

- **Onboarding dead-end** (`docs/superpowers/feedback/2026-06-19-onboarding-form-dead-end.md`):
  the agent wrote *"Teraz doprecyzujmy szczegóły — potrzebuję kilku konkretów:"* and ended
  the turn with **no `` ```form `` block** — a promise of a form, no form.
- **Dangling video tease**: the agent wrote *"kliknij w nazwę, żeby zobaczyć wideo:"* and
  ended the turn without calling `fetch_exercise_videos` — a promise of a video, no video.

Both come from the same architecture: the user-facing message is the **implicit** last
no-tool-call text, with the form bolted on as a ```` ```form ```` fence parsed off its end
(`form.ts`) and videos collected from a side channel (`collectVideos`). The model decides
what the final is *by when it stops calling tools*, and can stop on a broken final.

**Fix:** make the agent's reply a **deliberate, explicit act**. In a chat turn the agent
reaches the user **only** by calling a terminal `send_user_message({ text, form? })` tool.
Everything else it generates is private thinking — never shown, never persisted. A
lead-in that isn't inside a `send` call simply never reaches the screen, so the whole
dangling-promise class disappears. Forms become a structured tool parameter (the strongest
reliability win — models fill named params far more reliably than they append fences),
which is what actually kills the onboarding dead-end.

## Decisions (from brainstorming)

1. **One terminal send per chat turn.** The agent does its tool work, then ends the turn
   with exactly one `send_user_message`. It is a *terminal tool* — a valid call posts the
   message and ends the run (no wasted extra iteration). The model's loose prose is
   discarded thinking.
2. **Silent-turn fallback (chat):** if a turn reaches a no-tool-call stop without any
   `send`, inject a **system-role** nudge and run **one** more iteration. If it *still*
   doesn't send, fall back to using its trailing prose as a plain-text message (no form).
   Re-prompt at most once. (The re-prompt is what *recovers* the onboarding dead-end.)
3. **Chat-only scope.** `send_user_message` exists and the terminal/fallback rules apply
   **only** when `invocationContext === 'chat'`. Background jobs (`close_day`,
   `session_review`) are untouched: `send_user_message` is not in their tool set, they
   keep `proactive_chat_message`, and they may end with no reply (the loop's existing
   no-tool-call → `final` path stays for jobs).
4. **Thinking dropped entirely.** Chat shows only sent messages + tool chips. No live
   stream to the answer (already the case today) and **no reasoning**: the "Tok
   rozumowania" disclosure and the whole `liveSegment`/reasoning-sealing client path are
   removed, and `message_delta` is no longer forwarded over the chat SSE.
5. **Forms = structured `form` param**, not a fence. `form.ts` (`extractStructuredForm`)
   and the `` ```form `` convention are **deleted**.
6. **Videos/citations reuse the existing mechanism.** No new param: `fetch_exercise_videos`
   → `collectVideos` still runs, the `send` text carries `#video:<slug>` links, and the
   loop staples the run's collected `videos[]`/`citations[]` onto the sent message.
   Rendering is identical to today.

## Background — what exists today (reused or replaced)

- **Loop** (`src/server/agent/loop.ts`): `runAgent` async generator. On a no-tool-call
  iteration it yields `final { text: extractStructuredForm(...).text, form, citations,
  videos, goalId }` and returns. `collectVideos`/`collectCitations` fold tool results
  across the run. Early returns yield a `final` directly (budget cap, repeated-error,
  max-iter) — those Polish system messages stay loop-internal.
- **Chat route** (`src/app/api/chat/route.ts`): consumes events via `streamAgentSse`,
  persists the user message, and on `final` persists the assistant message
  (`content = final.text`, `metadata = { form?, citations?, videos? }`, `goalId =
  finalGoalId ?? activeGoalId`).
- **`final` event shape** (`types.ts`): `{ text, form?, citations?, videos?, goalId? }`.
  **Unchanged** by this design — only its *source* changes (a `send` call, the fallback,
  or a loop-internal system message).
- **`StructuredForm`** (`types.ts`): `{ prompt?, questions: Question[] }`, `Question` a
  discriminated union of 7 types (`single_select`, `multi_select`, `number`, `text`,
  `date`, `boolean`, `photo`). Rendered by `StructuredForm.tsx` from `metadata.form`.
- **`proactive_chat_message`**: existing tool, gated to **non-chat**
  (`invocationContext !== 'chat'`). `send_user_message` is its chat-side mirror.
- **Client** (`chatClient.ts`, `ChatThread.tsx`, `Message.tsx`): buffers `message_delta`
  into `liveSegment`, seals it into `reasoning` at each `tool_use`, renders the answer on
  `final`, and shows a collapsed reasoning disclosure. The buffering/sealing/disclosure
  is removed.

## Design

### The tool: `send_user_message`

`src/server/agent/tools/send-message.ts` (new). Registered in the tool catalog **only
for chat** (gate where `neutralTools()` is assembled, on `invocationContext`).

- **Parameters Schema** `{ text: string (required), form?: object }`.
  - `text`: the reply markdown (may contain `#video:<slug>` links).
  - `form`: a **permissive structured** `Type.OBJECT` — `{ prompt?: string, questions:
    ARRAY of OBJECT }`, each question object carrying `type` (enum of the 7 kinds), `key`,
    `question`, plus the **superset** of optional fields (`options`, `min`, `max`, `step`,
    `unit`, `default`, `note`, `placeholder`, `multiline`). Gemini's function-call Schema
    can't cleanly express a discriminated union, so the Schema is a permissive superset and
    correctness is enforced server-side (next bullet). This keeps the form a *structured*
    fill (the reliability win) without fighting the Schema dialect.
- **Validation:** a new Zod schema `StructuredFormSchema` (in `send-message.ts` or a small
  `form-schema.ts`) mirroring the `Question` union validates the `form` param. This is
  *stricter* than today (today a malformed fence silently doesn't render).
- **`execute` is special — the loop intercepts it** (it never runs as an ordinary tool;
  see loop). A standalone `execute` exists only so the catalog shape is uniform; in
  practice the loop handles `send_user_message` before dispatch.

### Loop changes (`loop.ts`)

Two modes, branched on `invocationContext === 'chat'`:

**Chat mode:**
- Before dispatching tool calls, check for `send_user_message`. On a **valid** call:
  validate the `form` param; attach the run's `videos`/`citations`; `yield { type:'final',
  text, form, videos, citations, goalId }`; `return`. (Terminal — the run ends.)
- On an **invalid** `form` param: push a `tool`-role error result (`{ error: '<zod msg>' }`)
  and continue the loop so the model corrects — **not** terminal. (Only a valid send ends
  the turn.)
- **Silent turn:** an iteration produces no tool calls (and no `send` ever happened):
  - first time → inject a **system-directive nudge** (per the user's choice it is a system
    instruction, not framed as the user speaking): `SILENT_TURN_NUDGE` = "Nie wysłałeś
    jeszcze wiadomości do użytkownika. Odpowiedz teraz, wywołując `send_user_message`."
    Representation is provider-dependent (the plan reads `provider.ts`): use a `system` role
    turn if the `LlmMessage` union / adapters support one mid-conversation; otherwise a
    `user`-role turn whose text is explicitly bracketed as a system directive (e.g.
    `[System: …]`, matching how the preamble already brackets metadata). Continue one more
    iteration; set a `reprompted` flag.
  - already re-prompted → `yield { type:'final', text: <trailing assistant text>, goalId }`
    (no form) and return. Guarantees the user is never stranded.
- `send_user_message` is **excluded** from the catalog off-chat, so a job can never call it.

**Job mode (`invocationContext !== 'chat'`):** unchanged — a no-tool-call iteration yields
`final { text }` (no `extractStructuredForm`, which is deleted) and returns. Jobs reach the
user only via `proactive_chat_message`.

`collectVideos`/`collectCitations` run in **both** modes (jobs can fetch videos too, though
they rarely do).

### SSE / chat route

- The `final` event and the chat route's persistence are **unchanged**.
- `message_delta` is **no longer forwarded** to the client (the thinking is dropped). The
  loop may still yield it internally; the SSE layer (`sse.ts` / the route's `send`) filters
  it out for chat. `tool_use` / `tool_result` / `final` / `error` are forwarded as today —
  tool chips remain the in-turn progress signal.

### Client (`chatClient.ts`, `ChatThread.tsx`, `Message.tsx`)

- `ChatItem` (assistant): drop `reasoning` and `liveSegment`. `applyEvent` drops the
  `message_delta` and `tool_use`-sealing logic; it only tracks tool chips and the `final`
  payload (`text`/`form`/`citations`/`videos`).
- A turn renders: **working card** (while the SSE is open and no `final` yet) + tool chips
  → the **sent message** (text + inline `#video:` toggles + fallback list + form +
  citations). The working-card condition becomes "streaming and no final yet" rather than
  "streaming and empty text".
- `Message.tsx`: remove `reasoning`, `ReasoningTrace`, `shouldShowReasoning`, and the
  disclosure block. `salvageStreamed`/dangling-form handling in `chatClient.ts` is removed
  (no live stream to salvage; an interrupted turn surfaces the loop's `error` event).

### Prompt (`system.en.md`)

Rewrite the reply contract:

- You reply to the user **only** by calling `send_user_message({ text, form? })` as your
  final action of the turn. Anything you write outside that call is private thinking the
  user never sees — so never "announce" a reply in prose.
- To ask structured questions, pass the **`form`** param (never describe a form in prose
  without it). To show videos, call `fetch_exercise_videos` first, then put `#video:<slug>`
  links in `text` (the existing video guidance, now inside the send contract).
- Remove the `` ```form `` fence convention and the implicit "final message" framing.
- Update the onboarding script (steps that "emit a probe form") to "call
  `send_user_message` with the `form`".

### Persistence & history

- The sent message is persisted to `chat_messages` exactly as today (`content`, `metadata
  = { form?, videos?, citations? }`, `goalId`). **Schema unchanged.**
- Cross-turn LLM history (`context.ts`) is already built from persisted finals only, so it
  already shows "only the messages deliberately sent" — no change needed.
- Thinking is **not** persisted.

## Data flow

```
Chat turn:
  user msg → runAgent (chat) → [iterations: model reasons (thinking, dropped) +
    calls tools: fetch_exercise_videos / mutations / … ] →
    model calls send_user_message({ text: "…[Przysiad](#video:przysiad)…", form?: {…} })
      → loop validates form, staples collected videos[]/citations[], yields `final`, returns
  → chat route persists assistant message (content=text, metadata={form,videos,citations})
  → client renders the sent message (toggles, form, citations)

Silent turn (chat): no send → system nudge → 1 retry → if still none, trailing text → final
Job turn: unchanged (no send tool; proactive_chat_message; no-tool-call → final{text})
```

## Error handling

- **Invalid `form` param** → tool-error result, model retries (non-terminal).
- **Silent turn** → system nudge + 1 retry → trailing-text fallback.
- **Budget cap / repeated-error / max-iter** → loop yields a `final` with the existing
  Polish system message directly (unchanged); these bypass `send` deliberately.
- **Stream/turn error** → `error` event as today (no `liveSegment` salvage anymore).

## Testing

- **`loop.test.ts`:** a valid `send_user_message` → terminal `final` with text/form;
  collected `videos`/`citations` stapled onto it; an invalid `form` → tool-error + retry,
  not terminal; silent turn → system nudge then trailing-text fallback (assert the nudge is
  injected once); chat-vs-job gating (job mode: no send tool, no-tool-call → `final{text}`).
- **Form param validation:** new unit tests for `StructuredFormSchema` (valid 7 question
  kinds; reject malformed) — replaces `form.test.ts`.
- **Client:** `Message.tsx` no longer renders reasoning; `chatClient.applyEvent` tracks
  only chips + final; `ChatThread` working-card logic. `StructuredForm.tsx` unchanged.
- **e2e (`walkthrough.spec.ts`):** the form flow now routes through `send_user_message`;
  `gemini-mock.ts` emits a `send_user_message` call (text, and the `form` param for the
  `form` branch; a tool-call for `echo`, etc.). Per the known mock-staleness gotcha, prefer
  seeding for pure-render assertions; the form round-trip is genuinely agent-driven so the
  mock must be updated and verified to actually fire.

## What's removed

- `src/server/agent/form.ts` + `extractStructuredForm` + `tests/server/agent/form.test.ts`.
- The `` ```form `` fence convention from the prompt.
- Client reasoning path: `liveSegment`, reasoning sealing, `salvageStreamed` dangling
  handling, `ReasoningTrace`, `shouldShowReasoning`, the disclosure UI, and `reasoning`
  from `ChatItem`/`Message` props.
- `message_delta` forwarding over the chat SSE.

## Out of scope

- Unifying `proactive_chat_message` into `send_user_message` (jobs keep theirs).
- Multi-message-per-turn / progressive sends.
- Token-streaming the sent message (it appears whole, as the final does today).
- Any change to the job loop, persistence schema, or `StructuredForm.tsx` rendering.

## Risks

- **Form-as-Schema:** Gemini's function-call Schema can't express the discriminated
  `Question` union → permissive superset Schema + strict server-side Zod validation. The
  model fills structured fields; an invalid fill is rejected and retried. Main implementation
  risk; contained to `send-message.ts`.
- **Residual under-fill:** the model can still call `send({text:"…:"})` without the `form`.
  The structured param + the prompt + the silent-turn re-prompt reduce this sharply vs the
  fence, but don't make it impossible. Accepted (it's strictly better than today).
- **Blast radius:** loop, chat SSE, client chat stack, prompt, mock, and a chunk of tests.
  Done as its own worktree + subagent-driven plan.
