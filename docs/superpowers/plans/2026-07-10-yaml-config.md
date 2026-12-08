# YAML App Config + Structured LLM Configuration — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace ~40 flat env vars with three committed, zod-validated YAML config files (`config/app.{dev,prod,e2e}.yaml`) selected by a single `CONFIG_FILE` env var; secrets stay in env. The LLM section becomes a model catalog + lane references so swapping the trainer is a one-line reviewed change that cannot silently mis-price, drop the GDPR routing pin, or disable a lane.

**Architecture:** New server-only module `src/server/config/` (zod v4 schema + YAML loader with per-process cache and a test override hook). Consumers migrate from `process.env.X` to `getConfig().section.field`, read at CALL time (never module load — tests and hot-swap depend on it). Boot fail-fast in `src/instrumentation.ts`; a vitest test validates all three committed YAMLs so the deploy-prod test gate catches bad prod config pre-deploy.

**Tech Stack:** Next.js 16 (App Router), TypeScript strict + `noUncheckedIndexedAccess`, zod **v4** (`^4.4.3`, already present), `yaml` package (NEW dependency), Vitest 4.

**Spec:** `docs/superpowers/specs/2026-07-10-yaml-config-design.md`

## Global Constraints

- Repo root for all paths below: the worktree at `<repo>/.claude/worktrees/yaml-config`.
- zod is **v4**: use `z.strictObject(...)` / `.strict()`, `z.prettifyError(err)`; `z.record(keySchema, valueSchema)` requires BOTH args in v4.
- **No module-load `getConfig()` calls anywhere.** Every consumer reads config inside a function body. (Exception: `src/server/log.ts` uses `tryGetConfig()` which returns null instead of throwing.)
- Tests: no real LLM, DB, or filesystem-config reads — tests use `__setConfigForTests(...)` from `@/server/config` with the `testConfig()` helper (`tests/helpers/config.ts`). Never leave an override set after a test (`afterEach(() => __setConfigForTests(null))`).
- Commits: imperative mood, scoped prefix (`config:`, `llm:`, `test:`, `infra:`, `docs:`). No emoji.
- Run tests with `pnpm test -- <path>` for a single file, `pnpm test` for the suite; typecheck with `pnpm exec tsc --noEmit`.
- Secrets that STAY in env (never in YAML): `DATABASE_URL`, `AUTH_SECRET`, `AUTH_URL`, `AUTH_TRUST_HOST` (Auth.js reads these itself), `AUTH_GOOGLE_ID`, `AUTH_GOOGLE_SECRET`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY`, `XAI_API_KEY`, `YOUTUBE_API_KEY`, `VAPID_PRIVATE_KEY`, plus bootstrap `CONFIG_FILE`, `DATA_ROOT`, `NEXT_DIST_DIR`.
- `AUTH_DEV_LOGIN`, `LLM_MOCK`, `LLM_MOCK_DELAY_MS`, `DURABLE_CHAT_TURNS` etc. move INTO the YAML (`auth.devLogin`, `llm.mock.*`, `chat.durableTurns`); the env vars are removed from code.
- Polish UI strings stay in `messages/pl.json`; this refactor adds none.

---

### Task 1: Config schema module

**Files:**
- Create: `src/server/config/schema.ts`
- Test: `tests/server/config/schema.test.ts`
- Modify: `package.json` (add `yaml` dependency — used by Task 2's loader; add now so one install covers both)

**Interfaces:**
- Produces: `appConfigSchema` (zod schema), `type AppConfig = z.infer<typeof appConfigSchema>`, `type LaneName`, `thinkingLevelSchema`. Later tasks import `AppConfig` and rely on the exact section/field names below.

- [ ] **Step 1: Add the `yaml` dependency**

```bash
pnpm add yaml
```

- [ ] **Step 2: Write failing schema tests**

`tests/server/config/schema.test.ts` — cover at minimum:

```ts
import { describe, it, expect } from 'vitest';
import { appConfigSchema } from '@/server/config/schema';

// A minimal VALID config literal used as the base for mutation tests.
function validConfig() {
  return {
    llm: {
      routingPolicies: {
        'us-eu-pinned': { only: ['together', 'novita'], data_collection: 'deny', allow_fallbacks: true },
      },
      models: {
        'deepseek-v4-pro': {
          provider: 'openrouter', id: 'deepseek/deepseek-v4-pro', routing: 'us-eu-pinned',
          pricing: { input: 0.435, output: 0.87, cachedInput: 0 },
        },
        'gemini-flash': {
          provider: 'gemini', id: 'gemini-3.5-flash',
          pricing: { input: 1.5, output: 9.0, cachedInput: 0.15 },
        },
      },
      lanes: {
        trainer: { model: 'deepseek-v4-pro', thinking: 'high' },
        eyes: { model: 'gemini-flash' },
        clips: { model: 'gemini-flash' },
        research: { model: 'gemini-flash' },
      },
      mock: { enabled: false, delayMs: 20 },
    },
    budgets: { trainerDailyUsdPerUser: 3, globalDailyUsd: 0, killSwitchFile: null },
    auth: { devLogin: false, allowedEmailsFile: null, adminEmails: [] },
    legal: { controllerName: null, controllerContact: null, controllerLocation: null },
    photos: { maxBytesPerUser: 0 },
    research: { maxDistinctPerUserDay: 5, youtubeDailyUnitBudget: 8000 },
    push: { vapidPublicKey: null, vapidSubject: null },
    chat: { durableTurns: false, turnMaxMs: 300000 },
    jobs: { runnerPollMs: 2000 },
    log: { level: 'info' },
  };
}

