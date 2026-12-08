# Item 10: In-Session Exercise Chat + Video-Link Experiment — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let the user ask the coach about a specific exercise from /today in a bottom-sheet mini-chat (Mock A, user-approved) without losing entered set data, with the coach able to update the plan mid-conversation; plus run the video-link quality experiment that gates part 3 (exercise DB).

**Architecture:** The mini-chat reuses the existing `/api/chat` SSE route and agent loop — no new agent path. The client sends an `exerciseContext` reference (plan item id + exercise name); the server verifies ownership against the DB and builds the context block from DB truth (never from client strings), prepending it to the LLM message only. Persisted chat content stays clean; a small metadata marker lets /chat history show which messages came from the session view. Shared SSE-client logic is extracted from ChatPanel into `chatClient.ts` so both surfaces use identical code. The video validator (`isAllowedVideoUrl` + oEmbed check) is durable, tested code that part 3 will reuse; the experiment script is a one-off harness around it.

**Tech Stack:** Next.js 16 App Router, React 19, Tailwind v4, Drizzle/Postgres, `@google/genai`, Vitest 4 + Testing Library, Playwright.

**Decisions already made with the user (do not re-litigate):**
- Surface = Mock A bottom sheet (`docs/mocks/item-10-exercise-chat/a-bottom-sheet.html` is the visual reference: ~78vh sheet, backdrop, slide-up, context pill, "Zapytaj trenera" + future "wideo" affordance on each exercise).
- Main chat agent never writes video URLs. Part 3 population runs as a dedicated job with code-enforced allowlist + oEmbed checks. **Part 3 is NOT in this plan** — it gets its own plan after the user reviews the experiment report.
- Conversation lands in the shared `chat_messages` history (the /chat tab shows it, marked).

---

## File structure

```
src/server/agent/exercise-context.ts        NEW  pure context-block builder (no DB)
src/app/api/chat/route.ts                   MOD  accept + verify exerciseContext
src/ui/chat/chatClient.ts                   NEW  ChatItem, ServerEvent, applyEvent, streamChat (extracted from ChatPanel)
src/ui/chat/formAnswers.ts                  MOD  add serializeAnswersText (extracted from ChatPanel)
src/ui/chat/ChatPanel.tsx                   MOD  use chatClient + serializeAnswersText; pass exerciseName to Message
src/ui/chat/Message.tsx                     MOD  exercise-context pill on user bubbles
src/app/(app)/chat/page.tsx                 MOD  hydrate metadata.exerciseContext
src/ui/today/ExerciseChatSheet.tsx          NEW  the bottom sheet (Mock A)
src/ui/today/SessionLogger.tsx              MOD  "Zapytaj trenera" button per exercise
src/ui/today/PlanItemCard.tsx               MOD  thread onAskCoach through
src/ui/today/TodayList.tsx                  MOD  sheet state + router.refresh() on close
src/server/agent/prompts/system.en.md       MOD  exercise-context behaviour section
src/server/video/validate.ts                NEW  URL allowlist + YouTube oEmbed check (part 3 reuses)
scripts/video-link-experiment.ts            NEW  one-off experiment harness
messages/pl.json                            MOD  new keys (listed per task)
e2e/walkthrough.spec.ts                     MOD  mini-chat e2e test
```

Tests: `tests/server/agent/exercise-context.test.ts`, `tests/ui/chat/chatClient.test.ts`, `tests/ui/chat/formAnswers.test.ts` (extend), `tests/ui/today/ExerciseChatSheet.test.tsx`, `tests/ui/today/SessionLogger.test.tsx` (extend or create), `tests/ui/chat/Message.test.tsx` (extend), `tests/server/video/validate.test.ts`.

**Conventions that apply to every task:** run tests host-side (`pnpm test`), no real DB/LLM in tests, Polish UI strings only in `messages/pl.json`, commits imperative with scoped prefix, `@/...` imports in src/ and tests/.

---

## Phase A — in-session exercise mini-chat

### Task 1: exercise-context builder (pure, server)

**Files:**
- Create: `src/server/agent/exercise-context.ts`
- Test: `tests/server/agent/exercise-context.test.ts`

- [ ] **Step 1: Write the failing test**

```ts
import { describe, it, expect } from 'vitest';
import {
  findExerciseInPlanned,
  buildExerciseContextBlock,
} from '@/server/agent/exercise-context';
import type { PlannedPayload } from '@/server/agent/shapes';

const planned: PlannedPayload = {
  title: 'Heavy Pull',
  blocks: [
    {
      name: 'Główna',
      exercises: [
        { exercise_name: 'podciąganie', target: { sets: 3, reps: 5 } },
        { exercise_name: 'zwis na drążku', target: { duration_sec: 30 } },
      ],
    },
  ],
  estimated_duration_min: 30,
};

const item = { id: 'pi-123', plannedDate: '2026-06-10', planned };

describe('findExerciseInPlanned', () => {
  it('finds an exercise by exact name across blocks', () => {
    expect(findExerciseInPlanned(planned, 'zwis na drążku')?.target).toEqual({
      duration_sec: 30,
    });
  });

  it('returns null for an unknown name', () => {
    expect(findExerciseInPlanned(planned, 'przysiad')).toBeNull();
  });
});

describe('buildExerciseContextBlock', () => {
  it('builds a bracketed block with name, date, title, item id, target and update hint', () => {
    const block = buildExerciseContextBlock(item, 'podciąganie');
    expect(block).not.toBeNull();
    expect(block).toContain('[Kontekst rozmowy:');
    expect(block).toContain('"podciąganie"');
    expect(block).toContain('2026-06-10');
    expect(block).toContain('Heavy Pull');
    expect(block).toContain('plan_item_id: pi-123');
    expect(block).toContain('{"sets":3,"reps":5}');
    expect(block).toContain('update_plan_item');
    expect(block!.endsWith(']')).toBe(true);
  });

  it('returns null when the exercise is not in the planned payload', () => {
    expect(buildExerciseContextBlock(item, 'przysiad')).toBeNull();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm test tests/server/agent/exercise-context.test.ts`
Expected: FAIL — `Cannot find module '@/server/agent/exercise-context'`

- [ ] **Step 3: Write minimal implementation**

