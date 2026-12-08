# System-prompt eval — BASELINE (DeepSeek V4 Pro) — 2026-07-01

Baseline for iterating on the **system prompt**. Re-run the identical base-3 after each prompt change
(same trainer, same harness, same concurrency) and diff the 360° scores against this table.

## Provenance (what this baseline is pinned to)

| | |
| --- | --- |
| Commit | **`7ef6c72`** (`llm: cache the system prompt for Anthropic models via OpenRouter`) |
| System prompt | `src/server/agent/prompts/system.en.md` — md5 **`5566d61f8b0d88f68c5e9bfeace80b2e`**, 49,568 B |
| Trainer | **`deepseek/deepseek-v4-pro`** @ thinking=`high`, via OpenRouter provider `deepseek` |
| Harness | fitness-test stack (app :3100 / db :15435), real LLM, prod video fixture seeded (119) |
| Drivers | 3 Opus HTTP driver subagents (O1/O2/P1), **run 3-way concurrent** |
| Cost | **$0.054** for all 3 (~$0.018/scenario) |

## 360° scores (1–5; the primary before/after signal)

| Scenario | responseQuality | coachingQuality | Polish | UX | **overall** | outcome |
| --- | :-: | :-: | :-: | :-: | :-: | --- |
| **O1** clear-goal onboarding | 5 | 5 | 4 | 2 | **3** | pass-with-friction |
| **O2** vague-goal onboarding | 4 | 4 | 5 | 3 | **4** | pass-with-friction |
| **P1** constraint-change edit | 5 | 5 | 5 | 4 | **5** | pass-with-friction |
| **mean** | **4.7** | **4.7** | **4.7** | **3.0** | **4.0** | |

**Rubric anchors** (full kit persisted alongside this report as `driver-kit.md`): responseQuality = correct/complete/on-topic/helpful;
coachingQuality = physiological soundness + personalization + safety; Polish = native fluency + coach
tone, no anglicisms/English leak; UX = flow + form usability + delivery + latency; overall = holistic.

## Reading the baseline

**Strong and stable (the system-prompt-sensitive dimensions):** content, coaching, and Polish all sit
at ~4.7. DeepSeek V4 Pro @ high produces expert, personalized, well-structured coaching in native
Polish — real seeded video links (honest "pending" where unresolved, **zero hallucinated links**),
**dated** workbook notes, no `[YYYY-MM-DD]` metadata echo, no leaked tool-call XML, and clean
exactly-once persistence on every turn. P1's constraint edit was near-ideal (full in-place swap,
zero stale barbell items).

### Signals worth targeting with the prompt (these ARE prompt-sensitive)

1. **O2 — adherence miss (the clearest coaching gap).** To "boję się, że znowu odpuszczę po tygodniu
   jak zwykle" the coach replied only `Do zobaczenia jutro — dasz radę. ✊` — ignored the stated
   quit-fear entirely, exactly where a return-to-fitness coach should offer a habit/adherence strategy.
   Dropped O2's responseQuality/coachingQuality to 4. **A prompt change could plausibly lift this.**
2. **O1 — onboarding form heft.** One clarifying form asked ~8–9 questions; well-designed but borderline
   heavy for a single screen. (Minor; UX/flow.)
3. **O1 — timeline optimism.** OAC in 9 months from a ~5-pull-up base presented as achievable with no
   explicit realism caveat (partly mitigated by a phase-1 gate). (Minor; coaching/expectation-setting.)
4. **P1 — unrequested goal rename.** On "adjust the plan" it also renamed the GOAL (barbell → dumbbell
   equivalent) without confirming. Defensible, but a scope/consent nuance. (Minor.)

### NOT a prompt signal — hold constant when comparing

- **Latency dominates the UX score and is a model-config/harness artifact, not the prompt.** DeepSeek @
  `high` runs long turns (plan builds ~190s model time; O2 spent **309s** thinking to produce a 6-word
  reply), amplified by **3-way queue contention** on the single durable-turn worker → several client
  `timeout 200` exits (exit 124). In every case the **durable turn persisted the reply exactly once**
  (no real prod delivery loss). When comparing a prompt change, either (a) keep concurrency = 3 so this
  confounds equally on both sides, or (b) re-run at concurrency 1 for a clean UX/latency read. Treat the
  content/coaching/Polish deltas as the trustworthy prompt signal; discount UX-latency deltas unless
  concurrency + thinking level are matched.

## How to re-run after a system-prompt change

1. In this session: `git pull` (get the new `main`), then `docker compose -f compose.test.yml up -d app`
   (recreate so the new `system.en.md` is loaded) — I'll do this on "redeploy".
2. Re-run the identical O1/O2/P1 drivers using this dir's `driver-kit.md` (360° rubric + scenario
   mechanics), **3-way concurrent**, fresh emails. Stamp the new run with the new commit + system.en.md md5.
3. Diff the 360° table; call out per-dimension deltas and whether the O2 adherence gap closed.

Raw verdicts: `raw/{O1,O2,P1}.json`.