describe('appConfigSchema', () => {
  it('accepts a valid config', () => {
    expect(appConfigSchema.safeParse(validConfig()).success).toBe(true);
  });
  it('rejects a lane referencing a missing catalog model', () => {
    const c = validConfig();
    c.llm.lanes.trainer.model = 'nope';
    const r = appConfigSchema.safeParse(c);
    expect(r.success).toBe(false);
  });
  it('rejects a model referencing an undefined routing policy', () => {
    const c = validConfig();
    c.llm.models['deepseek-v4-pro'].routing = 'missing-policy';
    expect(appConfigSchema.safeParse(c).success).toBe(false);
  });
  it('rejects an openrouter model on a SENSITIVE lane (trainer/compaction) without a routing policy', () => {
    const c = validConfig();
    delete (c.llm.models['deepseek-v4-pro'] as Record<string, unknown>).routing;
    expect(appConfigSchema.safeParse(c).success).toBe(false);
  });
  it('accepts an openrouter model without routing on a NON-sensitive lane', () => {
    const c = validConfig();
    c.llm.models['cheap'] = { provider: 'openrouter', id: 'deepseek/deepseek-v4-flash',
      pricing: { input: 0.09, output: 0.18, cachedInput: 0 } };
    (c.llm.lanes as Record<string, unknown>).nonpersonal = { model: 'cheap' };
    expect(appConfigSchema.safeParse(c).success).toBe(true);
  });
  it('rejects a routing policy with an empty only list', () => {
    const c = validConfig();
    c.llm.routingPolicies['us-eu-pinned'].only = [];
    expect(appConfigSchema.safeParse(c).success).toBe(false);
  });
  it('rejects routing set on a non-openrouter model', () => {
    const c = validConfig();
    (c.llm.models['gemini-flash'] as Record<string, unknown>).routing = 'us-eu-pinned';
    expect(appConfigSchema.safeParse(c).success).toBe(false);
  });
  it('rejects eyes/clips/research lanes on non-gemini models', () => {
    const c = validConfig();
    c.llm.lanes.eyes.model = 'deepseek-v4-pro';
    expect(appConfigSchema.safeParse(c).success).toBe(false);
  });
  it("rejects thinking 'xhigh' on a gemini-provider lane", () => {
    const c = validConfig();
    (c.llm.lanes.eyes as Record<string, unknown>).thinking = 'xhigh';
    expect(appConfigSchema.safeParse(c).success).toBe(false);
  });
  it('rejects unknown top-level keys (strict)', () => {
    const c = validConfig() as Record<string, unknown>;
    c.unknownSection = {};
    expect(appConfigSchema.safeParse(c).success).toBe(false);
  });
  it('applies defaults: mock, budgets, log level', () => {
    const c = validConfig() as Record<string, unknown>;
    delete c.log;
    delete (c as { llm: { mock?: unknown } }).llm.mock;
    const r = appConfigSchema.parse(c);
    expect(r.log.level).toBe('info');
    expect(r.llm.mock).toEqual({ enabled: false, delayMs: 20 });
  });
});
```

- [ ] **Step 3: Run tests, verify they fail** (`pnpm test -- tests/server/config/schema.test.ts` → module not found)

- [ ] **Step 4: Implement `src/server/config/schema.ts`**

```ts
import { z } from 'zod';

// The full application configuration. Secrets (API keys, DATABASE_URL, AUTH_*)
// deliberately live in env, not here — see the design spec.

export const thinkingLevelSchema = z.enum(['minimal', 'low', 'medium', 'high', 'xhigh']);

const pricingSchema = z.strictObject({
  input: z.number().nonnegative(),
  output: z.number().nonnegative(),
  cachedInput: z.number().nonnegative(),
});

// Forwarded verbatim to OpenRouter's `provider` field, so allow unknown keys.
// A non-empty `only` allow-list is the load-bearing region guard.
const routingPolicySchema = z
  .looseObject({
    only: z.array(z.string().min(1)).min(1),
    data_collection: z.enum(['allow', 'deny']).optional(),
    allow_fallbacks: z.boolean().optional(),
    sort: z.string().optional(),
  });

const modelSchema = z.strictObject({
  provider: z.enum(['gemini', 'openrouter', 'xai']),
  id: z.string().min(1),
  routing: z.string().min(1).optional(), // name of a routingPolicies entry; openrouter only
  pricing: pricingSchema,
  baseURL: z.url().optional(),
});

const laneSchema = z.strictObject({
  model: z.string().min(1),
  thinking: thinkingLevelSchema.optional(),
});

const lanesSchema = z.strictObject({
  trainer: laneSchema,
  compaction: laneSchema.optional(),   // absent = compaction jobs disabled
  nonpersonal: laneSchema.optional(),  // absent = falls back to trainer
  eyes: laneSchema,                    // photo describer (gemini multimodal only)
  clips: laneSchema,                   // clip watch/analyze (gemini multimodal only)
  research: laneSchema,                // exercise research one-shots (gemini only)
});

export type LaneName = keyof z.infer<typeof lanesSchema>;

const SENSITIVE_LANES: readonly LaneName[] = ['trainer', 'compaction'];
const GEMINI_ONLY_LANES: readonly LaneName[] = ['eyes', 'clips', 'research'];

const llmSchema = z
  .strictObject({
    routingPolicies: z.record(z.string(), routingPolicySchema).default({}),
    models: z.record(z.string(), modelSchema),
    lanes: lanesSchema,
    openrouter: z.strictObject({
      appUrl: z.string().optional(),
      appTitle: z.string().optional(),
    }).optional(),
    mock: z.strictObject({
      enabled: z.boolean().default(false),
      delayMs: z.number().int().nonnegative().default(20),
    }).prefault({}),
  })
  .superRefine((llm, ctx) => {
    for (const [name, model] of Object.entries(llm.models)) {
      if (model.routing !== undefined) {
        if (model.provider !== 'openrouter') {
          ctx.addIssue({ code: 'custom', path: ['models', name, 'routing'],
            message: `routing is only valid on openrouter models (model "${name}" is ${model.provider})` });
        } else if (!(model.routing in llm.routingPolicies)) {
          ctx.addIssue({ code: 'custom', path: ['models', name, 'routing'],
            message: `unknown routing policy "${model.routing}"` });
        }
      }
    }
    for (const [laneName, lane] of Object.entries(llm.lanes)) {
      if (lane === undefined) continue;
      const model = llm.models[lane.model];
      if (!model) {
        ctx.addIssue({ code: 'custom', path: ['lanes', laneName, 'model'],
          message: `lane "${laneName}" references unknown model "${lane.model}"` });
        continue;
      }
      if ((SENSITIVE_LANES as readonly string[]).includes(laneName)
          && model.provider === 'openrouter' && model.routing === undefined) {
        ctx.addIssue({ code: 'custom', path: ['lanes', laneName],
          message: `sensitive lane "${laneName}" uses openrouter model "${lane.model}" without a routing policy (GDPR region pin)` });
      }
      if ((GEMINI_ONLY_LANES as readonly string[]).includes(laneName) && model.provider !== 'gemini') {
        ctx.addIssue({ code: 'custom', path: ['lanes', laneName],
          message: `lane "${laneName}" requires a gemini model (native multimodal API), got ${model.provider}` });
      }
      if (model.provider === 'gemini' && lane.thinking === 'xhigh') {
        ctx.addIssue({ code: 'custom', path: ['lanes', laneName, 'thinking'],
          message: `gemini supports thinking up to "high" (lane "${laneName}")` });
      }
    }
  });