```ts
import type { PlannedPayload } from '@/server/agent/shapes';

export type PlanItemForContext = {
  id: string;
  plannedDate: string;
  planned: PlannedPayload;
};

type PlannedExercise = PlannedPayload['blocks'][number]['exercises'][number];

export function findExerciseInPlanned(
  planned: PlannedPayload,
  exerciseName: string,
): PlannedExercise | null {
  for (const block of planned.blocks) {
    for (const ex of block.exercises) {
      if (ex.exercise_name === exerciseName) return ex;
    }
  }
  return null;
}

// Bracketed context block prepended (server-side) to the LLM copy of the user's message
// when they ask about a specific exercise from /today. Built from DB truth — the client
// only names the exercise; we verify it exists in the plan item. Returns null when the
// exercise isn't in the payload (caller responds 400). The persisted chat message does
// NOT include this block; the client re-sends exerciseContext on every sheet turn.
export function buildExerciseContextBlock(
  item: PlanItemForContext,
  exerciseName: string,
): string | null {
  const ex = findExerciseInPlanned(item.planned, exerciseName);
  if (!ex) return null;
  return (
    `[Kontekst rozmowy: użytkownik pisze z widoku "Dziś" i pyta o ćwiczenie ` +
    `"${ex.exercise_name}" z planu na ${item.plannedDate} ("${item.planned.title}", ` +
    `plan_item_id: ${item.id}). Cel ćwiczenia: ${JSON.stringify(ex.target)}. ` +
    `Jeśli uzgodnicie zmianę tego ćwiczenia, zaktualizuj ten plan_item narzędziem update_plan_item.]`
  );
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm test tests/server/agent/exercise-context.test.ts`
Expected: PASS (4 tests)

- [ ] **Step 5: Commit**

```bash
git add src/server/agent/exercise-context.ts tests/server/agent/exercise-context.test.ts
git commit -m "agent: exercise-context block builder for in-session questions"
```

### Task 2: chat route accepts exerciseContext

**Files:**
- Modify: `src/app/api/chat/route.ts`

The route's logic is covered by Task 1's unit tests (pure builder) + the Task 8 e2e (full wiring). No route-level unit test — this repo doesn't unit-test route handlers (auth/db mocking exceeds value); keep the route a thin shell.

- [ ] **Step 1: Extend the body schema**

In `src/app/api/chat/route.ts`, add to `bodySchema` (after `formAnswers`):

```ts
  // Reference to a plan-item exercise the user is asking about from /today.
  // Server verifies ownership + existence and builds the context block from DB truth.
  exerciseContext: z
    .object({
      planItemId: z.string().min(1).max(128),
      exerciseName: z.string().min(1).max(300),
    })
    .optional(),
```

- [ ] **Step 2: Resolve and verify the context server-side**

Add imports at the top:

```ts
import { planItems } from '@/server/db/schema';
import { buildExerciseContextBlock } from '@/server/agent/exercise-context';
import type { PlannedPayload } from '@/server/agent/shapes';
```

(`chatMessages` is already imported from schema — extend that import.)

After `const activeGoalId = active?.id;` and before the user-message insert:

```ts
  // Verify the exercise reference against the DB before anything is persisted:
  // the item must belong to the active goal and actually contain the named exercise.
  const exCtx = parsed.data.exerciseContext;
  let exerciseContextBlock: string | null = null;
  if (exCtx) {
    if (!activeGoalId) return new Response('Bad request', { status: 400 });
    const [item] = await db
      .select({
        id: planItems.id,
        goalId: planItems.goalId,
        plannedDate: planItems.plannedDate,
        planned: planItems.planned,
      })
      .from(planItems)
      .where(eq(planItems.id, exCtx.planItemId))
      .limit(1);
    if (!item || item.goalId !== activeGoalId) return new Response('Bad request', { status: 400 });
    exerciseContextBlock = buildExerciseContextBlock(
      { id: item.id, plannedDate: item.plannedDate, planned: item.planned as PlannedPayload },
      exCtx.exerciseName,
    );
    if (!exerciseContextBlock) return new Response('Bad request', { status: 400 });
  }
```

- [ ] **Step 3: Persist the marker, send the block to the LLM only**

Replace the user-message insert's `metadata:` line with:

```ts
  const userMetadata: Record<string, unknown> = {};
  if (formAnswers && formAnswers.length > 0) userMetadata.formAnswers = formAnswers;
  if (exCtx && exerciseContextBlock) {
    userMetadata.exerciseContext = { exerciseName: exCtx.exerciseName };
  }
```

and in the `.values({...})`: `metadata: Object.keys(userMetadata).length > 0 ? userMetadata : null,`

In the `runAgent({...})` call, change `userMessage` to:

```ts
        for await (const event of runAgent({
          userId,
          activeGoalId,
          userMessage: exerciseContextBlock
            ? `${exerciseContextBlock}\n\n${userMessage}`
            : userMessage,
          recentMessages,
          invocationContext: 'chat',
        })) {
```

- [ ] **Step 4: Verify types + existing tests**

Run: `pnpm exec tsc --noEmit && pnpm test`
Expected: clean, all tests pass (no behaviour change without `exerciseContext`).

- [ ] **Step 5: Commit**

```bash
git add src/app/api/chat/route.ts
git commit -m "chat: accept verified exerciseContext and prepend context block for the LLM"
```

### Task 3: extract shared chat client (streamChat + applyEvent + serializeAnswersText)

**Files:**
- Create: `src/ui/chat/chatClient.ts`
- Modify: `src/ui/chat/ChatPanel.tsx`, `src/ui/chat/formAnswers.ts`
- Test: `tests/ui/chat/chatClient.test.ts`, extend `tests/ui/chat/formAnswers.test.ts`

This is a refactor PLUS new transport capability (`exerciseContext` in the body). Existing ChatPanel tests must stay green untouched.

- [ ] **Step 1: Write the failing tests**

`tests/ui/chat/chatClient.test.ts`:

