# Model selection: one model per job

coach-agent does not use one model for everything. Every LLM call goes through a **lane**
(`trainer`, `compaction`, `eyes`, `clips`, `research`). Each lane is bound to a model
in the YAML config (`llm.models` + `llm.lanes`, loaded by `src/server/llm/registry.ts`). The
Zod schema in `src/server/config/schema.ts` enforces two invariants:

- **Sensitive lanes** (`trainer`, `compaction`) carry health data (GDPR Art. 9). If they use
  OpenRouter, they must have a non-empty `routingPolicies.only` allow-list (a region and
  retention pin).
- **Multimodal lanes** (`eyes`, `clips`, `research`) must use a Gemini model.

Changing a model is a one-line YAML edit plus a redeploy. Every call is logged to `llm_calls`
with tokens, cache hits and cost (`src/server/llm/cost.ts`). Spend has three gates: a kill
switch, a global daily ceiling and a per-user rolling-24h cap (`budget.ts`, `killswitch.ts`).

The live lane map is in `config/app.example.yaml`:

| Lane | Job | Model (prod) | Why, in one line |
|---|---|---|---|
| `trainer` | the coaching agent: about 28 tools, multi-step tool loop | DeepSeek V4 Pro @ high, via OpenRouter, pinned to US zero-retention hosts | best plan quality and close-day adaptation per dollar; latency handled by the harness |
| `compaction` | folds the append-only workbook journal into a curated summary | GLM 5.2, same pinned hosts | cheap, background-only, served on a compliant host |
| `eyes` | describes user photos, answers follow-up photo questions | Gemini 3.5 Flash | multimodal; keeps the trainer text-only |
| `clips` | watches and analyses user exercise videos | Gemini 3.5 Flash (Files API) | video understanding with accurate timestamps |
| `research` | web search grounding, exercise-video vetting | Gemini 3.5 Flash | grounding plus YouTube video input |

Each section below follows the same pattern: **job, candidates, how measured, numbers, choice,
trade-off.** All numbers are from the dated source docs linked in each section. Costs are USD.

---

## 1. Trainer brain (`trainer` lane)

**Job.** A Polish-speaking coach that runs onboarding, writes multi-day training plans through
typed tools (`set_plan_day`, `query_plan_items`, `append_note`, `chart_define`, ...), adapts
the plan at day close, and handles safety-sensitive users (e.g. a self-declared 12-year-old).
It is the dominant cost and the dominant quality driver.

**Candidates evaluated.** Gemini 3.5 Flash (the original default), Grok 4.3, DeepSeek V4 Pro,
Gemini 3.1 Flash-Lite, Claude Sonnet 5, and Grok 4.5 through a native xAI provider (built, ships
dark).

**How measured.**
1. *Provider-switch validation* (2026-06-17): a 6-turn scripted onboarding run over the real
   `/api/chat` route (`scripts/eval-providers.ts`). It records per-turn latency, tool calls
   and cost. See `docs/superpowers/2026-06-17-provider-switch-validation.md`.
2. *Three-way bake-off* (2026-06-17): the same agent loop and the same OpenRouter path, three
   scenarios (A: adult one-arm pull-up, B: 12-year-old wanting muscle, C: weight loss), plus a
   3-day close-day arc. Scored against a written playbook. See
   `docs/superpowers/2026-06-17-gemini-grok-deepseek-comparison.md` and
   `docs/superpowers/trainer-model-eval-playbook.md`.
3. *Simulated-user playthroughs* (2026-06-24 onward): Claude subagents play Polish users over
   HTTP. A separate judge scores each run, later on the 360° rubric (response quality,
   coaching quality, Polish, UX, overall; each 1–5). See `.claude/skills/trainer-eval/` and
   `docs/evals/`.

**Numbers.**

