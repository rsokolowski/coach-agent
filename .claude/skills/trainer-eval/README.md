# trainer-eval: simulated-user eval harness

A [Claude Code skill](https://docs.claude.com/en/docs/claude-code/skills) that evaluates the
coaching agent end to end against a **real** LLM. Run it after a system-prompt, tool or model
change. `SKILL.md` is the operational procedure the orchestrating agent follows. This README is
the human overview.

## How it works

```
orchestrator (Claude Code, main session)
  ├─ edits config/app.eval.yaml (model under test, thinking level) and restarts the eval stack
  ├─ probes one real turn (health and delivery check)
  ├─ dispatches one driver subagent per scenario, in parallel
  │     driver = an Opus subagent playing a Polish user over HTTP:
  │       scripts/eval-setup-user.ts   dev-login + terms consent -> fresh user
  │       scripts/eval-chat-turn.ts    one durable chat turn -> JSON (final text, form, tool calls,
  │                                    tool errors, latency, delivery status)
  │       read-only SQL against the eval DB to verify plan_items, workbook notes, videos
  │     scores the run on the 360° rubric with cited evidence and returns verdict JSON only
  └─ writes docs/evals/<date>-<label>/: raw verdicts, COMPARISON.md vs the baseline, a copy of
     the driver kit, stamped with commit + system-prompt md5 + model
```

- **Scenarios** (`references/scenarios.md`): the base-3 set (O1 clear-goal onboarding, O2
  vague-goal onboarding, P1 constraint-change edit) plus targeted probes (comeback, revise
  goal, RPE drift, minors). Each has golden criteria phrased against the tool surface.
- **Rubric** (`references/driver-kit.md`): responseQuality, coachingQuality, Polish, UX,
  overall, each 1–5 with fixed anchors, plus a delivery audit (exactly-once replies, no
  leaked tool XML, no echoed timestamp metadata, no hallucinated video links).
- **Isolation:** the eval stack (`compose.test.yml`, app :3100 / db :15435) is separate from
  dev (:3000), uses `config/app.eval.yaml` and only creates synthetic users.
- **Self-updating:** when a run shows the skill has drifted (a renamed tool, a wrong
  validation query), the orchestrator fixes the reference files in the same session.

## Lessons baked in

- Run scenarios concurrently, and compare UX and latency only between runs with the same
  concurrency and thinking level. Content, coaching and Polish deltas are the trustworthy
  signal.
- If *every* concurrent driver shows the same degraded pattern, suspect a provider outage.
  Probe and re-run before blaming the change.
- An intermittent model failure may not fire during an eval. The unit tests are the
  deterministic gate; the eval only corroborates.

## Example output

`docs/evals/2026-07-01-deepseek-v4-pro-baseline/` and
`docs/evals/2026-07-01-claude-sonnet-5-smoke/`. See also `docs/model-selection.md`.

## Running it

You need Docker, `.env.test` (copy `.env.test.example` and add `OPENROUTER_API_KEY` and
`GEMINI_API_KEY`), and Claude Code with subagents. Then:

1. `pnpm test-stack:up && pnpm test-stack:seed`
2. Ask Claude Code to "run the trainer eval". Real API spend for base-3 on DeepSeek V4 Pro was
   about $0.05; on Claude Sonnet 5 it was about $2.

The procedure in `SKILL.md` predates the move of behaviour settings from env into YAML config.
It has been updated for that, but treat any leftover env-variable reference as pointing to
`config/app.eval.yaml`.
