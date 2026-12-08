// Provider-neutral LLM contract. Pure module: types + the pure toJsonSchema
// converter only. No imports from @google/genai or any runtime deps — every
// adapter (gemini, openrouter, mock) and the agent loop depend on this.

export type ThinkingLevel = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';

// Structural, Gemini-like tool schema as authored in the tool files (Type.OBJECT, …).
// toJsonSchema below lowers it to JSON Schema for OpenAI-compatible providers.
export type ToolParameters = {
  // Optional because tool files annotate their consts as @google/genai `Schema`,
  // whose `type?: Type` is optional; assigning Schema -> ToolParameters needs this.
  // toJsonSchema treats a missing type as 'object'.
  type?: string;
  description?: string;
  properties?: Record<string, ToolParameters>;
  items?: ToolParameters;
  required?: string[];
  enum?: string[];
  nullable?: boolean;
  // Array length bounds. The @google/genai `Schema` types these as STRINGS (e.g. '1'),
  // so accept string|number and coerce to a JSON-Schema number in toJsonSchema.
  // Carries a Zod `.min(N)`/`.max(N)` array constraint to the model so it doesn't
  // satisfy "present" with an empty `[]` that the Zod validator then rejects.
  minItems?: string | number;
  maxItems?: string | number;
};

export type LlmTextPart = { type: 'text'; text: string };
// argsMalformed distinguishes "the model sent a call whose arguments string failed to parse"
// (a REAL call whose payload was lost — e.g. truncated mid-stream) from a genuinely argless
// call: both surface as args {}, but the loop must never treat a malformed call as a
// redundant duplicate it can silently skip.
export type LlmToolCall = { id: string; name: string; args: Record<string, unknown>; argsMalformed?: boolean };

export type LlmMessage =
  | { role: 'user'; parts: LlmTextPart[] } // preamble, user turns, tool-result turns
  | { role: 'assistant'; text: string; toolCalls: LlmToolCall[]; providerState?: unknown }
  | { role: 'tool'; toolCallId: string; name: string; result: unknown };

export type LlmAssistantMessage = Extract<LlmMessage, { role: 'assistant' }>;

export type NeutralTool = { name: string; description: string; parameters: ToolParameters };

export type LlmStreamEvent =
  | { type: 'text'; delta: string }
  | { type: 'thinking'; delta: string } // currently dropped by the loop
  // Tool-call ARGUMENT tokens are flowing (the final reply is send_user_message args, so
  // this is the only signal during the longest phase of a turn). No content — pure liveness.
  | { type: 'tool_delta'; name?: string }
  | { type: 'citation'; uri: string; title?: string }
  | { type: 'usage'; inTokens: number; outTokens: number; cachedInTokens: number; costUsd?: number }
  | { type: 'turn'; assistant: LlmAssistantMessage }; // FINAL event

export interface LlmProvider {
  readonly name: string; // 'gemini' | 'openrouter' | 'mock' — for logging/selection
  readonly modelId: string; // concrete model id, recorded in llm_calls.model
  streamTurn(req: {
    system: string;
    messages: LlmMessage[];
    tools: NeutralTool[];
    thinking: ThinkingLevel;
    // The TURN_MAX_MS watchdog's AbortSignal (B2). Adapters thread it into the underlying
    // request (Gemini: config.abortSignal) so a timed-out turn stops the in-flight LLM call
    // instead of leaving a zombie request burning tokens. Optional — non-runner callers omit it.
    signal?: AbortSignal;
  }): AsyncIterable<LlmStreamEvent>;
}

export function toJsonSchema(p: ToolParameters): Record<string, unknown> {
  const lc = String(p.type ?? 'object').toLowerCase();
  const out: Record<string, unknown> = {
    type: p.nullable ? [lc, 'null'] : lc,
  };
  if (p.description !== undefined) out.description = p.description;
  if (p.enum !== undefined) out.enum = p.enum;
  if (p.required !== undefined) out.required = p.required;
  // Array length bounds: coerce the Gemini string form ('1') to a JSON-Schema number.
  if (p.minItems !== undefined) out.minItems = Number(p.minItems);
  if (p.maxItems !== undefined) out.maxItems = Number(p.maxItems);
  if (p.items !== undefined) out.items = toJsonSchema(p.items);
  if (p.properties !== undefined) {
    out.properties = Object.fromEntries(
      Object.entries(p.properties).map(([k, v]) => [k, toJsonSchema(v)]),
    );
  }
  return out;
}
