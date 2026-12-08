# Explicit `send_user_message` Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the agent's chat reply a deliberate act — it reaches the user only by calling a terminal `send_user_message({ text, form? })` tool; loose prose becomes private thinking, forms become a structured param, and the reasoning/streaming UI is removed.

**Architecture:** In chat (`invocationContext === 'chat'`) the loop fires the `final` event when the model calls `send_user_message` (validated, with the run's collected `videos`/`citations` stapled on); a no-send stop triggers one system-directive re-prompt then a trailing-text fallback. Jobs are unchanged (no `send_user_message` in their tool set; `proactive_chat_message` as today). The `` ```form `` fence (`form.ts`) and the client reasoning path (`liveSegment`/`reasoning`/`message_delta`) are deleted.

**Tech Stack:** Next.js 16 / React 19 / TypeScript strict + `noUncheckedIndexedAccess`; `@google/genai` `Schema` for tool params; `zod` for validation; provider-neutral LLM stack (`provider.ts` → `registry.ts` → `providers/{gemini,mock}.ts`); Vitest 4 + Testing Library; Playwright e2e (Testcontainers + `LLM_MOCK`).

## Global Constraints

- **Polish UI strings only in `messages/pl.json`**; agent-authored Polish (loop/tool messages) stays in code per the localization split.
- **The `final` AgentEvent shape is unchanged**: `{ type:'final', text, form?, citations?, videos?, goalId? }`. Only its *source* changes.
- **`LlmMessage` has exactly three roles** — `user` (`parts`), `assistant` (`text` + `toolCalls`), `tool` (`toolCallId`/`name`/`result`). There is **no `system` role**; the silent-turn nudge is a `user`-role turn whose text is bracketed `[System: …]` (matching how `context.ts` brackets metadata).
- **Chat-only:** `send_user_message` and the terminal/fallback rules apply only when `invocationContext === 'chat'`. Jobs keep `proactive_chat_message`.
- **Server-only code** never imported into client except `import type`.
- **No real LLM/DB/network in unit tests**; mock at the module boundary. Loop tests use the `scriptedProvider` pattern (see `tests/server/agent/loop.test.ts`).
- Run `pnpm exec tsc --noEmit` and `pnpm lint` after each task; remove imports they flag unused.
- `src/server/llm/gemini-mock.ts` is **dead on the live path** (the neutral `providers/mock.ts` supersedes it when `LLM_MOCK=true`) — leave it unchanged; out of scope.

## File structure

- **new** `src/server/agent/tools/send-message.ts` — `sendUserMessageTool` (+ `SendUserMessageInput`/`StructuredFormSchema` Zod).
- `src/server/agent/tools/index.ts` — register the tool.
- `src/server/agent/loop.ts` — chat-mode terminal send + silent-turn; drop `extractStructuredForm`; filter the tool out of job runs.
- **delete** `src/server/agent/form.ts`, `tests/server/agent/form.test.ts`.
- `src/server/llm/providers/mock.ts` — chat replies → `send_user_message` calls.
- `src/app/api/chat/route.ts` — stop forwarding `message_delta`.
- `src/ui/chat/chatClient.ts`, `Message.tsx`, `ChatThread.tsx`, `useChatStream.ts` — remove reasoning/liveSegment/salvage/formPending.
- `src/server/agent/prompts/system.en.md` — reply-via-`send_user_message` contract.
- Tests: `loop.test.ts`, `mock` test, `chatClient.test.ts`, `Message.test.tsx`, `useChatStream.*`, `ChatPanel.test.tsx`, `chat-reconcile.test.ts`, `runner.test.ts`, `e2e/walkthrough.spec.ts`.

---

### Task 1: `send_user_message` tool + structured-form Zod schema

**Files:**
- Create: `src/server/agent/tools/send-message.ts`
- Modify: `src/server/agent/tools/index.ts`
- Test: `tests/server/agent/tools/send-message.test.ts`

**Interfaces:**
- Produces: `sendUserMessageTool: ToolDef` (name `'send_user_message'`); `SendUserMessageInput` (Zod: `{ text: string≥1, form?: StructuredForm }`); `StructuredFormSchema` (Zod for the 7-kind `Question` union). Consumed by Task 2 (loop) and Task 3 (mock).

- [ ] **Step 1: Write the failing test** `tests/server/agent/tools/send-message.test.ts`:

```ts
import { describe, it, expect } from 'vitest';
import { SendUserMessageInput, StructuredFormSchema, sendUserMessageTool } from '@/server/agent/tools/send-message';

describe('SendUserMessageInput', () => {
  it('accepts a plain text message', () => {
    expect(SendUserMessageInput.safeParse({ text: 'Cześć' }).success).toBe(true);
  });
  it('rejects an empty text', () => {
    expect(SendUserMessageInput.safeParse({ text: '' }).success).toBe(false);
  });
  it('accepts a valid single_select form', () => {
    const r = SendUserMessageInput.safeParse({
      text: 'Pytanie:',
      form: { questions: [{ type: 'single_select', key: 'mood', question: 'Jak?', options: [{ value: 'g', label: 'Dobrze' }] }] },
    });
    expect(r.success).toBe(true);
  });
  it('rejects a single_select with no options', () => {
    const r = StructuredFormSchema.safeParse({ questions: [{ type: 'single_select', key: 'm', question: 'q', options: [] }] });
    expect(r.success).toBe(false);
  });
  it('rejects an unknown question type', () => {
    const r = StructuredFormSchema.safeParse({ questions: [{ type: 'slider', key: 'm', question: 'q' }] });
    expect(r.success).toBe(false);
  });
  it('rejects a form with an empty questions array', () => {
    expect(StructuredFormSchema.safeParse({ questions: [] }).success).toBe(false);
  });
  it('accepts every question kind', () => {
    const r = StructuredFormSchema.safeParse({ questions: [
      { type: 'multi_select', key: 'a', question: 'q', options: [{ value: 'x', label: 'X' }], min: 1 },
      { type: 'number', key: 'b', question: 'q', unit: 'kg', min: 0, max: 200, step: 1, default: 80 },
      { type: 'text', key: 'c', question: 'q', placeholder: 'p', multiline: true },
      { type: 'date', key: 'd', question: 'q' },
      { type: 'boolean', key: 'e', question: 'q' },
      { type: 'photo', key: 'f', question: 'q' },
    ] });
    expect(r.success).toBe(true);
  });
  it('is registered as a tool named send_user_message with a required text param', () => {
    expect(sendUserMessageTool.name).toBe('send_user_message');
    expect(sendUserMessageTool.parameters.required).toContain('text');
  });
});
```

- [ ] **Step 2: Run it, verify it fails** — `pnpm test tests/server/agent/tools/send-message.test.ts` → FAIL (module not found).

- [ ] **Step 3: Implement** `src/server/agent/tools/send-message.ts`:

```ts
import { Type, type Schema } from '@google/genai';
import { z } from 'zod';
import type { ToolDef } from '@/server/agent/types';

// Zod validation for the structured `form` param. Stricter than the retired ```form fence
// (which only checked Array.isArray(questions)) — it mirrors the Question union in types.ts.
// The Gemini tool-param Schema below is a permissive superset (the SDK can't express a
// discriminated union); correctness is enforced here, server-side.
const optionSchema = z.object({ value: z.string(), label: z.string(), description: z.string().optional() }).strict();
const QuestionSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('single_select'), key: z.string().min(1), question: z.string().min(1), options: z.array(optionSchema).min(1), note: z.string().optional() }).strict(),
  z.object({ type: z.literal('multi_select'), key: z.string().min(1), question: z.string().min(1), options: z.array(z.object({ value: z.string(), label: z.string() }).strict()).min(1), min: z.number().optional(), max: z.number().optional(), note: z.string().optional() }).strict(),
  z.object({ type: z.literal('number'), key: z.string().min(1), question: z.string().min(1), unit: z.string().optional(), min: z.number().optional(), max: z.number().optional(), step: z.number().optional(), default: z.number().optional(), note: z.string().optional() }).strict(),
  z.object({ type: z.literal('text'), key: z.string().min(1), question: z.string().min(1), placeholder: z.string().optional(), multiline: z.boolean().optional() }).strict(),
  z.object({ type: z.literal('date'), key: z.string().min(1), question: z.string().min(1), note: z.string().optional() }).strict(),
  z.object({ type: z.literal('boolean'), key: z.string().min(1), question: z.string().min(1), note: z.string().optional() }).strict(),
  z.object({ type: z.literal('photo'), key: z.string().min(1), question: z.string().min(1) }).strict(),
]);

