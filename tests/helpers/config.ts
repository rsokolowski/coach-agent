import { appConfigSchema, type AppConfig } from '@/server/config/schema';

type DeepPartial<T> = T extends object ? { [K in keyof T]?: DeepPartial<T[K]> } : T;

// A fully valid in-memory AppConfig: mock enabled, gemini-flash on every lane, plus one
// openrouter model (`openrouter-test`) with a region-pinned routing policy so registry/
// secret tests have a non-gemini provider to point a lane at.
function baseConfig(): AppConfig {
  return appConfigSchema.parse({
    llm: {
      routingPolicies: {
        'us-eu-pinned': { only: ['together', 'novita'], data_collection: 'deny', allow_fallbacks: true },
      },
      models: {
        'gemini-flash': {
          provider: 'gemini',
          id: 'gemini-3.5-flash',
          pricing: { input: 1.5, output: 9.0, cachedInput: 0.15 },
        },
        'openrouter-test': {
          provider: 'openrouter',
          id: 'deepseek/deepseek-v4-pro',
          routing: 'us-eu-pinned',
          pricing: { input: 0.435, output: 0.87, cachedInput: 0 },
        },
      },
      lanes: {
        trainer: { model: 'gemini-flash' },
        eyes: { model: 'gemini-flash' },
        clips: { model: 'gemini-flash' },
        research: { model: 'gemini-flash' },
      },
      mock: { enabled: true, delayMs: 20 },
    },
    budgets: {},
    auth: {},
    legal: {},
    photos: {},
    research: {},
    push: {},
    chat: {},
    jobs: {},
    log: {},
  });
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

// Plain objects merge key-by-key; arrays, primitives, and null replace wholesale.
function deepMerge(base: unknown, override: unknown): unknown {
  if (!isPlainObject(base) || !isPlainObject(override)) return override;
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(override)) {
    if (v === undefined) continue;
    out[k] = deepMerge(out[k], v);
  }
  return out;
}

// True deep merge into the valid base: overriding one field of a section (or a lane)
// keeps its siblings. Returns a plain AppConfig — NOT re-parsed, so callers can build
// intentionally-invalid combinations for negative tests.
export function testConfig(overrides: DeepPartial<AppConfig> = {}): AppConfig {
  return deepMerge(baseConfig(), overrides) as AppConfig;
}
