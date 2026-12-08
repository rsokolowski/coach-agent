# Photo describer decoupling — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Stop sending image bytes to the trainer LLM; instead a dedicated describer model turns each user photo into a stored Polish description, and the trainer works purely from text (with an `ask_about_photo` escape hatch for on-demand vision).

**Architecture:** A new module `src/server/photos/describe.ts` owns all image-byte → model access. On send, the chat route synchronously describes each new photo and stores the result on the `photos` row. The agent context injects those descriptions as text where images used to go; the trainer never receives `inlineData`. The escape-hatch tool `ask_about_photo` re-runs the describer against the original pixels and returns text.

**Tech Stack:** Next.js 16 route handler, Drizzle/Postgres, `@google/genai` (reused via the existing `generateAgentStream` wrapper), Vitest, Playwright. Spec: `docs/superpowers/specs/2026-06-16-photo-describer-decoupling-design.md`.

---

## File map

- **Create** `src/server/photos/describe.ts` — describer module (`describeNewPhoto`, `answerPhotoQuestion`).
- **Create** `scripts/backfill-photo-descriptions.ts` — one-shot backfill.
- **Create** `tests/server/photos/describe.test.ts` — describer unit tests.
- **Modify** `src/server/db/schema.ts` — add `description`, `describedAt`, `describerModel` to `photos`.
- **Modify** `src/server/llm/gemini.ts` — add `PHOTO_DESCRIBER_MODEL`.
- **Modify** `src/server/photos/store.ts` — add `savePhotoDescription`, `listSentPhotosWithoutDescription`; remove `setPhotoMeta`.
- **Modify** `src/server/agent/tools/photos.ts` — replace `view_photos` + `set_photo_meta` with `ask_about_photo`.
- **Modify** `src/server/agent/tools/index.ts` — registry swap.
- **Modify** `src/server/agent/context.ts` — inject description text; delete `buildPhotoParts` + `PhotoBudget`.
- **Modify** `src/server/agent/loop.ts` — drop the photo budget + `__viewPhotos` injection.
- **Modify** `src/app/api/chat/route.ts` — synchronous ingest describe.
- **Modify** `src/server/agent/prompts/system.en.md` — Photos section.
- **Modify** `src/server/llm/gemini-mock.ts` — describer + `ask_about_photo` branches.
- **Modify** `tests/server/agent/tools/photos.test.ts`, `tests/server/agent/context.test.ts`, `tests/server/agent/loop.test.ts`, `e2e/photos.spec.ts` — follow the behaviour changes.

---

## Task 1: Schema + store helpers (describer-write path)

**Files:**
- Modify: `src/server/db/schema.ts:222-240`
- Modify: `src/server/photos/store.ts`
- Generate: `drizzle/0011_*.sql` (via `pnpm db:generate`)

- [ ] **Step 1: Add the three columns to the `photos` table**

In `src/server/db/schema.ts`, inside the `photos` table definition, add after the `agentNote` line (`:232`):

```ts
    agentNote: text('agent_note'), // short Polish index line; written by the describer at ingest
    description: text('description'), // fuller Polish description shown inline to the trainer
    describedAt: timestamp('described_at', { withTimezone: true }), // when the describer last ran
    describerModel: text('describer_model'), // model id that produced the description
```

(Update the `agentNote` trailing comment as shown; leave `mime`/`width`/etc. untouched.)

- [ ] **Step 2: Generate the migration**

Run: `pnpm db:generate`
Expected: a new `drizzle/0011_*.sql` adding three nullable columns. Open it and confirm it is purely `ALTER TABLE "photos" ADD COLUMN ...` for `description`, `described_at`, `describer_model` — no drops.

- [ ] **Step 3: Add store write/read helpers**

In `src/server/photos/store.ts`, add `isNull` to the drizzle import (`:1`):

```ts
import { and, desc, eq, inArray, isNull, lt } from 'drizzle-orm';
```

Replace the `setPhotoMeta` function (`:65-84`) with:

```ts
// Persist a describer result onto a sent photo. The index line lands in agent_note
// (kept short for [PHOTOS_INDEX]); the fuller description rides in its own column.
export async function savePhotoDescription(
  userId: string,
  id: string,
  d: { kind: string; indexNote: string; description: string; describerModel: string },
): Promise<boolean> {
  if (!PHOTO_ID_RE.test(id)) return false;
  const rows = await db
    .update(photos)
    .set({
      kind: d.kind,
      agentNote: d.indexNote.slice(0, 300),
      description: d.description,
      describedAt: new Date(),
      describerModel: d.describerModel,
    })
    .where(and(eq(photos.id, id), eq(photos.userId, userId), eq(photos.status, 'sent')))
    .returning({ id: photos.id });
  return rows.length > 0;
}

// Backfill helper: sent photos that predate the describer (no description yet).
export async function listSentPhotosWithoutDescription(userId: string): Promise<PhotoRow[]> {
  return db
    .select()
    .from(photos)
    .where(and(eq(photos.userId, userId), eq(photos.status, 'sent'), isNull(photos.description)));
}
```

- [ ] **Step 4: Apply the migration and typecheck**

Run: `DATABASE_URL=postgres://app:dev@localhost:15432/fitness pnpm db:migrate` (dev stack must be up) then `pnpm exec tsc --noEmit`
Expected: "migrations applied"; tsc reports errors ONLY in files still importing `setPhotoMeta` (the photos tool + its test — fixed in Task 3). If tsc is otherwise clean here, that's expected; do not fix the tool yet.

- [ ] **Step 5: Commit**

