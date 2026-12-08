# Photo Two-Pass Completion Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Persist `ask_about_photo` (pass-2) vision analyses to a durable `photo_analysis` table, resurface them in the trainer context, and tighten the photo message shape so the trainer can target pass-2 reliably.

**Architecture:** A photo-specific `photo_analysis` child table (FK → `photos`, CASCADE) records each pass-2 question+answer. The existing `ask_about_photo` tool gains a best-effort write to it (auditing already happens centrally in the agent loop). The context preamble's `[PHOTOS_INDEX]` builder fetches recent analyses and hangs up to 2 per photo under each index line, within a global char budget. Inline current-message photo descriptions get prefixed with their `photo_id`. Storage is deliberately NOT generalized across media — clips will get their own table later.

**Tech Stack:** Next.js 16 / React 19 / TypeScript strict, Postgres 16 + Drizzle ORM, Vitest 4. Spec: `docs/superpowers/specs/2026-06-22-photo-2pass-completion-design.md`.

## Global Constraints

- TypeScript strict + `noUncheckedIndexedAccess`. Imports use the `@/...` alias.
- No real LLM or DB in tests — mock at the module boundary (`vi.mock('@/server/...')`).
- English meta (code, tool names, system prompt instructions); Polish content (stored question/answer, UI). Don't mix.
- Every mutation tool is audited — but auditing is done CENTRALLY in `src/server/agent/loop.ts` (one `agent_audit` row per tool call). Do NOT add a per-tool audit write.
- Migrations: edit `schema.ts` → `pnpm db:generate` → inspect generated SQL → applied on app boot by `scripts/migrate.ts`.
- Commits: imperative mood, scoped prefix (`db:`, `agent:`, `test:`). One commit per task.
- Run `pnpm exec tsc --noEmit`, `pnpm lint`, and `pnpm test` clean before finishing.

---

### Task 1: `photo_analysis` table + migration

**Files:**
- Modify: `src/server/db/schema.ts` (add table after the `photos` table, ~line 264)
- Create: `drizzle/<NNNN>_*.sql` (generated)

**Interfaces:**
- Produces: Drizzle table `photoAnalysis` with columns `id, photoId, question, answer, model, createdAt`.

- [ ] **Step 1: Add the table to `schema.ts`** (immediately after the `photos` pgTable definition, ~line 264). Reuse the imports already present in the file (`pgTable, uuid, text, timestamp, index`):

```ts
export const photoAnalysis = pgTable(
  'photo_analysis',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    // CASCADE so a deleted photo drops its analyses (mirrors the photos→user cascade).
    photoId: uuid('photo_id').notNull().references(() => photos.id, { onDelete: 'cascade' }),
    question: text('question').notNull(), // the trainer's contextual prompt (Polish)
    answer: text('answer').notNull(), // combined Polish vision answer
    model: text('model').notNull(), // model id that produced the answer
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('photo_analysis_photo_created_idx').on(t.photoId, t.createdAt)],
);
```

- [ ] **Step 2: Generate the migration**

Run: `pnpm db:generate`
Expected: a new `drizzle/<NNNN>_*.sql` file is created.

- [ ] **Step 3: Inspect the generated SQL**

Open the new file. Confirm it contains: `CREATE TABLE "photo_analysis"`, a `FOREIGN KEY ("photo_id") REFERENCES "photos"("id") ON DELETE cascade`, and `CREATE INDEX "photo_analysis_photo_created_idx"`. If the FK or index is missing, fix `schema.ts` and re-generate.

- [ ] **Step 4: Typecheck**

Run: `pnpm exec tsc --noEmit`
Expected: PASS (no errors).

- [ ] **Step 5: Commit**

```bash
git add src/server/db/schema.ts drizzle/
git commit -m "db: add photo_analysis table for persisted pass-2 vision analyses"
```

---

### Task 2: Persist analyses in `ask_about_photo`

**Files:**
- Modify: `src/server/photos/store.ts` (add `insertPhotoAnalysis`)
- Modify: `src/server/agent/tools/photos.ts` (call it, best-effort)
- Test: `tests/server/agent/tools/photos.test.ts`

**Interfaces:**
- Consumes: `photoAnalysis` (Task 1); `PHOTO_DESCRIBER_MODEL` from `@/server/llm/gemini`; `answerPhotoQuestion` (existing).
- Produces: `insertPhotoAnalysis(args: { photoIds: string[]; question: string; answer: string; model: string }): Promise<void>`.