export const appConfigSchema = z.strictObject({
  llm: llmSchema,
  budgets: z.strictObject({
    trainerDailyUsdPerUser: z.number().nonnegative().default(3),
    globalDailyUsd: z.number().nonnegative().default(0), // 0 = disabled
    killSwitchFile: z.string().min(1).nullable().default(null),
  }).prefault({}),
  auth: z.strictObject({
    devLogin: z.boolean().default(false),
    allowedEmailsFile: z.string().min(1).nullable().default(null),
    adminEmails: z.array(z.string().min(1)).default([]),
  }).prefault({}),
  legal: z.strictObject({
    controllerName: z.string().min(1).nullable().default(null),
    controllerContact: z.string().min(1).nullable().default(null),
    controllerLocation: z.string().min(1).nullable().default(null),
  }).prefault({}),
  photos: z.strictObject({
    maxBytesPerUser: z.number().int().nonnegative().default(0), // 0 = disabled
  }).prefault({}),
  research: z.strictObject({
    maxDistinctPerUserDay: z.number().int().nonnegative().default(5),
    youtubeDailyUnitBudget: z.number().int().nonnegative().default(8000),
  }).prefault({}),
  push: z.strictObject({
    vapidPublicKey: z.string().min(1).nullable().default(null),
    vapidSubject: z.string().min(1).nullable().default(null),
  }).prefault({}),
  chat: z.strictObject({
    durableTurns: z.boolean().default(false),
    turnMaxMs: z.number().int().positive().default(300_000),
  }).prefault({}),
  jobs: z.strictObject({
    runnerPollMs: z.number().int().positive().default(2000),
  }).prefault({}),
  log: z.strictObject({
    level: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
  }).prefault({}),
});

export type AppConfig = z.infer<typeof appConfigSchema>;
```

Note for the implementer: zod v4 renamed `.passthrough()` → `z.looseObject(...)` and `.default({})`-on-object → `.prefault({})` semantics differ; if `prefault` is unavailable in the installed zod version, use `.default(() => ({...defaults spelled out}))` — verify against `node_modules/zod` and keep the tests green.

- [ ] **Step 5: Run tests, verify pass** (`pnpm test -- tests/server/config/schema.test.ts`)
- [ ] **Step 6: Typecheck** (`pnpm exec tsc --noEmit`)
- [ ] **Step 7: Commit** — `config: zod schema for YAML app config with LLM catalog cross-validation`

---

### Task 2: Loader + test override hook + test helper

**Files:**
- Create: `src/server/config/index.ts`
- Create: `tests/helpers/config.ts`
- Test: `tests/server/config/load.test.ts`

**Interfaces:**
- Consumes: `appConfigSchema`, `AppConfig` from Task 1.
- Produces (all later tasks depend on these EXACT names):
  - `getConfig(): AppConfig` — cached; throws on missing/invalid file.
  - `tryGetConfig(): AppConfig | null` — never throws (for `log.ts`).
  - `loadConfig(path?: string): AppConfig` — uncached parse+validate of one file (used by validate script).
  - `configFilePath(): string` — `CONFIG_FILE` resolved against `process.cwd()`; unset → throws in production, falls back to `config/app.dev.yaml` otherwise.
  - `__setConfigForTests(cfg: AppConfig | null): void` — sets/clears the cache override (same precedent as `__resetKillSwitchCache`).
  - `validateRequiredSecrets(cfg: AppConfig): string[]` — returns missing env-var names: for each provider used by any configured lane (when `mock.enabled` is false): gemini→`GEMINI_API_KEY`, openrouter→`OPENROUTER_API_KEY`, xai→`XAI_API_KEY`. (Boot treats non-empty as fatal; the validate-all script only warns.)
  - `tests/helpers/config.ts` exports `testConfig(overrides?: DeepPartial<AppConfig>): AppConfig` — a fully valid in-memory config (mock enabled, gemini-flash everywhere, one openrouter model for registry tests) with per-section shallow merge.

- [ ] **Step 1: Write failing loader tests** — `tests/server/config/load.test.ts`: valid YAML file (write to a tmp dir via `fs.mkdtempSync(path.join(os.tmpdir(), 'cfg-'))`) parses; invalid YAML throws with the file path in the message; schema-invalid throws with `z.prettifyError` output; `getConfig()` caches (mutate file after first read → same object); `__setConfigForTests` overrides and clearing restores; `configFilePath()` honors `CONFIG_FILE`; `validateRequiredSecrets` flags a missing `OPENROUTER_API_KEY` when a lane uses an openrouter model and mock is off, and returns `[]` when mock is on. Manage `CONFIG_FILE` env in `beforeEach`/`afterEach`.
- [ ] **Step 2: Verify fail**
- [ ] **Step 3: Implement `src/server/config/index.ts`**

```ts
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parse } from 'yaml';
import { z } from 'zod';
import { appConfigSchema, type AppConfig } from './schema';

export type { AppConfig, LaneName } from './schema';

let cached: AppConfig | null = null;
let testOverride: AppConfig | null = null;