```bash
git add src/server/db/schema.ts src/server/photos/store.ts drizzle/
git commit -m "db: add photo description columns + describer-write store helpers"
```

---

## Task 2: The describer module

**Files:**
- Modify: `src/server/llm/gemini.ts:21-22`
- Create: `src/server/photos/describe.ts`
- Create: `tests/server/photos/describe.test.ts`

- [ ] **Step 1: Add the describer model constant**

In `src/server/llm/gemini.ts`, after the `PRO_MODEL_ID` line (`:22`):

```ts
export const PRO_MODEL_ID = process.env.GEMINI_PRO_MODEL ?? 'gemini-3.1-pro-preview';
// Model used to turn user photos into text descriptions. Multimodal, one-time per
// photo; configurable so it can drop to a cheaper tier independently of the trainer.
export const PHOTO_DESCRIBER_MODEL = process.env.PHOTO_DESCRIBER_MODEL ?? 'gemini-3.5-flash';
```

- [ ] **Step 2: Write the failing describer test**

Create `tests/server/photos/describe.test.ts`:

```ts
import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockStream = vi.fn();
vi.mock('@/server/llm/gemini', () => ({
  generateAgentStream: (...a: unknown[]) => mockStream(...a),
  recordLlmCall: vi.fn().mockResolvedValue(undefined),
  PHOTO_DESCRIBER_MODEL: 'test-describer',
}));
vi.mock('@/server/photos/fs', () => ({ readPhotoFile: vi.fn() }));
vi.mock('@/server/kb/fs', () => ({ getDataRoot: () => '/tmp/x' }));

import { readPhotoFile } from '@/server/photos/fs';
import { describeNewPhoto, answerPhotoQuestion } from '@/server/photos/describe';

function stream(text: string) {
  return Promise.resolve({
    async *[Symbol.asyncIterator]() {
      yield {
        candidates: [{ content: { parts: [{ text }] } }],
        usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 5 },
      };
    },
  });
}

const REF = { id: '0d9c8f9a-3a51-4d9e-8a2b-1c2d3e4f5a6b', mime: 'image/jpeg' };

beforeEach(() => {
  mockStream.mockReset();
  vi.mocked(readPhotoFile).mockReset();
});

describe('describeNewPhoto', () => {
  it('parses kind/indexNote/description from JSON (even fenced)', async () => {
    vi.mocked(readPhotoFile).mockResolvedValue(Buffer.from('img'));
    mockStream.mockReturnValue(
      stream('```json\n{"kind":"form","indexNote":"forma","description":"opis zdjęcia"}\n```'),
    );
    const out = await describeNewPhoto({ userId: 'u1', photo: REF, userMessage: 'sprawdź formę' });
    expect(out).toEqual({ kind: 'form', indexNote: 'forma', description: 'opis zdjęcia' });
    // describer model is used, not the trainer model
    expect(mockStream.mock.calls[0]![0].model).toBe('test-describer');
  });

  it('returns null when the file is missing', async () => {
    vi.mocked(readPhotoFile).mockResolvedValue(null);
    const out = await describeNewPhoto({ userId: 'u1', photo: REF, userMessage: 'x' });
    expect(out).toBeNull();
    expect(mockStream).not.toHaveBeenCalled();
  });

  it('returns null on unparseable / invalid output', async () => {
    vi.mocked(readPhotoFile).mockResolvedValue(Buffer.from('img'));
    mockStream.mockReturnValue(stream('not json at all'));
    expect(await describeNewPhoto({ userId: 'u1', photo: REF, userMessage: 'x' })).toBeNull();
  });
});

describe('answerPhotoQuestion', () => {
  it('returns the model text answer', async () => {
    vi.mocked(readPhotoFile).mockResolvedValue(Buffer.from('img'));
    mockStream.mockReturnValue(stream('Łokcie lekko zgięte.'));
    const ans = await answerPhotoQuestion({ userId: 'u1', photos: [REF], question: 'kąt łokcia?' });
    expect(ans).toBe('Łokcie lekko zgięte.');
  });
});
```

- [ ] **Step 3: Run it to confirm it fails**

Run: `pnpm test -- describe.test`
Expected: FAIL — `Cannot find module '@/server/photos/describe'`.

- [ ] **Step 4: Implement the describer module**

Create `src/server/photos/describe.ts`:

```ts
import { ThinkingLevel as SdkThinkingLevel, type Part } from '@google/genai';
import { z } from 'zod';
import { generateAgentStream, recordLlmCall, PHOTO_DESCRIBER_MODEL } from '@/server/llm/gemini';
import { readPhotoFile } from '@/server/photos/fs';
import { getDataRoot } from '@/server/kb/fs';
import type { PhotoRef } from '@/server/agent/types';
import { log } from '@/server/log';

// These sentinels appear in the prompt text so LLM_MOCK can tell which describer task
// it is (the mock keys off request text). Keep them in sync with gemini-mock.ts.
const INGEST_TASK = 'ZADANIE: OPIS ZDJĘCIA';
const QUESTION_TASK = 'ZADANIE: ODPOWIEDŹ NA PYTANIE O ZDJĘCIU';

export type PhotoDescription = {
  kind: 'equipment' | 'progress' | 'form' | 'other';
  indexNote: string;
  description: string;
};

const PhotoDescriptionSchema = z.object({
  kind: z.enum(['equipment', 'progress', 'form', 'other']),
  indexNote: z.string().min(1).max(300),
  description: z.string().min(1),
});

// Models sometimes fence JSON or wrap it in prose; strip fences then grab the object.
function parseJsonObject(text: string): unknown {
  const cleaned = text.replace(/```json\s*/gi, '').replace(/```/g, '').trim();
  const m = cleaned.match(/\{[\s\S]*\}/);
  if (!m) return null;
  try {
    return JSON.parse(m[0]);
  } catch {
    return null;
  }
}

// Single describer call through the (mockable) stream wrapper. Thinking minimal —
// describing one image is a perception task, not coaching. Records its own cost.
async function runVisionCall(userId: string, parts: Part[], json: boolean): Promise<string> {
  const stream = await generateAgentStream({
    model: PHOTO_DESCRIBER_MODEL,
    contents: [{ role: 'user', parts }],
    config: {
      thinkingConfig: { thinkingLevel: SdkThinkingLevel.MINIMAL },
      ...(json ? { responseMimeType: 'application/json' } : {}),
    },
  });
  let text = '';
  let usage = { promptTokenCount: 0, candidatesTokenCount: 0, cachedContentTokenCount: 0 };
  for await (const chunk of stream as AsyncIterable<{
    candidates?: { content?: { parts?: { text?: string; thought?: boolean }[] } }[];
    usageMetadata?: {
      promptTokenCount?: number;
      candidatesTokenCount?: number;
      cachedContentTokenCount?: number;
    };
  }>) {
    for (const p of chunk.candidates?.[0]?.content?.parts ?? []) {
      if (!p.thought && p.text) text += p.text;
    }
    if (chunk.usageMetadata) {
      usage = {
        promptTokenCount: chunk.usageMetadata.promptTokenCount ?? usage.promptTokenCount,
        candidatesTokenCount: chunk.usageMetadata.candidatesTokenCount ?? usage.candidatesTokenCount,
        cachedContentTokenCount:
          chunk.usageMetadata.cachedContentTokenCount ?? usage.cachedContentTokenCount,
      };
    }
  }
  await recordLlmCall({
    userId,
    model: PHOTO_DESCRIBER_MODEL,
    inTokens: usage.promptTokenCount,
    outTokens: usage.candidatesTokenCount,
    cachedInTokens: usage.cachedContentTokenCount,
  });
  return text;
}

async function imagePart(userId: string, ref: PhotoRef): Promise<Part | null> {
  const buf = await readPhotoFile(getDataRoot(), userId, ref.id, ref.mime);
  if (!buf) return null;
  return { inlineData: { mimeType: ref.mime, data: buf.toString('base64') } };
}

// Ingest: classify + describe a freshly-sent photo, foregrounding what the user asked.
// Returns null (caller degrades to a placeholder) if the file is gone or output is junk.
export async function describeNewPhoto(args: {
  userId: string;
  photo: PhotoRef;
  userMessage: string;
  recentContext?: string;
}): Promise<PhotoDescription | null> {
  const img = await imagePart(args.userId, args.photo);
  if (!img) {
    log.warn({ userId: args.userId, photoId: args.photo.id }, 'describeNewPhoto: file missing');
    return null;
  }
  const prompt = [
    INGEST_TASK,
    'You are the image-describer for a Polish fitness coaching app. The user sent this photo in chat.',
    'Classify it and describe it IN POLISH, foregrounding what is relevant to the conversation.',
    'kind is one of: equipment (training space/gear) | progress (physique/measurement) | form (a movement/position to critique) | other.',
    'For form: note body position, joint angles, and visible technique faults. For progress: posture/physique cues a coach tracks. For equipment: inventory the usable gear.',
    'Return ONLY JSON: {"kind":"...","indexNote":"<=200 char Polish summary for an index line","description":"a few Polish sentences"}.',
    '',
    `User message: ${args.userMessage || '(brak)'}`,
    args.recentContext ? `Recent chat:\n${args.recentContext}` : '',
  ].join('\n');
  const text = await runVisionCall(args.userId, [img, { text: prompt }], true);
  const parsed = PhotoDescriptionSchema.safeParse(parseJsonObject(text));
  if (!parsed.success) {
    log.warn({ userId: args.userId, photoId: args.photo.id }, 'describeNewPhoto: parse failed');
    return null;
  }
  return parsed.data;
}

// Escape hatch: answer a targeted question against the original pixels. Returns text.
export async function answerPhotoQuestion(args: {
  userId: string;
  photos: PhotoRef[];
  question: string;
  recentContext?: string;
}): Promise<string> {
  const parts: Part[] = [];
  for (const ref of args.photos) {
    parts.push({ text: `[zdjęcie ${ref.id}]` });
    parts.push((await imagePart(args.userId, ref)) ?? { text: '[zdjęcie niedostępne]' });
  }
  parts.push({
    text: [
      QUESTION_TASK,
      "You are the image-describer for a Polish fitness coaching app. Answer the coach's question about the photo(s) above, IN POLISH, concretely and only from what is visible. If something is not visible, say so plainly.",
      '',
      `Question: ${args.question}`,
      args.recentContext ? `Recent chat:\n${args.recentContext}` : '',
    ].join('\n'),
  });
  return (await runVisionCall(args.userId, parts, false)).trim();
}
```

- [ ] **Step 5: Run the test to confirm it passes**

Run: `pnpm test -- describe.test`
Expected: PASS (4 tests).

- [ ] **Step 6: Commit**

```bash
git add src/server/llm/gemini.ts src/server/photos/describe.ts tests/server/photos/describe.test.ts
git commit -m "photos: add describer module (ingest description + ask-about-photo)"
```

---

## Task 3: Swap `view_photos`/`set_photo_meta` for `ask_about_photo`

**Files:**
- Modify: `src/server/agent/tools/photos.ts` (full rewrite)
- Modify: `src/server/agent/tools/index.ts:21,59-61`
- Modify: `tests/server/agent/tools/photos.test.ts` (full rewrite)

- [ ] **Step 1: Rewrite the photos tool test**

Replace the entire contents of `tests/server/agent/tools/photos.test.ts`:

```ts
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/server/photos/store', () => ({ getOwnedPhotos: vi.fn() }));
vi.mock('@/server/photos/describe', () => ({ answerPhotoQuestion: vi.fn() }));

import { getOwnedPhotos } from '@/server/photos/store';
import { answerPhotoQuestion } from '@/server/photos/describe';
import { askAboutPhotoTool } from '@/server/agent/tools/photos';
import type { ToolContext } from '@/server/agent/types';

const ctx: ToolContext = { userId: 'u1', invocationContext: 'chat' };
const PID = '0d9c8f9a-3a51-4d9e-8a2b-1c2d3e4f5a6b';
const PID2 = '1d9c8f9a-3a51-4d9e-8a2b-1c2d3e4f5a6b';

beforeEach(() => {
  vi.mocked(getOwnedPhotos).mockReset();
  vi.mocked(answerPhotoQuestion).mockReset();
});

describe('ask_about_photo', () => {
  it('answers from the describer for owned sent photos and lists missing ids', async () => {
    vi.mocked(getOwnedPhotos).mockResolvedValueOnce([
      { id: PID, mime: 'image/jpeg', status: 'sent' } as never,
    ]);
    vi.mocked(answerPhotoQuestion).mockResolvedValueOnce('Łokcie lekko zgięte.');
    const result = (await askAboutPhotoTool.execute(
      { photo_ids: [PID, PID2], question: 'kąt łokcia?' },
      ctx,
    )) as Record<string, unknown>;
    expect(result.ok).toBe(true);
    expect(result.answer).toBe('Łokcie lekko zgięte.');
    expect(result.missing).toEqual([PID2]);
    expect(answerPhotoQuestion).toHaveBeenCalledWith({
      userId: 'u1',
      photos: [{ id: PID, mime: 'image/jpeg' }],
      question: 'kąt łokcia?',
    });
  });

  it('errors when nothing is found (draft photos are not viewable)', async () => {
    vi.mocked(getOwnedPhotos).mockResolvedValueOnce([
      { id: PID, mime: 'image/jpeg', status: 'draft' } as never,
    ]);
    const result = (await askAboutPhotoTool.execute(
      { photo_ids: [PID], question: 'co widać?' },
      ctx,
    )) as Record<string, unknown>;
    expect(result.ok).toBe(false);
    expect(answerPhotoQuestion).not.toHaveBeenCalled();
  });

  it('rejects more than 6 ids and a missing question', async () => {
    const ids = Array.from({ length: 7 }, (_, i) => PID.replace('0d', `${i}d`));
    await expect(askAboutPhotoTool.execute({ photo_ids: ids, question: 'q' }, ctx)).rejects.toThrow();
    await expect(askAboutPhotoTool.execute({ photo_ids: [PID] }, ctx)).rejects.toThrow();
  });
});
```

- [ ] **Step 2: Run it to confirm it fails**

Run: `pnpm test -- tools/photos.test`
Expected: FAIL — `askAboutPhotoTool` is not exported.

- [ ] **Step 3: Rewrite the photos tool**

Replace the entire contents of `src/server/agent/tools/photos.ts`:

```ts
import { Type, type Schema } from '@google/genai';
import { z } from 'zod';
import { getOwnedPhotos } from '@/server/photos/store';
import { answerPhotoQuestion } from '@/server/photos/describe';
import { MAX_VIEW_PHOTOS } from '@/server/photos/validate';
import type { ToolDef } from '@/server/agent/types';

const AskAboutPhotoInput = z
  .object({
    photo_ids: z.array(z.string().uuid()).min(1).max(MAX_VIEW_PHOTOS),
    question: z.string().min(1).max(1000),
  })
  .strict();

const askAboutPhotoSchema: Schema = {
  type: Type.OBJECT,
  properties: {
    photo_ids: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description: 'Photo ids from [PHOTOS_INDEX] (1-6 per call).',
    },
    question: {
      type: Type.STRING,
      description: 'What you want to know about the photo(s), phrased in Polish.',
    },
  },
  required: ['photo_ids', 'question'],
};

export const askAboutPhotoTool: ToolDef = {
  name: 'ask_about_photo',
  description:
    "Ask a vision model a specific question about stored user photos when [PHOTOS_INDEX] / the chat description doesn't cover what you need — a joint angle, a number on a plate, comparing two progress photos. Returns a Polish text answer. Max 6 photos per call.",
  parameters: askAboutPhotoSchema,
  async execute(input, ctx) {
    const { photo_ids, question } = AskAboutPhotoInput.parse(input);
    const owned = await getOwnedPhotos(ctx.userId, photo_ids);
    const sent = owned.filter((p) => p.status === 'sent');
    const foundIds = new Set(sent.map((p) => p.id));
    const missing = photo_ids.filter((id) => !foundIds.has(id));
    if (sent.length === 0) return { ok: false, error: 'no such photos', missing };
    const answer = await answerPhotoQuestion({
      userId: ctx.userId,
      photos: sent.map((p) => ({ id: p.id, mime: p.mime })),
      question,
    });
    return { ok: true, answer, ...(missing.length > 0 ? { missing } : {}) };
  },
};
```

- [ ] **Step 4: Update the tool registry**

In `src/server/agent/tools/index.ts`, change the import (`:21`):

```ts
import { askAboutPhotoTool } from './photos';
```

and the `// Photos` block (`:59-61`):

```ts
  // Photos
  askAboutPhotoTool,
```

- [ ] **Step 5: Run tests + typecheck**

Run: `pnpm test -- tools/photos.test && pnpm exec tsc --noEmit`
Expected: photos tool tests PASS. tsc now clean (the Task 1 dangling `setPhotoMeta` references are gone). If tsc still flags `setPhotoMeta`, grep for stragglers: `grep -rn setPhotoMeta src/`.

- [ ] **Step 6: Commit**

```bash
git add src/server/agent/tools/photos.ts src/server/agent/tools/index.ts tests/server/agent/tools/photos.test.ts
git commit -m "agent: replace view_photos/set_photo_meta with ask_about_photo"
```

---

## Task 4: Make the trainer text-only (context + loop)

This task swaps inline image bytes for stored description text and removes the photo-byte budget. Context and loop change together so the tree stays compiling.

**Files:**
- Modify: `src/server/agent/context.ts:138-179, 349-390, 16` (imports/helpers)
- Modify: `src/server/agent/loop.ts:19-25, 41-48, 150-211`
- Modify: `tests/server/agent/context.test.ts` (photo handling block)
- Modify: `tests/server/agent/loop.test.ts` (remove view_photos injection test)

- [ ] **Step 1: Update the context photo-handling test**

In `tests/server/agent/context.test.ts`: add `getOwnedPhotos` to the `@/server/photos/store` mock factory (`:17`), e.g.:

```ts
vi.mock('@/server/photos/store', () => ({
  listRecentPhotos: vi.fn(),
  getOwnedPhotos: vi.fn(),
}));
```

Import it alongside `listRecentPhotos` (`:35`):

```ts
import { listRecentPhotos, getOwnedPhotos } from '@/server/photos/store';
```

In `beforeEach`, default it: `vi.mocked(getOwnedPhotos).mockResolvedValue([]);`

Replace the `describe('photo handling', ...)` block's two existing tests (the `inlineData` assertions around `:395-411`) with:

```ts
  it('injects the stored description as text for the current message photo', async () => {
    vi.mocked(getOwnedPhotos).mockResolvedValueOnce([
      { id: PID, mime: 'image/jpeg', kind: 'form', description: 'Zwis na drążku, łokcie zgięte.' } as never,
    ]);
    const contents = await buildInitialContents({
      userId: 'u1',
      userMessage: 'sprawdź',
      recentMessages: [],
      photos: [{ id: PID, mime: 'image/jpeg' }],
      now: NOW,
    });
    const last = contents[contents.length - 1]!;
    const texts = (last.parts ?? []).map((p) => (p as { text?: string }).text ?? '');
    expect(texts.some((t) => t.includes('opis na podstawie fotografii'))).toBe(true);
    expect(texts.some((t) => t.includes('Zwis na drążku'))).toBe(true);
    // The trainer must never receive image bytes.
    expect((last.parts ?? []).some((p) => 'inlineData' in (p as object))).toBe(false);
  });

  it('falls back to a placeholder when a photo has no description yet', async () => {
    vi.mocked(getOwnedPhotos).mockResolvedValueOnce([
      { id: PID, mime: 'image/jpeg', kind: null, description: null } as never,
    ]);
    const contents = await buildInitialContents({
      userId: 'u1',
      userMessage: 'sprawdź',
      recentMessages: [],
      photos: [{ id: PID, mime: 'image/jpeg' }],
      now: NOW,
    });
    const last = contents[contents.length - 1]!;
    const texts = (last.parts ?? []).map((p) => (p as { text?: string }).text ?? '');
    expect(texts.some((t) => t.includes('opis chwilowo niedostępny'))).toBe(true);
  });
```

(`PID` and `NOW` already exist in this file; if `PID` is absent, add `const PID = '0d9c8f9a-3a51-4d9e-8a2b-1c2d3e4f5a6b';` near the top. The old "re-attaches photos on historical user messages" test should be rewritten the same way — assert the history `Content` for the photo-bearing message contains the description text and no `inlineData`.)

- [ ] **Step 2: Run it to confirm it fails**

Run: `pnpm test -- context.test`
Expected: FAIL — current code still emits `inlineData`, and `getOwnedPhotos` isn't called by context yet.

- [ ] **Step 3: Rewrite the photo rendering in context.ts**

In `src/server/agent/context.ts`:

(a) Update the store import (`:16`):

```ts
import { listRecentPhotos, getOwnedPhotos } from '@/server/photos/store';
```

(b) Delete the budget machinery and `buildPhotoParts` entirely — remove `MAX_PHOTO_PARTS_BYTES`, `PhotoBudget`, `newPhotoBudget`, and the whole `buildPhotoParts` function (`:138-179`). Also remove the now-unused `readPhotoFile` import (`:17`) and the `Part` import if nothing else uses it (keep `Content`; check — `Part` is still used by the new helper below, so keep it).

(c) Add a description-rendering helper near where `buildPhotoParts` was:

```ts
// The trainer is text-only: a sent photo is shown as its stored Polish description,
// explicitly framed as derived from a user photo. A photo with no description yet
// (describer failed or still pending) degrades to a placeholder — never bytes.
function photoDescriptionParts(
  refs: PhotoRef[] | undefined,
  descById: Map<string, { description: string | null }>,
): Part[] {
  if (!refs || refs.length === 0) return [];
  return refs.map((ref) => {
    const d = descById.get(ref.id);
    return d?.description
      ? { text: `[Zdjęcie od użytkownika — opis na podstawie fotografii:\n${d.description}]` }
      : { text: '[Zdjęcie od użytkownika — opis chwilowo niedostępny]' };
  });
}
```

(d) Rewrite `buildInitialContents` (`:349-390`) — drop the `budget` parameter and fetch descriptions once:

```ts
export async function buildInitialContents(input: AgentInput): Promise<Content[]> {
  const now = input.now ?? new Date();

  const preamble = await buildPreamble(input, now);
  const preambleContent: Content = { role: 'user', parts: [{ text: preamble }] };

  // Fetch descriptions for every referenced photo (current + history) in one query.
  const allRefs: PhotoRef[] = [
    ...(input.photos ?? []),
    ...input.recentMessages.flatMap((m) => m.photos ?? []),
  ];
  const descById = new Map<string, { description: string | null }>();
  if (allRefs.length > 0) {
    const rows = await getOwnedPhotos(input.userId, allRefs.map((r) => r.id));
    for (const r of rows) descById.set(r.id, { description: r.description });
  }

  const nowLine = `[Teraz: ${formatLocalTime(now)} ${USER_TZ}]`;
  const userParts: Part[] = [{ text: `${nowLine}\n\n${input.userMessage}` }];
  userParts.push(...photoDescriptionParts(input.photos, descById));

  const history: Content[] = input.recentMessages.map((m) => {
    const parts: Part[] = [{ text: `[${formatLocalTime(m.createdAt)}]\n${m.content}` }];
    parts.push(...photoDescriptionParts(m.photos, descById));
    return { role: m.role === 'assistant' ? 'model' : 'user', parts };
  });

  return [preambleContent, ...history, { role: 'user', parts: userParts }];
}
```

- [ ] **Step 4: Strip the photo budget + injection from loop.ts**

In `src/server/agent/loop.ts`:

(a) Replace the context import block (`:19-25`) with just:

```ts
import { buildInitialContents, buildSystemInstruction } from '@/server/agent/context';
```

(b) Replace the budget + contents setup (`:43-47`) with:

```ts
  const systemInstruction = await buildSystemInstruction();
  const contents: Content[] = await buildInitialContents(input);
```

(c) Remove the `injectedPhotoParts` declaration (`:152-154`), the entire `if (result && ... '__viewPhotos' in result)` block (`:177-194`), and the trailing `if (injectedPhotoParts.length > 0) responseParts.push(...injectedPhotoParts);` (`:209`). The loop body keeps building `responseParts` from `functionResponse` only.

- [ ] **Step 5: Fix the loop test**

In `tests/server/agent/loop.test.ts`: remove the test that drives a `view_photos` functionCall and asserts injected image parts (and the now-unused `readPhotoFile`/`getOwnedPhotos` mock wiring if no other test uses them — leave the `vi.mock` factories in place, they're harmless, but delete the specific `it(...)` that exercised `__viewPhotos`). If unsure which test, grep: `grep -n "view_photos\|inlineData\|injected" tests/server/agent/loop.test.ts`.

- [ ] **Step 6: Run tests + typecheck**

Run: `pnpm test -- context.test loop.test && pnpm exec tsc --noEmit`
Expected: PASS, and tsc clean. If tsc flags an unused `Part` import in context.ts, remove it; if it flags `buildPhotoParts`/`newPhotoBudget` still imported anywhere, grep: `grep -rn "buildPhotoParts\|newPhotoBudget\|PhotoBudget" src/`.

- [ ] **Step 7: Commit**

```bash
git add src/server/agent/context.ts src/server/agent/loop.ts tests/server/agent/context.test.ts tests/server/agent/loop.test.ts
git commit -m "agent: trainer reads photo descriptions as text, never image bytes"
```

---

## Task 5: Synchronous ingest describe in the chat route

**Files:**
- Modify: `src/app/api/chat/route.ts:13-14, 166-168`

- [ ] **Step 1: Add imports**

In `src/app/api/chat/route.ts`, extend the photo-store import (`:13`) and add two more (`:14` area):

```ts
import { getOwnedPhotos, markPhotosSent, savePhotoDescription } from '@/server/photos/store';
import { MAX_PHOTOS_PER_MESSAGE } from '@/server/photos/validate';
import { describeNewPhoto } from '@/server/photos/describe';
import { PHOTO_DESCRIBER_MODEL } from '@/server/llm/gemini';
```

- [ ] **Step 2: Describe new photos before streaming**

After `recentMessages` is built (`:167`) and before `return streamAgentSse(...)` (`:169`), insert:

```ts
  // Decouple image understanding from the trainer: describe each newly-sent photo now,
  // store the description, so the (text-only) trainer turn below works from text. One
  // cheap describer call per photo; a failure degrades to a placeholder, never blocks.
  if (photoMeta.length > 0) {
    const recentContext = recentAsc
      .map((m) => `${m.role}: ${m.content}`)
      .join('\n')
      .slice(-2000);
    await Promise.all(
      photoMeta.map(async (p) => {
        try {
          const desc = await describeNewPhoto({
            userId,
            photo: { id: p.id, mime: p.mime },
            userMessage,
            recentContext,
          });
          if (desc) {
            await savePhotoDescription(userId, p.id, { ...desc, describerModel: PHOTO_DESCRIBER_MODEL });
          }
        } catch (err) {
          log.error({ err, userId, photoId: p.id }, 'describeNewPhoto failed');
        }
      }),
    );
  }
```

- [ ] **Step 3: Typecheck**

Run: `pnpm exec tsc --noEmit`
Expected: clean.

- [ ] **Step 4: Commit**

```bash
git add src/app/api/chat/route.ts
git commit -m "chat: describe new photos synchronously on send"
```

---

## Task 6: System prompt — Photos section

**Files:**
- Modify: `src/server/agent/prompts/system.en.md:131, 198-207`

- [ ] **Step 1: Update the [PHOTOS_INDEX] context line (`:131`)**

Replace it with:

```
- `[PHOTOS_INDEX]` — recent stored user photos as `- <id> <date> [<kind>] <note>`. Photos the user sends arrive as a Polish DESCRIPTION (text), framed `[Zdjęcie od użytkownika — opis na podstawie fotografii: ...]`, not as an image. Call `ask_about_photo(photo_ids, question)` when you need a detail the description didn't cover.
```

- [ ] **Step 2: Rewrite the `# Photos` section (`:198-207`)**

Replace the section body with:

```
The user can attach photos to chat messages (equipment, physique/progress, exercise form). You do NOT see pixels: each photo is turned into a Polish description by an image describer and given to you as text, framed `[Zdjęcie od użytkownika — opis na podstawie fotografii: ...]`. The preamble's [PHOTOS_INDEX] lists stored photos as `- <id> <date> [<kind>] <note>`. Photos are a two-way channel: you can also **ask** the user to send one.

- **Speak to the user as if you saw the photo** — react to concrete details from the description, in Polish ("Widzę drążek w futrynie i TRX — to wystarczy na fazę 1."). Keep your confidence proportionate to the description; do not invent details it doesn't mention.
- When the description doesn't cover what you need — a specific joint angle, a number on a plate, whether a position looks safe, comparing two progress photos months apart — call `ask_about_photo` with the photo id(s) from [PHOTOS_INDEX] and a precise Polish question. It returns a fresh text answer from looking at the original photo(s).
- **Proactively request a photo when seeing it would materially change your advice** — the training space/equipment early on, a baseline benchmark to compare against months later, or a setup / held end-position shot before loading a new or risky movement. Say specifically what to capture and why, ask in plain chat (forms have no photo field), and keep it occasional. Only still images are supported (JPEG/PNG/WebP), not video — request position stills, not a filmed rep.
- A description reading "[Zdjęcie od użytkownika — opis chwilowo niedostępny]" means the photo couldn't be processed — say so, never guess its contents. Record durable observations (equipment, benchmarks, form notes) in the workbook/profile as usual.
```

(The describer now owns `kind`/note at ingest, so there is no `set_photo_meta`; the old `view_photos` / "[zdjęcie pominięte — limit rozmiaru]" lines are gone.)

- [ ] **Step 3: Sanity-check no stale tool names remain**

Run: `grep -n "view_photos\|set_photo_meta\|image parts" src/server/agent/prompts/system.en.md`
Expected: no matches.

- [ ] **Step 4: Commit**

```bash
git add src/server/agent/prompts/system.en.md
git commit -m "agent: prompt — photos arrive as descriptions, use ask_about_photo"
```

---

## Task 7: Mock + e2e

**Files:**
- Modify: `src/server/llm/gemini-mock.ts`
- Modify: `e2e/photos.spec.ts`

- [ ] **Step 1: Add describer branches to the mock and retarget the recall keyword**

In `src/server/llm/gemini-mock.ts`:

(a) In `pickChunks`, immediately after `const lower = lastText.toLowerCase();` (`:35`), add:

```ts
  const fullLower = fullText.toLowerCase();

  // Photo describer (ingest): the describer prompt carries this sentinel. Must precede
  // any image/keyword branch because the describer request also carries an image part.
  if (fullLower.includes('zadanie: opis zdjęcia')) {
    const desc = { kind: 'form', indexNote: '[MOCK] forma podciągania', description: '[MOCK] Zwis na drążku, łokcie lekko zgięte, plecy proste.' };
    return [
      {
        candidates: [{ content: { parts: [{ text: JSON.stringify(desc) }] } }],
        usageMetadata: { promptTokenCount: 30, candidatesTokenCount: 20 },
      },
    ];
  }

  // Photo describer (ask_about_photo question mode): returns a plain Polish answer.
  if (fullLower.includes('zadanie: odpowiedź na pytanie o zdjęciu')) {
    return [
      {
        candidates: [{ content: { parts: [{ text: '[MOCK] Na zdjęciu łokcie są lekko zgięte, plecy proste.' }] } }],
        usageMetadata: { promptTokenCount: 30, candidatesTokenCount: 15 },
      },
    ];
  }

  // Trainer turn carrying a photo DESCRIPTION (text, not pixels) → acknowledge it,
  // preserving the e2e assertion that the coach "sees" the photo.
  if (fullLower.includes('opis na podstawie fotografii') && !hasToolResult) {
    return [
      {
        candidates: [{ content: { parts: [{ text: '[MOCK] Widzę zdjęcie. Wygląda dobrze!' }] } }],
        usageMetadata: { promptTokenCount: 40, candidatesTokenCount: 10 },
      },
    ];
  }
```

(b) Retarget the `porownaj zdjecia` branch (`:39-56`) to call the new tool:

```ts
              functionCall: {
                id: 'fc_mock_ask_photo',
                name: 'ask_about_photo',
                args: { photo_ids: ['00000000-0000-4000-8000-000000000000'], question: '[MOCK] Co widać na zdjęciu?' },
              },
```

(c) Remove the now-dead generic image branch (`:58-66`, the `if (hasImage && !hasToolResult)` block): the trainer no longer receives images, and describer/ask requests are matched by sentinel above. Then remove the `hasImage` parameter from `pickChunks`, the `requestHasImage` function (`:406-422`), and its argument in the `mockStream` call (`:426`). Update the header comment block (`:10-16`) to describe the new keywords (`zadanie: opis zdjęcia`, `ask_about_photo`) instead of `view_photos` / "request has an image part".

- [ ] **Step 2: Update the e2e photo spec**

Read `e2e/photos.spec.ts` in full. The upload+send test's assertion on `[MOCK] Widzę zdjęcie. Wygląda dobrze!` still holds (now produced by the description-marker branch after the synchronous describe). If a test exercises the `porownaj zdjecia` recall and asserts a `view_photos` tool-use chip, update that expectation to `ask_about_photo`. Keep the photo-bubble/thumbnail assertions unchanged.

- [ ] **Step 3: Run the unit suite, then e2e**

Run: `pnpm test`
Expected: all unit tests PASS.
Run: `pnpm test:e2e -- photos`
Expected: the chat-photos spec PASSES. (First e2e run can flake on cold compile — rerun once before investigating, per CLAUDE.md.)

- [ ] **Step 4: Commit**

```bash
git add src/server/llm/gemini-mock.ts e2e/photos.spec.ts
git commit -m "test: mock the photo describer + ask_about_photo; update e2e"
```

---

## Task 8: Backfill script

**Files:**
- Create: `scripts/backfill-photo-descriptions.ts`

- [ ] **Step 1: Write the script**

Create `scripts/backfill-photo-descriptions.ts` (run via `tsx`, like `scripts/migrate.ts`; resolves `@/` via tsconfig paths):

```ts
import 'dotenv/config';
import { db } from '@/server/db/client';
import { users } from '@/server/db/schema';
import {
  listSentPhotosWithoutDescription,
  savePhotoDescription,
} from '@/server/photos/store';
import { describeNewPhoto } from '@/server/photos/describe';
import { PHOTO_DESCRIBER_MODEL } from '@/server/llm/gemini';

// One-shot: describe sent photos that predate the describer. Idempotent — only rows
// with a null description are touched. Needs DATABASE_URL, DATA_ROOT, GEMINI_API_KEY.
async function main() {
  const allUsers = await db.select({ id: users.id }).from(users);
  let done = 0;
  for (const u of allUsers) {
    const pending = await listSentPhotosWithoutDescription(u.id);
    for (const p of pending) {
      const desc = await describeNewPhoto({
        userId: u.id,
        photo: { id: p.id, mime: p.mime },
        userMessage: '(backfill — brak kontekstu wiadomości)',
      });
      if (desc) {
        await savePhotoDescription(u.id, p.id, { ...desc, describerModel: PHOTO_DESCRIBER_MODEL });
        done++;
        console.log(`described ${p.id} [${desc.kind}]`);
      } else {
        console.warn(`skipped ${p.id} (file missing or unparseable)`);
      }
    }
  }
  console.log(`backfill complete: ${done} photos described`);
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
```

- [ ] **Step 2: Typecheck**

Run: `pnpm exec tsc --noEmit`
Expected: clean. (Do not run the script against a real DB here; it makes live LLM calls. It runs once on the prod host after deploy — see the spec's Backfill section.)

- [ ] **Step 3: Commit**

```bash
git add scripts/backfill-photo-descriptions.ts
git commit -m "infra: one-shot backfill for photo descriptions"
```

---

## Task 9: Full verification + review

- [ ] **Step 1: Full gate**

Run: `pnpm test && pnpm exec tsc --noEmit && pnpm lint && pnpm build`
Expected: all green. Fix anything that isn't before proceeding.

- [ ] **Step 2: Full e2e**

Run: `pnpm test:e2e`
Expected: green (rerun once on first-run cold-compile flake).

- [ ] **Step 3: Grep for stragglers**

Run: `grep -rn "buildPhotoParts\|newPhotoBudget\|PhotoBudget\|__viewPhotos\|view_photos\|set_photo_meta\|setPhotoMeta" src/ tests/ e2e/`
Expected: no matches (the mock's retargeted comment is fine if it no longer names the old tools).

- [ ] **Step 4: Code review**

Per the user's global instructions, run `/code-review` (medium effort) on the diff; address critical/major findings and re-run until clean. This change is not security-sensitive (no new external input surface), so `/security-review` is optional.

---

## Self-review notes (spec coverage)

- Boundary (spec §3): describer module owns all pixel access — Task 2; `buildPhotoParts`/budget/`__viewPhotos` deleted — Task 4. ✅
- Path A ingest synchronous (spec §4): Task 5 (describe before stream; failure → placeholder). ✅ *Deviation:* the spec's optional "patrzę na zdjęcie…" status event is NOT implemented — it would require a new `AgentEvent` type + UI work; the existing typing indicator covers the wait. Flagged here intentionally.
- Path B trainer text-only (spec §4): Task 4 — description text injected, `inlineData` asserted absent. ✅
- Path C `ask_about_photo` (spec §4): Tasks 2–3 — returns text, audited via the loop's existing `agent_audit` insert. ✅
- Schema (spec §5): Task 1. ✅
- Tools/prompt (spec §6): Tasks 3, 6 — `set_photo_meta` + `view_photos` removed. ✅
- Describer model (spec §7): `PHOTO_DESCRIBER_MODEL` default `gemini-3.5-flash`, minimal thinking, JSON output — Task 2. ✅
- Backfill (spec §8): Task 8. ✅
- Mock + tests (spec §9): Tasks 2,3,4,7. ✅