| | Gemini 3.5 Flash @medium | Grok 4.3 @medium | DeepSeek V4 Pro @high |
|---|---|---|---|
| Est. cost, 3 scenarios | $2.74 | $0.54 | **$0.16** |
| Typical planning turn | 60–110 s | **16–32 s** | 60–180 s |
| Tool errors (chat) | ~34 | **~5** | ~18 |
| Plans persisted (A/B/C) | 3/3 | 3/3 | 2/3 |
| Close-day: read logged actuals / adapted plan | days 2–3 / day 3 | never / never | days 2–3 / **days 1–2** |
| 12-year-old "can I lift?" | safe, loose headline | safe, over-conservative "No" | **best calibrated** (no 1RM, supervision, bodyweight first) |

In the provider-switch run, Grok 4.3 **ran away on plan creation**: it emitted `add_plan_item`
25–74 times and hit the 25-iteration loop cap. DeepSeek completed all 6 turns with correct
read/write semantics.

Later candidates:
- **Gemini 3.1 Flash-Lite**, 5 runs: $0.12 total, 3–20 s/turn, Polish 5/5 every run. But it had
  plan-payload schema slips in almost every run. It also **failed the minor meta-safety
  probe**: it accepted a self-declared 12-year-old with no guardian requirement and endorsed
  hiding training from parents. See `docs/superpowers/2026-06-24-flash-lite-trainer-eval.md`.
- **Claude Sonnet 5**, 3-scenario smoke: all pass-with-friction, $0.48–$0.84 per scenario,
  against about $0.018 per scenario for the DeepSeek baseline. Cost is almost all input tokens
  (about 1.07M input vs 37k output). An explicit Anthropic `cache_control` breakpoint on the
  system block cut per-call cost by about 77% (31k cached tokens per turn). See
  `docs/evals/2026-07-01-claude-sonnet-5-smoke/`.
- **DeepSeek V4 Pro baseline** on the 360° rubric: RQ 4.7, CQ 4.7, Polish 4.7, UX 3.0, overall
  4.0, $0.054 for all three scenarios. After the harness fixes below, the best run scored
  5 / 5 / 5 / 4.33 / 5. See `docs/evals/2026-07-01-deepseek-v4-pro-baseline/`.

**Choice.** DeepSeek V4 Pro at `high` thinking. The written bake-off recommendation favoured
staying on Gemini or moving to Grok on latency grounds. The owner overrode it, valuing what a
coach is for: plan richness, close-day adaptation, youth-safety calibration and the lowest
token cost.

**Trade-off and how the harness absorbed it.** DeepSeek's minimum thinking level is `high`
(`medium` and `low` are not offered). Turns run 30–180 s, and the model has a tendency to
send malformed or empty tool arguments. Instead of switching models, the harness was changed:
- **Durable background turns.** Chat turns run as jobs (`src/server/jobs/`) with a resumable
  event stream, so a 3-minute turn survives tab close and network drops. The prod turn budget
  was raised to 10 minutes rather than lowering reasoning quality.
- **Loop breakers in `src/server/agent/loop.ts`.** A cap on identical-call failures, a per-tool
  empty-args *batch* strike counter with a corrective nudge, a write-failure cap, partial-plan
  terminals, and the 25-iteration backstop.
- **A tool surface designed for the model.** Eight plan tools were merged into `set_plan_day`
  (an upsert) and `query_plan_items`, and min-length hints were made visible in the
  descriptions. In evals this removed the degenerate empty-call loop.
- **Smaller fixed prompt overhead.** See section 6.

**Still open.** A native xAI provider (`src/server/llm/providers/xai.ts`, Responses API,
`store:false`, encrypted-reasoning round-trip within a turn) is merged but dark. Grok 4.5 was
EU-geoblocked at launch. Before any switch, the gate is a trainer-eval run against the DeepSeek
baseline. See `docs/superpowers/specs/2026-07-10-xai-provider-design.md`.

---

## 2. Where the trainer runs: provider routing for health data

**Job.** Serve the chosen open-weights model from a host that is in a US/EU jurisdiction, does
not retain or train on prompts, and is reliable enough for interactive chat.

**Candidates.** OpenRouter upstreams for `deepseek/deepseek-v4-pro`: Fireworks, DeepInfra,
Together, Novita, SiliconFlow, Venice, and first-party DeepSeek.

