import OpenAI from 'openai';
import { log } from '@/server/log';
import {
  toJsonSchema,
  type LlmMessage,
  type LlmProvider,
  type LlmStreamEvent,
  type LlmToolCall,
  type NeutralTool,
  type ThinkingLevel,
} from '@/server/llm/provider';
import { parseToolArgs } from '@/server/llm/tool-args';

// Raw OpenAI tool_call shape, persisted in providerState so the assistant turn
// can be replayed verbatim on the next round-trip.
type RawToolCall = { id: string; type: 'function'; function: { name: string; arguments: string } };

// Translate neutral messages into OpenAI chat messages. The system instruction is
// prepended by the caller; assistant turns replay their providerState verbatim so
// tool_calls round-trip faithfully.
function toOpenAiMessages(system: string, messages: LlmMessage[], cacheSystem: boolean): unknown[] {
  // Anthropic: wrap the system prompt as a content-part array carrying a cache_control breakpoint,
  // so the static tools+system prefix caches across turns. Non-Anthropic: plain string (unchanged).
  const systemContent = cacheSystem
    ? [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }]
    : system;
  const out: unknown[] = [{ role: 'system', content: systemContent }];
  for (const msg of messages) {
    if (msg.role === 'user') {
      out.push({ role: 'user', content: msg.parts.map((p) => p.text).join('\n') });
    } else if (msg.role === 'assistant') {
      const ps = msg.providerState as { content?: string; tool_calls?: RawToolCall[] } | undefined;
      out.push({
        role: 'assistant',
        content: ps?.content ?? msg.text ?? '',
        ...(ps?.tool_calls ? { tool_calls: ps.tool_calls } : {}),
      });
    } else {
      out.push({ role: 'tool', tool_call_id: msg.toolCallId, content: JSON.stringify(msg.result) });
    }
  }
  return out;
}

function toOpenAiTools(tools: NeutralTool[]): unknown[] {
  return tools.map((t) => ({
    type: 'function',
    function: { name: t.name, description: t.description, parameters: toJsonSchema(t.parameters) },
  }));
}

// Minimal structural views of the streamed chunk shape we depend on. The SDK's
// own delta types omit OpenRouter extras (reasoning, cost), so we read defensively.
type StreamDelta = {
  content?: string | null;
  reasoning?: unknown;
  reasoning_details?: unknown;
  tool_calls?: {
    index: number;
    id?: string;
    function?: { name?: string; arguments?: string };
  }[];
};
type StreamUsage = {
  prompt_tokens?: number;
  completion_tokens?: number;
  cost?: number;
  prompt_tokens_details?: { cached_tokens?: number };
};
type StreamChunk = { choices?: { delta?: StreamDelta }[]; usage?: StreamUsage };

// Anthropic prompt caching (OpenRouter): an EXPLICIT cache_control breakpoint on the system block.
// Anthropic caching is OPT-IN — unlike the implicit prefix caching DeepSeek gets on the US/EU hosts,
// an Anthropic trainer otherwise pays full input price every turn. We put the breakpoint on the
// system prompt (not the top-level "automatic" mode, which anchors at the END of the message array):
// our large static prefix is [tool schemas + the ~12k-token system prompt], and it sits BEFORE the
// per-turn dynamic preamble message (today's date, [OTHER_GOALS], plan state) + the [Teraz] line.
// A breakpoint on the system block pins a reusable checkpoint right after that static prefix, so
// tools+system (~30k tok) are re-read at 0.1x on every subsequent turn; the tail-anchored automatic
// breakpoint could only ever hit within a single turn's tool round-trip (measured). Gated to
// Anthropic models: explicit per-block cache_control is an Anthropic-family feature, and a
// non-Anthropic model (DeepSeek in prod) must keep a plain-string system content — byte-identical.
function isAnthropicModel(modelId: string): boolean {
  return modelId.startsWith('anthropic/') || modelId.includes('claude');
}