export const StructuredFormSchema = z.object({
  prompt: z.string().optional(),
  questions: z.array(QuestionSchema).min(1),
}).strict();

export const SendUserMessageInput = z.object({
  text: z.string().min(1),
  form: StructuredFormSchema.optional(),
}).strict();

// Permissive superset Schema: every question field optional except type/key/question;
// Gemini fills it as structured data, the Zod schema above is the real gate.
const formParam: Schema = {
  type: Type.OBJECT,
  description:
    'Optional structured form to ask the user typed questions. Omit for a plain reply. Each question needs type/key/question; pass `options` for single_select/multi_select.',
  properties: {
    prompt: { type: Type.STRING },
    questions: {
      type: Type.ARRAY,
      minItems: '1',
      items: {
        type: Type.OBJECT,
        properties: {
          type: { type: Type.STRING, enum: ['single_select', 'multi_select', 'number', 'text', 'date', 'boolean', 'photo'] },
          key: { type: Type.STRING },
          question: { type: Type.STRING },
          options: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: { value: { type: Type.STRING }, label: { type: Type.STRING }, description: { type: Type.STRING } },
              required: ['value', 'label'],
            },
          },
          min: { type: Type.NUMBER }, max: { type: Type.NUMBER }, step: { type: Type.NUMBER }, default: { type: Type.NUMBER },
          unit: { type: Type.STRING }, note: { type: Type.STRING }, placeholder: { type: Type.STRING }, multiline: { type: Type.BOOLEAN },
        },
        required: ['type', 'key', 'question'],
      },
    },
  },
};

const parameters: Schema = {
  type: Type.OBJECT,
  description:
    'Send your reply to the user. This is the ONLY way to put a message on the screen — anything you write outside this call is private thinking the user never sees. Calling this ENDS your turn. Pass `form` to ask typed questions.',
  properties: {
    text: { type: Type.STRING, description: 'The reply, Polish markdown. May contain #video:<slug> links for fetched videos.' },
    form: formParam,
  },
  required: ['text'],
};