- [ ] **Step 1: Add `insertPhotoAnalysis` to `store.ts`.** Add `photoAnalysis` to the existing `schema` import (`import { photos, photoAnalysis } from '@/server/db/schema';`). `db`, `PHOTO_ID_RE` are already imported.

```ts
// Persist one pass-2 analysis row per photo. photoIds are already user-scoped by the
// caller (it filtered to owned 'sent' photos); FK integrity is on photo_id.
export async function insertPhotoAnalysis(args: {
  photoIds: string[];
  question: string;
  answer: string;
  model: string;
}): Promise<void> {
  const valid = args.photoIds.filter((id) => PHOTO_ID_RE.test(id));
  if (valid.length === 0) return;
  await db.insert(photoAnalysis).values(
    valid.map((photoId) => ({
      photoId,
      question: args.question,
      answer: args.answer,
      model: args.model,
    })),
  );
}
```

- [ ] **Step 2: Update the failing test first.** In `tests/server/agent/tools/photos.test.ts`, extend the store mock and add a gemini mock at the top, import + reset the new fn:

```ts
vi.mock('@/server/photos/store', () => ({ getOwnedPhotos: vi.fn(), insertPhotoAnalysis: vi.fn() }));
vi.mock('@/server/photos/describe', () => ({ answerPhotoQuestion: vi.fn() }));
vi.mock('@/server/llm/gemini', () => ({ PHOTO_DESCRIBER_MODEL: 'mock-vision-model' }));

import { getOwnedPhotos, insertPhotoAnalysis } from '@/server/photos/store';
```

Add `vi.mocked(insertPhotoAnalysis).mockReset();` to `beforeEach`. Then add these cases:

```ts
it('persists one analysis per sent photo, tagged with the model', async () => {
  vi.mocked(getOwnedPhotos).mockResolvedValueOnce([
    { id: PID, mime: 'image/jpeg', status: 'sent' } as never,
    { id: PID2, mime: 'image/png', status: 'sent' } as never,
  ]);
  vi.mocked(answerPhotoQuestion).mockResolvedValueOnce('Głęboki przysiad.');
  await askAboutPhotoTool.execute({ photo_ids: [PID, PID2], question: 'głębokość?' }, ctx);
  expect(insertPhotoAnalysis).toHaveBeenCalledWith({
    photoIds: [PID, PID2],
    question: 'głębokość?',
    answer: 'Głęboki przysiad.',
    model: 'mock-vision-model',
  });
});

it('returns the answer even if persistence throws', async () => {
  vi.mocked(getOwnedPhotos).mockResolvedValueOnce([{ id: PID, mime: 'image/jpeg', status: 'sent' } as never]);
  vi.mocked(answerPhotoQuestion).mockResolvedValueOnce('OK.');
  vi.mocked(insertPhotoAnalysis).mockRejectedValueOnce(new Error('db down'));
  const result = (await askAboutPhotoTool.execute({ photo_ids: [PID], question: 'q' }, ctx)) as Record<string, unknown>;
  expect(result.ok).toBe(true);
  expect(result.answer).toBe('OK.');
});

it('does not persist when nothing viewable is found', async () => {
  vi.mocked(getOwnedPhotos).mockResolvedValueOnce([{ id: PID, mime: 'image/jpeg', status: 'draft' } as never]);
  await askAboutPhotoTool.execute({ photo_ids: [PID], question: 'q' }, ctx);
  expect(insertPhotoAnalysis).not.toHaveBeenCalled();
});
```

- [ ] **Step 3: Run the new tests to verify they fail**

Run: `pnpm test tests/server/agent/tools/photos.test.ts`
Expected: the three new cases FAIL (`insertPhotoAnalysis` not called / not imported in the tool yet).

- [ ] **Step 4: Wire persistence into the tool.** In `src/server/agent/tools/photos.ts`, add imports and the best-effort write:

```ts
import { getOwnedPhotos, insertPhotoAnalysis } from '@/server/photos/store';
import { answerPhotoQuestion } from '@/server/photos/describe';
import { PHOTO_DESCRIBER_MODEL } from '@/server/llm/gemini';
import { log } from '@/server/log';
```

Inside `execute`, after `const answer = await answerPhotoQuestion({...});` and before the `return`:

