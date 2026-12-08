import {
  ThinkingLevel as SdkThinkingLevel,
  type Content,
  type Part,
  type Schema,
} from '@google/genai';
import { generateAgentStream, researchModelId } from '@/server/llm/gemini';
import type {
  LlmMessage,
  LlmProvider,
  LlmStreamEvent,
  LlmToolCall,
  NeutralTool,
  ThinkingLevel,
} from '@/server/llm/provider';

// Map our lowercase thinking levels to the SDK's ThinkingLevel enum (uppercase).
// The Gemini API expects the enum form; the lowercase form matches Google's public
// docs (ai.google.dev/gemini-api/docs/thinking). Duplicated from loop.ts on purpose —
// the loop's copy is removed in the switchover task.
const THINKING_LEVEL_MAP: Record<ThinkingLevel, SdkThinkingLevel> = {
  minimal: SdkThinkingLevel.MINIMAL,
  low: SdkThinkingLevel.LOW,
  medium: SdkThinkingLevel.MEDIUM,
  high: SdkThinkingLevel.HIGH,
  // Gemini's SDK enum caps at HIGH (no xhigh); clamp the cross-provider max down.
  xhigh: SdkThinkingLevel.HIGH,
};

// Translate neutral messages into Gemini Content[]. Consecutive `tool` messages
// coalesce into a single user turn so all functionResponses ride in one Content,
// matching how Gemini expects multi-call results to be returned.
function toContents(messages: LlmMessage[]): Content[] {
  const contents: Content[] = [];
  let pendingToolParts: Part[] | null = null;

  const flushTools = () => {
    if (pendingToolParts) {
      contents.push({ role: 'user', parts: pendingToolParts });
      pendingToolParts = null;
    }
  };

  for (const msg of messages) {
    if (msg.role === 'tool') {
      // Echo the ORIGINAL tool-call id (empty -> omit). Gemini matches by name when
      // its functionCall carried no id; sending a fabricated id back is rejected.
      (pendingToolParts ??= []).push({
        functionResponse: {
          ...(msg.toolCallId ? { id: msg.toolCallId } : {}),
          name: msg.name,
          response: { result: msg.result },
        },
      });
      continue;
    }
    flushTools();
    if (msg.role === 'user') {
      contents.push({ role: 'user', parts: msg.parts.map((p) => ({ text: p.text })) });
    } else {
      // assistant: replay the raw model parts verbatim when present so thought
      // signatures survive the round-trip; otherwise reconstruct from text.
      const parts = msg.providerState ? (msg.providerState as Part[]) : [{ text: msg.text }];
      contents.push({ role: 'model', parts });
    }
  }
  flushTools();
  return contents;
}

export function geminiProvider(modelId: string = researchModelId()): LlmProvider {
  async function* streamTurn(req: {
    system: string;
    messages: LlmMessage[];
    tools: NeutralTool[];
    thinking: ThinkingLevel;
    signal?: AbortSignal;
  }): AsyncIterable<LlmStreamEvent> {
    const contents = toContents(req.messages);
    const tools =
      req.tools.length > 0
        ? [
            {
              functionDeclarations: req.tools.map((t) => ({
                name: t.name,
                description: t.description,
                parameters: t.parameters as unknown as Schema,
              })),
            },
          ]
        : undefined;

    const stream = await generateAgentStream({
      model: modelId,
      contents,
      config: {
        systemInstruction: req.system,
        ...(tools ? { tools } : {}),
        // includeThoughts streams thought-SUMMARY parts (part.thought) during generation — the
        // only liveness signal Gemini gives for a tool-call-only reply (function calls stream
        // whole, so without thoughts a whole trainer turn produces zero deltas -> no activity).
        thinkingConfig: { thinkingLevel: THINKING_LEVEL_MAP[req.thinking], includeThoughts: true },
        // TURN_MAX_MS watchdog (B2): abort the in-flight request when the turn times out so
        // a zombie stream doesn't keep burning tokens. The SDK accepts config.abortSignal.
        ...(req.signal ? { abortSignal: req.signal } : {}),
      },
    });

    let collectedText = '';
    const toolCalls: LlmToolCall[] = [];
    const accumulatedModelParts: Part[] = [];
    let usage = { promptTokenCount: 0, candidatesTokenCount: 0, cachedContentTokenCount: 0 };

    for await (const chunk of stream as AsyncIterable<{
      candidates?: { content?: { parts?: Part[] } }[];
      usageMetadata?: {
        promptTokenCount?: number;
        candidatesTokenCount?: number;
        cachedContentTokenCount?: number;
      };
    }>) {
      const parts = chunk.candidates?.[0]?.content?.parts ?? [];
      for (let i = 0; i < parts.length; i++) {
        const part = parts[i]!;
        // Keep the raw part for replay (thought signatures must echo back faithfully).
        accumulatedModelParts.push(part);

        if (part.thought) {
          yield { type: 'thinking', delta: part.text ?? '' };
          continue;
        }
        if (part.text) {
          collectedText += part.text;
          yield { type: 'text', delta: part.text };
        }
        if (part.functionCall) {
          const fc = part.functionCall;
          // Empty id marks "Gemini gave no id"; the loop derives a display toolUseId
          // and the functionResponse echo omits the id (matched by name instead).
          toolCalls.push({
            id: fc.id ?? '',
            name: fc.name ?? '',
            args: (fc.args as Record<string, unknown>) ?? {},
          });
        }
      }
      if (chunk.usageMetadata) {
        const um = chunk.usageMetadata;
        usage = {
          promptTokenCount: um.promptTokenCount ?? usage.promptTokenCount,
          candidatesTokenCount: um.candidatesTokenCount ?? usage.candidatesTokenCount,
          cachedContentTokenCount: um.cachedContentTokenCount ?? usage.cachedContentTokenCount,
        };
      }
    }

    yield {
      type: 'usage',
      inTokens: usage.promptTokenCount,
      outTokens: usage.candidatesTokenCount,
      cachedInTokens: usage.cachedContentTokenCount,
    };

    yield {
      type: 'turn',
      assistant: {
        role: 'assistant',
        text: collectedText,
        toolCalls,
        providerState: accumulatedModelParts,
      },
    };
  }

  return { name: 'gemini', modelId, streamTurn };
}