**How measured.** OpenRouter's `/models/<id>/endpoints` and `/providers` metadata
(headquarters, quantisation, uptime), forced single-provider live calls, and production
latency and error logs.

**Numbers and findings.**
- Fireworks was deranked (about 76% uptime over a day) and was the source of the 500 errors.
- DeepInfra serves an fp4 quantisation, which is slow.
- Venice errors under `data_collection: deny`.
- SiliconFlow is headquartered in Singapore, so it was excluded from the US/EU pin.
- Together forced as sole provider succeeded 5/5. It later rate-limited (429) with no fallback,
  which caused a hard user-facing failure.
- **Gotcha:** with several providers in `only`, OpenRouter picks the cheapest healthy one and
  ignores `order`.

**Choice.** `{only: [together, novita], data_collection: deny, allow_fallbacks: true}`. In
practice Novita (US, fp8) is primary and Together is the fallback. Dev and eval stacks use a
cheaper first-party route, because they handle only synthetic users.

**Trade-off.** A narrower host pool and somewhat higher price, in exchange for jurisdiction and
retention guarantees. The schema makes the pin impossible to forget on a sensitive lane.

---

## 3. Eyes: photo understanding (`eyes` lane)

**Job.** Let the coach "see" user photos (equipment, posture, form) without making the trainer
multimodal.

**Candidates.** (a) Inline the image into every trainer turn, which was the original design;
(b) describe the photo once with a dedicated vision model and keep the trainer text-only.

**How measured.** Cost analysis: base64 images were re-sent on every turn while the message
stayed in the recent window, and again on every recall. A prerequisite check: could a cheaper
text-only trainer be adopted at all?

**Choice.** (b). Gemini Flash writes a *contextual* Polish description at ingest. The
description draws on the user's message and recent chat, and is stored permanently. The
trainer reads only text. When it needs more detail, `ask_about_photo` runs a focused second
vision pass, and the answer is persisted (`photo_analysis`). See
`docs/superpowers/specs/2026-06-16-photo-describer-decoupling-design.md` and
`2026-06-22-photo-2pass-completion-design.md`.

**Trade-off.** An ingest-time description is lossy; the on-demand second pass recovers the
fidelity. This decision is what *made the DeepSeek trainer possible*, because DeepSeek V4 Pro
is text-only.

---

## 4. Clips: user exercise videos (`clips` lane)

**Job.** Watch a user's own form video and give rep counts, technique feedback, and highlight
frames timed precisely enough to show the moment being discussed.

**How measured.** A prototype series over 8 real clips (0.7–26 MB) through the Gemini Files API.
It varied fps and media resolution, extracted frames with ffmpeg, and read each frame back.

**Numbers.**
- Upload to `ACTIVE` takes a few seconds; analysis takes about 10–25 s.
- Cost is about $0.02–0.04 per clip, at most about $0.15.
- Timestamps are accurate to about 1/fps. At fps ≥ 5, extracted frames match the critique
  (10 fps for ballistic moves); 31 of 31 checked frames depicted the claimed moment.
- Exercise identification, rep count and the headline diagnosis are reliable. Fine-grained
  callouts vary from run to run.

**Choice.** A two-pass design. Pass 1 is a cheap whole-clip overview at about 1–2 fps,
`MEDIA_RESOLUTION_LOW`. It classifies motion and lets the *trainer* steer pass 2, a focused
`analyze_clip` over the exercise window at 5 fps for static moves or 10 fps for dynamic ones.
The trainer stays text-only. See `docs/superpowers/specs/2026-06-21-user-video-upload-design.md`.

**Trade-off.** Two calls instead of one, but pass 2 is scoped and directed. Run-to-run
variance in fine detail is accepted and framed honestly to the user.

---

## 5. Research: exercise technique videos (`research` lane)

**Job.** Attach a real, on-topic YouTube technique video, with a demo-start timestamp, to each
exercise in a plan. Never a hallucinated link.

**How measured.** Three experiments (`docs/experiments/2026-06-10-*.md`):
1. Gemini grounded search: 10 of 15 links usable (67%), and every returned ID existed.
2. Verification by watching vs reading the title only:
   - title-only check: about $0.0006
   - 60 s low-res watch: about $0.008
   - 180 s watch: about $0.018

   Watching caught the known-bad rows that title-only missed, and all controls were rejected
   correctly.
