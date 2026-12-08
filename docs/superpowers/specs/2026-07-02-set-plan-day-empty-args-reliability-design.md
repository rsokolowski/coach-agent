# set_plan_day empty-args reliability — problem brief & fix design

**Status:** open — handoff for an implementation session (2026-07-02).
**Owner of the finding:** the trainer-eval harness (see `docs/superpowers/ux-test-results/`).
**Goal of the session receiving this:** confirm the root cause from the evidence below, then implement
+ test a fix so a DeepSeek `set_plan_day` empty-args storm can NEVER burn a whole turn into a
user-visible "nie dokończyłem…" stub. Validate with `pnpm test` + the `trainer-eval` skill.

This is a **code** fix, not a prompt fix — the tic is prompt-independent (it recurs regardless of the
system prompt, and the prompt already tells the model not to send empty args).

---

## 1. Symptom (what the user sees)

During onboarding (the plan-build turn), the trainer sometimes emits `set_plan_day` with **empty `{}`
arguments** — usually several at once, as part of a **parallel tool-call batch**. Each empty call fails
validation (`validation failed — target: Invalid input: expected string, received undefined`). In the
bad case the turn keeps doing this until the 5-minute `TURN_MAX_MS` watchdog aborts it, and the user
gets a degraded reply (`Przepraszam — … nie dokończyłem tej operacji.`) with **zero plan_items**. The
plan only appears after a manual re-prompt.

## 2. Evidence (from the eval runs)

The empty-args tic, tracked across six eval builds (`docs/superpowers/ux-test-results/`):

| build | empty-args behaviour | user impact |
| --- | --- | --- |
| ff06163 (old `add_plan_item`) | 5× empty, no recovery | **hard FAIL** — 0 plan items until nudge |
| 7f7d1ee (`set_plan_day`) | 0× | clean |
| 4ac0bbe | 2/3 onboarding builds, 3× each, self-recovered | pass-with-friction |
| **934ae35** | O1 0× · P1 3× **self-recovered** · **O2 11× NO recovery → degraded stub** | O2 dragged to overall 3 |

The decisive case is **O2 on 934ae35** (`postchange-934ae35-2026-07-02/raw/O2.json`): 11 empty
`set_plan_day {}` calls in the onboarding turn, **interleaved with successful writes**
(`create_goal`, `update_user_profile`, `chart_define`, `fetch_exercise_videos`, `append_note` all
succeeded that turn), no in-turn recovery, hit `TURN_MAX_MS`, degraded stub, 0 plan_items.

Contrast P1 on 934ae35 (`P1.json`): 3 empty calls in a single parallel batch → **self-recovered** in
the same turn. The difference between "self-recovers" and "burns the turn" is the key clue (see §4).

## 3. Where the `{}` comes from (mechanics)

1. **Provider layer** — `src/server/llm/providers/openrouter.ts`:
   - Streaming tool-calls are accumulated by `tc.index` (`streamTurn`, ~L151-175: `entry.args += tc.function.arguments`). Looks index-correct.
   - `parseArgs(raw)` (L86-94) returns `{}` when `raw === ''` **and** when `JSON.parse` throws — so an
     empty/never-streamed arguments string and a malformed one **both silently collapse to `{}`**,
     indistinguishable from a genuine empty-object call.
2. **Tool layer** — `src/server/agent/tools/plan.ts`:
   - `setPlanDayTool` has `required: ['target']` (L175) and `SetPlanDayInputSchema.parse(input)` (L179)
     throws a `ZodError` on `{}`.
3. **Loop layer** — `src/server/agent/loop.ts`:
   - `formatToolError` (L85-102) lowers the ZodError to `validation failed — target: …`.
   - The tool result becomes `{ error: … }` and is fed back to the model, which (in the bad case)
     tries again.

