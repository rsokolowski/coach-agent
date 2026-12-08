# coach-agent

A hand-built LLM agent harness, shown through a real product: an AI fitness coach that
plans, logs and adapts training with you over weeks. The coach talks Polish (the UI is
Polish-only); the code, docs and prompts' instructions are English.

There is no agent framework. No LangChain, no Vercel AI SDK. The repo contains:

- a **custom tool-calling loop** with about 28 typed tools and failure breakers tuned against
  real model behaviour;
- **durable background turns**: chat turns run as jobs, survive tab close and network drops,
  and are delivered exactly once;
- **long-term memory**: a per-goal workbook with an append-only journal, async LLM compaction,
  and state-conditional context assembly;
- a **multi-provider LLM registry**: per-job model lanes (Gemini, OpenRouter, xAI) with
  schema-enforced GDPR routing pins;
- **cost controls**: per-call cost accounting, per-user and global daily caps, and a hot kill
  switch;
- a **simulated-user eval harness**: Claude subagents play users end to end and score each run
  on a 360° rubric.

It ran live for a small invited group. This public tree was extracted from a private repo of
about 930 commits built with AI coding agents (Claude Code), with personal data and
infrastructure removed.

**Start here:** [docs/model-selection.md](docs/model-selection.md) explains how each job got
its model: candidates, measurements, numbers and trade-offs.

## Architecture

```mermaid
flowchart LR
  UI[Next.js UI<br/>chat, today, plan, charts] -- POST /api/chat --> ACK[ack route<br/>budget + busy gates<br/>insert job + user msg]
  ACK -- LISTEN/NOTIFY --> RUN[job runner<br/>K=5, per-user advisory lock<br/>heartbeat, recovery sweep]
  RUN --> LOOP[agent loop<br/>runAgent async generator]
  LOOP --> CTX[context builder<br/>system prompt + gating<br/>workbook A + journal B<br/>profile, plan, history]
  LOOP -- lane: trainer --> REG[LLM registry]
  REG --> P1[OpenRouter<br/>DeepSeek V4 Pro, pinned hosts]
  REG --> P2[Gemini<br/>eyes, clips, research]
  REG --> P3[xAI<br/>dark]
  LOOP --> TOOLS[~28 typed tools<br/>Zod-validated, audited]
  TOOLS --> DB[(Postgres)]
  TOOLS -- append_note over cap --> COMP[compact_workbook job<br/>lane: compaction, GLM 5.2]
  LOOP -- events --> EV[(agent_job_events)]
  EV -- resumable SSE --> UI
  LOOP -.-> GATE[assertLlmAllowed<br/>kill switch, global cap, user cap]
  REG -.-> COST[(llm_calls: tokens, cache, cost)]
```

## Harness tour: read these first