// The loop intercepts this tool in chat context (it never runs as an ordinary tool —
// a valid call becomes the turn's `final` event). The execute throws as a backstop.
export const sendUserMessageTool: ToolDef = {
  name: 'send_user_message',
  description:
    'Send your reply to the user — the only way to put text on the screen, and it ENDS your turn. Use it once, as your final action. Pass `form` to ask the user typed questions instead of asking in prose.',
  parameters,
  async execute() {
    throw new Error('send_user_message is handled by the agent loop, not executed as a tool');
  },
};
```

- [ ] **Step 4: Register** in `src/server/agent/tools/index.ts`: add `import { sendUserMessageTool } from './send-message';` and add `sendUserMessageTool,` to the `allTools` array (place it just before the `echoTool` test-only entry).

- [ ] **Step 5: Run tests + tsc** — `pnpm test tests/server/agent/tools/send-message.test.ts && pnpm exec tsc --noEmit` → PASS, clean.

- [ ] **Step 6: Commit** — `git add -A && git commit -m "agent: send_user_message tool + structured-form Zod schema"`

---

### Task 2: Loop — chat-mode terminal send, silent-turn re-prompt, job-mode preserved

**Files:**
- Modify: `src/server/agent/loop.ts`
- Delete: `src/server/agent/form.ts`, `tests/server/agent/form.test.ts`
- Test: `tests/server/agent/loop.test.ts` (rewrite the terminal-behavior tests)

**Interfaces:**
- Consumes: `SendUserMessageInput` (Task 1).
- The loop branches on `isChat = (input.invocationContext ?? 'chat') === 'chat'`.

**Behaviour spec (the heart of the change):**
- `const tools = neutralTools().filter((t) => isChat || t.name !== 'send_user_message');` — keep the send tool out of job runs.
- After assembling `toolCalls`:
  - **`toolCalls.length === 0`:**
    - job (`!isChat`): yield `final { text: assistant?.text ?? collectedText, citations?, videos?, goalId }` and return (today's behaviour, minus form extraction).
    - chat, not yet re-prompted: push the nudge `{ role:'user', parts:[{ type:'text', text: SILENT_TURN_NUDGE }] }`, set `reprompted = true`, `continue`.
    - chat, already re-prompted: yield `final { text: assistant?.text ?? collectedText, citations?, videos?, goalId }` and return (trailing-text fallback).
  - **`toolCalls` present:** `messages.push(assistant!)`. Run all **non-send** calls through the existing per-tool block (audit, `collectCitations`/`collectVideos`, failed-signature guard, create_goal refresh). Then, if `isChat` and a `send_user_message` call is present:
    - `SendUserMessageInput.safeParse(args)`: on success → yield `final { text, form, citations?, videos?, goalId }` and return (terminal). On failure → emit `tool_use`+`tool_result {error}` for it, push a `tool` result message, count it toward the failed-signature cap (so endless invalid sends still bail), and `continue` so the model corrects.
- `SILENT_TURN_NUDGE` (Polish, agent-context, bracketed as a system directive): `'[System: Nie wysłałeś jeszcze wiadomości do użytkownika. Odpowiedz teraz, wywołując narzędzie send_user_message — to jedyny sposób, w jaki Twoja odpowiedź trafia na ekran.]'`

- [ ] **Step 1: Delete the obsolete form path.**

```bash
git rm src/server/agent/form.ts tests/server/agent/form.test.ts
```

- [ ] **Step 2: Rewrite the loop's terminal-behavior tests** in `tests/server/agent/loop.test.ts`. Add `send_user_message` to the `toolFixtures` (so `toolByName` resolves it — its execute won't run, but the mock catalog needs the name): append to the `vi.hoisted` fixtures array:

```ts
  { name: 'send_user_message', description: 'send', parameters: { type: 'OBJECT' }, execute: async () => ({ ok: true }) },
```

Delete the test `extracts a form from the final text` (the fence is gone). Replace the test `streams text deltas and yields final with text` and add new ones. Use the existing `scriptedProvider`/`turn`/`usage`/`collect` helpers:

```ts
function sendCall(args: { text: string; form?: unknown }, id = 'fc_send') {
  return turn({ toolCalls: [{ id, name: 'send_user_message', args }] });
}

it('chat: a valid send_user_message becomes the final event (text + form)', async () => {
  getProvider.mockReturnValue(scriptedProvider([[
    usage(),
    sendCall({ text: 'Cześć Janku!', form: { questions: [{ type: 'boolean', key: 'ok', question: 'OK?' }] } }),
  ]]));
  const events = await collect(runAgent({ userId: 'u1', userMessage: 'Cześć', recentMessages: [], invocationContext: 'chat' }));
  const final = events.find((e) => e.type === 'final');
  expect(final && final.type === 'final' && final.text).toBe('Cześć Janku!');
  expect(final && final.type === 'final' && final.form).toEqual({ questions: [{ type: 'boolean', key: 'ok', question: 'OK?' }] });
  // send is terminal — never surfaced as a tool chip
  expect(events.some((e) => e.type === 'tool_use' && e.name === 'send_user_message')).toBe(false);
});