```ts
import { describe, it, expect, vi, afterEach } from 'vitest';
import { applyEvent, streamChat, type ChatItem } from '@/ui/chat/chatClient';

describe('applyEvent', () => {
  const base: ChatItem[] = [
    { kind: 'user', text: 'hej' },
    { kind: 'assistant', text: '', toolChips: [] },
  ];

  it('appends message_delta text to the last assistant item', () => {
    const out = applyEvent(base, { type: 'message_delta', text: 'Cze' });
    const out2 = applyEvent(out, { type: 'message_delta', text: 'ść' });
    expect(out2[1]).toMatchObject({ kind: 'assistant', text: 'Cześć' });
  });

  it('adds a tool chip on tool_use and marks it OK on tool_result', () => {
    const used = applyEvent(base, {
      type: 'tool_use', toolUseId: 't1', name: 'echo', input: {},
    });
    const done = applyEvent(used, {
      type: 'tool_result', toolUseId: 't1', name: 'echo', result: {},
    });
    expect(done[1]).toMatchObject({ toolChips: [{ name: 'echo', summary: 'OK' }] });
  });

  it('replaces text and attaches form on final', () => {
    const out = applyEvent(base, {
      type: 'final', text: 'Gotowe.', form: { questions: [] },
    });
    expect(out[1]).toMatchObject({ text: 'Gotowe.', form: { questions: [] } });
  });

  it('is a no-op when the last item is not an assistant', () => {
    const items: ChatItem[] = [{ kind: 'user', text: 'hej' }];
    expect(applyEvent(items, { type: 'message_delta', text: 'x' })).toEqual(items);
  });
});

describe('streamChat', () => {
  afterEach(() => vi.unstubAllGlobals());

  function sseBody(events: unknown[]): ReadableStream<Uint8Array> {
    const enc = new TextEncoder();
    return new ReadableStream({
      start(c) {
        for (const e of events) c.enqueue(enc.encode(`data: ${JSON.stringify(e)}\n\n`));
        c.close();
      },
    });
  }

  it('POSTs the body (incl. exerciseContext) and forwards parsed events', async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, body: sseBody([
      { type: 'message_delta', text: 'a' },
      { type: 'final', text: 'ab' },
    ]) }));
    vi.stubGlobal('fetch', fetchMock);

    const seen: string[] = [];
    await streamChat(
      { message: 'echo', exerciseContext: { planItemId: 'pi-1', exerciseName: 'podciąganie' } },
      (ev) => seen.push(ev.type),
    );

    expect(seen).toEqual(['message_delta', 'final']);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/chat');
    expect(JSON.parse(init.body as string)).toMatchObject({
      message: 'echo',
      exerciseContext: { planItemId: 'pi-1', exerciseName: 'podciąganie' },
    });
  });

  it('throws on a non-OK response', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 400, body: null })));
    await expect(streamChat({ message: 'x' }, () => {})).rejects.toThrow('400');
  });
});
```

Append to `tests/ui/chat/formAnswers.test.ts`:

```ts
import { serializeAnswersText } from '@/ui/chat/formAnswers';

describe('serializeAnswersText', () => {
  it('serializes answers with optional notes in the LLM wire format', () => {
    const text = serializeAnswersText({
      age: { value: 39 },
      sex: { value: 'male', note: 'why ask' },
    });
    expect(text).toBe('Form answers:\n- age: 39\n- sex: "male" (note: "why ask")');
  });
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `pnpm test tests/ui/chat/chatClient.test.ts tests/ui/chat/formAnswers.test.ts`
Expected: FAIL — module `@/ui/chat/chatClient` not found; `serializeAnswersText` not exported.

- [ ] **Step 3: Implement `chatClient.ts`**

```ts
import type { StructuredForm, Citation, FormAnswerDisplay } from '@/server/agent/types';

export type ChatItem =
  | { kind: 'user'; text: string; formAnswers?: FormAnswerDisplay[]; exerciseName?: string }
  | {
      kind: 'assistant';
      text: string;
      toolChips: { name: string; summary?: string }[];
      form?: StructuredForm;
      source?: 'chat' | 'proactive';
      citations?: Citation[];
    };

export type ServerEvent =
  | { type: 'message_delta'; text: string }
  | { type: 'tool_use'; toolUseId: string; name: string; input: unknown }
  | { type: 'tool_result'; toolUseId: string; name: string; result: unknown }
  | { type: 'final'; text: string; form?: StructuredForm; citations?: Citation[] }
  | { type: 'error'; error: string };

export type ChatRequestBody = {
  message: string;
  formAnswers?: FormAnswerDisplay[];
  exerciseContext?: { planItemId: string; exerciseName: string };
};

export function applyEvent(items: ChatItem[], ev: ServerEvent): ChatItem[] {
  const next = [...items];
  const lastIdx = next.length - 1;
  const last = next[lastIdx];
  if (!last || last.kind !== 'assistant') return next;
  const updated = { ...last };
  switch (ev.type) {
    case 'message_delta':
      updated.text = updated.text + ev.text;
      break;
    case 'tool_use':
      updated.toolChips = [...updated.toolChips, { name: ev.name }];
      break;
    case 'tool_result':
      updated.toolChips = updated.toolChips.map((c, i, arr) =>
        i === arr.length - 1 ? { ...c, summary: 'OK' } : c,
      );
      break;
    case 'final':
      updated.text = ev.text;
      updated.form = ev.form;
      updated.citations = ev.citations;
      break;
    case 'error':
      updated.text = `[błąd: ${ev.error}]`;
      break;
  }
  next[lastIdx] = updated;
  return next;
}

