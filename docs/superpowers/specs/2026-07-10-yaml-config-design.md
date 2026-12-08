# YAML application config + structured LLM configuration

Date: 2026-07-10
Status: approved (brainstormed + user-approved in session)

## Problem

All configuration lives in ~50 flat env vars with no validation layer. The trainer-LLM
cluster is the dangerous part: one logical decision ("run the trainer on model X") is
smeared across ~7 uncoordinated env strings (`LLM_PROVIDER`, per-provider model envs for
three lanes, `OPENROUTER_PROVIDER_ROUTING` as a raw JSON string, `TRAINER_THINKING_LEVEL`)
plus a code edit (`PRICE_PER_MTOK` in `cost.ts`). Failure modes are mostly runtime, not
boot-time:

- `requireEnv` throws on the first trainer turn, not at deploy.
- A missing compaction model silently disables that lane.
- An unknown model id silently bills at the gemini-3.5-flash fallback rate.
- The GDPR-load-bearing OpenRouter region pin is a JSON blob in env, with a deliberately
  relaxed dev example one copy-paste away from prod.
- `gemini.ts` reads its model/thinking constants at module load while `registry.ts` reads
  at call time — two different swap semantics.
- `ThinkingLevel` in `gemini.ts` excludes `xhigh` while the registry's `VALID_THINKING`
  includes it (type drift).

## Decisions (user-approved)

1. **Scope: whole app config.** All non-secret configuration moves to YAML, not just LLM.
2. **Secrets stay in env.** YAML holds all non-secret config; `.env` shrinks to secrets +
   bootstrap (`DATABASE_URL`, `AUTH_SECRET`, `AUTH_GOOGLE_ID/SECRET`, `GEMINI_API_KEY`,
   `OPENROUTER_API_KEY`, `XAI_API_KEY`, `YOUTUBE_API_KEY`, `VAPID_PRIVATE_KEY`, plus
   `CONFIG_FILE` itself).
3. **Committed per-env files.** `config/app.dev.yaml`, `config/app.prod.yaml`,
   `config/app.e2e.yaml` in the repo, selected by a single `CONFIG_FILE` env var. No
   base+overlay merging, no `NODE_ENV` inference. Prod config becomes git-reviewed and
   ships with `pnpm deploy`.
4. **LLM shape: model catalog + lane refs.** A `models:` catalog bundles everything about
   one model (provider, id, pricing, routing-policy name); lanes reference catalog entries
   by key. Swapping the trainer = changing one reference.

## Design

### Config files and selection

- `config/app.dev.yaml`, `config/app.prod.yaml`, `config/app.e2e.yaml` — committed.
- `CONFIG_FILE` (absolute or repo-relative path) selects the file. `compose.dev.yml`
  points at dev, `compose.prod.yml` at prod, `scripts/e2e.ts` at e2e.
- Runtime-mutable state stays as files referenced *by path* in YAML: the kill switch and
  the allowed-emails allowlist. They are toggles, not config; their hot-reload semantics
  are unchanged.

### Schema

Zod schema in `src/server/config/schema.ts`. Top-level sections:

```yaml
llm:
  routingPolicies:            # named OpenRouter routing pins
    us-eu-pinned: {only: [together, novita], data_collection: deny, allow_fallbacks: true}
    relaxed-dev:  {only: [deepseek, deepinfra, novita, fireworks, together], sort: price, allow_fallbacks: true}
  models:                     # catalog: everything about one model in one place
    deepseek-v4-pro: {provider: openrouter, id: deepseek/deepseek-v4-pro, routing: us-eu-pinned,
                      pricing: {input: 0.435, output: 0.87, cachedInput: 0}}
    gemini-flash:    {provider: gemini, id: gemini-3.5-flash,
                      pricing: {input: 1.50, output: 9.00, cachedInput: 0.15}}
  lanes:                      # one reference each — the swap point
    trainer:     {model: deepseek-v4-pro, thinking: high}
    compaction:  {model: glm-5.2}
    nonpersonal: {model: deepseek-v4-flash}   # optional; falls back to trainer
    eyes:        {model: gemini-flash}        # photo describer (PHOTO_DESCRIBER_MODEL today)
    clips:       {model: gemini-flash}        # clip watch/analyze (CLIP_ANALYZER_MODEL today)
  mock: {enabled: false, delayMs: 20}
budgets:
  trainerDailyUsdPerUser: 3
  globalDailyUsd: 30
  killSwitchFile: /data/kill-switch
auth: {devLogin: false, allowedEmailsFile: ..., adminEmails: [...], trustHost: true}
legal: {controllerName: ..., contact: ..., location: ...}
photos: {maxBytesPerUser: 1073741824}
research: {maxDistinctPerUserDay: 5, youtubeDailyUnitBudget: 8000}
push: {vapidPublicKey: ..., vapidSubject: mailto:...}
chat: {durableTurns: true, turnMaxMs: 300000}
jobs: {runnerPollMs: ...}
```