it('chat: an invalid form on send_user_message yields a tool error and lets the model retry', async () => {
  getProvider.mockReturnValue(scriptedProvider([
    [usage(), sendCall({ text: 'x', form: { questions: [] } })],          // invalid: empty questions
    [usage(), sendCall({ text: 'Poprawione.' }, 'fc_send2')],             // retry: plain text
  ]));
  const events = await collect(runAgent({ userId: 'u1', userMessage: 'cześć', recentMessages: [], invocationContext: 'chat' }));
  const errResult = events.find((e) => e.type === 'tool_result' && e.name === 'send_user_message');
  expect(errResult && errResult.type === 'tool_result' && (errResult.result as { error?: string }).error).toBeTruthy();
  const final = events.find((e) => e.type === 'final');
  expect(final && final.type === 'final' && final.text).toBe('Poprawione.');
});

it('chat: a silent turn (no send) re-prompts once, then falls back to trailing text', async () => {
  getProvider.mockReturnValue(scriptedProvider([
    [usage(), turn({ text: 'Doprecyzujmy:' })],          // stop, no send → nudge + retry
    [usage(), turn({ text: 'Nadal bez send.' })],        // still no send → fallback to this text
  ]));
  const events = await collect(runAgent({ userId: 'u1', userMessage: 'cześć', recentMessages: [], invocationContext: 'chat' }));
  const final = events.find((e) => e.type === 'final');
  expect(final && final.type === 'final' && final.text).toBe('Nadal bez send.');
});

it('chat: a silent turn that sends after the nudge uses the sent message', async () => {
  getProvider.mockReturnValue(scriptedProvider([
    [usage(), turn({ text: 'Doprecyzujmy:' })],                        // nudge
    [usage(), sendCall({ text: 'Oto pytania.' }, 'fc_send3')],         // recovers
  ]));
  const events = await collect(runAgent({ userId: 'u1', userMessage: 'cześć', recentMessages: [], invocationContext: 'chat' }));
  const final = events.find((e) => e.type === 'final');
  expect(final && final.type === 'final' && final.text).toBe('Oto pytania.');
});

it('job: a no-tool-call turn yields the trailing text as final (no send required)', async () => {
  getProvider.mockReturnValue(scriptedProvider([[usage(), turn({ text: 'Podsumowanie dnia.' })]]));
  const events = await collect(runAgent({ userId: 'u1', userMessage: 'zamykasz dzień 2026-06-19', recentMessages: [], invocationContext: 'close_day' }));
  const final = events.find((e) => e.type === 'final');
  expect(final && final.type === 'final' && final.text).toBe('Podsumowanie dnia.');
});
```

Keep the existing video-collection test but route it through a send: change `folds tool-result videos into final.videos and dedups by slug` so the run ends with a `send_user_message` after the `videoed` tool result (the script gets a 2nd turn that calls `sendCall({ text: 'Oto filmy.' })`), then assert `final.videos` is the deduped list AND `final.text` is `'Oto filmy.'`. (Videos are stapled onto whatever produces `final`.)

- [ ] **Step 3: Run the tests, verify they fail** — `pnpm test tests/server/agent/loop.test.ts` → FAIL (loop still uses `extractStructuredForm`/no-tool-call terminal; tsc also red on the deleted `form.ts` import).

- [ ] **Step 4: Implement the loop changes** in `src/server/agent/loop.ts`:

Remove the import `import { extractStructuredForm } from '@/server/agent/form';`. Add the nudge constant near the other Polish messages:

```ts
// Injected (as a bracketed system directive in a user turn — the neutral LlmMessage union
// has no system role) when a chat turn stops without calling send_user_message. One re-prompt
// recovers the dangling-lead-in failure; a second miss falls back to the trailing text.
const SILENT_TURN_NUDGE =
  '[System: Nie wysłałeś jeszcze wiadomości do użytkownika. Odpowiedz teraz, wywołując ' +
  'narzędzie send_user_message — to jedyny sposób, w jaki Twoja odpowiedź trafia na ekran.]';
```

Add `import { SendUserMessageInput } from '@/server/agent/tools/send-message';`. Compute `isChat` and filter the tool catalog (replace `const tools = neutralTools();`):

```ts
  const isChat = (input.invocationContext ?? 'chat') === 'chat';
  const tools = neutralTools().filter((t) => isChat || t.name !== 'send_user_message');
  let reprompted = false;
```

Replace the no-tool-call terminal block:

```ts
    const toolCalls = assistant?.toolCalls ?? [];

    if (toolCalls.length === 0) {
      // Job turns end here (no send tool); chat turns that stop without sending get one
      // system nudge, then fall back to the trailing text so the user is never stranded.
      if (isChat && !reprompted) {
        messages.push({ role: 'user', parts: [{ type: 'text', text: SILENT_TURN_NUDGE }] });
        reprompted = true;
        continue;
      }
      yield {
        type: 'final',
        text: assistant?.text ?? collectedText,
        citations: citations.length > 0 ? citations : undefined,
        videos: videos.length > 0 ? videos : undefined,
        goalId: activeGoalId ?? null,
      };
      return;
    }