| # | File(s) | What to look at |
|---|---|---|
| 1 | `src/server/agent/loop.ts` | The tool-calling loop as one async generator, shared by chat and background jobs. It has a 25-iteration cap, a breaker for identical failing calls (keyed on canonicalised args), per-tool *empty-args batch* strikes with a corrective nudge (built for DeepSeek's argless parallel batches), a write-failure cap, partial-plan terminals, stream retry, a mid-turn budget re-check, and an audit log. |
| 2 | `src/server/agent/tools/index.ts`, `tools/*.ts`, `src/server/agent/safety.ts`, `src/server/agent/gating.ts` | Typed tool registry (Zod in, audited mutations). `safety.ts` is a deterministic plan validator (load-jump and rest-day caps) whose rejection feeds back to the model. `gating.ts` hides lifecycle tools that do not apply in the current state. |
| 3 | `src/server/jobs/runner.ts`, `exec-lock.ts`, `recover.ts`, `turn-stream.ts`, `handlers/chat-turn.ts` | Durable turns. Jobs are claimed over LISTEN/NOTIFY with chat priority. A per-user session advisory lock serialises coach turns. Heartbeat leases, a recovery sweep and attempt-guarded terminal writes give exactly-once replies. A cursor-resumable event stream feeds the UI, and shutdown drains and requeues in-flight work. Design: `docs/superpowers/specs/2026-06-22-durable-agent-turns-design.md`. |
| 4 | `src/server/agent/context.ts`, `src/server/agent/workbook/compaction.ts`, `jobs/handlers/compact-workbook.ts` | Context assembly: timestamped history in the user's timezone, a state-conditional prompt, and workbook part A plus the live journal. Compaction folds the journal asynchronously, guarded by an optimistic compare-and-swap watermark. Design: `docs/superpowers/specs/2026-06-30-workbook-ab-compaction-design.md`. |
| 5 | `src/server/llm/registry.ts`, `providers/{openrouter,gemini,xai,mock}.ts`, `budget.ts`, `killswitch.ts`, `cost.ts`, `retry.ts`, `src/server/config/schema.ts` | Lane-to-model registry with a provider-neutral streaming contract. Schema-enforced routing pins on sensitive lanes. Opt-in Anthropic caching, cost fallback estimation, transient-error retry, and the three-layer spend gate. |
| 6 | `.claude/skills/trainer-eval/` ([README](.claude/skills/trainer-eval/README.md)), `docs/evals/` | The eval harness. Claude subagents drive simulated Polish users against a real-LLM stack, score each run on a 360° rubric, and write a provenance-stamped comparison against a baseline. |

Code comments sometimes cite internal labels from the design and eval history (`pc6`,
"the O2 lesson", `design Z`, `C3`...). [docs/GLOSSARY.md](docs/GLOSSARY.md) decodes them.

## Quickstart (mock LLM, no API keys)

You need Docker with Compose. Ports 3000 and 15432 on localhost must be free.

```bash
git clone https://github.com/rsokolowski/coach-agent && cd coach-agent
cp .env.example .env.local
docker compose -f compose.dev.yml up -d --build    # or: pnpm dev:up
```

Open <http://localhost:3000> and sign in through the dev login
(<http://localhost:3000/api/dev/login>), then accept the terms gate. The default
`config/app.dev.yaml` runs the **scripted mock LLM**, so the whole stack works end to end:
durable turns, tools, forms and the job runner. The mock reacts to keywords: try `form`,
`echo` or `thinking` in a chat message (see `src/server/llm/providers/mock.ts`).

Host-side checks (Node 22+, pnpm 11+):

```bash
pnpm install
pnpm exec tsc --noEmit && pnpm lint && pnpm test   # ~2,000 unit tests, all mocked
pnpm test:e2e                                      # Playwright on an ephemeral Testcontainers stack (needs Docker)
```

## Using real models

1. In `config/app.dev.yaml`, set `llm.mock.enabled: false`.
2. Put keys in `.env.local`:
   - `GEMINI_API_KEY` is always needed for the eyes, clips and research lanes.
   - `OPENROUTER_API_KEY` is needed for the DeepSeek trainer lane.
   - `XAI_API_KEY` is needed only if a lane uses an xAI model.
   - `YOUTUBE_API_KEY` is optional (exercise-video research).
3. Restart with `pnpm dev:up`.

For a production-shaped deployment, start from `config/app.example.yaml` (the live lane map,
routing pins and budgets, with placeholder identity fields) and set `CONFIG_FILE`. The
production image is `Dockerfile`. Real sign-in uses Google OAuth gated by an email allowlist
file (`auth.allowedEmailsFile`).

## Honest limitations

- **Not a medical device and not medical advice.** Health guardrails are minimal: a
  system-prompt policy plus deterministic load-jump and rest-day caps (`safety.ts`). There is
  no injury triage, and no age or pregnancy gating beyond an 18+ self-attestation checkbox. An
  eval showed a small model failing a self-declared-minor probe
  (`docs/superpowers/2026-06-24-flash-lite-trainer-eval.md`).
- **The UI is Polish-only** (`messages/pl.json`, single locale). Prompts are English
  instructions with Polish style examples, and some agent-facing correction strings are Polish.
- **The legal pages (`/privacy`, `/sub-processors`, `/terms`) are unreviewed drafts** written
  for a small invited alpha.
- **Not a hosted service.** This repo is a reference implementation. It ships no ops runbooks,
  backups or monitoring.
- **YouTube data:** exercise research stores YouTube video IDs, titles and channel names
  (`exercise_videos`, `tests/fixtures/exercise_videos.jsonl`). If you enable the YouTube Data
  API, its Terms of Service limit how long API data may be cached, so add a refresh or expiry
  policy before relying on it.
- **Credits:** the landing pull-up photo (`public/landing/form-check*.jpg`) is from Pexels
  (photo 7187909, Pexels License).
- Historical design docs under `docs/superpowers/` are kept as engineering evidence. Some
  reference private ops files that were removed; see [docs/README.md](docs/README.md).

## Repo map

```
src/server/agent/      loop, context, tools, prompts, safety, gating, workbook compaction
src/server/jobs/       durable runner, exec lock, recovery, turn stream, handlers
src/server/llm/        registry, providers, budget, kill switch, cost, retry
src/server/config/     YAML config loader + Zod schema
src/app, src/ui        Next.js 16 App Router UI (React 19, Tailwind 4, shadcn on Base UI)
config/                app.dev (mock), app.e2e, app.eval (real-LLM eval stack), app.example (prod template)
docs/                  model-selection, glossary, evals, design specs and plans
.claude/skills/        trainer-eval harness (Claude Code skill)
```

Contributor and coding-agent conventions are in [AGENTS.md](AGENTS.md).

## Author

Rafał Sokołowski ([github.com/rsokolowski](https://github.com/rsokolowski)). MIT licensed, see
[LICENSE](LICENSE).
