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
const routingPolicySchema = z.looseObject({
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
        } else if (!Object.hasOwn(llm.routingPolicies, model.routing)) {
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