// POSTs to /api/chat and forwards each SSE event. Throws Error("HTTP <status>") on a
// non-OK response so callers can render an error bubble.
export async function streamChat(
  body: ChatRequestBody,
  onEvent: (ev: ServerEvent) => void,
): Promise<void> {
  const resp = await fetch('/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!resp.ok || !resp.body) throw new Error(`HTTP ${resp.status}`);

  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const blocks = buffer.split('\n\n');
    buffer = blocks.pop() ?? '';
    for (const block of blocks) {
      if (!block.startsWith('data: ')) continue;
      let ev: ServerEvent;
      try {
        ev = JSON.parse(block.slice(6));
      } catch {
        continue;
      }
      onEvent(ev);
    }
  }
}
```

Append to `src/ui/chat/formAnswers.ts`:

```ts
// The serialized text is what the LLM (and chat_messages.content) receives;
// buildFormAnswers above produces the friendly display copy.
export function serializeAnswersText(
  answers: Record<string, { value: unknown; note?: string }>,
): string {
  const lines = Object.entries(answers).map(([k, a]) => {
    const v = JSON.stringify(a.value);
    return a.note ? `- ${k}: ${v} (note: "${a.note}")` : `- ${k}: ${v}`;
  });
  return `Form answers:\n${lines.join('\n')}`;
}
```

- [ ] **Step 4: Refactor ChatPanel to use the extracted code**

In `src/ui/chat/ChatPanel.tsx`:
- Delete the local `ChatItem` and `ServerEvent` types and the module-level `applyEvent` function; import instead:

```ts
import { applyEvent, streamChat, type ChatItem } from './chatClient';
import { buildFormAnswers, serializeAnswersText } from './formAnswers';
```

- Replace the body of `send()`'s `try` block (the whole `fetch` + reader loop) with:

```ts
    try {
      await streamChat({ message, formAnswers }, (ev) =>
        setItems((prev) => applyEvent(prev, ev)),
      );
    } catch (e) {
      setItems((prev) => {
        const next = [...prev];
        const last = next[next.length - 1];
        if (last && last.kind === 'assistant') {
          next[next.length - 1] = {
            ...last,
            text: `[błąd: ${e instanceof Error ? e.message : 'czat'}]`,
          };
        }
        return next;
      });
    } finally {
```

(keep the existing `finally` block that strips dangling form fences, unchanged).

- In `submitForm`, replace the inline `lines`/`msg` construction with:

```ts
    const msg = serializeAnswersText(answers);
    send(msg, buildFormAnswers(answers, form));
```

- [ ] **Step 5: Run the full suite**

Run: `pnpm test && pnpm exec tsc --noEmit`
Expected: PASS — including all pre-existing ChatPanel tests, untouched.

- [ ] **Step 6: Commit**

```bash
git add src/ui/chat/chatClient.ts src/ui/chat/formAnswers.ts src/ui/chat/ChatPanel.tsx tests/ui/chat/chatClient.test.ts tests/ui/chat/formAnswers.test.ts
git commit -m "chat: extract shared SSE client (streamChat/applyEvent) and answer serializer"
```

### Task 4: ExerciseChatSheet component

**Files:**
- Create: `src/ui/today/ExerciseChatSheet.tsx`
- Modify: `messages/pl.json`
- Test: `tests/ui/today/ExerciseChatSheet.test.tsx`

- [ ] **Step 1: Add the Polish strings**

In `messages/pl.json`, add to `Today`:

```json
    "askCoach": "Zapytaj trenera",
    "exerciseChatTitle": "Rozmowa o ćwiczeniu",
    "closeChat": "Zamknij"
```

- [ ] **Step 2: Write the failing test**

```tsx
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import messages from '@/../messages/pl.json';
import { ExerciseChatSheet } from '@/ui/today/ExerciseChatSheet';

const wrap = (ui: React.ReactNode) => (
  <NextIntlClientProvider locale="pl" messages={messages}>
    {ui}
  </NextIntlClientProvider>
);

function sseBody(events: unknown[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream({
    start(c) {
      for (const e of events) c.enqueue(enc.encode(`data: ${JSON.stringify(e)}\n\n`));
      c.close();
    },
  });
}

afterEach(() => vi.unstubAllGlobals());

describe('ExerciseChatSheet', () => {
  const props = { planItemId: 'pi-1', exerciseName: 'podciąganie', onClose: vi.fn() };

  it('renders a dialog with the exercise name in the header', () => {
    render(wrap(<ExerciseChatSheet {...props} />));
    const dialog = screen.getByRole('dialog');
    expect(dialog).toBeInTheDocument();
    expect(screen.getByText(messages.Today.exerciseChatTitle)).toBeInTheDocument();
    expect(screen.getByText('podciąganie')).toBeInTheDocument();
  });

  it('sends the message with exerciseContext and renders the reply', async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      body: sseBody([{ type: 'final', text: 'Spróbuj wariantu na drążku.' }]),
    }));
    vi.stubGlobal('fetch', fetchMock);

    render(wrap(<ExerciseChatSheet {...props} />));
    fireEvent.change(screen.getByPlaceholderText(messages.Chat.placeholder), {
      target: { value: 'jak to zrobić?' },
    });
    fireEvent.submit(screen.getByRole('button', { name: messages.Chat.send }).closest('form')!);

    await waitFor(() =>
      expect(screen.getByText('Spróbuj wariantu na drążku.')).toBeInTheDocument(),
    );
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toMatchObject({
      message: 'jak to zrobić?',
      exerciseContext: { planItemId: 'pi-1', exerciseName: 'podciąganie' },
    });
  });

  it('calls onClose from the close button', () => {
    const onClose = vi.fn();
    render(wrap(<ExerciseChatSheet {...props} onClose={onClose} />));
    fireEvent.click(screen.getByRole('button', { name: messages.Today.closeChat }));
    expect(onClose).toHaveBeenCalled();
  });
});
```

- [ ] **Step 3: Run test to verify it fails**

Run: `pnpm test tests/ui/today/ExerciseChatSheet.test.tsx`
Expected: FAIL — module not found.

- [ ] **Step 4: Implement the sheet**

```tsx
'use client';

import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { Message } from '@/ui/chat/Message';
import { StructuredForm } from '@/ui/chat/StructuredForm';
import { visibleStreamText } from '@/ui/chat/streamText';
import { buildFormAnswers, serializeAnswersText } from '@/ui/chat/formAnswers';
import { applyEvent, streamChat, type ChatItem } from '@/ui/chat/chatClient';
import type {
  StructuredForm as StructuredFormType,
  FormAnswerDisplay,
} from '@/server/agent/types';