```

After `messages.push(assistant!);`, change the per-tool loop to skip `send_user_message` (it is handled after), then handle the send. Replace the `for (let i = 0; i < toolCalls.length; i++)` header body's start so the send call is excluded from ordinary execution — wrap each iteration with `if (isChat && tc.name === 'send_user_message') continue;` as the first line inside the loop. Then, immediately after that for-loop closes, add the terminal-send handling:

```ts
    if (isChat) {
      const send = toolCalls.find((tc) => tc.name === 'send_user_message');
      if (send) {
        const parsed = SendUserMessageInput.safeParse(send.args);
        if (parsed.success) {
          yield {
            type: 'final',
            text: parsed.data.text,
            form: parsed.data.form,
            citations: citations.length > 0 ? citations : undefined,
            videos: videos.length > 0 ? videos : undefined,
            goalId: activeGoalId ?? null,
          };
          return;
        }
        // Invalid form → surface a tool error so the model corrects; count toward the cap.
        const toolUseId = send.id || 'send_user_message';
        const result = { error: `invalid send_user_message: ${parsed.error.issues.map((i) => i.message).join('; ')}` };
        yield { type: 'tool_use', toolUseId, name: send.name, input: send.args };
        await db.insert(agentAudit).values({ userId: input.userId, goalId: input.goalId ?? null, tool: send.name, input: send.args as object, result });
        yield { type: 'tool_result', toolUseId, name: send.name, result };
        messages.push({ role: 'tool', toolCallId: send.id, name: send.name, result });
        const sig = `send_user_message:${JSON.stringify(send.args)}`;
        const count = (failedSignatures.get(sig) ?? 0) + 1;
        failedSignatures.set(sig, count);
        if (count >= MAX_IDENTICAL_FAILURES) {
          log.warn({ userId: input.userId, tool: send.name, failures: count }, 'agent loop: send_user_message repeatedly invalid; stopping');
          yield { type: 'final', text: TRAINER_REPEATED_ERROR_MESSAGE, goalId: activeGoalId ?? null };
          return;
        }
      }
    }
```

(The `StructuredForm` cast: `parsed.data.form` is structurally the `StructuredForm` type — assign directly; if tsc complains, cast `as StructuredForm | undefined` and import the type.)

- [ ] **Step 5: Run loop tests + tsc** — `pnpm test tests/server/agent/loop.test.ts && pnpm exec tsc --noEmit` → PASS, clean.

- [ ] **Step 6: Commit** — `git add -A && git commit -m "agent: loop fires final via terminal send_user_message; silent-turn re-prompt; drop form fence"`

---

### Task 3: Mock — chat replies emit `send_user_message`

**Files:**
- Modify: `src/server/llm/providers/mock.ts`
- Test: `tests/server/llm/providers/mock.test.ts` (new)

**Interfaces:** the mock drives `LLM_MOCK` runs (e2e + the loop's live mock path). Chat-reply branches must emit a `send_user_message` tool call; job flows (`zamykasz dzień`) keep their tool calls + `proactive_chat_message` (no send).

**Rule:** a branch that today returns `text([...])` as the *user-visible reply* becomes `tools([{ id, name:'send_user_message', args:{ text, form? } }])`. Branches that return tool calls for *work* (echo, profile, create_goal, workbook, kb, research, web_*, ask_about_photo, close_day, reconcile) are unchanged — they're intermediate; the model then sends on a later turn (the `toolResultPresent` terminal). The describer-sentinel branches (`zadanie: opis zdjęcia`, `zadanie: odpowiedź…`) are NOT chat turns (they're sub-agent calls expecting raw text) — keep them as `text([...])`.

- [ ] **Step 1: Write the failing test** `tests/server/llm/providers/mock.test.ts`:

```ts
import { describe, it, expect } from 'vitest';
import { mockProvider } from '@/server/llm/providers/mock';
import type { LlmMessage, LlmStreamEvent } from '@/server/llm/provider';

async function run(userText: string, extra: LlmMessage[] = []): Promise<LlmStreamEvent[]> {
  const messages: LlmMessage[] = [{ role: 'user', parts: [{ type: 'text', text: userText }] }, ...extra];
  const out: LlmStreamEvent[] = [];
  for await (const ev of mockProvider().streamTurn({ system: '', messages, tools: [], thinking: 'minimal' })) out.push(ev);
  return out;
}
function turnOf(evs: LlmStreamEvent[]) {
  const t = evs.find((e) => e.type === 'turn');
  if (t && t.type === 'turn') return t.assistant;
  throw new Error('no turn');
}

describe('mockProvider send_user_message', () => {
  it('a default chat reply is a send_user_message tool call (not bare text)', async () => {
    const a = turnOf(await run('opowiedz mi coś'));
    expect(a.toolCalls).toHaveLength(1);
    expect(a.toolCalls[0]!.name).toBe('send_user_message');
    expect(typeof a.toolCalls[0]!.args.text).toBe('string');
  });

  it('a form request sends a send_user_message carrying a form param', async () => {
    const a = turnOf(await run('pokaż mi form'));
    expect(a.toolCalls[0]!.name).toBe('send_user_message');
    const form = a.toolCalls[0]!.args.form as { questions: unknown[] };
    expect(Array.isArray(form.questions)).toBe(true);
  });

  it('the terminal reply after a tool result is a send_user_message', async () => {
    const a = turnOf(await run('echo', [{ role: 'tool', toolCallId: 'x', name: 'echo', result: { echoed: 'hi' } }]));
    expect(a.toolCalls[0]!.name).toBe('send_user_message');
  });

  it('the close_day job flow does NOT send_user_message (keeps proactive + tools)', async () => {
    const a = turnOf(await run('zamykasz dzień 2026-06-19'));
    const names = a.toolCalls.map((t) => t.name);
    expect(names).toContain('proactive_chat_message');
    expect(names).not.toContain('send_user_message');
  });
});
```

- [ ] **Step 2: Run it, verify it fails** — `pnpm test tests/server/llm/providers/mock.test.ts` → FAIL (current mock returns bare text / fence).

- [ ] **Step 3: Implement** in `src/server/llm/providers/mock.ts`. Add a helper next to `text`/`tools`:

```ts
// A chat reply now travels as a send_user_message tool call (terminal in chat). `text(...)`
// is reserved for non-chat raw-text turns (describer sub-agents) and job-context replies.
let sendId = 0;
const send = (text: string, form?: unknown): Plan =>
  tools([{ id: `fc_send_${sendId++}`, name: 'send_user_message', args: form ? { text, form } : { text } }]);