export function openrouterProvider(opts: {
  apiKey: string;
  baseURL: string;
  modelId: string;
  appUrl?: string;
  appTitle?: string;
  // OpenRouter `provider` routing policy (only/data_collection/allow_fallbacks/…).
  // For the sensitive (trainer) lane this pins health data to a US/EU no-training
  // (`data_collection:'deny'`) allow-list; the `only` list is the load-bearing region
  // guard. Omitted on the cheap nonpersonal lane, which may use any host. See the policy
  // and the deliberate no-ZDR (caching) trade-off in registry.ts.
  providerRouting?: object;
}): LlmProvider {
  const client = new OpenAI({
    apiKey: opts.apiKey,
    baseURL: opts.baseURL,
    defaultHeaders: {
      ...(opts.appUrl ? { 'HTTP-Referer': opts.appUrl } : {}),
      ...(opts.appTitle ? { 'X-Title': opts.appTitle } : {}),
    },
  });
  const modelId = opts.modelId;

  async function* streamTurn(req: {
    system: string;
    messages: LlmMessage[];
    tools: NeutralTool[];
    thinking: ThinkingLevel;
    // The TURN_MAX_MS watchdog's AbortSignal (B2). Threaded into create()'s RequestOptions
    // below so a timed-out turn cancels the in-flight request instead of leaving a zombie call
    // that keeps burning tokens and runs tools past the deadline (the empty-bubble incident).
    signal?: AbortSignal;
  }): AsyncIterable<LlmStreamEvent> {
    const messages = toOpenAiMessages(req.system, req.messages, isAnthropicModel(modelId));
    const tools = req.tools.length > 0 ? toOpenAiTools(req.tools) : undefined;

    // The SDK's create() params don't type the `reasoning` object (an OpenRouter
    // extension), so build the body and cast. Sending `reasoning_effort` too would
    // 400 — we only send `reasoning`.
    const body = {
      model: modelId,
      messages,
      ...(tools ? { tools } : {}),
      stream: true,
      stream_options: { include_usage: true },
      reasoning: { effort: req.thinking, exclude: true },
      ...(opts.providerRouting ? { provider: opts.providerRouting } : {}),
    };
    const stream = (await client.chat.completions.create(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      body as any,
      req.signal ? { signal: req.signal } : undefined,
    )) as unknown as AsyncIterable<StreamChunk>;

    let collectedText = '';
    // index -> accumulated tool call. Order preserved by insertion.
    const calls = new Map<number, { id: string; name: string; args: string }>();
    let usageEvent: Extract<LlmStreamEvent, { type: 'usage' }> | null = null;

    for await (const chunk of stream) {
      const delta = chunk.choices?.[0]?.delta;
      if (delta) {
        if (typeof delta.content === 'string' && delta.content.length > 0) {
          collectedText += delta.content;
          yield { type: 'text', delta: delta.content };
        }
        const reasoning = delta.reasoning_details ?? delta.reasoning;
        if (reasoning !== undefined && reasoning !== null) {
          yield {
            type: 'thinking',
            delta: typeof reasoning === 'string' ? reasoning : JSON.stringify(reasoning),
          };
        }
        if (delta.tool_calls) {
          for (const tc of delta.tool_calls) {
            const entry = calls.get(tc.index) ?? { id: '', name: '', args: '' };
            if (tc.id) entry.id = tc.id;
            if (tc.function?.name) entry.name = tc.function.name;
            if (tc.function?.arguments) entry.args += tc.function.arguments;
            calls.set(tc.index, entry);
            yield { type: 'tool_delta', ...(entry.name ? { name: entry.name } : {}) };
          }
        }
      }
      if (chunk.usage) {
        const u = chunk.usage;
        // OpenRouter sometimes streams cost as 0 (a present number, not null), which
        // would otherwise be recorded verbatim as $0. Treat any non-positive cost as
        // "no usable cost" so cost.ts cleanly falls back to a token-based estimate.
        if (u.cost == null || u.cost <= 0) {
          log.warn({ model: modelId }, 'OpenRouter usage lacks cost; spend will fall back to a token-based estimate');
        }
        usageEvent = {
          type: 'usage',
          inTokens: u.prompt_tokens ?? 0,
          outTokens: u.completion_tokens ?? 0,
          cachedInTokens: u.prompt_tokens_details?.cached_tokens ?? 0,
          costUsd: typeof u.cost === 'number' && u.cost > 0 ? u.cost : undefined,
        };
      }
    }

    if (usageEvent) yield usageEvent;

    const ordered = [...calls.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v);
    const toolCalls: LlmToolCall[] = ordered.map((c) => {
      const parsed = parseToolArgs(c.args, c.name, modelId);
      return {
        id: c.id,
        name: c.name,
        args: parsed.args,
        ...(parsed.malformed ? { argsMalformed: true } : {}),
      };
    });
    const rawToolCalls: RawToolCall[] = ordered.map((c) => ({
      id: c.id,
      type: 'function',
      function: { name: c.name, arguments: c.args },
    }));

    yield {
      type: 'turn',
      assistant: {
        role: 'assistant',
        text: collectedText,
        toolCalls,
        providerState: { content: collectedText, tool_calls: rawToolCalls },
      },
    };
  }

  return { name: 'openrouter', modelId, streamTurn };
}