// Bottom-sheet mini-chat about one exercise (Mock A). An overlay, never navigation —
// the /today page (and SessionLogger state) stays mounted underneath. Messages go
// through the same /api/chat route and land in the shared chat history.
export function ExerciseChatSheet({
  planItemId,
  exerciseName,
  onClose,
}: {
  planItemId: string;
  exerciseName: string;
  onClose: () => void;
}) {
  const t = useTranslations('Today');
  const tc = useTranslations('Chat');
  const [items, setItems] = useState<ChatItem[]>([]);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);

  // Flip after mount so the translate-y transition animates the sheet in.
  useEffect(() => {
    setOpen(true);
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      window.removeEventListener('keydown', onKey);
      document.body.style.overflow = prev;
    };
  }, [onClose]);

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: 'smooth' });
  }, [items]);

  async function send(message: string, formAnswers?: FormAnswerDisplay[]) {
    if (!message.trim() || busy) return;
    setItems((prev) => [
      ...prev,
      { kind: 'user', text: message, formAnswers },
      { kind: 'assistant', text: '', toolChips: [] },
    ]);
    setDraft('');
    setBusy(true);
    try {
      await streamChat(
        { message, formAnswers, exerciseContext: { planItemId, exerciseName } },
        (ev) => setItems((prev) => applyEvent(prev, ev)),
      );
    } catch (e) {
      setItems((prev) => {
        const next = [...prev];
        const last = next[next.length - 1];
        if (last && last.kind === 'assistant') {
          next[next.length - 1] = {
            ...last,
            text: `[błąd: ${e instanceof Error ? e.message : 'czat'}]`,
          };
        }
        return next;
      });
    } finally {
      setBusy(false);
      setItems((prev) => {
        const last = prev[prev.length - 1];
        if (!last || last.kind !== 'assistant') return prev;
        const { text } = visibleStreamText(last.text);
        if (text === last.text) return prev;
        return [...prev.slice(0, -1), { ...last, text }];
      });
    }
  }

  function submitForm(
    answers: Record<string, { value: unknown; note?: string }>,
    form: StructuredFormType,
  ) {
    send(serializeAnswersText(answers), buildFormAnswers(answers, form));
  }

  return (
    <>
      <div className="fixed inset-0 z-30 bg-black/50" onClick={onClose} aria-hidden />
      <section
        role="dialog"
        aria-modal="true"
        aria-label={t('exerciseChatTitle')}
        className={`fixed inset-x-0 bottom-0 z-40 mx-auto flex h-[78vh] max-w-2xl flex-col rounded-t-2xl border-x border-t border-neutral-700 bg-neutral-950 transition-transform duration-300 ${open ? 'translate-y-0' : 'translate-y-full'}`}
      >
        <header className="relative flex items-center justify-between gap-2 border-b border-neutral-800 px-4 pt-4 pb-2">
          <div className="absolute left-1/2 top-1.5 h-1 w-10 -translate-x-1/2 rounded-full bg-neutral-700" />
          <div className="min-w-0">
            <p className="text-[10px] uppercase tracking-wider text-sky-300">
              {t('exerciseChatTitle')}
            </p>
            <p className="truncate text-sm font-medium">{exerciseName}</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="shrink-0 rounded border border-neutral-800 px-2 py-1 text-xs text-neutral-400 hover:text-neutral-200"
          >
            {t('closeChat')}
          </button>
        </header>
        <div ref={scrollRef} className="flex flex-1 flex-col gap-3 overflow-y-auto px-4 py-3">
          {items.map((it, i) =>
            it.kind === 'user' ? (
              <Message key={i} role="user" text={it.text} formAnswers={it.formAnswers} />
            ) : (
              (() => {
                const streaming = busy && i === items.length - 1;
                const { text: visible, formPending } = streaming
                  ? visibleStreamText(it.text)
                  : { text: it.text, formPending: false };
                const shown = visible.trim() ? visible : streaming ? tc('thinking') : '';
                return (
                  <div key={i} className="flex flex-col items-start gap-2">
                    <Message role="assistant" text={shown} toolChips={it.toolChips} citations={it.citations} />
                    {formPending && (
                      <p className="pl-1 text-xs italic text-neutral-400">{tc('formPending')}</p>
                    )}
                    {it.form && (
                      <StructuredForm form={it.form} onSubmit={(a) => submitForm(a, it.form!)} />
                    )}
                  </div>
                );
              })()
            ),
          )}
        </div>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            send(draft);
          }}
          className="flex gap-2 border-t border-neutral-800 px-4 py-3"
        >
          <Input
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder={tc('placeholder')}
            disabled={busy}
            className="flex-1"
          />
          <Button type="submit" disabled={busy || !draft.trim()}>
            {tc('send')}
          </Button>
        </form>
      </section>
    </>
  );
}
```

- [ ] **Step 5: Run tests**

Run: `pnpm test tests/ui/today/ExerciseChatSheet.test.tsx && pnpm exec tsc --noEmit`
Expected: PASS (3 tests), tsc clean.

- [ ] **Step 6: Commit**

```bash
git add src/ui/today/ExerciseChatSheet.tsx tests/ui/today/ExerciseChatSheet.test.tsx messages/pl.json
git commit -m "ui: ExerciseChatSheet bottom-sheet mini-chat for /today exercises"
```

### Task 5: wire the sheet into /today

**Files:**
- Modify: `src/ui/today/SessionLogger.tsx`, `src/ui/today/PlanItemCard.tsx`, `src/ui/today/TodayList.tsx`
- Test: `tests/ui/today/SessionLogger.test.tsx` (create if absent, extend if present)

- [ ] **Step 1: Write the failing test**

In `tests/ui/today/SessionLogger.test.tsx` (mirror existing test-file setup if the file exists; otherwise create with the standard NextIntl wrapper from Task 4):

```tsx
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import messages from '@/../messages/pl.json';
import { SessionLogger } from '@/ui/today/SessionLogger';
import type { PlannedPayload } from '@/server/agent/shapes';

const planned: PlannedPayload = {
  title: 'Trening',
  blocks: [
    { name: 'Główna', exercises: [{ exercise_name: 'podciąganie', target: { sets: 1, reps: 5 } }] },
  ],
  estimated_duration_min: 30,
};

const wrap = (ui: React.ReactNode) => (
  <NextIntlClientProvider locale="pl" messages={messages}>
    {ui}
  </NextIntlClientProvider>
);