```ts
    // Persist the analysis so it survives context compaction and reappears in
    // [PHOTOS_INDEX] / background jobs. Best-effort: a failed write must never
    // break the answer the trainer just got (mirrors the describer's discipline).
    try {
      await insertPhotoAnalysis({
        photoIds: sent.map((p) => p.id),
        question,
        answer,
        model: PHOTO_DESCRIBER_MODEL,
      });
    } catch (e) {
      log.warn({ err: e, userId: ctx.userId }, 'ask_about_photo: persist analysis failed');
    }
```

- [ ] **Step 5: Run the tests to verify they pass**

Run: `pnpm test tests/server/agent/tools/photos.test.ts`
Expected: PASS (all cases, including the pre-existing ones).

- [ ] **Step 6: Commit**

```bash
git add src/server/photos/store.ts src/server/agent/tools/photos.ts tests/server/agent/tools/photos.test.ts
git commit -m "agent: persist ask_about_photo analyses to photo_analysis (best-effort)"
```

---

### Task 3: Resurface analyses in `[PHOTOS_INDEX]`

**Files:**
- Modify: `src/server/photos/store.ts` (add `listAnalysesForPhotos`)
- Modify: `src/server/agent/context.ts` (fetch + render under the index line)
- Test: `tests/server/agent/context.test.ts`

**Interfaces:**
- Consumes: `photoAnalysis` (Task 1).
- Produces: `listAnalysesForPhotos(photoIds: string[]): Promise<{ photoId: string; question: string; answer: string; createdAt: Date }[]>` (ordered newest-first).

- [ ] **Step 1: Add `listAnalysesForPhotos` to `store.ts`** (`desc`, `inArray`, `PHOTO_ID_RE`, `db`, `photoAnalysis` already available after Task 2):

```ts
export type PhotoAnalysisRow = { photoId: string; question: string; answer: string; createdAt: Date };

// All analyses for the given photos, newest-first. Per-photo cap + char budget are
// applied by the context renderer, not here — the data set is small (bounded by the
// PHOTOS_INDEX photo window).
export async function listAnalysesForPhotos(photoIds: string[]): Promise<PhotoAnalysisRow[]> {
  const valid = photoIds.filter((id) => PHOTO_ID_RE.test(id));
  if (valid.length === 0) return [];
  return db
    .select({
      photoId: photoAnalysis.photoId,
      question: photoAnalysis.question,
      answer: photoAnalysis.answer,
      createdAt: photoAnalysis.createdAt,
    })
    .from(photoAnalysis)
    .where(inArray(photoAnalysis.photoId, valid))
    .orderBy(desc(photoAnalysis.createdAt));
}
```

- [ ] **Step 2: Add the failing test first.** In `tests/server/agent/context.test.ts`:
  - Add `listAnalysesForPhotos: vi.fn()` to the `@/server/photos/store` mock object and the import line.
  - Add `vi.mocked(listAnalysesForPhotos).mockReset();` to `beforeEach`, and a default `vi.mocked(listAnalysesForPhotos).mockResolvedValue([]);` alongside the other default mocks.
  - Add this test (mirror an existing `buildInitialMessages` call in the file for the exact `AgentInput` shape):

```ts
it('resurfaces up to 2 newest analyses under a photo in PHOTOS_INDEX', async () => {
  vi.mocked(listRecentPhotos).mockResolvedValue([
    { id: PHOTO_ID, createdAt: new Date('2026-06-20T10:00:00Z'), kind: 'form', agentNote: 'przysiad', caption: null } as never,
  ]);
  vi.mocked(listAnalysesForPhotos).mockResolvedValue([
    { photoId: PHOTO_ID, question: 'głębokość?', answer: 'Głęboki.', createdAt: new Date('2026-06-21T10:00:00Z') },
    { photoId: PHOTO_ID, question: 'kolana?', answer: 'Kolana do środka.', createdAt: new Date('2026-06-20T12:00:00Z') },
    { photoId: PHOTO_ID, question: 'plecy?', answer: 'Proste.', createdAt: new Date('2026-06-19T12:00:00Z') },
  ]);
  const messages = await buildInitialMessages({
    userId: 'u1', userMessage: 'cześć', recentMessages: [], now: new Date('2026-06-22T10:00:00Z'),
  } as never);
  const preamble = (messages[0]!.parts ?? []).map((p) => p.text).join('');
  expect(preamble).toContain('analiza 2026-06-21: Głęboki.');
  expect(preamble).toContain('analiza 2026-06-20: Kolana do środka.');
  expect(preamble).not.toContain('Proste.'); // 3rd dropped by the 2-per-photo cap
});
```

