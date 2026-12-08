import OpenAI from 'openai';
import { parseToolArgs } from '@/server/llm/tool-args';
import {
  toJsonSchema,
  type LlmMessage,
  type LlmProvider,
  type LlmStreamEvent,
  type LlmToolCall,
  type NeutralTool,
  type ThinkingLevel,
} from '@/server/llm/provider';

// Raw Responses-API output item ('reasoning' | 'message' | 'function_call' | ...),
// persisted verbatim in providerState so the next round-trip replays the encrypted
// reasoning (the whole point of the native client — the OpenRouter path drops it).
type RawOutputItem = { type?: string; [k: string]: unknown };

// Grok reasoning cannot be disabled; our five levels collapse onto xAI's three efforts.
const EFFORT: Record<ThinkingLevel, 'low' | 'medium' | 'high'> = {
  minimal: 'low',
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'high',
};

// Translate neutral messages into Responses-API input items. The system instruction
// rides the top-level `instructions` field (stable prefix for xAI's implicit cache),
// so it is NOT part of this array. Assistant turns replay their providerState output
// items verbatim; turns from another provider (model switch mid-history) degrade to a
// plain assistant message + reconstructed function_call items.
function toXaiInput(messages: LlmMessage[]): unknown[] {
  const out: unknown[] = [];
  for (const msg of messages) {
    if (msg.role === 'user') {
      out.push({ role: 'user', content: msg.parts.map((p) => p.text).join('\n') });
    } else if (msg.role === 'assistant') {
      const ps = msg.providerState as { output?: RawOutputItem[] } | undefined;
      if (Array.isArray(ps?.output) && ps.output.length > 0) {
        out.push(...ps.output);
      } else {
        if (msg.text) out.push({ role: 'assistant', content: msg.text });
        for (const tc of msg.toolCalls) {
          out.push({
            type: 'function_call',
            call_id: tc.id,
            name: tc.name,
            arguments: JSON.stringify(tc.args),
          });
        }
      }
    } else {
      out.push({ type: 'function_call_output', call_id: msg.toolCallId, output: JSON.stringify(msg.result) });
    }
  }
  return out;
}

// Responses-API tool defs are FLAT (name at the top level), unlike chat completions'
// { type, function: {...} } nesting.
function toXaiTools(tools: NeutralTool[]): unknown[] {
  return tools.map((t) => ({
    type: 'function',
    name: t.name,
    description: t.description,
    parameters: toJsonSchema(t.parameters),
  }));
}

// Minimal structural views of the streamed event shapes we depend on.
type StreamEvent = {
  type?: string;
  delta?: string;
  item_id?: string;
  item?: { id?: string; type?: string; name?: string };
  response?: {
    output?: RawOutputItem[];
    usage?: {
      input_tokens?: number;
      output_tokens?: number;
      input_tokens_details?: { cached_tokens?: number };
    };
    error?: { message?: string };
    incomplete_details?: { reason?: string };
  };
};

export function xaiProvider(opts: { apiKey: string; baseURL: string; modelId: string }): LlmProvider {
  const client = new OpenAI({ apiKey: opts.apiKey, baseURL: opts.baseURL });
  const modelId = opts.modelId;

  async function* streamTurn(req: {
    system: string;
    messages: LlmMessage[];
    tools: NeutralTool[];
    thinking: ThinkingLevel;
    signal?: AbortSignal;
  }): AsyncIterable<LlmStreamEvent> {
    const tools = req.tools.length > 0 ? toXaiTools(req.tools) : undefined;

    // store:false is a privacy invariant, not a preference: the API default (true)
    // retains conversations at xAI for 30 days, and this path carries health data.
    // Statelessness also forces include:[reasoning.encrypted_content] so the encrypted
    // reasoning items come back for replay (there is no server-side thread to lean on).
    const body = {
      model: modelId,
      instructions: req.system,
      input: toXaiInput(req.messages),
      ...(tools ? { tools } : {}),
      stream: true,
      store: false,
      include: ['reasoning.encrypted_content'],
      reasoning: { effort: EFFORT[req.thinking] },
    };
    const stream = (await client.responses.create(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      body as any,
      req.signal ? { signal: req.signal } : undefined,
    )) as unknown as AsyncIterable<StreamEvent>;

    let collectedText = '';
    let output: RawOutputItem[] = [];
    let usageEvent: Extract<LlmStreamEvent, { type: 'usage' }> | null = null;
    // function_call item id -> tool name (from output_item.added), so an arguments delta
    // can carry its resolved name.
    const fnNames = new Map<string, string>();

    for await (const ev of stream) {
      switch (ev.type) {
        case 'response.output_text.delta':
          if (ev.delta) {
            collectedText += ev.delta;
            yield { type: 'text', delta: ev.delta };
          }
          break;
        case 'response.reasoning_summary_text.delta':
          if (ev.delta) yield { type: 'thinking', delta: ev.delta };
          break;
        case 'response.output_item.added':
          if (ev.item?.type === 'function_call' && ev.item.id && ev.item.name) fnNames.set(ev.item.id, ev.item.name);
          break;
        case 'response.function_call_arguments.delta': {
          const name = ev.item_id ? fnNames.get(ev.item_id) : undefined;
          yield { type: 'tool_delta', ...(name ? { name } : {}) };
          break;
        }
        case 'response.completed': {
          output = ev.response?.output ?? [];
          const u = ev.response?.usage;
          usageEvent = {
            type: 'usage',
            inTokens: u?.input_tokens ?? 0,
            outTokens: u?.output_tokens ?? 0,
            cachedInTokens: u?.input_tokens_details?.cached_tokens ?? 0,
            costUsd: undefined, // xAI returns no cost; cost.ts estimates from its rate table
          };
          break;
        }
        case 'response.failed':
          throw new Error(`xAI response failed: ${ev.response?.error?.message ?? 'unknown error'}`);
        case 'response.incomplete':
          throw new Error(`xAI response incomplete: ${ev.response?.incomplete_details?.reason ?? 'unknown reason'}`);
        default:
          break; // created/in_progress/output_item.* etc. — the completed event carries everything we need
      }
    }

    if (usageEvent) yield usageEvent;

    const toolCalls: LlmToolCall[] = output
      .filter((item) => item.type === 'function_call')
      .map((item) => {
        const callId = String(item.call_id ?? '');
        const name = String(item.name ?? '');
        const parsed = parseToolArgs(typeof item.arguments === 'string' ? item.arguments : '', name, modelId);
        return {
          id: callId,
          name,
          args: parsed.args,
          ...(parsed.malformed ? { argsMalformed: true } : {}),
        };
      });

    yield {
      type: 'turn',
      assistant: {
        role: 'assistant',
        text: collectedText,
        toolCalls,
        // Only replay-safe state: the raw output items (reasoning w/ encrypted_content,
        // message, function_call). An abnormal end (no response.completed) leaves this
        // empty and the next turn falls back to the plain-message degradation path.
        providerState: { output },
      },
    };
  }

  return { name: 'xai', modelId, streamTurn };
}