export function configFilePath(): string {
  const raw = process.env.CONFIG_FILE?.trim();
  if (raw) return resolve(process.cwd(), raw);
  if (process.env.NODE_ENV === 'production') {
    throw new Error('CONFIG_FILE must be set in production (e.g. config/app.prod.yaml)');
  }
  return resolve(process.cwd(), 'config/app.dev.yaml');
}

export function loadConfig(path: string = configFilePath()): AppConfig {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (e) {
    throw new Error(`Cannot read config file ${path}: ${(e as Error).message}`);
  }
  const parsed: unknown = parse(raw);
  const result = appConfigSchema.safeParse(parsed);
  if (!result.success) {
    throw new Error(`Invalid config ${path}:\n${z.prettifyError(result.error)}`);
  }
  return result.data;
}

export function getConfig(): AppConfig {
  if (testOverride) return testOverride;
  return (cached ??= loadConfig());
}

export function tryGetConfig(): AppConfig | null {
  try { return getConfig(); } catch { return null; }
}

export function __setConfigForTests(cfg: AppConfig | null): void {
  testOverride = cfg;
  cached = null;
}

const PROVIDER_SECRET: Record<'gemini' | 'openrouter' | 'xai', string> = {
  gemini: 'GEMINI_API_KEY',
  openrouter: 'OPENROUTER_API_KEY',
  xai: 'XAI_API_KEY',
};

// GEMINI_API_KEY is always required (web-search grounding + vision run on Gemini
// regardless of the trainer provider) unless the mock is on.
export function validateRequiredSecrets(cfg: AppConfig): string[] {
  if (cfg.llm.mock.enabled) return [];
  const needed = new Set<string>(['GEMINI_API_KEY']);
  for (const lane of Object.values(cfg.llm.lanes)) {
    if (!lane) continue;
    const model = cfg.llm.models[lane.model];
    if (model) needed.add(PROVIDER_SECRET[model.provider]);
  }
  return [...needed].filter((name) => !process.env[name]?.trim());
}
```

- [ ] **Step 4: Implement `tests/helpers/config.ts`** — build a valid `AppConfig` via `appConfigSchema.parse(...)` on a literal (models: `gemini-flash` for eyes/clips/research/trainer default; plus `openrouter-test` `{provider:'openrouter', id:'deepseek/deepseek-v4-pro', routing:'us-eu-pinned', pricing:{input:0.435,output:0.87,cachedInput:0}}` and policy `us-eu-pinned`; `mock.enabled: true`), then apply per-top-level-section `Object.assign`-style overrides plus nested merge for `llm.lanes`/`llm.mock`. Signature: `testConfig(overrides?: {...})` — implementer may type overrides as a recursive `DeepPartial<AppConfig>` local type.
- [ ] **Step 5: Run tests, verify pass; typecheck**
- [ ] **Step 6: Commit** — `config: YAML loader with cache, test override, and boot secret check`

---

### Task 3: The three committed YAML files + validate-config script + vitest guard

**Files:**
- Create: `config/app.dev.yaml`, `config/app.prod.yaml`, `config/app.e2e.yaml`
- Create: `scripts/validate-config.ts`
- Test: `tests/server/config/files.test.ts`
- Modify: `package.json` (add script `"config:validate": "tsx scripts/validate-config.ts"` — check how other scripts invoke tsx and match)

**Interfaces:**
- Consumes: `loadConfig`, `validateRequiredSecrets` from Task 2.
- Produces: the three files below verbatim (later tasks' compose/e2e wiring points at them).

- [ ] **Step 1: Write failing test** — `tests/server/config/files.test.ts`:

```ts
import { describe, it, expect } from 'vitest';
import { loadConfig } from '@/server/config';
import { resolve } from 'node:path';

const files = ['config/app.dev.yaml', 'config/app.prod.yaml', 'config/app.e2e.yaml'];

describe('committed config files', () => {
  for (const f of files) {
    it(`${f} is valid`, () => {
      expect(() => loadConfig(resolve(process.cwd(), f))).not.toThrow();
    });
  }
  it('prod keeps the trainer on a sensitive-pinned openrouter model', () => {
    const prod = loadConfig(resolve(process.cwd(), 'config/app.prod.yaml'));
    const trainer = prod.llm.models[prod.llm.lanes.trainer.model]!;
    expect(prod.llm.mock.enabled).toBe(false);
    expect(prod.auth.devLogin).toBe(false);
    if (trainer.provider === 'openrouter') {
      expect(trainer.routing).toBeTruthy();
    }
  });
  it('e2e runs the mock with dev login', () => {
    const e2e = loadConfig(resolve(process.cwd(), 'config/app.e2e.yaml'));
    expect(e2e.llm.mock.enabled).toBe(true);
    expect(e2e.auth.devLogin).toBe(true);
    expect(e2e.chat.durableTurns).toBe(true);
  });
});
```

- [ ] **Step 2: Write `config/app.dev.yaml`** (mirrors today's dev defaults: gemini trainer, mock off — the play stack runs real LLM; dev login on; debug logs):

```yaml
# Development config (dev stack on :3000). Secrets stay in .env.local.
llm:
  routingPolicies:
    relaxed-dev: {only: [deepseek, deepinfra, novita, fireworks, together], sort: price, allow_fallbacks: true}
  models:
    gemini-flash:
      provider: gemini
      id: gemini-3.5-flash
      pricing: {input: 1.50, output: 9.00, cachedInput: 0.15}
    gemini-pro:
      provider: gemini
      id: gemini-3.1-pro-preview
      pricing: {input: 2.00, output: 12.00, cachedInput: 0.20}
    deepseek-v4-pro:
      provider: openrouter
      id: deepseek/deepseek-v4-pro
      routing: relaxed-dev   # dev only — no real user data; prod uses the strict pin
      pricing: {input: 0.435, output: 0.87, cachedInput: 0}
  lanes:
    trainer:  {model: gemini-flash, thinking: medium}
    eyes:     {model: gemini-flash}
    clips:    {model: gemini-flash}
    research: {model: gemini-flash}
  mock: {enabled: false, delayMs: 20}