Most likely the empty `arguments` string is **DeepSeek genuinely emitting argless tool-call entries in
a parallel batch** (a known DeepSeek quirk at high thinking with many parallel calls), not an
accumulation bug — but the fixing session should CONFIRM (see §6, investigation step) by logging the
raw `tc.function.arguments` for the empty index rather than assuming.

## 4. Root cause of the *no-recovery* case (the actual bug)

The loop **already** guards empty-args, but the guard is defeated by interleaved successes.
`src/server/agent/loop.ts`:
- Constants: `MAX_IDENTICAL_FAILURES = 3` (L25), `MAX_EMPTY_ARGS_FAILURES = 5` (L33),
  `MAX_WRITE_FAILURES = 6` (L44).
- Empty-args branch (L451-469): detects `argsEmpty`, increments `consecutiveEmptyArgsFailures`, pushes
  `emptyArgsCorrective(tc.name)`, and aborts with `TRAINER_PLAN_RECOVERY_MESSAGE` once
  `consecutiveEmptyArgsFailures >= MAX_EMPTY_ARGS_FAILURES`.
- **The bug — L421-423:** on ANY successful write (`isWrite && !isError`) the loop resets **both**
  `writeFailuresNoProgress = 0` **and** `consecutiveEmptyArgsFailures = 0`.

So a turn that alternates a **successful unrelated write** (e.g. `append_note`, `chart_define`,
`create_goal`) with an **empty `set_plan_day {}`** keeps resetting the empty-args streak → it never
reaches `MAX_EMPTY_ARGS_FAILURES` → the model loops until `TURN_MAX_MS` (each iteration is a slow
DeepSeek-@-high call, so ~3-4 iterations already ≈ the 5-min budget) → degraded stub, no plan.

This exactly explains why **P1 (pure empty batch, no interleaved successes) self-recovered** but **O2
(empty calls interleaved with successful create_goal/chart_define/append_note) ran to the timeout.**
The empty-args path relies solely on the *consecutive* counter, and "consecutive" is the wrong notion
when the model interleaves progress on *other* tools.

## 5. Fix design

Implement **Fix A** (core) + **Fix B** (cheap defense-in-depth) + **Fix C** (resilience). Fix D is an
investigation that may make A/B unnecessary or cleaner.

### Fix A — make the empty-args cap immune to interleaved unrelated successes (core, high-confidence)
The empty-args storm must be bounded even when *other* writes succeed in the same turn. Options (pick
one; a reviewer should sanity-check against the existing `writeFailuresNoProgress` semantics):
- **A1 (recommended): a per-turn TOTAL empty-args counter that is NEVER reset within the turn**, with a
  hard cap (e.g. `MAX_EMPTY_ARGS_PER_TURN = 6-8`). Keep `consecutiveEmptyArgsFailures` for the
  corrective cadence, but add the monotonic per-turn total for the ABORT decision. A landed *plan* day
  (a successful `set_plan_day`) may still reset it — but a successful `append_note`/`chart_define` must
  not.
- **A2:** only reset `consecutiveEmptyArgsFailures` when the SAME tool that's been emitting empties
  lands a real write (track the empty-args streak per-tool, keyed by `tc.name`).
- Either way: **a successful write of a *different* tool must not forgive an unbounded stream of empty
  `set_plan_day` calls.**

### Fix B — an empty-args write call should be a cheap soft no-op, not a per-iteration cost
An empty `{}` write carries no intent. Instead of executing it (Zod throw → error result → another slow
model round-trip), the loop can **short-circuit before `tool.execute`** when a WRITE tool is called
with structurally-empty args: skip execution, record the audit row, emit the soft corrective, and count
it toward the Fix-A cap. This removes the wasted DB/Zod work and makes the failure mode converge faster.
Optionally also **drop empty-arg calls that co-occur in a batch with a well-formed call to the same
tool** (a parallel-call artifact dedup) so the well-formed siblings just proceed.

