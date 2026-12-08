// Manual live validation of the native xAI provider. NOT part of pnpm test.
//   XAI_API_KEY=... pnpm exec tsx scripts/xai-smoke.ts [modelId]
// Default model grok-4.3: grok-4.5 is EU-geoblocked until ~mid-July 2026.
// Validates: (1) streaming text, (2) tool round-trip with encrypted-reasoning replay,
// (3) implicit cache hit on the second request, (4) usage mapping.
import { xaiProvider } from '@/server/llm/providers/xai';
import type { LlmMessage, LlmStreamEvent } from '@/server/llm/provider';

const apiKey = process.env.XAI_API_KEY;
if (!apiKey) {
  console.error('XAI_API_KEY is required');
  process.exit(1);
}
const modelId = process.argv[2] ?? 'grok-4.3';
const provider = xaiProvider({
  apiKey,
  baseURL: process.env.XAI_BASE_URL ?? 'https://api.x.ai/v1',
  modelId,
});

// Large stable prefix so the second request can hit xAI's implicit prefix cache.
const SYSTEM =
  'You are a terse assistant. Answer in one word unless a tool is required. ' +
  Array.from({ length: 300 }, (_, i) => `Rule ${i}: always be consistent and honest in every answer you give.`).join(' ');

const TOOLS = [
  {
    name: 'log_session',
    description: 'Log a training session',
    parameters: {
      type: 'OBJECT',
      properties: {
        exercise: { type: 'STRING' },
        sets: { type: 'NUMBER' },
        reps: { type: 'NUMBER' },
      },
      required: ['exercise', 'sets', 'reps'],
    },
  },
];

async function runTurn(messages: LlmMessage[], label: string) {
  const events: LlmStreamEvent[] = [];
  for await (const ev of provider.streamTurn({ system: SYSTEM, messages, tools: TOOLS, thinking: 'low' })) {
    events.push(ev);
  }
  const usage = events.find((e) => e.type === 'usage');
  const turn = events.at(-1);
  if (turn?.type !== 'turn') throw new Error(`${label}: no terminal turn event`);
  console.log(`\n=== ${label} ===`);
  console.log('usage:', JSON.stringify(usage));
  console.log('text:', JSON.stringify(turn.assistant.text.slice(0, 120)));
  console.log('toolCalls:', JSON.stringify(turn.assistant.toolCalls));
  const ps = turn.assistant.providerState as { output?: { type?: string; encrypted_content?: unknown }[] };
  console.log(
    'providerState items:',
    (ps.output ?? []).map((o) => `${o.type}${o.encrypted_content ? '(encrypted)' : ''}`).join(', '),
  );
  return { events, turn, usage };
}

async function main() {
  // 1) Plain streaming + cold cache.
  const r1 = await runTurn([{ role: 'user', parts: [{ type: 'text', text: 'Name one recovery marker.' }] }], 'turn 1: plain');

  // 2) Tool call requested...
  const r2 = await runTurn(
    [{ role: 'user', parts: [{ type: 'text', text: 'Log 3 sets of 5 pull-ups using the tool.' }] }],
    'turn 2: tool call',
  );
  const call = r2.turn.assistant.toolCalls[0];
  if (!call) throw new Error('turn 2: expected a tool call');

  // 3) ...then the round-trip: replay the assistant turn (with its encrypted reasoning
  // in providerState) + the tool result. This exercises the exact multi-turn path the
  // agent loop uses.
  const r3 = await runTurn(
    [
      { role: 'user', parts: [{ type: 'text', text: 'Log 3 sets of 5 pull-ups using the tool.' }] },
      r2.turn.assistant,
      { role: 'tool', toolCallId: call.id, name: call.name, result: { ok: true, id: 42 } },
    ],
    'turn 3: tool result round-trip (encrypted reasoning replayed)',
  );
  if (r3.turn.assistant.text.length === 0 && r3.turn.assistant.toolCalls.length === 0) {
    throw new Error('turn 3: empty response after tool round-trip');
  }

  // 4) Cache check: same big prefix as turn 1, different question.
  const r4 = await runTurn([{ role: 'user', parts: [{ type: 'text', text: 'Name one progression method.' }] }], 'turn 4: cache probe');
  const u1 = r1.usage;
  const u4 = r4.usage;
  if (u4?.type === 'usage' && u1?.type === 'usage') {
    console.log(`\ncache: turn1 cached=${u1.cachedInTokens}, turn4 cached=${u4.cachedInTokens} of ${u4.inTokens}`);
    if (u4.cachedInTokens === 0) console.warn('WARN: no cache hit on turn 4 (may need a retry — implicit caches can lag)');
  }

  console.log('\nSMOKE OK');
}

main().catch((err) => {
  console.error('SMOKE FAILED:', err);
  process.exit(1);
});