budgets: {trainerDailyUsdPerUser: 3, globalDailyUsd: 0, killSwitchFile: null}
auth: {devLogin: true, allowedEmailsFile: null, adminEmails: []}
legal:
  controllerName: Jan Przykładowy
  controllerContact: kontakt@example.test
  controllerLocation: City, Country
photos: {maxBytesPerUser: 0}
research: {maxDistinctPerUserDay: 5, youtubeDailyUnitBudget: 8000}
push: {vapidPublicKey: null, vapidSubject: null}
chat: {durableTurns: false, turnMaxMs: 300000}
jobs: {runnerPollMs: 2000}
log: {level: debug}
```

- [ ] **Step 3: Write `config/app.prod.yaml`** (current prod host values; legal/admin/push carry `FILL-AT-CUTOVER` comments — values live in the prod host `.env` today and are inserted during the prod-cutover step, NOT invented here):

```yaml
# PRODUCTION config (https://coach.example.com). Reviewed changes only —
# swapping the trainer is a one-line edit to lanes.trainer below + deploy.
# Secrets stay in the prod host .env. Fields marked FILL-AT-CUTOVER are copied from
# the prod host .env when CONFIG_FILE goes live (phase-4 cutover; see docs/deploy.md).
llm:
  routingPolicies:
    # GDPR region pin for health data: non-empty `only` is load-bearing.
    us-eu-pinned: {only: [together, novita], data_collection: deny, allow_fallbacks: true}
  models:
    deepseek-v4-pro:
      provider: openrouter
      id: deepseek/deepseek-v4-pro
      routing: us-eu-pinned
      pricing: {input: 0.435, output: 0.87, cachedInput: 0}
    glm-5.2:
      provider: openrouter
      id: z-ai/glm-5.2
      routing: us-eu-pinned
      pricing: {input: 0.60, output: 2.20, cachedInput: 0.11}
    gemini-flash:
      provider: gemini
      id: gemini-3.5-flash
      pricing: {input: 1.50, output: 9.00, cachedInput: 0.15}
    gemini-pro:
      provider: gemini
      id: gemini-3.1-pro-preview
      pricing: {input: 2.00, output: 12.00, cachedInput: 0.20}
  lanes:
    trainer:    {model: deepseek-v4-pro, thinking: high}
    compaction: {model: glm-5.2}
    eyes:       {model: gemini-flash}
    clips:      {model: gemini-flash}
    research:   {model: gemini-flash}
  mock: {enabled: false}
budgets:
  trainerDailyUsdPerUser: 3
  globalDailyUsd: 30
  killSwitchFile: /data/kill-switch
auth:
  devLogin: false
  allowedEmailsFile: /data/allowed-emails.txt
  adminEmails: []            # FILL-AT-CUTOVER from prod host .env ADMIN_EMAILS
legal:
  controllerName: null       # FILL-AT-CUTOVER from prod host .env LEGAL_CONTROLLER_NAME
  controllerContact: null    # FILL-AT-CUTOVER
  controllerLocation: null   # FILL-AT-CUTOVER
photos: {maxBytesPerUser: 1073741824}
research: {maxDistinctPerUserDay: 5, youtubeDailyUnitBudget: 8000}
push:
  vapidPublicKey: null       # FILL-AT-CUTOVER from prod host .env VAPID_PUBLIC_KEY
  vapidSubject: null         # FILL-AT-CUTOVER
chat: {durableTurns: true, turnMaxMs: 300000}
jobs: {runnerPollMs: 2000}
log: {level: info}
```

(GLM 5.2 pricing above must be verified by the implementer against openrouter.ai/models before commit; adjust if it differs, and note the verification date in a YAML comment.)

- [ ] **Step 4: Write `config/app.e2e.yaml`** (mirrors `scripts/e2e.ts` appEnv today: mock on, durable turns on, dev login on, fixed admin email, fixed VAPID test public key + subject copied verbatim from `scripts/e2e.ts`; `allowedEmailsFile: null`; `log: {level: warn}`; trainer/eyes/clips/research all `gemini-flash` since the mock intercepts).
- [ ] **Step 5: Write `scripts/validate-config.ts`** — loads each of the three files with `loadConfig(path)`, prints `OK <file>` or the error, exits 1 on any failure; runs `validateRequiredSecrets` on the file named by `CONFIG_FILE` (if set) and prints missing names as WARNINGS (scripts run outside the deploy env, so secrets absence is not fatal here). Also WARN when `app.prod.yaml` has null `legal.*` or `push.*` fields (cutover reminder).
- [ ] **Step 6: Run the test file + script; verify green** (`pnpm test -- tests/server/config/files.test.ts` and `pnpm config:validate`)
- [ ] **Step 7: Commit** — `config: committed dev/prod/e2e YAML files + validate-config script`

---

### Task 4: Port the LLM registry to config lanes

**Files:**
- Modify: `src/server/llm/registry.ts` (full rewrite of selection logic; keep exported names `Lane`, `getProvider`, `isCompactionEnabled`, `getTrainerThinkingLevel`)
- Test: `tests/server/llm/registry.test.ts` (rewrite from env-driven to config-driven via `__setConfigForTests` + `testConfig`)

**Interfaces:**
- Consumes: `getConfig`, `__setConfigForTests`, `AppConfig` (Task 2); `testConfig` helper.
- Produces: `getProvider(lane?: Lane)` with UNCHANGED external signature (`Lane = 'sensitive' | 'nonpersonal' | 'compaction'` — loop callers don't change). Internal mapping: `sensitive`→`lanes.trainer`, `compaction`→`lanes.compaction` (throws if absent), `nonpersonal`→`lanes.nonpersonal ?? lanes.trainer`. `getTrainerThinkingLevel()` returns `lanes.trainer.thinking ?? 'medium'`. `isCompactionEnabled()` = `mock.enabled || lanes.compaction !== undefined`. NEW export `resolveLane(lane: Lane): { model: CatalogModel & { key: string }; thinking: ThinkingLevel }` is NOT needed — keep the module's private helpers private.

Key implementation notes (replaces the env plumbing wholesale):
- Mock: `if (getConfig().llm.mock.enabled) return mockProvider(<trainer model id>)`.
- openrouter: `openrouterProvider({ apiKey: requireSecret('OPENROUTER_API_KEY'), modelId: model.id, baseURL: model.baseURL ?? DEFAULT_OPENROUTER_BASE_URL, appUrl: cfg.llm.openrouter?.appUrl, appTitle: cfg.llm.openrouter?.appTitle, ...(model.routing ? { providerRouting: cfg.llm.routingPolicies[model.routing] } : {}) })`. The old `sensitiveProviderRouting()` JSON-env parser and `OPENROUTER_PROVIDER_ROUTING` are DELETED — the schema already guarantees pinned routing on sensitive lanes.
- xai: `xaiProvider({ apiKey: requireSecret('XAI_API_KEY'), modelId: model.id, baseURL: model.baseURL ?? DEFAULT_XAI_BASE_URL })`.
- gemini: `geminiProvider(model.id)`.
- `requireSecret(name)` throws `\`${name} is required by the configured LLM lanes\`` when unset (runtime backstop; boot check in Task 9 catches it earlier).
- DELETE the import of `MODEL_ID, THINKING_LEVEL` from `@/server/llm/gemini` (Task 5 removes those exports; registry must not depend on them).