### Fix C — deliver partial progress on a TURN_MAX_MS abort (resilience)
When the turn aborts (TURN_MAX_MS, or a provider error after work landed) and **plan/goal mutations did
land this turn**, the final message should reflect that instead of the bare `nie dokończyłem` stub —
e.g. surface the plan that was written, or "Plan jest już gotowy, dokończę opis za chwilę." This also
addresses the separate **"silent success behind an error message"** finding from the provider-outage
run (`postchange-934ae35-2026-07-02/OUTAGE-NOTE.md`): the DB work is committed but the user sees only an
error. Check `runChatTurn`'s empty-reply fallback + the `final`-less abort exits (loop.ts ~L203-306).

### Fix D — investigate the provider boundary (do first; may simplify A/B)
Add a temporary `log.warn` in `openrouter.ts` `streamTurn` when a tool_call's accumulated `args === ''`
(before `parseArgs`), capturing `name`, `index`, and the raw `tc.function.arguments` deltas seen. Run
the eval (or a targeted reproduction) to confirm whether DeepSeek truly sends argless tool calls
(model behaviour → fix at loop layer, A/B) or whether accumulation is dropping args (parser bug → fix
here instead). If confirmed model-side, consider **dropping tool_calls whose accumulated args are empty
for a tool whose schema has required fields**, at the provider boundary — but only behind the log +
with a comment, since it hides a real signal. `parseArgs` collapsing `''` and malformed into the same
`{}` (L86-94) is itself worth tightening so the two cases are distinguishable.

## 6. Non-goals
- Do NOT change the model or `TRAINER_THINKING_LEVEL` (separate latency lever).
- Do NOT change `set_plan_day`'s schema semantics or the legitimate upsert behaviour.
- Do NOT weaken the existing corrective (`emptyArgsCorrective`) — a genuine first empty call should
  still get its one instructive re-prompt.

## 7. Test plan
Extend `tests/server/agent/loop.test.ts` (it already covers empty-args at L566, L586-…):
1. **Regression for the reset bug (A):** a turn that interleaves empty `set_plan_day {}` with a
   successful `append_note`/`chart_define` repeatedly must **abort with the recovery/corrective terminal
   within a bounded number of empties**, NOT loop to `MAX_ITERATIONS`. (Today it would loop.)
2. **Batch of N empty `set_plan_day` in one assistant message** must not run to `MAX_ITERATIONS`.
3. **Fix B:** an empty-args write is short-circuited (assert `tool.execute` is not called / no DB write
   for the empty call) yet still yields a corrective.
4. **Fix C:** when the turn aborts after ≥1 landed plan write, the `final` reflects partial progress
   (assert the message is the partial-progress copy, not the generic degraded stub).
5. **No regression:** a single genuine first empty call still gets exactly one corrective and the model
   can recover; a normal well-formed `set_plan_day` still upserts.

Run: `pnpm exec tsc --noEmit`, `pnpm test`, `pnpm lint`.

## 8. Validation with the live eval (required before calling it done)
Use the **`trainer-eval` skill** (`.claude/skills/trainer-eval/`) on the fix branch:
- Redeploy the playground (`docker compose -f compose.test.yml restart app`), probe, then run the base-3
  (O1/O2/P1) per the skill.
- The kit's **`set_plan_day` empty-args WATCH** should now show that when the tic occurs it **cannot**
  produce a hard degraded stub / TURN_MAX_MS — it either self-recovers or bails fast with a plan-recovery
  message, and never leaves 0 plan_items behind an error.
