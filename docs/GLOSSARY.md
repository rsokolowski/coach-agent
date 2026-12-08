# Glossary of internal labels

Code comments and docs cite short labels from the design, plan and eval history. They are kept
verbatim because they link a line of code to the decision behind it. This file decodes them.

## Durable agent turns

Sources: `docs/superpowers/specs/2026-06-22-durable-agent-turns-design.md` (the spec) and
`docs/superpowers/plans/2026-06-23-durable-turns-end-state.md` (the staged plan).

| Label | Meaning |
|---|---|
| **design Z** | The chosen locking design. A partial unique index allows one active `chat_turn` per user; a per-user, session-scoped Postgres advisory lock held by the runner for the whole execution means no two coach turns (chat, close-day, comeback) for the same user ever run at once; and the ack route rejects chat with `409 busy` while a close-day runs (spec §6.1, §16 M4). |
| **Stage A–G** | Plan stages. A: DB foundation and lock. B: exactly-once and recovery. C: chat on the runner. D: client wiring. E: close-day delivery and push. F: cleanup and error UX. G: hardening before the flag flip. |
| **A1, B3, C3, D2, ...** | Task IDs inside those stages. |
| **B1** | Timer-driven heartbeat, lease-based recovery and a periodic sweep. |
| **B2** | `TURN_MAX_MS` watchdog. |
| **B3** | Attempt model: increment `attempt` on re-claim, clear the prior attempt's events, and guard terminal writes by attempt. |
| **C1** | `chat_messages.turn_id`: one assistant reply per turn, upserted idempotently. |
| **C3** | The ack route. `POST /api/chat` gates the request, atomically inserts the job and the user message, and returns a `turnId`. "CONTRACT C3" is the invariant that the user row and the job carry the same goal id. |
| **C4** | LISTEN/NOTIFY claim signal plus chat-first claim priority. |
| **D1 / D2 / D3** | Client: consume the ack and the resumable stream / composer lock and reject UX / reset the live bubble on re-claim. |
| **E1** | Push notification on completion of a background message. |
| **§16 M1–M4** | Review findings, must-fix: M1 idempotency of re-run tools, M2 optimistic-concurrency terminal writes, M3 lock coverage during phasing, M4 a unique index that would have broken background jobs. |
| **§16 Md1–Md7** | Review findings, should-fix: Md2 reply-at-final (no delta streaming), Md3 transcript reset on mid-turn recovery, Md4 push-on-completion, Md5 pending-age watchdog, Md7 heartbeat decoupled from the loop. |
| **ON / OFF path** | With and without the (since removed) `DURABLE_CHAT_TURNS` flag. Durable turns are now the only chat path. |

## Chat UI: pinned form footer

Source: `docs/superpowers/specs/2026-06-29-rest-day-and-form-footer-ux-design.md`. In
`ChatPanel.tsx`, `ChatThread.tsx` and `StructuredForm.tsx`, **B1–B4** refer to this spec, not to
the durable-turns plan:

| Label | Meaning |
|---|---|
| **B1** | Detect the pending structured form. |
| **B2** | A pinned form footer replaces the composer while the form is pending. |
| **B3** | `StructuredForm` reports its submit handle when pinned. |
| **B4** | i18n strings. |

## Eval runs and scenarios

Sources: `.claude/skills/trainer-eval/` and `docs/evals/`.

| Label | Meaning |
|---|---|
| **O1 / O2 / P1** | The "base-3" trainer-eval scenarios. O1: onboarding with a clear, specific goal. O2: onboarding with a vague goal (convergence without nagging). P1: a mid-plan constraint change (barbell to dumbbells only). |
| **O3–O5, C1–C4, M1–M6, R1, CD** | Wider or targeted scenarios: more onboarding personas, conversational edge cases, multi-goal, RPE prescription, close-day drift replay. |
| **pc5, pc6, pc7** | Successive "post-change" eval runs while hardening the loop against DeepSeek's empty-argument tool calls. pc6 showed the model recovers on the very next iteration when nudged, so the loop counts empty-args *batches*, not calls. pc7 was the best run. |
| **"the O2 lesson"** | In the O2 run, a success of a *different* tool was wrongly treated as progress on a tool that kept failing. Strikes are now forgiven only when the same tool lands a successful write. |
| **"the O1 eval shape"** | `create_goal`, notes and charts succeed, then the plan build fails. This motivates the partial-plan and goal-saved terminal messages. |
| **360° rubric** | Each run is scored 1–5 on responseQuality, coachingQuality, Polish, UX and overall, with cited evidence. |
| **tier-1 / tier-2** | Prompt-size reduction passes: dedup of the static prompt and tool schemas / state-conditional context (`gating.ts`). |

## Project phases and spec IDs

| Label | Meaning |
|---|---|
| **P1–P5** | Original build phases (`docs/superpowers/plans/00-roadmap.md`). P1: foundation. P2: memory and tools. P3: async jobs, today view, research. P4: plan, charts, close-day. P5: safety and ops. `// ---- P2 app tables ----` in the schema means "added in phase 2". |
| **B3 / B4 (going-public)** | In `docs/superpowers/specs/2026-06-22-alpha-hardening-design.md`: B3 is health safety (`safety.ts`, prompt guardrails, 18+ attestation); B4 is legal and privacy pages. Different from the UI and durable-turn B-labels above. |
| **X1–X5, D1–D8** | Decision rows in the alpha-hardening spec and an internal launch-readiness review (not included). |
| **item 10** | Item 10 of the first playtest's feedback list: exercise chat and the exercise database. |
| **lanes** | Model slots in `llm.lanes`: trainer, compaction, eyes, clips, research. See `docs/model-selection.md`. |
| **workbook A / B** | A: the curated workbook narrative. B: the append-only `workbook_notes` journal (written by `append_note`, folded into A by compaction). |
