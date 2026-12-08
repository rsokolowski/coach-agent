import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  configFilePath,
  getConfig,
  loadConfig,
  tryGetConfig,
  validateRequiredSecrets,
  __setConfigForTests,
} from '@/server/config';
import { testConfig } from '../../helpers/config';

const VALID_YAML = `
llm:
  routingPolicies:
    us-eu-pinned:
      only: [together, novita]
      data_collection: deny
      allow_fallbacks: true
  models:
    deepseek-v4-pro:
      provider: openrouter
      id: deepseek/deepseek-v4-pro
      routing: us-eu-pinned
      pricing: { input: 0.435, output: 0.87, cachedInput: 0 }
    gemini-flash:
      provider: gemini
      id: gemini-3.5-flash
      pricing: { input: 1.5, output: 9.0, cachedInput: 0.15 }
  lanes:
    trainer: { model: deepseek-v4-pro, thinking: high }
    eyes: { model: gemini-flash }
    clips: { model: gemini-flash }
    research: { model: gemini-flash }
  mock:
    enabled: false
budgets: {}
`;

let dir: string;

function writeCfg(name: string, body: string): string {
  const p = join(dir, name);
  writeFileSync(p, body, 'utf8');
  return p;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cfg-'));
  vi.stubEnv('CONFIG_FILE', '');
  __setConfigForTests(null);
});

afterEach(() => {
  __setConfigForTests(null);
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

describe('loadConfig', () => {
  it('parses a valid YAML file', () => {
    const p = writeCfg('ok.yaml', VALID_YAML);
    const cfg = loadConfig(p);
    expect(cfg.llm.lanes.trainer.model).toBe('deepseek-v4-pro');
    expect(cfg.budgets.trainerDailyUsdPerUser).toBe(3); // default applied
  });

  it('throws with the file path when the YAML is syntactically invalid', () => {
    const p = writeCfg('bad.yaml', 'llm: [unclosed\n  : :');
    expect(() => loadConfig(p)).toThrow(/Invalid YAML/);
    expect(() => loadConfig(p)).toThrow(p);
  });

  it('throws with the file path when the config is schema-invalid', () => {
    const p = writeCfg('schema.yaml', 'llm:\n  models: {}\n  lanes: {}\n');
    expect(() => loadConfig(p)).toThrow(p);
  });

  it('throws with a readable path when the file is missing', () => {
    const p = join(dir, 'nope.yaml');
    expect(() => loadConfig(p)).toThrow(p);
  });
});

describe('getConfig / caching', () => {
  it('caches: mutating the file after the first read yields the same object', () => {
    const p = writeCfg('cache.yaml', VALID_YAML);
    vi.stubEnv('CONFIG_FILE', p);
    const first = getConfig();
    writeFileSync(p, VALID_YAML.replace('deepseek-v4-pro, thinking: high', 'gemini-flash'), 'utf8');
    const second = getConfig();
    expect(second).toBe(first);
    expect(second.llm.lanes.trainer.model).toBe('deepseek-v4-pro');
  });
});

describe('__setConfigForTests', () => {
  it('overrides getConfig and clearing restores file-loading', () => {
    const p = writeCfg('restore.yaml', VALID_YAML);
    vi.stubEnv('CONFIG_FILE', p);
    const override = testConfig();
    __setConfigForTests(override);
    expect(getConfig()).toBe(override);
    __setConfigForTests(null);
    expect(getConfig().llm.lanes.trainer.model).toBe('deepseek-v4-pro');
  });
});

describe('tryGetConfig', () => {
  it('returns null instead of throwing on a bad file', () => {
    vi.stubEnv('CONFIG_FILE', join(dir, 'missing.yaml'));
    expect(tryGetConfig()).toBeNull();
  });

  it('returns the override when set', () => {
    const override = testConfig();
    __setConfigForTests(override);
    expect(tryGetConfig()).toBe(override);
  });
});

describe('configFilePath', () => {
  it('honors CONFIG_FILE resolved against cwd', () => {
    vi.stubEnv('CONFIG_FILE', 'config/some.yaml');
    expect(configFilePath()).toBe(join(process.cwd(), 'config/some.yaml'));
  });

  it('falls back to config/app.dev.yaml outside production', () => {
    vi.stubEnv('CONFIG_FILE', '');
    vi.stubEnv('NODE_ENV', 'development');
    expect(configFilePath()).toBe(join(process.cwd(), 'config/app.dev.yaml'));
  });

  it('throws in production when CONFIG_FILE is unset', () => {
    vi.stubEnv('CONFIG_FILE', '');
    vi.stubEnv('NODE_ENV', 'production');
    expect(() => configFilePath()).toThrow(/CONFIG_FILE/);
  });
});

describe('validateRequiredSecrets', () => {
  const secretKeys = ['GEMINI_API_KEY', 'OPENROUTER_API_KEY', 'XAI_API_KEY'];
  let savedSecrets: Record<string, string | undefined>;

  beforeEach(() => {
    savedSecrets = {};
    for (const k of secretKeys) {
      savedSecrets[k] = process.env[k];
      delete process.env[k];
    }
  });

  afterEach(() => {
    for (const k of secretKeys) {
      if (savedSecrets[k] === undefined) delete process.env[k];
      else process.env[k] = savedSecrets[k];
    }
  });

  it('returns [] when mock is enabled regardless of missing secrets', () => {
    const cfg = testConfig(); // mock enabled by default
    expect(validateRequiredSecrets(cfg)).toEqual([]);
  });

  it('flags a missing OPENROUTER_API_KEY when a lane uses an openrouter model and mock is off', () => {
    const cfg = testConfig({
      llm: {
        mock: { enabled: false },
        lanes: { trainer: { model: 'openrouter-test' } },
      },
    });
    const missing = validateRequiredSecrets(cfg);
    expect(missing).toContain('OPENROUTER_API_KEY');
    expect(missing).toContain('GEMINI_API_KEY');
  });

  it('does not flag a provider whose secret is present', () => {
    process.env.GEMINI_API_KEY = 'x';
    const cfg = testConfig({ llm: { mock: { enabled: false } } });
    expect(validateRequiredSecrets(cfg)).toEqual([]);
  });
});