- Ideally reproduce an O2-style interleaved turn and confirm it recovers in-turn.
- Note: DeepSeek may not emit empty args on a given run (it's intermittent), so ALSO rely on the unit
  tests for deterministic proof; the eval is corroboration, not the gate.

## 9. Key files
- `src/server/agent/loop.ts` — the fix site (L17-44 constants, L365-540 tool-exec + caps; **L421-423 the
  reset bug**; L451-469 empty-args branch; L203-306 abort/`final` handling for Fix C).
- `src/server/agent/tools/plan.ts` — `setPlanDayTool` (L157-260), `SetPlanDayInputSchema`, `required: ['target']`.
- `src/server/llm/providers/openrouter.ts` — `parseArgs` (L86-94), tool-call accumulation (L151-175) for Fix D.
- `tests/server/agent/loop.test.ts` — existing empty-args coverage to extend (L566, L586+).
- Evidence: `docs/superpowers/ux-test-results/postchange-934ae35-2026-07-02/{COMPARISON.md,raw/O2.json,OUTAGE-NOTE.md}`.

---

## 10. FOLLOW-UP — validated 2026-07-02 by the pc6 eval (the fix is partial; close this gap)

The first cut (commit `7621f8b`) shipped Fixes A/B/C/D and was validated on the playground via the
`trainer-eval` skill (`docs/superpowers/ux-test-results/postchange-bf6e445-2026-07-02/`). Result:
**real improvement, but the primary failure mode is NOT closed.**

**What works:** no more 5-min TURN_MAX_MS hangs (a storm now bails in ~130-160 s); Fix A's per-tool cap
is immune to interleaved unrelated successes; Fix D confirmed the empties are **genuine DeepSeek argless
tool calls** (`raw === ''`), not a parser bug.

**What still fails (hit 2 of 3 onboarding turns this run — O1 & P1):** DeepSeek dumps an **ALL-EMPTY
`set_plan_day` batch** (e.g. 5× `{}`) on the first plan-build. Then:
- **Fix B (dedup-SKIP) can't engage** — it needs a well-formed same-tool call in the batch to skip
  against; an all-empty batch has no anchor, so all calls hard-error (agent_audit: 0 `{skipped}`).
- **Fix C (partial-plan terminal) can't engage** — zero plan writes landed, so it falls to the generic
  "nie dokończyłem" stub.
- Net: 0 plan_items, user-visible degraded stub, plan only lands after a manual nudge.

**The fix (the eval hands it to you): recover in-turn instead of bailing.** Both O1 and P1 recovered
fully on the very NEXT model iteration (the nudge). So the model self-corrects with one more iteration —
give it that automatically:
1. **Count empty-args BATCHES (iterations), not CALLS.** Today the per-tool cap is consumed *within one
   all-empty batch* before the model gets an iteration to act on the corrective. Treat one all-empty
   batch as ONE strike → emit the corrective → **continue one more iteration** so the model retries with
   real args; only bail after ~2-3 consecutive all-empty *batches*. (This is the single highest-value
   change — it turns the observed nudge-required recovery into automatic in-turn recovery.)
2. **Don't hide a landed goal behind a generic error.** When `create_goal`/profile/workbook writes landed
   but no plan did, deliver a softer "cel gotowy, dokańczam plan…" instead of "miałem problem techniczny"
   (O1's turn silently created the goal + note + charts, then apologized).

**Also observed in pc6 (separate issues, lower priority):**
- A **non-empty arg-format bug**: `set_plan_day` occasionally sends malformed nested args
  (`planned.blocks[].exercises[].target.weight_kg: expected number or object`;
  `target.duration_sec: expected number, received string`) — DeepSeek putting strings/wrong types in
  nested numeric fields. Distinct from empty-args; worth a coercion/repair pass on `target`'s numeric fields.
- The `argsMalformed` flag now exists (Fix D) — use it so a truncated/malformed call is never treated as a
  skippable duplicate (already noted), and consider surfacing a distinct corrective for it.

**Verify the follow-up:** add a unit test for an all-empty `set_plan_day` batch → assert the loop emits a
corrective and CONTINUES (does not terminate) on the first all-empty batch, and only bails after N
consecutive all-empty batches; then re-run the base-3 via the `trainer-eval` skill and confirm an
all-empty onboarding batch now recovers IN-TURN (plan lands, no nudge, no degraded stub).
