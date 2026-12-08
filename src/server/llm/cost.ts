import { db } from '@/server/db/client';
import { llmCalls } from '@/server/db/schema';
import { tryGetConfig } from '@/server/config';
import { log } from '@/server/log';
import type { LlmSource } from '@/lib/llm-sources';

export type { LlmSource };

type Pricing = { input: number; output: number; cachedInput: number };

// Fallback rate for a model id absent from the config catalog: the gemini-3.5-flash
// paid-tier rate (input $1.50 / output $9.00 / cached $0.15 per Mtok). Keeps spend
// tracking non-zero (and cost recording from ever throwing) when a model slips the
// catalog; the warn below flags it so the catalog can be updated.
const FALLBACK_PRICING: Pricing = { input: 1.5, output: 9.0, cachedInput: 0.15 };

// One warn per unknown model id (spend recording runs on every call).
const warnedModels = new Set<string>();

// Resolve per-Mtok pricing for a model id from the config catalog (keyed by each
// model's `id`). Uses tryGetConfig so cost recording never throws for lack of config.
function pricingFor(model: string): Pricing {
  const cfg = tryGetConfig();
  if (cfg) {
    for (const m of Object.values(cfg.llm.models)) {
      if (m.id === model) return m.pricing;
    }
  }
  if (!warnedModels.has(model)) {
    warnedModels.add(model);
    log.warn({ model }, 'no pricing in config; using fallback rate');
  }
  return FALLBACK_PRICING;
}

export function estimateCostUsd(
  model: string,
  inTok: number,
  outTok: number,
  cachedInTok = 0,
): number {
  const p = pricingFor(model);
  // cachedInTok is a subset of inTok; the cached portion gets the discounted rate.
  const freshIn = Math.max(0, inTok - cachedInTok);
  return (freshIn * p.input + cachedInTok * p.cachedInput + outTok * p.output) / 1_000_000;
}

export async function recordLlmCall(args: {
  userId: string | null;
  model: string;
  inTokens: number;
  outTokens: number;
  cachedInTokens?: number;
  costUsd?: number;
  source: LlmSource;
}): Promise<void> {
  const cachedIn = args.cachedInTokens ?? 0;
  // When the provider reports a real, positive cost (e.g. OpenRouter), record it
  // verbatim; otherwise estimate from our per-Mtok rate table. A zero/negative
  // reported cost (OpenRouter sometimes streams cost:0) falls back to the estimate
  // so spend tracking + the daily budget guard stay accurate.
  const cost = args.costUsd != null && args.costUsd > 0
    ? args.costUsd
    : estimateCostUsd(args.model, args.inTokens, args.outTokens, cachedIn);
  await db.insert(llmCalls).values({
    userId: args.userId,
    model: args.model,
    inTokens: args.inTokens,
    outTokens: args.outTokens,
    cacheReadTokens: cachedIn,
    cacheCreationTokens: 0, // Gemini implicit cache has no separate creation cost
    costUsd: cost.toFixed(4),
    source: args.source,
  });
}
