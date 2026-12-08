// @vitest-environment node
// Node env matches the repo's server-suite convention. The provider factories are
// stubbed (below) so no real OpenAI/Gemini client is constructed — the registry's
// only job under test is lane→model→provider selection from the validated config.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// Stub the four provider factories so we can assert on the args the registry passes
// (modelId, baseURL, providerRouting, app headers) without building real clients.
const { openrouterProvider, xaiProvider, geminiProvider, mockProvider } = vi.hoisted(() => ({
  openrouterProvider: vi.fn((opts: Record<string, unknown>) => ({
    name: 'openrouter',
    modelId: opts.modelId,
    __opts: opts,
  })),
  xaiProvider: vi.fn((opts: Record<string, unknown>) => ({
    name: 'xai',
    modelId: opts.modelId,
    __opts: opts,
  })),
  geminiProvider: vi.fn((modelId: string) => ({ name: 'gemini', modelId })),
  mockProvider: vi.fn((modelId: string) => ({ name: 'mock', modelId })),
}));

vi.mock('@/server/llm/providers/openrouter', () => ({ openrouterProvider }));
vi.mock('@/server/llm/providers/xai', () => ({ xaiProvider }));
vi.mock('@/server/llm/providers/gemini', () => ({ geminiProvider }));
vi.mock('@/server/llm/providers/mock', () => ({ mockProvider }));

import {
  getProvider,
  getTrainerThinkingLevel,
  isCompactionEnabled,
} from '@/server/llm/registry';
import { __setConfigForTests } from '@/server/config';
import { testConfig } from '../../helpers/config';