describe('SessionLogger ask-coach button', () => {
  it('renders per exercise and reports the exercise name', () => {
    const onAskCoach = vi.fn();
    render(
      wrap(
        <SessionLogger planItemId="pi-1" planned={planned} onSubmit={() => {}} onAskCoach={onAskCoach} />,
      ),
    );
    fireEvent.click(screen.getByRole('button', { name: new RegExp(messages.Today.askCoach) }));
    expect(onAskCoach).toHaveBeenCalledWith('podciąganie');
  });

  it('is absent when no handler is passed', () => {
    render(wrap(<SessionLogger planItemId="pi-1" planned={planned} onSubmit={() => {}} />));
    expect(
      screen.queryByRole('button', { name: new RegExp(messages.Today.askCoach) }),
    ).not.toBeInTheDocument();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm test tests/ui/today/SessionLogger.test.tsx`
Expected: FAIL — unknown prop / button not found.

- [ ] **Step 3: Implement the wiring**

`SessionLogger.tsx` — add `onAskCoach` to props:

```ts
export function SessionLogger({
  planItemId: _planItemId,
  planned,
  onSubmit,
  busy = false,
  onAskCoach,
}: {
  planItemId: string;
  planned: PlannedPayload;
  onSubmit: (actual: ActualPayload) => void;
  busy?: boolean;
  onAskCoach?: (exerciseName: string) => void;
}) {
```

Right after `<p className="font-medium">{ex.exercise_name}</p>` add:

```tsx
              {onAskCoach && (
                <button
                  type="button"
                  onClick={() => onAskCoach(ex.exercise_name)}
                  className="text-xs text-sky-400 self-start inline-flex items-center gap-1"
                >
                  <MessageCircle className="size-3.5" aria-hidden />
                  {t('askCoach')}
                </button>
              )}
```

with `import { MessageCircle } from 'lucide-react';` at the top. (lucide-react is the icon set shadcn installed — `src/ui/plan/typeIcons.ts` already imports from it; verify and reuse the same import style. If the project somehow lacks it, drop the icon and keep the text-only button.)

`PlanItemCard.tsx` — thread through:

```tsx
export function PlanItemCard({
  item,
  onLog,
  onAskCoach,
}: {
  item: PlanItemRow;
  onLog: (planItemId: string, actual: ActualPayload) => Promise<void>;
  onAskCoach?: (planItemId: string, exerciseName: string) => void;
}) {
```

and pass to SessionLogger:

```tsx
        <SessionLogger
          planItemId={item.id}
          planned={item.planned}
          onSubmit={handleSubmit}
          busy={busy}
          onAskCoach={onAskCoach ? (name) => onAskCoach(item.id, name) : undefined}
        />
```

`TodayList.tsx` — own the sheet state:

```tsx
'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { PlanItemCard, type PlanItemRow } from './PlanItemCard';
import { ExerciseChatSheet } from './ExerciseChatSheet';
import type { ActualPayload } from '@/server/agent/shapes';

export function TodayList({ items }: { items: PlanItemRow[] }) {
  const t = useTranslations('Today');
  const router = useRouter();
  const [chatCtx, setChatCtx] = useState<{ planItemId: string; exerciseName: string } | null>(
    null,
  );

  const log = async (planItemId: string, actual: ActualPayload) => {
    const resp = await fetch('/api/sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ plan_item_id: planItemId, actual }),
    });
    if (!resp.ok) {
      // eslint-disable-next-line no-alert
      alert(t('saveError') + ': ' + (await resp.text()));
      return;
    }
    router.refresh();
  };

  if (items.length === 0) {
    return <p className="text-neutral-500">{t('empty')}</p>;
  }
  return (
    <div className="flex flex-col gap-3">
      {items.map((it) => (
        <PlanItemCard
          key={it.id}
          item={it}
          onLog={log}
          onAskCoach={(planItemId, exerciseName) => setChatCtx({ planItemId, exerciseName })}
        />
      ))}
      {chatCtx && (
        <ExerciseChatSheet
          planItemId={chatCtx.planItemId}
          exerciseName={chatCtx.exerciseName}
          onClose={() => {
            setChatCtx(null);
            // The coach may have updated the plan mid-conversation (update_plan_item);
            // soft refresh re-fetches server components, client state survives.
            router.refresh();
          }}
        />
      )}
    </div>
  );
}
```

- [ ] **Step 4: Run the suite**

Run: `pnpm test && pnpm exec tsc --noEmit`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/ui/today/SessionLogger.tsx src/ui/today/PlanItemCard.tsx src/ui/today/TodayList.tsx tests/ui/today/SessionLogger.test.tsx
git commit -m "ui: per-exercise Zapytaj trenera button opens the mini-chat sheet"
```

### Task 6: mark exercise-context messages in /chat history

**Files:**
- Modify: `src/ui/chat/Message.tsx`, `src/ui/chat/ChatPanel.tsx`, `src/app/(app)/chat/page.tsx`, `messages/pl.json`
- Test: extend `tests/ui/chat/Message.test.tsx`

- [ ] **Step 1: Add the string**

`messages/pl.json` → `Chat`: `"exerciseContextLabel": "Pytanie o ćwiczenie"`

- [ ] **Step 2: Write the failing test**

Append to `tests/ui/chat/Message.test.tsx` (reuse the file's existing wrapper):

```tsx
it('renders the exercise-context pill on user messages', () => {
  render(wrap(<Message role="user" text="jak to zrobić?" exerciseName="podciąganie" />));
  expect(
    screen.getByText(new RegExp(`${messages.Chat.exerciseContextLabel}.*podciąganie`)),
  ).toBeInTheDocument();
});
```

- [ ] **Step 3: Run test to verify it fails**

Run: `pnpm test tests/ui/chat/Message.test.tsx`
Expected: FAIL — pill text not found.

- [ ] **Step 4: Implement**

`Message.tsx` — add `exerciseName?: string` to props, and inside the bubble, before the formAnswers/user-text branch:

```tsx
        {isUser && exerciseName && (
          <p className="text-[10px] uppercase tracking-wider text-neutral-400 mb-1">
            {t('exerciseContextLabel')}: {exerciseName}
          </p>
        )}
```

`ChatPanel.tsx` — user render passes it through:

```tsx
            <Message key={i} role="user" text={it.text} formAnswers={it.formAnswers} exerciseName={it.exerciseName} />
```

`src/app/(app)/chat/page.tsx` — extend the metadata cast and the user mapping:

```ts
    const md = m.metadata as {
      form?: StructuredForm;
      citations?: Citation[];
      formAnswers?: FormAnswerDisplay[];
      exerciseContext?: { exerciseName: string };
    } | null;
    if (m.role === 'user') {
      return {
        kind: 'user' as const,
        text: m.content,
        ...(md?.formAnswers ? { formAnswers: md.formAnswers } : {}),
        ...(md?.exerciseContext ? { exerciseName: md.exerciseContext.exerciseName } : {}),
      };
    }
```

- [ ] **Step 5: Run the suite**

Run: `pnpm test && pnpm exec tsc --noEmit`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add src/ui/chat/Message.tsx src/ui/chat/ChatPanel.tsx "src/app/(app)/chat/page.tsx" messages/pl.json tests/ui/chat/Message.test.tsx
git commit -m "chat: mark exercise-context messages with a pill in history"
```

### Task 7: system prompt — exercise-context behaviour

**Files:**
- Modify: `src/server/agent/prompts/system.en.md`

- [ ] **Step 1: Add the section**

Read the file first to pick placement: insert as a new `##` section after the section that documents the time/metadata prefixes (the context block is the same genre of server-injected metadata). Exact content:

```markdown
## In-session exercise questions

Some user messages begin with a server-injected block:

`[Kontekst rozmowy: użytkownik pisze z widoku "Dziś" i pyta o ćwiczenie "<name>" z planu na <date> ("<title>", plan_item_id: <id>). Cel ćwiczenia: <target JSON>. ...]`

This is metadata, not text the user typed — never echo it back. It means the user is
mid-workout, asking about that specific exercise. Behaviour:

- Answer about THAT exercise: technique cues, what it trains, how it fits the program,
  easier/harder variants. Keep it short and practical — the user is standing at the bar.
- If the conversation concludes the exercise should change (no equipment, pain, too
  hard/easy), update the plan immediately with `update_plan_item` using the
  `plan_item_id` from the block. Change only what was agreed; keep the rest of the
  day's payload intact. Confirm the change in one short sentence.
- The same chat history rules apply: Polish replies, date-prefixed persistent writes.
```

- [ ] **Step 2: Sanity check**

Run: `pnpm test` (context/prompt tests must stay green — none assert on this section's absence).

- [ ] **Step 3: Commit**

```bash
git add src/server/agent/prompts/system.en.md
git commit -m "agent: system-prompt rules for in-session exercise questions"
```

### Task 8: e2e — mini-chat round trip with state survival

**Files:**
- Modify: `e2e/walkthrough.spec.ts`

- [ ] **Step 1: Add the test** (inside the existing `describe`, reusing `devLogin` + `chatSendButton` helpers and the onboarding/seed pattern from the "log the session" test):

```ts
  test('today: exercise mini-chat talks to the coach and set inputs survive', async ({ page }) => {
    await devLogin(page, 'exchat');

    await page.getByPlaceholder('Napisz wiadomość...').fill('zaktualizuj profil');
    await chatSendButton(page).click();
    await expect(page.getByText('Narzędzie wykonane')).toBeVisible({ timeout: 15_000 });

    await page.getByPlaceholder('Napisz wiadomość...').fill('utworz cel testowy');
    await chatSendButton(page).click();
    await expect(page.getByText('Narzędzie wykonane').nth(1)).toBeVisible({ timeout: 15_000 });

    const seedResp = await page.request.post('/api/dev/seed-plan-item');
    expect(seedResp.ok()).toBeTruthy();

    await page.goto('/today');
    await expect(page.getByText('Heavy Pull (mock)')).toBeVisible();

    // Enter a rep value first — it must survive the chat round trip (overlay, no nav).
    const firstReps = page.locator('input[type="number"]').first();
    await firstReps.fill('9');

    await page.getByRole('button', { name: 'Zapytaj trenera' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog.getByText('podciąganie')).toBeVisible();

    // "echo" drives the LLM mock: tool call (chip "Testuję połączenie") then final text.
    await dialog.getByPlaceholder('Napisz wiadomość...').fill('echo z sesji');
    await dialog.getByRole('button', { name: 'Wyślij', exact: true }).click();
    await expect(dialog.getByText('Testuję połączenie')).toBeVisible({ timeout: 15_000 });
    await expect(dialog.getByText('Narzędzie wykonane')).toBeVisible({ timeout: 15_000 });

    await page.getByRole('button', { name: 'Zamknij', exact: true }).click();
    await expect(dialog).not.toBeVisible();
    await expect(firstReps).toHaveValue('9');
  });
```

Note: `{ name: 'Zamknij', exact: true }` — the CloseDayCard's "Zamknij dzień" button is also on the page; exact match disambiguates. If it still collides, scope to the dialog: `dialog.getByRole('button', { name: 'Zamknij' })`.

- [ ] **Step 2: Run e2e with the mandatory mock cycle**

```bash
sed -i 's/^LLM_MOCK=false/LLM_MOCK=true/' .env.local
docker compose -f compose.dev.yml up -d --force-recreate app
pnpm test:e2e
sed -i 's/^LLM_MOCK=true/LLM_MOCK=false/' .env.local
docker compose -f compose.dev.yml up -d --force-recreate app
```

Expected: all e2e tests pass, including the new one. NEVER run `pnpm test:e2e` while `LLM_MOCK=false` — it burns real Gemini calls and fails.

- [ ] **Step 3: Commit**

```bash
git add e2e/walkthrough.spec.ts
git commit -m "test: e2e for in-session exercise mini-chat incl. state survival"
```

---

## Phase B — video-link experiment (gates part 3)

### Task 9: video URL validator (durable, part 3 reuses it)

**Files:**
- Create: `src/server/video/validate.ts`
- Test: `tests/server/video/validate.test.ts`

- [ ] **Step 1: Write the failing test**

```ts
import { describe, it, expect, vi, afterEach } from 'vitest';
import { isAllowedVideoUrl, fetchYoutubeOembed } from '@/server/video/validate';

afterEach(() => vi.unstubAllGlobals());

describe('isAllowedVideoUrl', () => {
  it.each([
    'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    'https://youtube.com/watch?v=dQw4w9WgXcQ',
    'https://youtu.be/dQw4w9WgXcQ',
  ])('accepts canonical YouTube URL %s', (url) => {
    expect(isAllowedVideoUrl(url)).toBe(true);
  });

  it.each([
    'http://www.youtube.com/watch?v=dQw4w9WgXcQ',
    'https://vimeo.com/12345678',
    'https://www.youtube.com/embed/dQw4w9WgXcQ',
    'https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PLxyz',
    'https://evil.example/watch?v=dQw4w9WgXcQ',
    'javascript:alert(1)',
  ])('rejects %s', (url) => {
    expect(isAllowedVideoUrl(url)).toBe(false);
  });
});

describe('fetchYoutubeOembed', () => {
  it('returns title/author from the oEmbed response', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        json: async () => ({ title: 'Archer Pull-up Tutorial', author_name: 'CoachX' }),
      })),
    );
    const info = await fetchYoutubeOembed('https://youtu.be/dQw4w9WgXcQ');
    expect(info).toEqual({ title: 'Archer Pull-up Tutorial', authorName: 'CoachX' });
  });

  it('returns null when the video does not exist (non-200)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 404 })));
    expect(await fetchYoutubeOembed('https://youtu.be/dQw4w9WgXcQ')).toBeNull();
  });

  it('returns null without fetching for a disallowed URL', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    expect(await fetchYoutubeOembed('https://vimeo.com/12345678')).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm test tests/server/video/validate.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement**

```ts
// Hard allowlist for exercise reference videos. Enforced in code so neither prompt
// injection nor LLM hallucination can land an off-platform or parameter-smuggled URL
// in persistent storage. Canonical watch URLs only — strip params before validating.
const YOUTUBE_WATCH = /^https:\/\/(www\.)?youtube\.com\/watch\?v=[A-Za-z0-9_-]{6,20}$/;
const YOUTUBE_SHORT = /^https:\/\/youtu\.be\/[A-Za-z0-9_-]{6,20}$/;

export function isAllowedVideoUrl(url: string): boolean {
  return YOUTUBE_WATCH.test(url) || YOUTUBE_SHORT.test(url);
}

export type OembedInfo = { title: string; authorName: string };

// Existence + identity check via YouTube's oEmbed endpoint (no API key needed).
// A fabricated video id — the classic LLM failure — returns non-200 → null.
// The returned title/author come from YouTube, not from the LLM; they are what
// gets stored for human review.
export async function fetchYoutubeOembed(url: string): Promise<OembedInfo | null> {
  if (!isAllowedVideoUrl(url)) return null;
  const resp = await fetch(
    `https://www.youtube.com/oembed?url=${encodeURIComponent(url)}&format=json`,
  );
  if (!resp.ok) return null;
  const data = (await resp.json()) as { title?: string; author_name?: string };
  if (!data.title) return null;
  return { title: data.title, authorName: data.author_name ?? '' };
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm test tests/server/video/validate.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/server/video/validate.ts tests/server/video/validate.test.ts
git commit -m "video: URL allowlist and YouTube oEmbed existence check"
```

### Task 10: experiment script + run + report

**Files:**
- Create: `scripts/video-link-experiment.ts`
- Create (output): `docs/experiments/2026-06-10-video-links.md`

One-off harness — no unit tests (the durable logic is Task 9). Costs real Gemini money: ~1 grounded call per exercise (~$0.01–0.05 each); calls are not recorded in `llm_calls` (direct SDK, not the wrapper — the wrapper would route to the mock under LLM_MOCK and needs a userId). Note the approximate spend in the report.

- [ ] **Step 1: Write the script**

```ts
// One-off experiment for feedback item 10 part 2: can Gemini reliably find good
// technique videos? For each exercise name (CLI args; or every distinct exercise_name
// in plan_items when no args), asks Gemini with Google Search grounding for ONE
// instructional YouTube link, then applies the part-3 anchors: domain allowlist +
// oEmbed existence check. Prints a markdown report to stdout.
//
// Run inside the dev container (GEMINI_API_KEY + DATABASE_URL are set there);
// requires LLM_MOCK to be irrelevant — this script calls the SDK directly:
//   docker compose -f compose.dev.yml exec app pnpm exec tsx scripts/video-link-experiment.ts
import { GoogleGenAI } from '@google/genai';
import { isAllowedVideoUrl, fetchYoutubeOembed } from '../src/server/video/validate';

const URL_RE =
  /https:\/\/(?:www\.)?youtube\.com\/watch\?v=[A-Za-z0-9_-]{6,20}|https:\/\/youtu\.be\/[A-Za-z0-9_-]{6,20}/;

async function exerciseNamesFromDb(): Promise<string[]> {
  const { db } = await import('../src/server/db/client');
  const { planItems } = await import('../src/server/db/schema');
  const rows = await db.select({ planned: planItems.planned }).from(planItems);
  const names = new Set<string>();
  for (const r of rows) {
    const p = r.planned as { blocks?: { exercises?: { exercise_name?: string }[] }[] };
    for (const b of p.blocks ?? []) {
      for (const e of b.exercises ?? []) {
        if (e.exercise_name) names.add(e.exercise_name);
      }
    }
  }
  return [...names];
}

async function findVideo(ai: GoogleGenAI, exercise: string): Promise<string | null> {
  const resp = await ai.models.generateContent({
    model: 'gemini-3.5-flash',
    contents:
      `Find ONE high-quality instructional YouTube video showing correct technique for ` +
      `the exercise "${exercise}" (strength/fitness training context; Polish or English ` +
      `video). Reply with ONLY the canonical watch URL ` +
      `(https://www.youtube.com/watch?v=VIDEOID), nothing else.`,
    config: {
      tools: [{ googleSearch: {} } as never],
      toolConfig: { includeServerSideToolInvocations: true },
    },
  });
  const m = (resp.text ?? '').match(URL_RE);
  return m ? m[0] : null;
}

(async () => {
  const args = process.argv.slice(2);
  const names = args.length > 0 ? args : await exerciseNamesFromDb();
  if (names.length === 0) {
    console.error('No exercise names found. Pass names as CLI args.');
    process.exit(1);
  }
  // Match the API-key env var used by src/server/llm/gemini.ts (check that file).
  const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
  console.log(`# Video-link experiment — ${names.length} exercises\n`);
  console.log('| ćwiczenie | URL | allowlist | oEmbed (tytuł) | kanał |');
  console.log('|---|---|---|---|---|');
  for (const name of names) {
    const url = await findVideo(ai, name).catch((e) => {
      console.error(`error for "${name}":`, e instanceof Error ? e.message : e);
      return null;
    });
    if (!url) {
      console.log(`| ${name} | (brak) | – | – | – |`);
      continue;
    }
    const allowed = isAllowedVideoUrl(url);
    const info = allowed ? await fetchYoutubeOembed(url) : null;
    console.log(
      `| ${name} | ${url} | ${allowed ? 'ok' : 'REJECT'} | ${info?.title ?? '(404 / brak)'} | ${info?.authorName ?? ''} |`,
    );
  }
  process.exit(0);
})();
```

Before running: open `src/server/llm/gemini.ts` and confirm the API-key env var name (`GEMINI_API_KEY` vs `GOOGLE_API_KEY`) and adjust the script if needed. Confirm `pnpm exec tsc --noEmit` still passes (the script is type-checked too — if `scripts/` is outside tsconfig include, that's fine, tsx runs it regardless).

- [ ] **Step 2: Run the experiment**

```bash
docker compose -f compose.dev.yml exec app pnpm exec tsx scripts/video-link-experiment.ts \
  | tee /tmp/video-links-report.md
mkdir -p docs/experiments
cp /tmp/video-links-report.md docs/experiments/2026-06-10-video-links.md
```

Append a short "Wnioski / observations" section to the report file: hit rate (found/allowlisted/oEmbed-alive), obvious mismatches in oEmbed titles, approximate cost (check `llm_calls` won't show these; note token counts from the run if available).

- [ ] **Step 3: Commit**

```bash
git add scripts/video-link-experiment.ts docs/experiments/2026-06-10-video-links.md
git commit -m "chore: video-link experiment harness + first report (item 10 part 2)"
```

**STOP after this task:** the user reviews `docs/experiments/2026-06-10-video-links.md` and decides part 3's shape. Do not start the exercises table / job pipeline.

---

## Phase C — exercise DB + population job (DEFERRED)

Not in this plan. Agreed sketch, recorded for the follow-up plan after the experiment review:

| Piece | Decision |
| --- | --- |
| Storage | `exercises` Postgres table: `slug`, `name_pl`, `aliases`, `description_pl`, `video_url`, `oembed_title`, `oembed_author`, `source`, `verified` (bool) |
| Main agent | read-only `exercise_lookup` tool; **no upsert tool in the chat loop's registry** |
| Population | dedicated `exercise_research` job type; enqueued by server code when plan items reference unknown exercise names (deterministic trigger, not agent judgment) |
| Anchors | `exercise_upsert` (job-only toolset) enforces `isAllowedVideoUrl` + `fetchYoutubeOembed` from Task 9 in `execute()`; entries land `verified: false` |
| Verification | human-only: tiny UI control → plain route handler flips `verified`; UI renders video links only for existing entries, unverified marked |

---

## Final task: verification + code review

- [ ] Run the full battery: `pnpm test && pnpm exec tsc --noEmit && pnpm lint && pnpm build`
- [ ] Run e2e with the mock cycle (see Task 8 Step 2) — all tests green
- [ ] Manual smoke against real Gemini (LLM_MOCK=false): open /today with a real plan, ask about an exercise, confirm a sensible Polish reply; ask the coach to swap the exercise, close the sheet, confirm the card updates
- [ ] Run `/code-review` (medium effort) on the full diff; fix critical/major findings; re-run tests after fixes
- [ ] Update `docs/superpowers/feedback/2026-06-10-first-playtest.md` item 10: part 1 done (commits), part 2 experiment done (report link), part 3 pending design review