Define `const PHOTO_ID = '0d9c8f9a-3a51-4d9e-8a2b-1c2d3e4f5a6b';` near the top of the test file if no photo-id constant exists.

- [ ] **Step 3: Run to verify it fails**

Run: `pnpm test tests/server/agent/context.test.ts`
Expected: FAIL (analyses not rendered / `listAnalysesForPhotos` not imported in context.ts).

- [ ] **Step 4: Implement in `context.ts`.**
  - Add `listAnalysesForPhotos` (and its type if useful) to the `@/server/photos/store` import.
  - Add module-level constants near the other context constants:

```ts
const ANALYSES_PER_PHOTO = 2;
const ANALYSES_CHAR_BUDGET = 1500; // total chars the analyses lines may add to [PHOTOS_INDEX]
```

  - In `buildPreamble`, after the `Promise.all([...])` that produces `photoRows`, fetch analyses:

```ts
  const analyses = photoRows.length > 0
    ? await listAnalysesForPhotos(photoRows.map((p) => p.id))
    : [];
  const analysesByPhoto = new Map<string, typeof analyses>();
  for (const a of analyses) {
    const arr = analysesByPhoto.get(a.photoId) ?? [];
    if (arr.length < ANALYSES_PER_PHOTO) arr.push(a); // analyses is newest-first
    analysesByPhoto.set(a.photoId, arr);
  }
```

  - In the `[PHOTOS_INDEX]` rendering loop, after `sections.push(\`- ${p.id} ${date} [${p.kind ?? '?'}] ${note}\`);`, append the analysis lines within the budget:

```ts
      for (const a of analysesByPhoto.get(p.id) ?? []) {
        const aDate = formatLocalTime(a.createdAt).slice(0, 10);
        const line = `    · analiza ${aDate}: ${truncate(a.answer, 120)} (pyt: ${truncate(a.question, 80)})`;
        if (line.length > analysisCharBudget) break; // budget spent — drop remaining (older) lines
        analysisCharBudget -= line.length;
        sections.push(line);
      }
```

  Declare `let analysisCharBudget = ANALYSES_CHAR_BUDGET;` just before the `for (const p of photoRows)` loop. If a `truncate` helper does not already exist in `context.ts`, add one near the top:

```ts
function truncate(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}
```

- [ ] **Step 5: Run to verify it passes**

