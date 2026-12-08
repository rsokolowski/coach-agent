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
    chat: { turnMaxMs: 300000 },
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
    (c.llm.models as Record<string, unknown>)['cheap'] = { provider: 'openrouter', id: 'deepseek/deepseek-v4-flash',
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
  it('rejects the retired chat.durableTurns key (strict)', () => {
    const c = validConfig();
    (c.chat as Record<string, unknown>).durableTurns = true;
    expect(appConfigSchema.safeParse(c).success).toBe(false);
  });
  it('applies defaults: mock, budgets, log level', () => {
    const c = validConfig() as Record<string, unknown>;
    delete c.log;
    delete c.budgets;
    delete (c as { llm: { mock?: unknown } }).llm.mock;
    const r = appConfigSchema.parse(c);
    expect(r.log.level).toBe('info');
    expect(r.llm.mock).toEqual({ enabled: false, delayMs: 20 });
    expect(r.budgets).toEqual({ trainerDailyUsdPerUser: 3, globalDailyUsd: 0, killSwitchFile: null });
  });
});