Notes:
- OpenRouter attribution (`appUrl`, `appTitle`) and base URLs (`baseURL` per provider)
  are optional model-catalog / provider-level fields.
- The Gemini "pro" model (`GEMINI_PRO_MODEL` today) becomes a catalog entry referenced
  where it is used.
- `LOG_LEVEL` moves to a `log: {level: info}` section.

### Cross-field validation (the safety net)

- Every lane's `model` must exist in the catalog; every `routing` must name a defined
  policy.
- Any **openrouter model used by a sensitive lane** (trainer, compaction) **must**
  reference a routing policy with a non-empty `only` list. A relaxed/absent policy on a
  sensitive lane is a validation ERROR, not a warning.
- Every catalog model must carry pricing (kills the silent fallback-pricing bug).
- Provider-required secrets are checked at boot: e.g. a lane on an openrouter model →
  `OPENROUTER_API_KEY` must be set. Moves today's first-turn `requireEnv` throw to
  deploy time.
- `thinking` validated per provider; fixes the `xhigh` type drift.
- Lanes `eyes` and `clips` must reference gemini-provider models (they use the native
  Gemini multimodal API).

### Loader and consumption

- `src/server/config/index.ts`: `getConfig()` — reads `CONFIG_FILE`, parses with the
  `yaml` package, zod-validates, caches per process. `reloadConfig()` exported for tests.
  Server-only module (same import rule as `src/server/db`).
- Consumers migrate from `process.env.X` to `getConfig().section.field`.
- `getProvider(lane)` in the registry becomes a pure lookup: lane → catalog entry →
  provider adapter. Pricing flows into `recordLlmCall` from the same catalog entry.
- `gemini.ts`'s module-load constants (`MODEL_ID`, `PRO_MODEL_ID`, `PHOTO_DESCRIBER_MODEL`,
  `CLIP_ANALYZER_MODEL`, `THINKING_LEVEL`) become config lookups — unifying swap semantics.
- Tests mock `@/server/config` at the module boundary (same pattern as db/llm mocks).

### Fail-fast + tooling

- Boot: config loads (and throws on invalid) in `instrumentation.ts` before the app
  serves traffic. A bad prod YAML fails container start at deploy.
- `scripts/validate-config.ts` validates all three committed YAMLs; also wired into
  `pnpm test` as a vitest test so the deploy-prod test gate catches a bad prod config
  before deploy.
- `.env.example` shrinks to the secrets list + `CONFIG_FILE`, pointing at `config/`.

### Migration phases (each ships green independently)

1. **Config module + LLM cluster.** Schema, loader, three YAMLs; port
   registry/gemini/cost/budget-adjacent LLM reads; remove the LLM env vars from
   `.env.example`. `app.prod.yaml` written from the *current prod host values* (trainer:
   DeepSeek V4 Pro @ high via OpenRouter, routing `only:[together,novita]` +
   `allow_fallbacks:true` + `data_collection:deny`, compaction: GLM 5.2).
2. **Budgets, limits, chat/jobs toggles.** budget.ts, killswitch path, photos cap,
   research caps, push, durable turns, turn max.
3. **Long tail.** Auth toggles, admin emails, legal identity, log level.
4. **Prod cutover.** Shrink prod host `.env` to secrets, set `CONFIG_FILE` in
   `compose.prod.yml`, deploy via the deploy-prod skill.

### Non-goals

- No hot-reload of YAML. A swap = commit + deploy (reviewed change). The kill switch
  remains the emergency path.
- No base+overlay merging.
- No admin UI for config.

### Trade-off accepted

Prod loses "flip a model via ssh + container restart" — every swap goes through git +
`pnpm deploy`. Given `deploy.sh` already refuses unpushed commits and the test gate runs
first, this is a deliberate safety property; dev/trainer-eval stacks cover fast
experimentation.