```

Convert the user-visible reply branches from `text(...)` to `send(...)`:
- describer ack `opis na podstawie fotografii` → `send('[MOCK] Widzę zdjęcie. Wygląda dobrze!')`.
- comeback opener (`wrócił do aplikacji`): replace the greeting+fence `text([...])` with `send('[MOCK] Hej! Widzę, że mamy kilka niezamkniętych dni. Co się działo?', form)` (drop the `\n```form` chunk).
- grounded reply (`grunt`): keep the `citations` but move the text into a send — return `{ textChunks: [], citations: [{...}], toolCalls: [{ id:'fc_send_grunt', name:'send_user_message', args:{ text:'[MOCK] Zgodnie ze źródłami progresja eccentryczna działa.' } }] }`.
- `toolResultPresent` terminal: `send('[MOCK] Narzędzie wykonane. To jest finalna odpowiedź.')`.
- `form` request: replace the fenced `text([...])` with `send('Mam dla Ciebie krótkie pytanie:', { questions: [{ type:'single_select', key:'mood', question:'Jak się dziś czujesz?', options:[{ value:'good', label:'Dobrze' }, { value:'bad', label:'Słabo' }] }] })`.
- `thinking`: keep the `thinking` delta but move the visible text into a send — `{ thinking: 'internal mock reasoning', textChunks: [], citations: [], toolCalls: [{ id:'fc_send_think', name:'send_user_message', args:{ text:'[MOCK] Pomyślałem chwilę i odpowiadam.' } }] }`.
- default 3-chunk echo: `send('[MOCK] Cześć. Otrzymałem wiadomość: "' + lastText.slice(0, 80) + '". To jest fałszywa odpowiedź dla testów.')`.

**Do NOT change:** the describer-sentinel branches (`zadanie: opis zdjęcia`, `zadanie: odpowiedź na pytanie o zdjęciu`) — they return JSON/plain text to a sub-agent, not a chat reply; keep `text([...])`. The work-tool branches (echo/profil/cel/notatnik/kb/zbadaj/pobierz strone/szukaj w sieci/porownaj zdjecia) and the job flows (`zamykasz dzień`, `nie trenowałem`) — unchanged.

- [ ] **Step 4: Run tests + tsc** — `pnpm test tests/server/llm/providers/mock.test.ts && pnpm exec tsc --noEmit` → PASS.

- [ ] **Step 5: Commit** — `git add -A && git commit -m "llm(mock): chat replies emit send_user_message; jobs unchanged"`

---

### Task 4: Client + chat route — drop reasoning/liveSegment/message_delta

**Files:**
- Modify: `src/ui/chat/chatClient.ts`, `src/ui/chat/Message.tsx`, `src/ui/chat/ChatThread.tsx`, `src/ui/chat/useChatStream.ts`, `src/app/api/chat/route.ts`
- Test: update `tests/ui/chat/chatClient.test.ts`, `tests/ui/chat/Message.test.tsx`

**Interfaces:** `ChatItem` (assistant) loses `reasoning` and `liveSegment`. `applyEvent` handles only `tool_use`/`tool_result`/`final`/`error`. `Message` loses the `reasoning` prop + disclosure. The chat route stops forwarding `message_delta`.

- [ ] **Step 1: Update the client tests first.** In `tests/ui/chat/chatClient.test.ts`: delete the `describe('salvageStreamed')` block and the tests asserting `message_delta`→`liveSegment` buffering / `tool_use`-sealing-into-`reasoning` / "keeps the sealed reasoning trace". Keep/adjust the `final`-sets-text+form test to assert only `text`/`form`/`citations`/`videos` (no `reasoning`). Add:

```ts
it('ignores message_delta entirely (no live buffering)', () => {
  const base = [{ kind: 'assistant', text: '', toolChips: [] } as ChatItem];
  const after = applyEvent(base, { type: 'message_delta', text: 'thinking…' });
  expect((after[0] as { text: string }).text).toBe('');
  expect('liveSegment' in (after[0] as object)).toBe(false);
});
it('sets text/form/videos on final', () => {
  const base = [{ kind: 'assistant', text: '', toolChips: [] } as ChatItem];
  const after = applyEvent(base, { type: 'final', text: 'Gotowe', form: undefined, videos: undefined, citations: undefined });
  expect((after[0] as { text: string }).text).toBe('Gotowe');
});
```

In `tests/ui/chat/Message.test.tsx`: delete the `describe('Message interim/reasoning trace')` and `describe('shouldShowReasoning')` blocks and the `shouldShowReasoning` import. Keep the markdown / form-answer / exercise-pill / inline-video describes. Add a working-card test that no longer depends on `reasoning`:

```ts
it('shows the working card while streaming with no text yet', () => {
  render(wrap(<Message role="assistant" text="" streaming toolChips={[{ name: 'get_plan_item', summary: 'OK' }]} />));
  expect(screen.getByText(messages.Chat.trainerWorking)).toBeInTheDocument();
});
```

