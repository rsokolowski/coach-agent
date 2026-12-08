// Provider selection for the trainer loop. Reads the validated app config at CALL
// time (via getConfig, which is cached) so it stays testable and hot-swappable. The
// loop's switchover calls getProvider() once per turn; constructing a provider is
// cheap (no network — the openrouter adapter only builds a local OpenAI client).
//
// Model catalog + lanes live in YAML config (see src/server/config/schema.ts). The
// schema already guarantees region-pinned routing on the sensitive lanes (trainer,
// compaction), so this module no longer parses/validates routing from env — it just
// forwards the named policy verbatim. Only the two provider API-key secrets stay in
// env (OPENROUTER_API_KEY, XAI_API_KEY); GEMINI_API_KEY is consumed by the gemini
// provider factory itself.

import { geminiProvider } from '@/server/llm/providers/gemini';
import { openrouterProvider } from '@/server/llm/providers/openrouter';
import { xaiProvider } from '@/server/llm/providers/xai';
import { mockProvider } from '@/server/llm/providers/mock';
import type { LlmProvider, ThinkingLevel } from '@/server/llm/provider';
import { getConfig, type AppConfig } from '@/server/config';

const DEFAULT_OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1';
const DEFAULT_XAI_BASE_URL = 'https://api.x.ai/v1';

// 'sensitive' (default) = the trainer/health path → the `trainer` config lane.
// 'nonpersonal' = a cheap lane for NON-personal data (exercise research) → the
//   `nonpersonal` config lane, falling back to `trainer` when unset.
// 'compaction' = the workbook-compaction rewrite (health data) → the `compaction`
//   config lane (throws if absent).
export type Lane = 'sensitive' | 'nonpersonal' | 'compaction';

type ConfigLane = AppConfig['llm']['lanes']['trainer'];
type CatalogModel = AppConfig['llm']['models'][string];

// The two provider secrets that stay in env. The runtime backstop throws with the env
// name; the boot-time secret check (Task 9) catches a misconfiguration earlier.
function requireSecret(name: string): string {
  const v = process.env[name]?.trim();
  if (!v) throw new Error(`${name} is required by the configured LLM lanes`);
  return v;
}

function resolveConfigLane(cfg: AppConfig, lane: Lane): ConfigLane {
  const lanes = cfg.llm.lanes;
  if (lane === 'compaction') {
    if (!lanes.compaction) {
      throw new Error('compaction lane is not configured (llm.lanes.compaction is absent)');
    }
    return lanes.compaction;
  }
  if (lane === 'nonpersonal') return lanes.nonpersonal ?? lanes.trainer;
  return lanes.trainer;
}

// noUncheckedIndexedAccess: the catalog lookup is typed as possibly-undefined even
// though the config schema validates that every lane points at a real model. Throw a
// clear error on the impossible miss rather than non-null asserting.
function resolveModel(cfg: AppConfig, lane: ConfigLane): CatalogModel {
  const model = cfg.llm.models[lane.model];
  if (!model) {
    throw new Error(`LLM lane references unknown model "${lane.model}" (not in llm.models)`);
  }
  return model;
}

export function getProvider(lane: Lane = 'sensitive'): LlmProvider {
  const cfg = getConfig();

  // Mock wins over everything: e2e and offline dev enable the mock and must never
  // reach a real provider regardless of lane. Uses the trainer lane's model id so the
  // mock's cost bookkeeping matches the real trainer, and so an unconfigured lane
  // (e.g. compaction) still resolves under the mock.
  if (cfg.llm.mock.enabled) {
    return mockProvider(resolveModel(cfg, cfg.llm.lanes.trainer).id);
  }

  const model = resolveModel(cfg, resolveConfigLane(cfg, lane));

  switch (model.provider) {
    case 'gemini':
      return geminiProvider(model.id);
    case 'openrouter': {
      // Region pin: forwarded verbatim from the named policy. The schema guarantees a
      // routing policy exists on sensitive lanes and that a referenced name resolves;
      // the explicit throw is belt-and-suspenders for this GDPR-load-bearing path —
      // silently dropping the pin would route health data to unpinned hosts.
      let providerRouting: object | undefined;
      if (model.routing) {
        providerRouting = cfg.llm.routingPolicies[model.routing];
        if (!providerRouting) {
          throw new Error(`routing policy "${model.routing}" not found in llm.routingPolicies`);
        }
      }
      return openrouterProvider({
        apiKey: requireSecret('OPENROUTER_API_KEY'),
        modelId: model.id,
        baseURL: model.baseURL ?? DEFAULT_OPENROUTER_BASE_URL,
        appUrl: cfg.llm.openrouter?.appUrl,
        appTitle: cfg.llm.openrouter?.appTitle,
        ...(providerRouting ? { providerRouting } : {}),
      });
    }
    case 'xai':
      // No routing pin: single first-party vendor. Privacy posture lives in the
      // provider itself (store:false on every request) — see the design spec.
      return xaiProvider({
        apiKey: requireSecret('XAI_API_KEY'),
        modelId: model.id,
        baseURL: model.baseURL ?? DEFAULT_XAI_BASE_URL,
      });
  }
}

// Whether a compaction job can actually run: always under the mock, otherwise only
// when a compaction lane is configured (else the job would fail-fast in getProvider).
export function isCompactionEnabled(): boolean {
  const cfg = getConfig();
  return cfg.llm.mock.enabled || cfg.llm.lanes.compaction !== undefined;
}

export function getTrainerThinkingLevel(): ThinkingLevel {
  return getConfig().llm.lanes.trainer.thinking ?? 'medium';
}