- [ ] **Step 1: Rewrite `tests/server/llm/registry.test.ts`** — config-driven: mock lane routing (mock.enabled → mockProvider), provider selection per lane, nonpersonal fallback to trainer, compaction absent → `getProvider('compaction')` throws + `isCompactionEnabled()` false, missing API-key secret throws with the env name, `providerRouting` passed to openrouterProvider only when the model has `routing`, thinking-level default `medium`. Keep the existing test-file structure (it stubs provider factories with `vi.mock('@/server/llm/providers/openrouter', ...)` etc. — check the current file first and preserve that stubbing approach). Use `__setConfigForTests(testConfig({...}))` in `beforeEach`, clear in `afterEach`; still set/delete `OPENROUTER_API_KEY`/`XAI_API_KEY` env in tests (they stay env).
- [ ] **Step 2: Verify new tests fail against old registry**
- [ ] **Step 3: Rewrite `src/server/llm/registry.ts`** per notes above
- [ ] **Step 4: Run registry tests → pass; `pnpm exec tsc --noEmit`** (expect OTHER files still green — nothing else imported the deleted env logic)
- [ ] **Step 5: Full `pnpm test`** — fix any collateral (e.g. tests that set `LLM_MOCK=true` and then hit the registry: `tests/server/agent/tools/web-search.test.ts`, `tests/server/clips/files-api.test.ts` — these keep working until Task 5/7 migrate those call sites; if a loop/chat test constructed providers via env, port it to `__setConfigForTests`)
- [ ] **Step 6: Commit** — `llm: registry reads model catalog + lanes from YAML config`

---

### Task 5: Port gemini.ts eyes/models + cost.ts pricing + their consumers