- [ ] **Step 2: Run them, verify they fail** — `pnpm test tests/ui/chat/chatClient.test.ts tests/ui/chat/Message.test.tsx` → FAIL (compile/usages of removed symbols).

- [ ] **Step 3: Implement `chatClient.ts`.** In `ChatItem` (assistant) delete the `reasoning?` and `liveSegment?` fields. Delete `salvageStreamed` and its `visibleStreamText` import if now unused. Rewrite `applyEvent` so:
  - `message_delta`: `break;` (no-op — drop the buffering).
  - `tool_use`: only append the chip (delete the seal-into-reasoning lines): `updated.toolChips = [...updated.toolChips, { name: ev.name }];`
  - `tool_result`: unchanged.
  - `final`: `updated.text = ev.text; updated.form = ev.form; updated.citations = ev.citations; updated.videos = ev.videos;` (delete the `liveSegment` clear).
  - `error`: `updated.text = updated.text.trim() ? `${updated.text}\n\n[błąd: ${ev.error}]` : `[błąd: ${ev.error}]`;` (no salvage).

- [ ] **Step 4: Implement `Message.tsx`.** Delete `shouldShowReasoning` (exported fn), `ReasoningTrace`, the `reasoning` prop + its type, the `reasoningOpen` state, the `showReasoningDisclosure` const, and the whole `{showReasoningDisclosure && (…)}` block. `showWorkingCard` stays (`!isUser && streaming && !text.trim()`). Remove the now-unused `visibleStreamText` import if nothing else uses it (the file no longer needs it once `ReasoningTrace` is gone — verify with tsc/lint).

- [ ] **Step 5: Implement `ChatThread.tsx`.** Drop `reasoning={it.reasoning}` from the assistant `<Message>`. Remove the `liveSegment`/`formPending` derivation: delete the `visibleStreamText`-based `textFormPending`/`liveFormPending`/`formPending` block and the `{formPending && (…)}` hint (the form now always arrives complete on `final`, so there is no "pending form" state). Pass `text={it.text}` directly. Remove the `visibleStreamText` import.

- [ ] **Step 6: Implement `useChatStream.ts`.** Remove `salvageStreamed`/`liveSegment` usage: on stream error/dangling, surface the loop's `error` event without salvaging a partial live stream (there is none). (Read the file; delete the salvage branch and any `liveSegment` clears. If a "settle dangling on done without final" path exists, replace its salvage with leaving `text` empty — the working card simply resolves when `busy` flips false.)

- [ ] **Step 7: Implement the chat route** `src/app/api/chat/route.ts`: in the `for await (const event of runAgent(...))` loop, stop forwarding thinking deltas — replace `send(event);` with `if (event.type !== 'message_delta') send(event);`. (Persistence on `final` is unchanged.)

- [ ] **Step 8: Run the chat unit suite + tsc + lint** — `pnpm test tests/ui/chat/ && pnpm exec tsc --noEmit && pnpm lint` → PASS, no errors (fix any other file that imported a removed symbol).

- [ ] **Step 9: Commit** — `git add -A && git commit -m "chat: drop reasoning/liveSegment/message_delta — message arrives only via final"`

---

### Task 5: Prompt — reply via `send_user_message`

**Files:** Modify `src/server/agent/prompts/system.en.md`

- [ ] **Step 1: Rewrite the reply contract.** Read the file; locate the reply/output guidance and the `fetch_exercise_videos` section. Make these edits:
  - Add a top-of-tools rule: *"You reply to the user ONLY by calling `send_user_message({ text, form? })` as the final action of your turn. Anything you write outside that call is private thinking the user never sees — never 'announce' a reply in prose. Call it exactly once, at the end."*
  - *"To ask the user typed questions, pass the `form` param of `send_user_message` (the 7 question types: single_select, multi_select, number, text, date, boolean, photo). NEVER ask a form in prose without the `form` param, and never end a turn promising questions you didn't include."*
  - Keep the `#video:` video guidance, but reframe under send: *"To show videos: call `fetch_exercise_videos` first, then put `#video:<slug>` links in the `text` of your `send_user_message`."*
  - Remove the `` ```form `` fence convention entirely and any "final message"/trailing-text framing.
  - Update the onboarding script steps that say "emit a probe form" / "as a structured form" to "call `send_user_message` with the `form` param".

- [ ] **Step 2: Confirm no stale fence/`form` fence references remain:**

```bash
grep -n '```form\|fenced\|emit a .*form\|na końcu wiadomości' src/server/agent/prompts/system.en.md
```

Expected: no `` ```form `` / "fence" references; the only form guidance is the `send_user_message` `form` param.

- [ ] **Step 3: Commit** — `git add -A && git commit -m "agent: prompt — reply via send_user_message; form as a tool param"`

---

### Task 6: Migrate the remaining message_delta / reasoning tests + e2e

**Files:** `tests/ui/chat/useChatStream.proactive.test.tsx`, `tests/ui/chat/useChatStream.dangling.test.tsx`, `tests/ui/chat/ChatPanel.test.tsx`, `tests/server/api/chat-reconcile.test.ts`, `tests/server/jobs/runner.test.ts`, `e2e/walkthrough.spec.ts`