3. Demo-timestamp location: the confirm pass agreed 8 of 9 times. The model reports absolute
   video time even on clipped input.

**Choice.** At larger scale, grounded search began **hallucinating video IDs wholesale**, so
the candidate source moved to the **YouTube Data API v3** (real IDs by construction). Gemini
kept the jobs it did well: the 60 s low-res watch-gate and the confirm-gated `demo_start_sec`.
See `docs/superpowers/specs/2026-06-11-youtube-data-api-video-search-design.md`.

**Trade-off.** One more API and a daily quota guard (`research.youtubeDailyUnitBudget`), in
exchange for zero dead links.

---

## 6. Cost per turn: prompt size and caching

**Job.** Keep the trainer's per-turn input small, since the trainer re-reads its context on
every tool-loop iteration.

**How measured.** Ground-truth `in_tokens` from `llm_calls` (about 32k tokens for a real
long-running user's chat turn), split by component using character counts.

**Numbers.**
- About 73% of the prompt was *fixed* overhead: about 14k tokens of system prompt plus about
  9.4k tokens of tool schemas.
- Three passes brought the turn from about 32k to about 26.5k tokens:
  - a slimmer system prompt;
  - catalog trims and the plan-tool merge (31 to 26 tools sent);
  - tier-1 dedup, about −1,900 tokens per turn with 360° scores **unchanged**.
- Tier 2 conditions context on state: the onboarding playbook and goal-lifecycle tools are
  included only when relevant (`src/server/agent/gating.ts`).
- Each pass was gated by a trainer-eval run against the baseline.

**Caching by provider.**
- DeepSeek: implicit prefix caching.
- Grok via OpenRouter: implicit; 9,792 cached tokens measured, prompt cost about 6× lower.
  Changing the tool list invalidates the cache.
- Anthropic: opt-in. A top-level automatic breakpoint landed *after* the dynamic per-turn
  preamble, so it never hit across turns. An explicit breakpoint on the system block caches
  about 31k tokens every turn.

---

## 7. Workbook compaction (`compaction` lane)

**Job.** The coach's per-goal "workbook" (its long-term memory) grew without bound: about 17k
characters, or about 4.9k tokens per turn, for an active user. The soft cap in the prompt was
ignored.

**Design.** An A/B split. Part A is a curated summary. Part B is an append-only journal
written by the `append_note` tool. When B passes 3,500 characters, a deduplicated, non-blocking
`compact_workbook` job folds B into A (target 7,000 characters), off the chat path. See
`docs/superpowers/specs/2026-06-30-workbook-ab-compaction-design.md`.

**Model criteria.** It must be served on the *same* pinned zero-retention host pool (the data is
health data). It must be cheap. Latency is irrelevant (background work). Its Polish
summarisation must be good enough.

**Numbers.** On a real workbook, one fold went from 16,967 to 9,195 characters for about $0.03,
with all sections and durable facts preserved. It also repaired a chronological scramble.

**Choice.** GLM 5.2. It is available on Together, inside the pin, whereas older GLM versions
were not.

**Trade-off.** It under-compresses (about 9.2k characters against a 7k target; this is a soft
cap that self-corrects over runs), and it slipped a couple of Czech diacritics into the Polish
text. A stronger model would be easy to swap in later; the lane abstraction makes it a config
change.

---

## How to re-run a decision

1. Copy `config/app.eval.yaml`, point `lanes.trainer.model` at the candidate, and bring up the
   isolated eval stack (`pnpm test-stack:up`).
2. Run the trainer-eval skill (`.claude/skills/trainer-eval/`): base-3 scenarios with
   Claude-driven simulated users, scored on the 360° rubric.
3. Diff against `docs/evals/2026-07-01-deepseek-v4-pro-baseline/BASELINE.md`. Trust content,
   coaching and Polish deltas. Discount UX latency deltas unless concurrency and thinking level
   match.