**Files:**
- Modify: `src/server/llm/gemini.ts` — replace module-load constants with call-time functions reading config:
  - DELETE exports `MODEL_ID`, `PRO_MODEL_ID`, `PHOTO_DESCRIBER_MODEL`, `CLIP_ANALYZER_MODEL`, `THINKING_LEVEL`, and the local 4-level `ThinkingLevel` type (import the 5-level one from `@/server/llm/provider` where needed).
  - ADD `export function eyesModelId(): string` (`lanes.eyes` → model id), `clipsModelId(): string`, `researchModelId(): string`, `researchProModelId(): string` — the last returns the catalog id of `gemini-pro` if present else `researchModelId()`; check actual `PRO_MODEL_ID` usage sites first (`grep -rn "PRO_MODEL_ID" src/ tests/`) and shape accordingly.
  - `generateAgentStream` checks `getConfig().llm.mock.enabled` instead of `LLM_MOCK`.
  - `GEMINI_API_KEY` module-load read stays (it's a secret, env is correct) but move client construction lazy if trivial; otherwise leave as-is.
- Modify consumers (from inventory): `src/server/photos/describe.ts:3,43,74`, `src/server/clips/watch.ts:3,52,91,155`, `src/server/agent/tools/photos.ts:6,62`, `src/app/api/chat/route.ts:33`, plus every `MODEL_ID`/`PRO_MODEL_ID` importer found by grep (research tool, web-search, etc.).
- Modify: `src/server/llm/cost.ts` — `estimateCostUsd` resolves pricing from the config catalog: build `Record<modelId, pricing>` from `Object.values(getConfig().llm.models)` at call time; unknown model → keep the current hardcoded gemini-3.5-flash-rate fallback AND `log.warn({ model }, 'no pricing in config; using fallback rate')` once per model id (module-level `Set`). DELETE the `PRICE_PER_MTOK` rows that now live in YAML; keep the fallback constant.
- Modify: `src/server/llm/gemini-mock.ts:555` + `src/server/llm/providers/mock.ts:441` — `LLM_MOCK_DELAY_MS` → `getConfig().llm.mock.delayMs` (via `tryGetConfig()` fallback 20 if simpler in the mock).
- Modify: `src/server/agent/tools/web-search.ts:42`, `src/server/clips/files-api.ts:26,63`, `src/server/video/youtube-search.ts:69` — `LLM_MOCK` reads → `getConfig().llm.mock.enabled`.
- Test: update the mock surface in the 13 files that `vi.mock('@/server/llm/gemini', ...)` (inventory list: chat-turn, clips/refine, clips/analyze, agent/tools/photos, photos/describe, ui/chat/toolLabels, agent/tools/web-fetch, notifications/copy, agent/tools/research, agent/tools/web-search, clips/watch, clips/files-api, llm/providers/gemini) — mocks export the new FUNCTION names (e.g. `eyesModelId: () => 'gemini-3.5-flash'`). Update `tests/server/llm/clip-mock.test.ts` + `tests/server/llm/providers/mock.test.ts` (delayMs via config), `tests/server/llm/cost.test.ts` if present (pricing via `__setConfigForTests`).

**Interfaces:**
- Consumes: `getConfig`/`tryGetConfig` (Task 2), lanes from Task 1 schema.
- Produces: `eyesModelId()`, `clipsModelId()`, `researchModelId()`, `researchProModelId()` in `@/server/llm/gemini`; `estimateCostUsd(model, inTok, outTok, cachedInTok?)` signature UNCHANGED.

- [ ] **Step 1: Grep the full consumer surface** (`grep -rn "MODEL_ID\|PHOTO_DESCRIBER_MODEL\|CLIP_ANALYZER_MODEL\|THINKING_LEVEL\|LLM_MOCK" src/ tests/ --include='*.ts*' | grep -v node_modules`) and list every touch point before editing.
- [ ] **Step 2: Test-first on cost.ts** — add/extend a cost test: pricing comes from config catalog (set via `__setConfigForTests`), unknown model falls back + warns.
- [ ] **Step 3: Implement all edits above**
- [ ] **Step 4: `pnpm test` full suite → green; `pnpm exec tsc --noEmit` → clean**
- [ ] **Step 5: Commit** — `llm: eyes/clips/research models + pricing from config catalog`

---

### Task 6: Budgets, kill switch, durable-turns flag, job timings

**Files:**
- Modify: `src/server/llm/budget.ts` — `trainerDailyBudgetUsd()` → `getConfig().budgets.trainerDailyUsdPerUser`; `globalDailyBudgetUsd()` → `budgets.globalDailyUsd`. Exported names/signatures unchanged; env parsing deleted.
- Modify: `src/server/llm/killswitch.ts:33` — `killSwitchPath()` → `getConfig().budgets.killSwitchFile` (already `string | null`).
- Modify: `src/server/flags.ts:15` — `durableChatTurnsEnabled()` → `getConfig().chat.durableTurns`.
- Modify: `src/server/jobs/constants.ts:31` — replace the module-load IIFE: `export function turnMaxMs(): number { return getConfig().chat.turnMaxMs; }` and `export function pendingMaxMs(): number { return 2 * turnMaxMs(); }`; DELETE `TURN_MAX_MS`/`PENDING_MAX_MS` constants; update every importer (`grep -rn "TURN_MAX_MS\|PENDING_MAX_MS" src/ tests/`).
- Modify: `src/server/jobs/runner.ts:320` — `POLL_INTERVAL_MS` module constant → call-time `getConfig().jobs.runnerPollMs` at its use site(s).
- Test: rewrite `tests/server/llm/budget.test.ts` (env mutations → `__setConfigForTests(testConfig({ budgets: {...} }))`), `tests/server/llm/killswitch.test.ts` (killSwitchFile via config), `tests/app/api/chat-ack.test.ts` (DURABLE_CHAT_TURNS → config), plus any test touching `TURN_MAX_MS`.

**Interfaces:**
- Consumes: Task 2 exports. Produces: `turnMaxMs()`, `pendingMaxMs()` function forms (runner/recover/chat-turn callers must switch to calls).

- [ ] **Step 1: Rewrite the affected tests first (config-driven), verify they fail**
- [ ] **Step 2: Implement the five file edits + importer updates**
- [ ] **Step 3: Full `pnpm test` + `pnpm exec tsc --noEmit` → green**
- [ ] **Step 4: Commit** — `config: budgets, kill switch, durable turns, job timings from YAML`

---

### Task 7: Photos cap, research caps, YouTube budget, web push

**Files:**
- Modify: `src/server/photos/validate.ts:8` — cap from `getConfig().photos.maxBytesPerUser`.
- Modify: `src/server/exercises/trigger.ts:19` — `getConfig().research.maxDistinctPerUserDay`.
- Modify: `src/server/video/youtube-search.ts:43,61,69,71` — unit budget from `getConfig().research.youtubeDailyUnitBudget`; `YOUTUBE_API_KEY` stays env (secret); the `LLM_MOCK` read at :69 was already ported in Task 5 — verify, don't double-port.
- Modify: `src/server/notifications/webpush.ts:5,11-13,22-24` — `vapidPublicKey`/`vapidSubject` from `getConfig().push.*`; `VAPID_PRIVATE_KEY` stays env. Presence gate = all three present.
- Test: `tests/app/api/photos-routes.test.ts` (PHOTO_MAX_BYTES_PER_USER env → config), `tests/server/notifications/webpush.test.ts` (public/subject via config, private via env), plus research/trigger + youtube-search tests if they exist (grep first).

- [ ] **Step 1: Rewrite affected tests (config-driven), verify fail**
- [ ] **Step 2: Implement edits**
- [ ] **Step 3: Full `pnpm test` + tsc → green**
- [ ] **Step 4: Commit** — `config: photos/research/youtube/push settings from YAML`

---

### Task 8: Long tail — admin, allowlist, dev-login gates, legal, log level

**Files:**
- Modify: `src/server/admin.ts:6` — `isAdmin()` compares against `getConfig().auth.adminEmails` (lowercased).
- Modify: `src/server/allowlist.ts:15,116` — allowlist file path from `getConfig().auth.allowedEmailsFile`. PRESERVE the fail-closed semantics: null path in production = deny all; null in dev = allow all. The mtime hot-reload of the FILE CONTENTS is untouched (the path comes from config, the emails stay hot).
- Modify: every `AUTH_DEV_LOGIN` gate (`grep -rn "AUTH_DEV_LOGIN" src/` — inventory: `src/app/api/dev/{notify,preamble,seed-chat-video,seed-goal,seed-plan-item}/route.ts` plus the dev login route itself and any middleware matcher references) — gate on `getConfig().auth.devLogin`.
- Modify: `src/server/legal.ts:32-34` — `getControllerIdentity()` from `getConfig().legal.*` (null semantics preserved: null renders "[nie skonfigurowano]").
- Modify: `src/server/log.ts:4` — `level: tryGetConfig()?.log.level ?? (existing NODE_ENV fallback)`. `tryGetConfig` is the null-safe accessor precisely so the logger never throws at import time; do NOT use `getConfig()` here.
- Test: `tests/app/dev-notify-route.test.ts` (AUTH_DEV_LOGIN → config) + admin/allowlist/legal tests (grep for files testing these modules and port their env mutations to `__setConfigForTests`).

- [ ] **Step 1: Grep all touch points; rewrite affected tests config-driven, verify fail**
- [ ] **Step 2: Implement edits**
- [ ] **Step 3: Full `pnpm test` + tsc → green**
- [ ] **Step 4: Commit** — `config: auth gates, admin, legal identity, log level from YAML`

---

### Task 9: Boot fail-fast, e2e harness, compose/Dockerfile plumbing, env template shrink, docs

**Files:**
- Modify: `src/instrumentation.ts` — at the top of `register()` (after the two Next guards): `const { getConfig, validateRequiredSecrets, configFilePath } = await import('@/server/config');` then `const cfg = getConfig();` (throws → container refuses to start), `const missing = validateRequiredSecrets(cfg); if (missing.length) throw new Error(...)`; log `config loaded from ${configFilePath()}` via pino.
- Modify: `scripts/e2e.ts` — appEnv: add `CONFIG_FILE: 'config/app.e2e.yaml'`; REMOVE `LLM_MOCK`, `DURABLE_CHAT_TURNS`, `AUTH_DEV_LOGIN`, `ADMIN_EMAILS`, `VAPID_PUBLIC_KEY`, `VAPID_SUBJECT` (now in YAML; keep `VAPID_PRIVATE_KEY`, `AUTH_SECRET`, `AUTH_TRUST_HOST`, `DATABASE_URL`, `DATA_ROOT`, `NEXT_DIST_DIR`); keep the `delete AUTH_ALLOWED_EMAILS_FILE` line only if the var still exists anywhere (it shouldn't — grep). Update any e2e helper reading `E2E_ADMIN_EMAIL` to match the YAML value.
- Modify: `compose.dev.yml` — app `environment:` add `CONFIG_FILE: config/app.dev.yaml`.
- Modify: `compose.prod.yml` — app `environment:` add `CONFIG_FILE: config/app.prod.yaml`; REMOVE now-YAML pins `AUTH_ALLOWED_EMAILS_FILE`, `AUTH_DEV_LOGIN`, `LLM_MOCK` (keep `NODE_ENV`, `DATABASE_URL`, `AUTH_URL`, `AUTH_TRUST_HOST`, `DATA_ROOT`).
- Modify: `Dockerfile` — runner stage: `COPY --from=builder /app/config ./config` (standalone output does NOT trace runtime `readFileSync` files; without this the prod container has no YAML). Verify the builder stage actually has `config/` (it COPYs the repo — check).
- Modify: `.env.example` — shrink to: header comment pointing at `config/` + `CONFIG_FILE`, `DATABASE_URL`, `AUTH_SECRET`, `AUTH_GOOGLE_ID/SECRET`, `AUTH_TRUST_HOST`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY`, `XAI_API_KEY`, `YOUTUBE_API_KEY`, `VAPID_PRIVATE_KEY`. Remember the gotcha: `git add -f .env.example`.
- Modify: `scripts/eval-models.ts:385` — print the model under test from `tryGetConfig()` instead of env (display-only).
- Modify: `docs/deploy.md` — new section: config files, CONFIG_FILE, the phase-4 cutover checklist (fill FILL-AT-CUTOVER fields from prod host .env, shrink prod host .env to secrets, `docker compose up -d app`).
- Modify: `CLAUDE.md` — update Stack/Testing/Gotchas sections: YAML config, CONFIG_FILE, `__setConfigForTests` test pattern, removed env vars.
- Test: e2e smoke — `pnpm test:e2e` must pass (this is the real verification that the YAML plumbing works end-to-end).

- [ ] **Step 1: Implement instrumentation + e2e.ts + compose + Dockerfile + .env.example edits**
- [ ] **Step 2: `pnpm test` + `pnpm exec tsc --noEmit` + `pnpm lint` → green**
- [ ] **Step 3: `pnpm build` → succeeds (catches the standalone/instrumentation path)**
- [ ] **Step 4: `pnpm test:e2e` → green (Docker required)**
- [ ] **Step 5: Grep for stragglers**: `grep -rn "process\.env\.\(LLM_\|OPENROUTER_\|XAI_MODEL\|TRAINER_\|GLOBAL_DAILY\|PHOTO_MAX\|RESEARCH_MAX\|YOUTUBE_DAILY\|VAPID_PUBLIC\|VAPID_SUBJECT\|ADMIN_EMAILS\|AUTH_DEV_LOGIN\|AUTH_ALLOWED\|LEGAL_\|DURABLE_\|TURN_MAX\|JOB_RUNNER\|GEMINI_MODEL\|GEMINI_PRO\|GEMINI_THINKING\|PHOTO_DESCRIBER\|CLIP_ANALYZER\|LOG_LEVEL\|LLM_KILL\)" src/ scripts/` → only intentional survivors (secrets; standalone scripts like xai-smoke).
- [ ] **Step 6: Update docs (deploy.md, CLAUDE.md), commit** — `infra: CONFIG_FILE plumbing (boot fail-fast, e2e, compose, Dockerfile) + env template shrink`

---

## Out of scope (explicitly)

- **Phase-4 prod cutover** (prod host .env shrink + deploy): user-gated, done after this branch merges; the deploy itself needs the user's timing confirmation.
- Hot-reload of YAML; admin UI for config; base+overlay merging (spec non-goals).

## Self-review notes (already applied)

- Spec deviation, deliberate: `AUTH_TRUST_HOST` stays in env (Auth.js reads it directly from `process.env`; a YAML copy would be dead config). Spec's `auth.trustHost` field is dropped.
- Spec deviation, deliberate: prod `legal.*`/`push.*`/`adminEmails` ship as FILL-AT-CUTOVER nulls — their live values exist only in the prod host `.env`, and inventing them in a committed file would be wrong. `validate-config` warns on them.
- `DATA_ROOT` stays env (bootstrap path baked into the Docker image, dynamic in e2e).
- Spec's `lanes.eyes/clips` split kept; `research` lane added because `MODEL_ID`/`PRO_MODEL_ID` consumers (research/web-search) need a config home — matches spec intent ("Gemini pro model becomes a catalog entry referenced where used").