// Secrets stay in env even under the config port; snapshot the two the registry reads.
const TOUCHED = ['OPENROUTER_API_KEY', 'XAI_API_KEY'] as const;
const ORIGINAL: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const k of TOUCHED) {
    ORIGINAL[k] = process.env[k];
    delete process.env[k];
  }
  openrouterProvider.mockClear();
  xaiProvider.mockClear();
  geminiProvider.mockClear();
  mockProvider.mockClear();
});
afterEach(() => {
  __setConfigForTests(null);
  for (const k of TOUCHED) {
    const v = ORIGINAL[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

// A non-mock base with real-provider lanes wired up. testConfig deep-merges, so each
// test only overrides what it needs.
const noMock = () => ({ llm: { mock: { enabled: false } } });

describe('getProvider — mock lane', () => {
  it('returns the mock provider (with the trainer model id) whenever mock is enabled', () => {
    __setConfigForTests(testConfig()); // base testConfig has mock ENABLED
    const p = getProvider();
    expect(p.name).toBe('mock');
    expect(p.modelId).toBe('gemini-3.5-flash'); // trainer lane's catalog model id
    expect(mockProvider).toHaveBeenCalledWith('gemini-3.5-flash');
  });

  it('mock wins for every lane, even a compaction lane that is not configured', () => {
    __setConfigForTests(testConfig()); // mock enabled, no compaction lane
    expect(getProvider('compaction').name).toBe('mock');
    expect(getProvider('nonpersonal').name).toBe('mock');
  });
});

describe('getProvider — gemini lane', () => {
  it('builds a gemini provider from the catalog model id', () => {
    __setConfigForTests(testConfig(noMock())); // trainer → gemini-flash
    const p = getProvider();
    expect(p.name).toBe('gemini');
    expect(p.modelId).toBe('gemini-3.5-flash');
    expect(geminiProvider).toHaveBeenCalledWith('gemini-3.5-flash');
  });
});

describe('getProvider — openrouter lane', () => {
  it('passes the catalog model id + routing policy verbatim to the factory', () => {
    process.env.OPENROUTER_API_KEY = 'sk-test';
    __setConfigForTests(
      testConfig({ llm: { mock: { enabled: false }, lanes: { trainer: { model: 'openrouter-test' } } } }),
    );
    const p = getProvider();
    expect(p.name).toBe('openrouter');
    expect(p.modelId).toBe('deepseek/deepseek-v4-pro');
    const opts = openrouterProvider.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(opts.apiKey).toBe('sk-test');
    expect(opts.modelId).toBe('deepseek/deepseek-v4-pro');
    expect(opts.baseURL).toBe('https://openrouter.ai/api/v1');
    // The routing policy object is the config's named policy, forwarded verbatim.
    expect(opts.providerRouting).toEqual({
      only: ['together', 'novita'],
      data_collection: 'deny',
      allow_fallbacks: true,
    });
  });

  it('omits providerRouting when the catalog model has no routing policy', () => {
    process.env.OPENROUTER_API_KEY = 'sk-test';
    // A routing-less openrouter model on the (non-sensitive) nonpersonal lane. testConfig
    // does not re-validate, so this combination is allowed for the test.
    __setConfigForTests(
      testConfig({
        llm: {
          mock: { enabled: false },
          models: {
            'openrouter-nr': { provider: 'openrouter', id: 'deepseek/deepseek-v4-flash', pricing: { input: 0, output: 0, cachedInput: 0 } },
          },
          lanes: { nonpersonal: { model: 'openrouter-nr' } },
        },
      }),
    );
    const p = getProvider('nonpersonal');
    expect(p.name).toBe('openrouter');
    expect(p.modelId).toBe('deepseek/deepseek-v4-flash');
    const opts = openrouterProvider.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(opts).not.toHaveProperty('providerRouting');
  });

  it('uses a catalog baseURL override when the model sets one', () => {
    process.env.OPENROUTER_API_KEY = 'sk-test';
    __setConfigForTests(
      testConfig({
        llm: {
          mock: { enabled: false },
          models: {
            'openrouter-test': { baseURL: 'https://gateway.example.test/v1' },
          },
          lanes: { trainer: { model: 'openrouter-test' } },
        },
      }),
    );
    getProvider();
    const opts = openrouterProvider.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(opts.baseURL).toBe('https://gateway.example.test/v1');
  });

  it('throws instead of silently dropping the pin when a routing name has no policy', () => {
    process.env.OPENROUTER_API_KEY = 'sk-test';
    // Unreachable via the validated loader (schema rejects dangling routing names);
    // belt-and-suspenders for the GDPR-load-bearing path.
    __setConfigForTests(
      testConfig({
        llm: {
          mock: { enabled: false },
          routingPolicies: {},
          models: { 'openrouter-test': { routing: 'ghost-policy' } },
          lanes: { trainer: { model: 'openrouter-test' } },
        },
      }),
    );
    expect(() => getProvider()).toThrow(/ghost-policy/);
  });

  it('forwards openrouter app headers from config when present', () => {
    process.env.OPENROUTER_API_KEY = 'sk-test';
    __setConfigForTests(
      testConfig({
        llm: {
          mock: { enabled: false },
          lanes: { trainer: { model: 'openrouter-test' } },
          openrouter: { appUrl: 'https://app.test', appTitle: 'Fitness' },
        },
      }),
    );
    getProvider();
    const opts = openrouterProvider.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(opts.appUrl).toBe('https://app.test');
    expect(opts.appTitle).toBe('Fitness');
  });

  it('throws naming OPENROUTER_API_KEY when the secret is missing', () => {
    __setConfigForTests(
      testConfig({ llm: { mock: { enabled: false }, lanes: { trainer: { model: 'openrouter-test' } } } }),
    );
    expect(() => getProvider()).toThrow(/OPENROUTER_API_KEY/);
  });
});

describe('getProvider — xai lane', () => {
  const xaiCfg = () =>
    testConfig({
      llm: {
        mock: { enabled: false },
        models: {
          'xai-test': { provider: 'xai', id: 'grok-4.5', pricing: { input: 0, output: 0, cachedInput: 0 } },
        },
        lanes: { trainer: { model: 'xai-test' } },
      },
    });

  it('builds an xai provider with the catalog model id + default base URL', () => {
    process.env.XAI_API_KEY = 'xai-k';
    __setConfigForTests(xaiCfg());
    const p = getProvider();
    expect(p.name).toBe('xai');
    expect(p.modelId).toBe('grok-4.5');
    const opts = xaiProvider.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(opts.apiKey).toBe('xai-k');
    expect(opts.baseURL).toBe('https://api.x.ai/v1');
  });

  it('throws naming XAI_API_KEY when the secret is missing', () => {
    __setConfigForTests(xaiCfg());
    expect(() => getProvider()).toThrow(/XAI_API_KEY/);
  });
});

describe('getProvider — nonpersonal lane', () => {
  it('falls back to the trainer lane when nonpersonal is not configured', () => {
    __setConfigForTests(testConfig(noMock())); // no nonpersonal lane; trainer → gemini-flash
    const p = getProvider('nonpersonal');
    expect(p.name).toBe('gemini');
    expect(p.modelId).toBe('gemini-3.5-flash');
  });

  it('uses the nonpersonal lane model when configured, leaving sensitive on the trainer model', () => {
    process.env.OPENROUTER_API_KEY = 'sk-test';
    __setConfigForTests(
      testConfig({
        llm: {
          mock: { enabled: false },
          models: {
            'openrouter-cheap': { provider: 'openrouter', id: 'deepseek/deepseek-v4-flash', pricing: { input: 0, output: 0, cachedInput: 0 } },
          },
          lanes: { trainer: { model: 'openrouter-test' }, nonpersonal: { model: 'openrouter-cheap' } },
        },
      }),
    );
    expect(getProvider('nonpersonal').modelId).toBe('deepseek/deepseek-v4-flash');
    expect(getProvider('sensitive').modelId).toBe('deepseek/deepseek-v4-pro');
    expect(getProvider().modelId).toBe('deepseek/deepseek-v4-pro'); // default = sensitive
  });
});

describe('getProvider — compaction lane', () => {
  it('throws when the compaction lane is not configured (mock off)', () => {
    __setConfigForTests(testConfig(noMock()));
    expect(() => getProvider('compaction')).toThrow(/compaction/i);
  });

  it('builds a provider from the compaction lane model when configured', () => {
    process.env.OPENROUTER_API_KEY = 'sk-test';
    __setConfigForTests(
      testConfig({
        llm: {
          mock: { enabled: false },
          models: {
            'openrouter-compact': { provider: 'openrouter', id: 'z-ai/glm-5.2', routing: 'us-eu-pinned', pricing: { input: 0, output: 0, cachedInput: 0 } },
          },
          lanes: { compaction: { model: 'openrouter-compact' } },
        },
      }),
    );
    const p = getProvider('compaction');
    expect(p.name).toBe('openrouter');
    expect(p.modelId).toBe('z-ai/glm-5.2');
  });
});

describe('isCompactionEnabled', () => {
  it('is true under the mock regardless of a configured compaction lane', () => {
    __setConfigForTests(testConfig()); // mock enabled, no compaction lane
    expect(isCompactionEnabled()).toBe(true);
  });

  it('is false when mock is off and no compaction lane is configured', () => {
    __setConfigForTests(testConfig(noMock()));
    expect(isCompactionEnabled()).toBe(false);
  });

  it('is true when a compaction lane is configured (mock off)', () => {
    __setConfigForTests(
      testConfig({ llm: { mock: { enabled: false }, lanes: { compaction: { model: 'gemini-flash' } } } }),
    );
    expect(isCompactionEnabled()).toBe(true);
  });
});

describe('getTrainerThinkingLevel', () => {
  it('defaults to medium when the trainer lane sets no thinking level', () => {
    __setConfigForTests(testConfig()); // base trainer lane has no thinking
    expect(getTrainerThinkingLevel()).toBe('medium');
  });

  it('returns the trainer lane thinking level when set', () => {
    for (const lvl of ['minimal', 'low', 'medium', 'high', 'xhigh'] as const) {
      __setConfigForTests(testConfig({ llm: { lanes: { trainer: { thinking: lvl } } } }));
      expect(getTrainerThinkingLevel()).toBe(lvl);
    }
  });
});
