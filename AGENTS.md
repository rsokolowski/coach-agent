# AGENTS.md: conventions for contributors and coding agents

This project was built mostly by AI coding agents (Claude Code) working from design specs under
human review. These are the rules they followed, kept here for humans and agents alike.

## Workflow

- **Spec first.** Non-trivial work starts as a design doc in `docs/superpowers/specs/`, then an
  implementation plan in `docs/superpowers/plans/`, then TDD implementation, then code review.
  The top-level spec `docs/superpowers/specs/2026-05-20-fitness-ai-design.md` describes the
  original system; per-feature specs supersede it where they disagree. If you change behaviour
  that a spec describes, update the spec or flag the conflict. Don't silently pick one.
- **Gate every change** with `pnpm exec tsc --noEmit && pnpm lint && pnpm test`. Run
  `pnpm test:e2e` for UI and turn-delivery changes.
- **Prompt or tool changes are gated by an eval**, not only by tests: run the trainer-eval
  skill (`.claude/skills/trainer-eval/`) and compare against the baseline in `docs/evals/`. For
  intermittent model failures, unit tests are the deterministic gate and the eval corroborates.
- **Parallel agents** work in isolated git worktrees, never in a shared checkout.
- Commits: imperative mood, scoped prefix (`agent:`, `llm:`, `jobs:`, `ui:`, `db:`, `test:`,
  `docs:`, `chore:`). No emoji in code or commits.

## Commands

```bash
pnpm dev:up / dev:down / dev:reset / dev:logs   # Docker dev stack: app :3000, Postgres :15432
pnpm test            # vitest, all mocked (no network, no Postgres)
pnpm test:e2e        # Playwright on an ephemeral Testcontainers Postgres + mock LLM, random ports
pnpm test-stack:up   # real-LLM eval stack (:3100/:15435), config/app.eval.yaml + .env.test
pnpm db:generate     # new migration from src/server/db/schema.ts
pnpm config:validate # validate every config/*.yaml against the schema
```

## Architecture rules

1. **One agent loop.** `src/server/agent/loop.ts` (`runAgent`) is the only tool-calling loop.
   It is used by chat turns and background jobs alike. Do not fork it.
2. **Tools are typed defs** (`{ name, description, parameters, execute }`) under
   `src/server/agent/tools/`, registered in `tools/index.ts`. Every mutation tool appends to
   `agent_audit`. A new tool needs a unit test and a line in the prompt's tool policy.
3. **Replies go through `send_user_message`** (`{ text, has_form, form? }`). Structured forms
   are a tool parameter, not a text fence.
4. **Behaviour lives in YAML config, secrets in env.** `CONFIG_FILE` selects
   `config/app.*.yaml`, validated by Zod at boot (fail fast). Models are chosen per lane
   (`llm.lanes`). Sensitive lanes (`trainer`, `compaction`) must carry a routing pin when they
   use OpenRouter. The schema enforces it.
5. **Memory model is hybrid.** Typed data (profile, plan, sessions, charts) lives in Postgres.
   The coach's narrative memory is the goal workbook: part A is curated and part B is an
   append-only journal (`append_note`), compacted asynchronously. Research notes are markdown
   files under `DATA_ROOT`.
6. **Time is explicit.** Every history message in the prompt gets a
   `[YYYY-MM-DD HH:MM Wd]` prefix in the user's timezone, and AI-authored persistent text is
   date-prefixed. Never add a context source without timestamps.
7. **Localization split.** English for meta: instructions, identifiers, enums, DB columns.
   Polish for user-visible content: UI strings (only in `messages/pl.json`), chat, workbook,
   plan titles.
8. **Don't add layers.** No agent framework, no ORM besides Drizzle, no Redis, no separate API
   service. Justify new abstractions in the PR.
9. **No real LLM or DB in unit tests.** Mock at module boundaries; inject config with
   `__setConfigForTests`.
10. **Node runtime only.** Anything importing `@/server/db` or `@/server/llm` must run on the
    Node.js runtime, not Edge.

## Testing without keys

`config/app.dev.yaml` and `config/app.e2e.yaml` enable `llm.mock` (a scripted provider in
`src/server/llm/providers/mock.ts` plus `gemini-mock.ts` for the vision lanes) and
`auth.devLogin` (`GET /api/dev/login`). The mock dispatches on keywords (`echo`, `form`,
`thinking`, the close-day prompt). Branches that must not fire on the close-day prompt are
guarded, so check for collisions when you edit prompts.

## Gotchas

- `.gitignore` matches `.env*`; commit templates with `git add -f .env.example`.
- shadcn here runs on **Base UI**: use `aria-labelledby` (not `htmlFor`) for radio and
  checkbox labels in tests.
- The system prompt is cached at module load. Restart the app process (not only the
  container) after editing `prompts/*.md` on a bind-mounted stack.
- Chat history is goal-scoped, and pre-goal messages have `goal_id = NULL` until
  `create_goal` adopts them. *View* paths use the selected goal; *lifecycle* paths use the
  active goal.
- OpenRouter's streamed `usage.cost` can arrive as 0, and `cost.ts` falls back to a token
  estimate. Keep `pricing` in the config's model catalog current.