**Interfaces:** these tests assert event sequences / streamed deltas that the new contract changes (chat no longer needs `message_delta`; the comeback opener now sends instead of streaming a fence).

- [ ] **Step 1: Update `useChatStream` tests.** In `useChatStream.proactive.test.tsx` and `useChatStream.dangling.test.tsx`, replace `message_delta`-driven assertions: a chat reply now arrives via a single `final` event (no deltas, no `reasoning` accumulation). The "dangling stream dies before final" tests assert only that an `error` event surfaces an error note (no salvaged partial). Drive the fake SSE with `final`/`tool_use`/`error` only.

- [ ] **Step 2: Update `ChatPanel.test.tsx`** (line ~67): the SSE script that emits a `message_delta` then `final` → emit `final` directly (assert the assistant bubble shows the final text; no interim).

- [ ] **Step 3: Update server event-sequence tests.** `chat-reconcile.test.ts:36` and `runner.test.ts:44,91,184` assert sequences including `message_delta`. For **chat-reconcile** (chat context), the comeback opener now ends with a `send_user_message` → `final` (the mock change in Task 3); assert the `final` carries the greeting text + form, and that `message_delta` is NOT forwarded by the reconcile route (apply the same `event.type !== 'message_delta'` filter in `src/app/api/chat/reconcile/route.ts` as Task 4 Step 7 — add that one-line filter there too). For **runner.test.ts** (jobs), the loop still yields `message_delta` for job text and the runner persists them to `agent_job_events` — keep those assertions, but update any that expected a chat-style final-form. (Read each test; jobs are behaviorally unchanged except form extraction is gone — a job's `final` no longer carries a `form`.)

- [ ] **Step 4: Update the e2e form flow** `e2e/walkthrough.spec.ts`: the form-request flow now routes through `send_user_message` (Task 3 mock). The user-visible assertions (a `form` widget renders, answers submit) are unchanged — `metadata.form` still drives `StructuredForm`. Run the form-flow test and confirm the widget appears and submits. Per the mock-staleness gotcha, if `next dev` serves a stale mock and the form branch doesn't fire, rerun once; if still stale, seed the form via the existing dev route rather than chasing it.

- [ ] **Step 5: Run the affected suites + tsc** — `pnpm test tests/ui/chat/ tests/server/api/chat-reconcile.test.ts tests/server/jobs/runner.test.ts && pnpm exec tsc --noEmit` → PASS.

- [ ] **Step 6: Commit** — `git add -A && git commit -m "test: migrate chat event-sequence + e2e to the send_user_message contract"`

---

### Task 7: Full verification gate

- [ ] **Step 1: Typecheck** — `pnpm exec tsc --noEmit` → clean.
- [ ] **Step 2: Lint** — `pnpm lint` → 0 errors (remove unused `visibleStreamText`/`extractStructuredForm`/`salvageStreamed`/`shouldShowReasoning`/`ReasoningTrace` remnants the linter flags).
- [ ] **Step 3: Full unit suite** — `pnpm test` → all green (baseline was 1023; net change after deletions/additions). Rerun once on a single timing flake (`runner.test.ts`) before investigating.
- [ ] **Step 4: Full e2e** — `pnpm test:e2e` → all green. Rerun once if the first run flakes on cold compile.
- [ ] **Step 5: Production build** — `DATABASE_URL='postgres://build:build@localhost:5432/build' pnpm build` → succeeds (catches RSC/'use client' boundary regressions).
- [ ] **Step 6: Removal sweep** — confirm nothing references the deleted symbols:

```bash
grep -rn "extractStructuredForm\|salvageStreamed\|shouldShowReasoning\|ReasoningTrace\|liveSegment\|agent/form'" src tests | grep -v gemini-mock
```

Expected: no matches (the legacy `gemini-mock.ts` is intentionally excluded/untouched).

---

## Self-Review

**Spec coverage:**
- Terminal one-send-per-chat-turn + `final` from a valid send → Task 2.
- Silent-turn system-directive nudge (user-role bracket, since no system role) + one re-prompt + trailing-text fallback → Task 2.
- Chat-only scope; jobs keep `proactive_chat_message`; send filtered from job tools → Tasks 1–2.
- Thinking dropped: no `message_delta` to client, no reasoning UI → Task 4.
- Forms as a structured tool param + Zod validation; `form.ts`/fence removed → Tasks 1, 2.
- Videos/citations reuse (stapled onto the send's `final`) → Task 2.
- Prompt rewrite → Task 5.
- Mock + test migration → Tasks 3, 6.

**Placeholder scan:** the new logic (tool, Zod schema, loop diff, mock helper, client edits) is given as concrete code; pure deletions are specified by exact symbol/block. Task 6 Step 3 instructs the implementer to *read each test* before editing — justified (those tests are pre-existing and varied), with the exact behavioral target stated.

**Type consistency:** `SendUserMessageInput`/`StructuredFormSchema` (Task 1) consumed verbatim in Task 2; `send(text, form?)` mock helper (Task 3) emits `{ name:'send_user_message', args:{ text, form? } }` matching `SendUserMessageInput`; `ChatItem` field removals (Task 4) match the `applyEvent`/`Message`/`ChatThread` edits; the `final` event shape is unchanged throughout.

**Scope note:** `gemini-mock.ts` is left untouched (dead on the live mock path); the reconcile route gets the same `message_delta` filter as the chat route (Task 6 Step 3) so the two chat surfaces stay consistent.