Run: `pnpm test tests/server/agent/context.test.ts`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add src/server/photos/store.ts src/server/agent/context.ts tests/server/agent/context.test.ts
git commit -m "agent: resurface recent photo analyses under [PHOTOS_INDEX]"
```

---

### Task 4: Tag inline photo descriptions with their `photo_id`

**Files:**
- Modify: `src/server/agent/context.ts` (`neutralPhotoDescParts`)
- Test: `tests/server/agent/context.test.ts`

**Interfaces:** none new — internal change to the inline photo-description text.

- [ ] **Step 1: Add the failing test.** In `tests/server/agent/context.test.ts` (reuse `PHOTO_ID` from Task 3):

```ts
it('tags the inline photo description with the photo id', async () => {
  vi.mocked(getOwnedPhotos).mockResolvedValue([{ id: PHOTO_ID, description: 'Opis zdjęcia.' } as never]);
  const messages = await buildInitialMessages({
    userId: 'u1', userMessage: 'zobacz', photos: [{ id: PHOTO_ID, mime: 'image/jpeg' }],
    recentMessages: [], now: new Date('2026-06-22T10:00:00Z'),
  } as never);
  const last = messages[messages.length - 1]!;
  const text = (last.parts ?? []).map((p) => p.text).join('\n');
  expect(text).toContain(`id ${PHOTO_ID}`);
  expect(text).toContain('Opis zdjęcia.');
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `pnpm test tests/server/agent/context.test.ts`
Expected: FAIL (`id <uuid>` not present in the description part).

- [ ] **Step 3: Implement.** In `neutralPhotoDescParts`, include `ref.id` in both branches (the `'opis na podstawie fotografii'` substring must remain intact — the mock keys off it):

```ts
function neutralPhotoDescParts(
  refs: PhotoRef[] | undefined,
  descById: Map<string, { description: string | null }>,
): LlmTextPart[] {
  if (!refs || refs.length === 0) return [];
  return refs.map((ref) => {
    const d = descById.get(ref.id);
    return d?.description
      ? { type: 'text', text: `[Zdjęcie od użytkownika — id ${ref.id} — opis na podstawie fotografii:\n${d.description}]` }
      : { type: 'text', text: `[Zdjęcie od użytkownika — id ${ref.id} — opis chwilowo niedostępny]` };
  });
}
```

- [ ] **Step 4: Run to verify it passes, and the whole context suite is green**

Run: `pnpm test tests/server/agent/context.test.ts`
Expected: PASS. If any pre-existing test asserted the old description string verbatim, update it to include the `id <uuid>` segment.

- [ ] **Step 5: Commit**

```bash
git add src/server/agent/context.ts tests/server/agent/context.test.ts
git commit -m "agent: tag inline photo descriptions with photo id for pass-2 targeting"
```

---

### Task 5: Prompt guidance (system prompt + tool description)

**Files:**
- Modify: `src/server/agent/prompts/system.en.md` (the photo / `ask_about_photo` section)
- Modify: `src/server/agent/tools/photos.ts` (the `description` string)

**Interfaces:** none — wording only.

- [ ] **Step 1: Update the tool description** in `src/server/agent/tools/photos.ts`:

```ts
  description:
    "Ask a vision model a specific question about stored user photos when [PHOTOS_INDEX] / the chat description doesn't cover what you need — a joint angle, a number on a plate, comparing two progress photos. The auto-description is conversation-shallow (it never saw the goal, profile, or training history), so enrich your question with that context (e.g. 'user trained 3mo, struggling with weight — how deep is the squat, any faults?'). Answers are saved and reappear under the photo in [PHOTOS_INDEX]; don't re-ask what's already there. Returns a Polish text answer. Max 6 photos per call.",
```

- [ ] **Step 2: Update the system prompt photo section.** Open `src/server/agent/prompts/system.en.md`, find the section describing photos / `[PHOTOS_INDEX]` / `ask_about_photo`, and add two bullets (English instructions, per the localization split):

```markdown
- The auto-generated photo description in `[PHOTOS_INDEX]` and inline (`id <uuid> — opis na podstawie fotografii`) is conversation-shallow: it never saw the user's goal, profile, training age, or plan. When you need a real assessment, call `ask_about_photo` and write the question WITH that context (training history, the specific thing you're checking).
- Past `ask_about_photo` answers are saved and reappear under their photo in `[PHOTOS_INDEX]` as `· analiza <date>: ...`. Consult them; do not re-ask what is already answered there.
```

If no dedicated photo section exists, add these under the closest tools/memory section. Keep the English-meta / Polish-content split.

- [ ] **Step 3: Typecheck + full unit suite**

Run: `pnpm exec tsc --noEmit && pnpm test`
Expected: PASS (the system prompt is read from disk; confirm no test pins its exact text — if one does, update it).

- [ ] **Step 4: Commit**

```bash
git add src/server/agent/prompts/system.en.md src/server/agent/tools/photos.ts
git commit -m "agent: prompt guidance — enrich ask_about_photo questions, consult saved analyses"
```

---

## Final verification (after all tasks)

- [ ] `pnpm exec tsc --noEmit` — PASS
- [ ] `pnpm lint` — PASS
- [ ] `pnpm test` — all unit tests PASS
- [ ] `pnpm test:e2e` — PASS (self-contained; the existing photo walkthrough exercises the tool path). Optional but recommended since the message shape changed.
- [ ] Run `/code-review` on the full diff; address critical/major findings; re-run until clean.

## Self-review (plan vs spec)

- **Spec coverage:** §3 table → Task 1; §4 persist (no per-tool audit) → Task 2; §5 resurface (2/photo + char budget) → Task 3; §6 id-tagged message shape → Task 4; §7 prompt guidance → Task 5; §8 tests → folded into Tasks 2–4 (unit) + final e2e. All sections covered.
- **Placeholders:** none — every code/test step carries actual content.
- **Type consistency:** `insertPhotoAnalysis({ photoIds, question, answer, model })` and `listAnalysesForPhotos(photoIds) → { photoId, question, answer, createdAt }[]` are used identically in store, tool, and context tasks. Table/column names match between Task 1 and consumers.
