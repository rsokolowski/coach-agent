# Workbook A/B Split + Async Compaction — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Split the per-goal workbook into a compaction-curated narrative (A = `goal_workbook.markdown`) plus an append-only journal (B = new `workbook_notes` table), give the trainer a single `append_note` tool, and fold B into A with a non-blocking background `compact_workbook` job — bounding the workbook's contribution to the trainer prompt.

**Architecture:** Notes are never deleted; a `last_compacted_at` watermark on `goal_workbook` divides folded (`<= watermark`) from live (`> watermark`) notes. The trainer sees `A + live notes` every turn. `append_note` enqueues a deduped, **non-serialized** durable job when live notes exceed a char cap; the job rewrites A with GLM 5.2 on a new sensitive-pinned `compaction` LLM lane, then advances the watermark via an optimistic update so concurrent appends are never lost.

**Tech Stack:** Next.js 16 / React 19, Postgres 16 + Drizzle ORM, NextAuth v5, the in-repo LLM provider registry (`openrouter`/`gemini`/`mock`), the durable job runner, Vitest 4 (host-side, mocked LLM+DB), Playwright e2e.

**Spec:** `docs/superpowers/specs/2026-06-30-workbook-ab-compaction-design.md`

## Global Constraints

- **No real LLM or DB in tests.** Mock at the module boundary (`vi.mock('@/server/db/client' | '@/server/db/queries' | '@/server/llm/registry' | '@/server/jobs/enqueue', …)`). Host-side only, no network, no Postgres.
- **Localization split:** English meta (tool names, code identifiers, system/compaction prompt instructions, DB columns, status enums). Polish content (workbook notes, compaction output, user-visible strings).
- **TypeScript strict + `noUncheckedIndexedAccess`** — array index access is `T | undefined`; guard or `!` deliberately.
- **Imports use `@/...`** (alias to `src/`). Server-only code stays under `src/server/`, never imported into client components.
- **Health-data routing is load-bearing:** the compaction lane MUST keep `pinRouting: true` (sensitive US/EU `only`-allow-list + `data_collection:'deny'`). Never route the workbook through the `nonpersonal` lane.
- **`OPENROUTER_MODEL_COMPACTION` is required under `LLM_PROVIDER=openrouter`, no fallback** to the trainer model.
- **Caps (char proxies, ~3.5 chars/token):** `A_CAP_CHARS = 7000` (~2k tok), `B_CAP_CHARS = 3500` (~1k tok).
- **Commits:** imperative, scoped prefix (`db:`, `agent:`, `chat:`, `llm:`, `infra:`, `test:`). One commit per task. End every commit message with:
  ```
  Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>
  ```
- **Verify before commit:** `pnpm exec tsc --noEmit` and the task's tests pass. Final task also runs `pnpm test` + `pnpm test:e2e` + `pnpm build`.

## File Structure

| File | Responsibility |
|---|---|
| `src/server/db/schema.ts` | `+ last_compacted_at` on `goal_workbook`; new `workbook_notes` table |
| `drizzle/00XX_*.sql` (generated) | migration + `last_compacted_at` backfill |
| `src/server/workbook/caps.ts` (new) | `A_CAP_CHARS`, `B_CAP_CHARS` |
| `src/lib/llm-sources.ts` | add `'compact_workbook'` source + label key |
| `messages/pl.json` | `AdminUsage.sourceCompactWorkbook` label |
| `src/server/db/queries.ts` | note + watermark + compaction-job query helpers; extend `enqueueJob` union |
| `src/server/jobs/enqueue.ts` | `enqueueCompactWorkbook` (deduped) |
| `src/server/agent/tools/workbook.ts` | replace rewrite/edit with `append_note` |
| `src/server/agent/tools/index.ts` | re-register tools |
| `src/server/agent/loop.ts:81` | forgiven-write-tools set: drop removed tools, add `append_note` |
| `src/server/agent/context.ts` | render `[GOAL_WORKBOOK]` = A + dated live notes |
| `src/server/llm/registry.ts` | `compaction` lane + `isCompactionEnabled()` |
| `src/server/agent/prompts/compaction.en.md` (new) | the compaction system prompt (extra-effort) |
| `src/server/agent/workbook/compaction.ts` (new) | the LLM rewrite call (provider + prompt + cost) |
| `src/server/jobs/handlers/compact-workbook.ts` (new) | the job handler (read → cutoff → rewrite → fold) |
| `src/server/jobs/runner.ts` | non-serialized `compact_workbook` dispatch branch |
| `src/server/agent/prompts/system.en.md` | tools list, workbook desc, close_day, onboarding |
| `src/server/jobs/prompts.ts:72` | close_day job prompt: `append_note` instead of removed tools |
| `src/server/llm/providers/mock.ts`, `src/server/llm/gemini-mock.ts` | append_note + compaction mock branches |
| `.env.example` | `OPENROUTER_MODEL_COMPACTION` |
| tests across the above | unit + e2e |

---

## Task 1: Data-layer foundation (schema, migration, caps, source, queries)

**Files:**
- Modify: `src/server/db/schema.ts` (`goalWorkbook` + new `workbookNotes`)
- Create: `src/server/workbook/caps.ts`
- Modify: `src/lib/llm-sources.ts`
- Modify: `messages/pl.json` (`AdminUsage` namespace)
- Modify: `src/server/db/queries.ts` (helpers + `enqueueJob` union)
- Modify: `src/server/jobs/enqueue.ts` (`enqueueCompactWorkbook`)
- Generate: `drizzle/00XX_*.sql`
- Test: `tests/lib/llm-sources.test.ts` (existing, must still pass)

**Interfaces produced (later tasks rely on these exact names/types):**
- `A_CAP_CHARS: number`, `B_CAP_CHARS: number` from `@/server/workbook/caps`
- `goalWorkbook.lastCompactedAt` (drizzle column, `timestamptz` nullable)
- `workbookNotes` table: `{ id: uuid; goalId: uuid; createdAt: Date; note: string }`
- `appendWorkbookNote(goalId: string, note: string): Promise<void>`
- `listLiveWorkbookNotes(goalId: string, watermark: Date | null): Promise<Array<{ id: string; goalId: string; createdAt: Date; note: string }>>` (oldest-first)
- `liveWorkbookNoteChars(goalId: string, watermark: Date | null): Promise<number>`
- `foldWorkbook(goalId: string, newMarkdown: string, cutoff: Date | null, expectedWatermark: Date | null): Promise<boolean>` (true if it committed)
- `findActiveCompactionJob(goalId: string): Promise<string | null>`
- `enqueueCompactWorkbook(args: { userId: string; goalId: string }): Promise<string | null>`
- `enqueueJob` `type` union now includes `'compact_workbook'`
- `LlmSource` now includes `'compact_workbook'`

- [ ] **Step 1: Add the schema column + table.** In `src/server/db/schema.ts`, change `goalWorkbook` and add `workbookNotes` directly below it:

```ts
export const goalWorkbook = pgTable('goal_workbook', {
  goalId: uuid('goal_id')
    .primaryKey()
    .references(() => goals.id, { onDelete: 'cascade' }),
  markdown: text('markdown').notNull().default(''),
  // Watermark: notes with created_at > this are "live" (shown to the trainer, not yet
  // folded into `markdown`). NULL = never compacted (treat as epoch). See the workbook
  // A/B-compaction spec.
  lastCompactedAt: timestamp('last_compacted_at', { withTimezone: true }),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

// Part B: append-only trainer journal. Notes are never deleted; the goal_workbook
// watermark divides folded from live. goal_id is NOT FK'd so notes survive goal
// archival/deletion as an audit log (mirrors agent_jobs).
export const workbookNotes = pgTable(
  'workbook_notes',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    goalId: uuid('goal_id').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    note: text('note').notNull(),
  },
  (t) => [index('workbook_notes_goal_created_idx').on(t.goalId, t.createdAt)],
);
```

Confirm `index` and `timestamp` are already imported at the top of `schema.ts` (they are, used by other tables).

- [ ] **Step 2: Generate the migration.**

Run: `pnpm db:generate`
Expected: a new `drizzle/00XX_*.sql` adding the `last_compacted_at` column, the `workbook_notes` table, and the index. Inspect it.

- [ ] **Step 3: Append the backfill to the generated SQL.** Add this line to the end of the generated migration file so existing rows preserve current behaviour (A fully curated, zero live notes):

```sql
UPDATE "goal_workbook" SET "last_compacted_at" = now() WHERE "last_compacted_at" IS NULL;
```

- [ ] **Step 4: Add caps constants.** Create `src/server/workbook/caps.ts`:

```ts
// Char-based proxies for the workbook token soft-caps (~3.5 chars/token for this
// mixed EN-prompt + PL-content stream). Both caps are soft/eventual — enforced only
// when a compaction actually runs. See the workbook A/B-compaction spec §8.
export const A_CAP_CHARS = 7000; // part A target (~2k tokens); compaction prunes toward this
export const B_CAP_CHARS = 3500; // live-notes (part B) threshold (~1k tokens); append_note trigger
```

- [ ] **Step 5: Register the new LLM source.** In `src/lib/llm-sources.ts`, add `'compact_workbook'` to `LLM_SOURCES` and `compact_workbook: 'sourceCompactWorkbook'` to `SOURCE_LABEL_KEY`. Then add `"sourceCompactWorkbook": "Kompaktacja notatnika"` under the `AdminUsage` namespace in `messages/pl.json` (the `tests/lib/llm-sources.test.ts` coverage test fails without both).

- [ ] **Step 6: Add the query helpers.** In `src/server/db/queries.ts`, ensure `gt`, `asc`, `isNull`, `inArray` are imported from `drizzle-orm` (add any missing), import `workbookNotes` from the schema, then add:

```ts
export async function appendWorkbookNote(goalId: string, note: string): Promise<void> {
  await db.insert(workbookNotes).values({ goalId, note });
}

// Live notes for a goal: created_at strictly after the watermark (NULL watermark = epoch),
// oldest-first (the order the compaction prompt and the prompt-view render them in).
export async function listLiveWorkbookNotes(goalId: string, watermark: Date | null) {
  return db
    .select()
    .from(workbookNotes)
    .where(and(eq(workbookNotes.goalId, goalId), gt(workbookNotes.createdAt, watermark ?? new Date(0))))
    .orderBy(asc(workbookNotes.createdAt));
}

export async function liveWorkbookNoteChars(goalId: string, watermark: Date | null): Promise<number> {
  const rows = await db
    .select({ n: sql<string>`coalesce(sum(length(${workbookNotes.note})), 0)` })
    .from(workbookNotes)
    .where(and(eq(workbookNotes.goalId, goalId), gt(workbookNotes.createdAt, watermark ?? new Date(0))));
  return Number(rows[0]?.n ?? 0);
}

// Optimistic fold: write the rewritten A and advance the watermark to `cutoff`, but ONLY if
// the row's watermark still equals `expectedWatermark` (no concurrent compaction won first).
// Returns false (no-op) when a concurrent run already advanced it.
export async function foldWorkbook(
  goalId: string,
  newMarkdown: string,
  cutoff: Date | null,
  expectedWatermark: Date | null,
): Promise<boolean> {
  const res = await db
    .update(goalWorkbook)
    .set({ markdown: newMarkdown, lastCompactedAt: cutoff, updatedAt: new Date() })
    .where(
      and(
        eq(goalWorkbook.goalId, goalId),
        expectedWatermark === null
          ? isNull(goalWorkbook.lastCompactedAt)
          : eq(goalWorkbook.lastCompactedAt, expectedWatermark),
      ),
    )
    .returning({ goalId: goalWorkbook.goalId });
  return res.length > 0;
}

// An already-active (pending|running) compaction job for this goal, for enqueue dedup.
export async function findActiveCompactionJob(goalId: string): Promise<string | null> {
  const rows = await db
    .select({ id: agentJobs.id })
    .from(agentJobs)
    .where(
      and(
        eq(agentJobs.goalId, goalId),
        eq(agentJobs.type, 'compact_workbook'),
        inArray(agentJobs.status, ['pending', 'running']),
      ),
    )
    .limit(1);
  return rows[0]?.id ?? null;
}
```

- [ ] **Step 7: Extend the `enqueueJob` type union.** In `src/server/db/queries.ts`, add `'compact_workbook'` to the `type` union of `enqueueJob`'s args:

```ts
  type: 'chat_turn' | 'close_day' | 'comeback_turn' | 'exercise_research' | 'manual' | 'compact_workbook';
```

- [ ] **Step 8: Add the deduped enqueue wrapper.** In `src/server/jobs/enqueue.ts`, import `findActiveCompactionJob` from queries and add:

```ts
// Enqueue a deduped, non-serialized compaction job. Reuses an already-active one for the
// same goal rather than queuing a second (mirrors enqueueCloseDay). Returns the job id, or
// the existing id when deduped.
export async function enqueueCompactWorkbook(args: {
  userId: string;
  goalId: string;
}): Promise<string> {
  const existing = await findActiveCompactionJob(args.goalId);
  if (existing) return existing;
  return enqueueJob({ userId: args.userId, goalId: args.goalId, type: 'compact_workbook', payload: {} });
}
```

(Note: import line becomes `import { enqueueJob, findActiveCloseDayJob, findActiveCompactionJob } from '@/server/db/queries';`.)

- [ ] **Step 9: Verify compile + source test.**

Run: `pnpm exec tsc --noEmit`
Expected: PASS.
Run: `pnpm test tests/lib/llm-sources.test.ts`
Expected: PASS (source + label coverage).

- [ ] **Step 10: Commit.**

```bash
git add src/server/db/schema.ts drizzle/ src/server/workbook/caps.ts src/lib/llm-sources.ts messages/pl.json src/server/db/queries.ts src/server/jobs/enqueue.ts
git commit -m "$(printf 'db: workbook A/B schema, watermark, caps, and query helpers\n\nCo-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>')"
```

---

## Task 2: Render A + live notes in the trainer context

**Files:**
- Modify: `src/server/agent/context.ts` (the `[GOAL_WORKBOOK]` block in `buildPreamble`)
- Test: `tests/server/agent/context.test.ts`

**Interfaces:**
- Consumes: `listLiveWorkbookNotes`, `goalWorkbook.lastCompactedAt` (Task 1); `formatLocalTime` (existing, same file).
- Produces: `[GOAL_WORKBOOK]` now contains A, then a `## Dziennik (nowe notatki od ostatniej kompaktacji)` block of dated live notes (omitted when none).

- [ ] **Step 1: Write the failing test.** Add to `tests/server/agent/context.test.ts` (follow the file's existing mock setup for `@/server/db/queries`; add `listLiveWorkbookNotes` to the mocked module and `lastCompactedAt` to the workbook row the mock returns). Assert against the built preamble string:

```ts
it('renders [GOAL_WORKBOOK] as A plus dated live notes', async () => {
  // workbook row mock: { markdown: '## Aktualny stan\nbaza', lastCompactedAt: new Date('2026-06-29T00:00:00Z') }
  // listLiveWorkbookNotes mock returns one note:
  //   [{ id: 'n1', goalId: 'g1', createdAt: new Date('2026-06-30T12:00:00Z'), note: 'WCU 6kg 4x5' }]
  const text = await buildPreambleForTest(); // the file's existing helper that invokes buildInitialMessages/buildPreamble
  expect(text).toContain('[GOAL_WORKBOOK]');
  expect(text).toContain('## Aktualny stan');
  expect(text).toContain('## Dziennik (nowe notatki od ostatniej kompaktacji)');
  expect(text).toContain('WCU 6kg 4x5');
  // the note carries a local-time prefix
  expect(text).toMatch(/\[2026-06-30 \d{2}:\d{2} Wt\]/);
});

it('omits the Dziennik block when there are no live notes', async () => {
  // listLiveWorkbookNotes mock returns []
  const text = await buildPreambleForTest();
  expect(text).toContain('[GOAL_WORKBOOK]');
  expect(text).not.toContain('## Dziennik');
});
```

If the test file has no existing "build preamble" helper, drive it the way the file's other cases do (they already exercise `buildInitialMessages` and assert on the first message's text — reuse that path and read `messages[0].parts[0].text`).

- [ ] **Step 2: Run it to verify it fails.**

Run: `pnpm test tests/server/agent/context.test.ts`
Expected: FAIL (no `## Dziennik` rendering yet; `listLiveWorkbookNotes` mock unused).

- [ ] **Step 3: Implement the rendering.** In `src/server/agent/context.ts`, import `listLiveWorkbookNotes` from queries. Replace the existing `[GOAL_WORKBOOK]` block (currently `sections.push('[GOAL_WORKBOOK]'); sections.push(workbook && workbook.markdown ? workbook.markdown : '(pusty)'); sections.push('');`) with:

```ts
    sections.push('[GOAL_WORKBOOK]');
    sections.push(workbook && workbook.markdown ? workbook.markdown : '(pusty)');
    const liveNotes = await listLiveWorkbookNotes(activeGoal.id, workbook?.lastCompactedAt ?? null);
    if (liveNotes.length > 0) {
      sections.push('');
      sections.push('## Dziennik (nowe notatki od ostatniej kompaktacji)');
      for (const n of liveNotes) {
        sections.push(`[${formatLocalTime(n.createdAt)}]\n${n.note}`);
      }
    }
    sections.push('');
```

(`workbook` is already read inside the `if (activeGoal)` block via the goal-scoped `Promise.all`; this adds one sequential query after it, which is fine.)

- [ ] **Step 4: Run the test to verify it passes.**

Run: `pnpm test tests/server/agent/context.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit.**

```bash
git add src/server/agent/context.ts tests/server/agent/context.test.ts
git commit -m "$(printf 'agent: render workbook as A plus dated live notes\n\nCo-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>')"
```

---

## Task 3: Replace workbook tools with `append_note`

**Files:**
- Modify: `src/server/agent/tools/workbook.ts` (delete rewrite/edit, add append_note)
- Modify: `src/server/agent/tools/index.ts`
- Modify: `src/server/agent/loop.ts:81` (forgiven-write-tools set)
- Replace: `tests/server/agent/tools/workbook.test.ts`
- Modify: `tests/server/agent/tools/schema-required-alignment.test.ts:51-52`

**Interfaces:**
- Consumes: `appendWorkbookNote`, `readGoalWorkbook`, `liveWorkbookNoteChars` (Task 1); `enqueueCompactWorkbook` (Task 1); `B_CAP_CHARS` (Task 1); `isCompactionEnabled` (Task 4 — see note).
- Produces: `appendNoteTool: ToolDef` (name `append_note`), `AppendNoteInput` (zod). `workbookRewriteTool`/`workbookEditTool`/`RewriteInput`/`EditInput` are GONE.

> **Ordering note:** this task imports `isCompactionEnabled` from Task 4. Either do Task 4 first, or in this task add a temporary local `() => true` and replace it in Task 4. Recommended: do Task 4 before Task 3. (The task numbers are a reading order, not a hard dependency order — the subagent runner reviews each independently.)

- [ ] **Step 1: Write the new failing tests.** Replace the entire contents of `tests/server/agent/tools/workbook.test.ts` with:

```ts
import { describe, it, expect, vi, beforeEach } from 'vitest';

const appendWorkbookNote = vi.fn(async () => {});
const readGoalWorkbook = vi.fn(async () => ({ markdown: '', lastCompactedAt: null }));
const liveWorkbookNoteChars = vi.fn(async () => 0);
vi.mock('@/server/db/queries', () => ({ appendWorkbookNote, readGoalWorkbook, liveWorkbookNoteChars }));

const enqueueCompactWorkbook = vi.fn(async () => 'job1');
vi.mock('@/server/jobs/enqueue', () => ({ enqueueCompactWorkbook }));

const isCompactionEnabled = vi.fn(() => true);
vi.mock('@/server/llm/registry', () => ({ isCompactionEnabled }));

import { appendNoteTool } from '@/server/agent/tools/workbook';
import { B_CAP_CHARS } from '@/server/workbook/caps';

beforeEach(() => {
  vi.clearAllMocks();
  readGoalWorkbook.mockResolvedValue({ markdown: '', lastCompactedAt: null });
  liveWorkbookNoteChars.mockResolvedValue(0);
  isCompactionEnabled.mockReturnValue(true);
});

describe('append_note', () => {
  it('refuses without an active goal', async () => {
    await expect(
      appendNoteTool.execute({ note: 'x' }, { userId: 'u1', invocationContext: 'chat' }),
    ).rejects.toThrow(/active goal/);
  });

  it('inserts the note for the active goal', async () => {
    await appendNoteTool.execute({ note: 'WCU 6kg 4x5' }, { userId: 'u1', activeGoalId: 'g1', invocationContext: 'chat' });
    expect(appendWorkbookNote).toHaveBeenCalledWith('g1', 'WCU 6kg 4x5');
  });

  it('does NOT enqueue compaction when live notes are under the cap', async () => {
    liveWorkbookNoteChars.mockResolvedValue(B_CAP_CHARS - 1);
    await appendNoteTool.execute({ note: 'x' }, { userId: 'u1', activeGoalId: 'g1', invocationContext: 'chat' });
    expect(enqueueCompactWorkbook).not.toHaveBeenCalled();
  });

  it('enqueues compaction when live notes exceed the cap', async () => {
    liveWorkbookNoteChars.mockResolvedValue(B_CAP_CHARS + 1);
    await appendNoteTool.execute({ note: 'x' }, { userId: 'u1', activeGoalId: 'g1', invocationContext: 'chat' });
    expect(enqueueCompactWorkbook).toHaveBeenCalledWith({ userId: 'u1', goalId: 'g1' });
  });

  it('skips the enqueue when compaction is not configured', async () => {
    liveWorkbookNoteChars.mockResolvedValue(B_CAP_CHARS + 1);
    isCompactionEnabled.mockReturnValue(false);
    await appendNoteTool.execute({ note: 'x' }, { userId: 'u1', activeGoalId: 'g1', invocationContext: 'chat' });
    expect(enqueueCompactWorkbook).not.toHaveBeenCalled();
  });
});
```

- [ ] **Step 2: Run it to verify it fails.**

Run: `pnpm test tests/server/agent/tools/workbook.test.ts`
Expected: FAIL (`appendNoteTool` not exported).

- [ ] **Step 3: Rewrite the tool file.** Replace the entire contents of `src/server/agent/tools/workbook.ts` with:

```ts
import { Type, type Schema } from '@google/genai';
import { z } from 'zod';
import type { ToolDef } from '@/server/agent/types';
import { appendWorkbookNote, readGoalWorkbook, liveWorkbookNoteChars } from '@/server/db/queries';
import { enqueueCompactWorkbook } from '@/server/jobs/enqueue';
import { isCompactionEnabled } from '@/server/llm/registry';
import { B_CAP_CHARS } from '@/server/workbook/caps';

export const AppendNoteInput = z.object({ note: z.string().min(1) }).strict();

const appendSchema: Schema = {
  type: Type.OBJECT,
  description:
    'Append a dated note to the active goal\'s workbook journal. The note is timestamped automatically and is visible to you next turn, until a background pass folds it into the curated narrative. This is your ONLY way to write to the workbook.',
  properties: {
    note: {
      type: Type.STRING,
      description: 'Treść notatki (markdown, po polsku). Nie dodawaj daty — zostanie dodana automatycznie.',
    },
  },
  required: ['note'],
};

export const appendNoteTool: ToolDef = {
  name: 'append_note',
  description: "Append a dated note to the active goal's workbook journal (the trainer's only workbook-write tool).",
  parameters: appendSchema,
  async execute(input, ctx) {
    if (!ctx.activeGoalId) throw new Error('no active goal — create one first with create_goal');
    const { note } = AppendNoteInput.parse(input);
    await appendWorkbookNote(ctx.activeGoalId, note);
    // Lazy/eventual cap: when the live journal crosses the threshold, kick off a background
    // compaction (deduped). Skip when unconfigured — a queued job would just fail-fast.
    const wb = await readGoalWorkbook(ctx.activeGoalId);
    const liveChars = await liveWorkbookNoteChars(ctx.activeGoalId, wb?.lastCompactedAt ?? null);
    if (liveChars > B_CAP_CHARS && isCompactionEnabled()) {
      await enqueueCompactWorkbook({ userId: ctx.userId, goalId: ctx.activeGoalId });
    }
    return { ok: true };
  },
};
```

- [ ] **Step 4: Re-register tools.** In `src/server/agent/tools/index.ts`: change the import `import { workbookRewriteTool, workbookEditTool } from './workbook';` to `import { appendNoteTool } from './workbook';`, and in `allTools` replace the two `workbookRewriteTool, workbookEditTool` entries (under `// Workbook`) with `appendNoteTool`.

- [ ] **Step 5: Fix the forgiven-write-tools set.** In `src/server/agent/loop.ts` (line ~81), change `'chart_define', 'workbook_edit', 'workbook_rewrite',` to `'chart_define', 'append_note',`.

- [ ] **Step 6: Fix the schema-alignment test.** In `tests/server/agent/tools/schema-required-alignment.test.ts`, replace the two lines `workbook_rewrite: RewriteInput,` / `workbook_edit: EditInput,` with `append_note: AppendNoteInput,` and update that file's import from `@/server/agent/tools/workbook` to import `AppendNoteInput` instead of `RewriteInput, EditInput`.

- [ ] **Step 7: Run the tests + compile.**

Run: `pnpm test tests/server/agent/tools/workbook.test.ts tests/server/agent/tools/schema-required-alignment.test.ts`
Expected: PASS.
Run: `pnpm exec tsc --noEmit`
Expected: PASS.

- [ ] **Step 8: Commit.**

```bash
git add src/server/agent/tools/workbook.ts src/server/agent/tools/index.ts src/server/agent/loop.ts tests/server/agent/tools/workbook.test.ts tests/server/agent/tools/schema-required-alignment.test.ts
git commit -m "$(printf 'agent: replace workbook_rewrite/edit with append_note tool\n\nCo-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>')"
```

---

## Task 4: Add the sensitive-pinned `compaction` LLM lane

**Files:**
- Modify: `src/server/llm/registry.ts`
- Test: `tests/server/llm/registry.test.ts` (create if absent)

**Interfaces:**
- Produces: `Lane` now includes `'compaction'`; `getProvider('compaction')` returns a sensitive-pinned provider using `OPENROUTER_MODEL_COMPACTION`; `isCompactionEnabled(): boolean`.

- [ ] **Step 1: Write the failing test.** Create/extend `tests/server/llm/registry.test.ts`:

```ts
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { getProvider, isCompactionEnabled } from '@/server/llm/registry';

const ENV = { ...process.env };
beforeEach(() => {
  delete process.env.LLM_MOCK;
  process.env.LLM_PROVIDER = 'openrouter';
  process.env.OPENROUTER_API_KEY = 'k';
});
afterEach(() => { process.env = { ...ENV }; });

describe('compaction lane', () => {
  it('uses OPENROUTER_MODEL_COMPACTION', () => {
    process.env.OPENROUTER_MODEL_COMPACTION = 'z-ai/glm-5.2';
    expect(getProvider('compaction').modelId).toBe('z-ai/glm-5.2');
  });

  it('throws when the model env is unset (no fallback)', () => {
    delete process.env.OPENROUTER_MODEL_COMPACTION;
    expect(() => getProvider('compaction')).toThrow(/OPENROUTER_MODEL_COMPACTION/);
  });

  it('isCompactionEnabled reflects the env under openrouter', () => {
    delete process.env.OPENROUTER_MODEL_COMPACTION;
    expect(isCompactionEnabled()).toBe(false);
    process.env.OPENROUTER_MODEL_COMPACTION = 'z-ai/glm-5.2';
    expect(isCompactionEnabled()).toBe(true);
  });

  it('isCompactionEnabled is true under LLM_MOCK regardless of env', () => {
    process.env.LLM_MOCK = 'true';
    delete process.env.OPENROUTER_MODEL_COMPACTION;
    expect(isCompactionEnabled()).toBe(true);
  });
});
```

- [ ] **Step 2: Run it to verify it fails.**

Run: `pnpm test tests/server/llm/registry.test.ts`
Expected: FAIL (`'compaction'` not a valid `Lane`; `isCompactionEnabled` not exported).

- [ ] **Step 3: Implement the lane.** In `src/server/llm/registry.ts`:
  - Change the `Lane` type to `export type Lane = 'sensitive' | 'nonpersonal' | 'compaction';`
  - Inside `getProvider`, **after** the `LLM_MOCK` short-circuit and **before** the final `return buildProvider(... 'sensitive' ...)`, add:

```ts
  // Compaction lane: the workbook-compaction rewrite. Personal health data, so it reuses
  // the SAME sensitive US/EU region pin (pinRouting: true) — only the model differs. The
  // model env is REQUIRED (requireEnv throws): no fallback to the trainer model.
  if (lane === 'compaction') {
    return buildProvider(process.env.LLM_PROVIDER ?? 'gemini', {
      openrouterModelEnv: 'OPENROUTER_MODEL_COMPACTION',
      pinRouting: true,
    });
  }
```

  - Add the exported helper (used by `append_note` to decide whether queuing a compaction is worthwhile):

```ts
// Whether a compaction job can actually run: always under the mock or a gemini deploy;
// under openrouter it needs OPENROUTER_MODEL_COMPACTION set (else the job would fail-fast).
export function isCompactionEnabled(): boolean {
  if (process.env.LLM_MOCK === 'true') return true;
  if ((process.env.LLM_PROVIDER ?? 'gemini') !== 'openrouter') return true;
  return Boolean(process.env.OPENROUTER_MODEL_COMPACTION?.trim());
}
```

- [ ] **Step 4: Run the test to verify it passes.**

Run: `pnpm test tests/server/llm/registry.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit.**

```bash
git add src/server/llm/registry.ts tests/server/llm/registry.test.ts
git commit -m "$(printf 'llm: add sensitive-pinned compaction lane (GLM 5.2, no fallback)\n\nCo-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>')"
```

---

## Task 5: Write the compaction prompt (extra effort)

**Files:**
- Create: `src/server/agent/prompts/compaction.en.md`

This task has no code test (a prompt file). Its correctness is reviewed by reading. The prompt OWNS the workbook structure (the taxonomy left the trainer's system prompt). Quality here directly determines whether compaction preserves or degrades the workbook, so this is the highest-care artifact in the plan.

- [ ] **Step 1: Write the prompt file.** Create `src/server/agent/prompts/compaction.en.md` with exactly:

```markdown
# Workbook compaction pass

You are a meticulous maintenance step for an AI fitness coach. You are NOT the coach and
you never address the user. Your single job: rewrite part **A** of one goal's training
workbook so it stays concise, well-structured, and current after integrating new journal
notes (part **B**).

## What you receive

- `[USER_PROFILE]` — the athlete's durable, CROSS-GOAL dossier (injuries, equipment,
  parallel sports, scheduling, what coaching approaches work). **Context only.** Never copy
  profile content into the workbook — the workbook is goal-specific. Use it only to judge
  what is already-known background versus a genuinely new, goal-relevant fact.
- `[NOTATNIK — część A (obecna)]` — the current curated workbook (may be empty for a new
  goal). Polish markdown.
- `[NOWE NOTATKI — część B do zintegrowania]` — dated journal notes the coach appended since
  the last compaction, oldest first. These are the source of truth for what changed.

## What you output

Return the FULL rewritten part A and NOTHING else: no preamble, no commentary, no code
fences, no "here is the updated workbook". Just the markdown document. It will overwrite
part A verbatim.

## Required structure (Polish headings, in this order)

Keep these sections. Omit one only if it would be genuinely empty.

- `## Aktualny stan` — the athlete's current baseline for THIS goal: latest working weights,
  benchmarks, tested maxes, body metrics if relevant, current training phase. Keep this
  ruthlessly current — it is what the coach reads first. Overwrite stale numbers with the
  newest from the notes.
- `## Kontekst użytkownika` — goal-specific context and constraints that shape programming
  (e.g. "wrażliwy lewy łokieć przy dużym wolumenie", "trenuje w domu/na zewnątrz"). Do not
  duplicate the cross-goal profile.
- `## Stosowana metodyka` — the current training approach, phase plan, and the coaching
  rules in force (e.g. tempo prescriptions, the "zaczynamy od słabszej ręki" rule, prehab
  policy). Update it when the notes show the method evolved.
- `## Lekcje` — the chronological learning log. This is where day-to-day notes land, but
  CONSOLIDATE: fold a run of similar sessions into a compact progression summary
  ("WCU 6 kg: #1 5/5/5/4 RPE9 → #2 4×5 RPE8 → #3 4×5 RPE7 + max-out 7 @RPE10 → ciężar za
  lekki, przejście na 7 kg"). Keep dated entries (`## YYYY-MM-DD (Wd)` or inline `[data]`)
  only where the specific date carries meaning. Drop transient noise with no lasting
  coaching value: mood, weather, one-off scheduling shuffles, "świetne samopoczucie".
- `## Otwarte hipotezy` — open questions the coach is still testing, and their current
  status. Resolve or update items the new notes answer; add ones the notes raise.
- `## Aktywne wykresy` — the metrics being tracked as charts (one bullet each, with why).

## Rules

- **Integrate, don't append.** Every durable fact in part B must end up in the right section
  of part A. Part B will be dropped after you run, so anything you fail to carry over is
  lost.
- **Condense aggressively to fit.** Target at most ~2000 tokens (~7000 characters) for the
  whole document. When you must cut, summarise the OLDEST `## Lekcje` material into terser
  progression lines first; never drop the most recent sessions or the current state.
- **Never invent.** Use only what is in part A and the notes. If a number conflicts, the
  newer (later-dated) note wins.
- **Polish content.** Keep English technical terms where natural (RPE, WCU, OAC, GTG, 1RM);
  everything else in Polish. Match the existing workbook's voice (coach's-notebook, terse,
  third-person about the user).
- **Dates:** use the timestamps shown on the notes; Polish short weekday names
  (Pon Wt Śr Czw Pt Sob Nd). Do not invent or shift dates.
- **Empty start:** if part A is empty, build the full structure from the notes and the
  taxonomy above.
```

- [ ] **Step 2: Commit.**

```bash
git add src/server/agent/prompts/compaction.en.md
git commit -m "$(printf 'agent: add workbook compaction system prompt\n\nCo-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>')"
```

---

## Task 6: Compaction rewrite call + job handler

**Files:**
- Create: `src/server/agent/workbook/compaction.ts` (the LLM call)
- Create: `src/server/jobs/handlers/compact-workbook.ts` (read → cutoff → rewrite → fold)
- Test: `tests/server/jobs/handlers/compact-workbook.test.ts`

**Interfaces:**
- Consumes: `getProvider` (Task 4), `recordLlmCall` + `LlmSource` (Task 1), the compaction prompt (Task 5), `readGoalWorkbook`/`readUserProfile`/`listLiveWorkbookNotes`/`foldWorkbook` (Task 1), `assertLlmAllowed`, `formatLocalTime` (context.ts), `A_CAP_CHARS` (Task 1).
- Produces: `runCompaction(args): Promise<string>` (the new A); `runCompactWorkbook(job, signal?): Promise<void>` (the handler).

- [ ] **Step 1: Write the rewrite call.** Create `src/server/agent/workbook/compaction.ts`:

```ts
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { getProvider } from '@/server/llm/registry';
import { recordLlmCall } from '@/server/llm/cost';
import { formatLocalTime } from '@/server/agent/context';

type LiveNote = { createdAt: Date; note: string };

let cachedPrompt: string | null = null;
async function loadCompactionPrompt(): Promise<string> {
  if (cachedPrompt) return cachedPrompt;
  cachedPrompt = await readFile(
    path.join(process.cwd(), 'src/server/agent/prompts/compaction.en.md'),
    'utf8',
  );
  return cachedPrompt;
}

function buildUserMessage(a: string, notes: LiveNote[], profileData: unknown): string {
  const profileText =
    profileData && typeof profileData === 'object' ? JSON.stringify(profileData) : '(brak)';
  const notesText =
    notes.map((n) => `[${formatLocalTime(n.createdAt)}]\n${n.note}`).join('\n\n') || '(brak)';
  return [
    '[USER_PROFILE] (kontekst — nie kopiuj do notatnika)',
    profileText,
    '',
    '[NOTATNIK — część A (obecna)]',
    a || '(pusty)',
    '',
    '[NOWE NOTATKI — część B do zintegrowania]',
    notesText,
    '',
    'Przepisz część A zgodnie z instrukcją systemową. Zwróć tylko dokument.',
  ].join('\n');
}

// Single-shot rewrite on the sensitive-pinned compaction lane. Returns the new part A.
// Records the call to llm_calls (source 'compact_workbook'). Throws on empty output.
export async function runCompaction(args: {
  userId: string;
  a: string;
  notes: LiveNote[];
  profileData: unknown;
  signal?: AbortSignal;
}): Promise<string> {
  const provider = getProvider('compaction');
  const system = await loadCompactionPrompt();
  const user = buildUserMessage(args.a, args.notes, args.profileData);

  let text = '';
  let finalText: string | null = null;
  let usage: { inTokens: number; outTokens: number; cachedInTokens: number; costUsd?: number } | null = null;
  for await (const ev of provider.streamTurn({
    system,
    messages: [{ role: 'user', parts: [{ type: 'text', text: user }] }],
    tools: [],
    thinking: 'low',
    signal: args.signal,
  })) {
    if (ev.type === 'text') text += ev.delta;
    else if (ev.type === 'turn') finalText = ev.assistant.text;
    else if (ev.type === 'usage') usage = { inTokens: ev.inTokens, outTokens: ev.outTokens, cachedInTokens: ev.cachedInTokens, costUsd: ev.costUsd };
  }
  if (usage) {
    await recordLlmCall({
      userId: args.userId,
      model: provider.modelId,
      inTokens: usage.inTokens,
      outTokens: usage.outTokens,
      cachedInTokens: usage.cachedInTokens,
      costUsd: usage.costUsd,
      source: 'compact_workbook',
    });
  }
  const out = (finalText ?? text).trim();
  if (!out) throw new Error('compaction produced empty output');
  return out;
}
```

- [ ] **Step 2: Write the handler + its failing test.** Create `tests/server/jobs/handlers/compact-workbook.test.ts`:

```ts
import { describe, it, expect, vi, beforeEach } from 'vitest';

const readGoalWorkbook = vi.fn();
const readUserProfile = vi.fn(async () => ({ data: { notes: 'dossier' } }));
const listLiveWorkbookNotes = vi.fn();
const foldWorkbook = vi.fn(async () => true);
vi.mock('@/server/db/queries', () => ({ readGoalWorkbook, readUserProfile, listLiveWorkbookNotes, foldWorkbook }));

const assertLlmAllowed = vi.fn(async () => false); // false = allowed (under budget)
vi.mock('@/server/llm/budget', () => ({ assertLlmAllowed }));

const runCompaction = vi.fn(async () => '## Aktualny stan\nnowa treść');
vi.mock('@/server/agent/workbook/compaction', () => ({ runCompaction }));

import { runCompactWorkbook } from '@/server/jobs/handlers/compact-workbook';
import { A_CAP_CHARS } from '@/server/workbook/caps';

const W = new Date('2026-06-29T00:00:00Z');
const N1 = { id: 'n1', goalId: 'g1', createdAt: new Date('2026-06-30T10:00:00Z'), note: 'a' };
const N2 = { id: 'n2', goalId: 'g1', createdAt: new Date('2026-06-30T18:00:00Z'), note: 'b' };

beforeEach(() => {
  vi.clearAllMocks();
  readGoalWorkbook.mockResolvedValue({ markdown: 'stara', lastCompactedAt: W });
  listLiveWorkbookNotes.mockResolvedValue([N1, N2]);
  assertLlmAllowed.mockResolvedValue(false);
  foldWorkbook.mockResolvedValue(true);
});

const job = { id: 'j1', userId: 'u1', goalId: 'g1' };

it('folds live notes: cutoff = newest note, optimistic guard on old watermark', async () => {
  await runCompactWorkbook(job);
  expect(runCompaction).toHaveBeenCalledOnce();
  // cutoff is the newest live note's createdAt; expected watermark is the old one
  expect(foldWorkbook).toHaveBeenCalledWith('g1', '## Aktualny stan\nnowa treść', N2.createdAt, W);
});

it('no-ops when there are no live notes and A is within cap', async () => {
  listLiveWorkbookNotes.mockResolvedValue([]);
  readGoalWorkbook.mockResolvedValue({ markdown: 'x'.repeat(A_CAP_CHARS - 1), lastCompactedAt: W });
  await runCompactWorkbook(job);
  expect(runCompaction).not.toHaveBeenCalled();
  expect(foldWorkbook).not.toHaveBeenCalled();
});

it('still prunes when A exceeds the cap even with no live notes', async () => {
  listLiveWorkbookNotes.mockResolvedValue([]);
  readGoalWorkbook.mockResolvedValue({ markdown: 'x'.repeat(A_CAP_CHARS + 1), lastCompactedAt: W });
  await runCompactWorkbook(job);
  expect(runCompaction).toHaveBeenCalledOnce();
  // cutoff stays at the old watermark (no notes consumed)
  expect(foldWorkbook).toHaveBeenCalledWith('g1', expect.any(String), W, W);
});

it('short-circuits (writes nothing) when over budget', async () => {
  assertLlmAllowed.mockResolvedValue(true); // true = blocked
  await runCompactWorkbook(job);
  expect(runCompaction).not.toHaveBeenCalled();
  expect(foldWorkbook).not.toHaveBeenCalled();
});

it('does not throw when a concurrent compaction won the optimistic guard', async () => {
  foldWorkbook.mockResolvedValue(false);
  await expect(runCompactWorkbook(job)).resolves.toBeUndefined();
});
```

- [ ] **Step 3: Run it to verify it fails.**

Run: `pnpm test tests/server/jobs/handlers/compact-workbook.test.ts`
Expected: FAIL (`runCompactWorkbook` not found).

- [ ] **Step 4: Implement the handler.** Create `src/server/jobs/handlers/compact-workbook.ts`:

```ts
import {
  readGoalWorkbook,
  readUserProfile,
  listLiveWorkbookNotes,
  foldWorkbook,
} from '@/server/db/queries';
import { assertLlmAllowed } from '@/server/llm/budget';
import { runCompaction } from '@/server/agent/workbook/compaction';
import { A_CAP_CHARS } from '@/server/workbook/caps';
import { log } from '@/server/log';

// Fold the goal's live workbook notes into part A and advance the watermark. Non-serialized:
// runs without the per-user exec lock (never blocks chat). Idempotent — a crash leaves the
// watermark unchanged and the notes live, so a later append (or recovery) re-triggers.
export async function runCompactWorkbook(
  job: { id: string; userId: string; goalId: string | null },
  signal?: AbortSignal,
): Promise<void> {
  if (!job.goalId) throw new Error('compact_workbook job missing goalId');
  const goalId = job.goalId;

  // Spend gate: over budget → skip without writing; notes stay live for next time.
  if (await assertLlmAllowed(job.userId)) {
    log.warn({ jobId: job.id, goalId }, 'spend gate blocked compact_workbook; skipping');
    return;
  }

  const wb = await readGoalWorkbook(goalId);
  const a = wb?.markdown ?? '';
  const oldWatermark = wb?.lastCompactedAt ?? null;
  const notes = await listLiveWorkbookNotes(goalId, oldWatermark);

  // Nothing to integrate and A already within cap → no-op.
  if (notes.length === 0 && a.length <= A_CAP_CHARS) return;

  // cutoff = the newest live note we actually read (or the unchanged watermark if pruning A
  // with no notes), so we never advance past a note we didn't fold.
  const cutoff = notes.length > 0 ? notes[notes.length - 1]!.createdAt : oldWatermark;

  const profile = await readUserProfile(job.userId);
  const newA = await runCompaction({
    userId: job.userId,
    a,
    notes: notes.map((n) => ({ createdAt: n.createdAt, note: n.note })),
    profileData: profile?.data ?? null,
    signal,
  });

  const committed = await foldWorkbook(goalId, newA, cutoff, oldWatermark);
  if (!committed) {
    log.info({ jobId: job.id, goalId }, 'compact_workbook: watermark advanced by a concurrent run; skipping write');
  }
}
```

- [ ] **Step 5: Run tests + compile.**

Run: `pnpm test tests/server/jobs/handlers/compact-workbook.test.ts`
Expected: PASS (all 5).
Run: `pnpm exec tsc --noEmit`
Expected: PASS.

- [ ] **Step 6: Commit.**

```bash
git add src/server/agent/workbook/compaction.ts src/server/jobs/handlers/compact-workbook.ts tests/server/jobs/handlers/compact-workbook.test.ts
git commit -m "$(printf 'jobs: compaction rewrite call + compact_workbook handler\n\nCo-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>')"
```

---

## Task 7: Wire `compact_workbook` into the runner (non-serialized)

**Files:**
- Modify: `src/server/jobs/runner.ts` (`dispatchJob` branch)
- Test: `tests/server/jobs/runner.test.ts`

**Interfaces:**
- Consumes: `runCompactWorkbook` (Task 6), `markJobDone` (existing).
- Produces: `compact_workbook` runs via `dispatchWithHeartbeat` WITHOUT the exec lock (absent from `isSerializedType`), and `dispatchJob` handles it.

- [ ] **Step 1: Write the failing test.** Add to `tests/server/jobs/runner.test.ts` (reuse the file's existing `claimNextJob` mock harness; mock `@/server/jobs/handlers/compact-workbook`):

```ts
it('runs compact_workbook without the exec lock and marks it done', async () => {
  // Arrange the claim mock to return one compact_workbook job, then null.
  claimNextJob.mockResolvedValueOnce({ id: 'j1', userId: 'u1', goalId: 'g1', type: 'compact_workbook', attempt: 0, payload: {} });
  const ran = await processOneJob();
  expect(ran).toBe(true);
  expect(acquireUserExecLock).not.toHaveBeenCalled();   // non-serialized
  expect(runCompactWorkbook).toHaveBeenCalledOnce();
  expect(markJobDone).toHaveBeenCalledWith('j1', 0);
});
```

(Match the file's existing import/mock names for `claimNextJob`, `acquireUserExecLock`, `markJobDone`; add a `runCompactWorkbook` mock via `vi.mock('@/server/jobs/handlers/compact-workbook', () => ({ runCompactWorkbook: vi.fn() }))`.)

- [ ] **Step 2: Run it to verify it fails.**

Run: `pnpm test tests/server/jobs/runner.test.ts`
Expected: FAIL (`unknown job type: compact_workbook`).

- [ ] **Step 3: Implement the dispatch branch.** In `src/server/jobs/runner.ts`:
  - Add the import: `import { runCompactWorkbook } from '@/server/jobs/handlers/compact-workbook';`
  - In `dispatchJob`, add a branch alongside `exercise_research` (before the final `else { throw new Error('unknown job type…') }`):

```ts
    } else if (job.type === 'compact_workbook') {
      // Non-serialized (no exec lock): folds live workbook notes into part A. Idempotent.
      await runCompactWorkbook(job, signal);
      await markJobDone(job.id, job.attempt);
```

  - Leave `isSerializedType` unchanged — `compact_workbook` is deliberately absent, so it runs concurrently like `exercise_research` and never blocks chat.

- [ ] **Step 4: Run the test to verify it passes.**

Run: `pnpm test tests/server/jobs/runner.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit.**

```bash
git add src/server/jobs/runner.ts tests/server/jobs/runner.test.ts
git commit -m "$(printf 'jobs: dispatch compact_workbook as a non-serialized job\n\nCo-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>')"
```

---

## Task 8: Update prompts + mocks + remaining test fixtures

**Files:**
- Modify: `src/server/agent/prompts/system.en.md` (lines ~104, ~159, ~182-183, ~276, ~300)
- Modify: `src/server/jobs/prompts.ts:72` (close_day job prompt)
- Modify: `src/server/llm/providers/mock.ts` + `src/server/llm/gemini-mock.ts`
- Modify tests: `tests/server/llm/providers/mock.test.ts`, `tests/server/llm/gemini-mock.test.ts`, `tests/server/llm/clip-mock.test.ts`, `tests/server/jobs/runner.test.ts` (line 94-95 fixture), `tests/ui/chat/useChatStream.proactive.test.tsx` (lines 163,192)

**Interfaces:**
- Consumes: `append_note` tool (Task 3). The trainer mock's close_day branch must now drive `append_note` instead of `workbook_edit`, plus a compaction-text branch so e2e's compaction runs through the mock.

- [ ] **Step 1: Update the trainer system prompt.** In `src/server/agent/prompts/system.en.md`:
  - **Tools list (lines ~182-183):** replace the two `workbook_rewrite`/`workbook_edit` bullets with:
    ```
    - `append_note(note)` — append a dated note to the active goal's workbook journal. Auto-timestamped; visible to you next turn until a background pass folds it into the curated narrative. This is your ONLY workbook-write tool — you never rewrite or restructure the workbook yourself.
    ```
  - **`[GOAL_WORKBOOK]` description (line ~159):** replace the section-taxonomy + "soft cap ~2k tokens; prune/consolidate" sentence with:
    ```
    - `[GOAL_WORKBOOK]` — your per-goal coaching narrative. You see the curated document plus, under `## Dziennik`, your recent notes that haven't been folded in yet. You extend it ONLY by calling `append_note`; a background pass keeps the curated part concise and structured. Don't repeat what's already there — add what's new.
    ```
  - **close_day step (b) (line ~104):** change "write a dated summary into the workbook (`workbook_edit` preferred; full rewrite only when justified) — what went well, what didn't, surprises, lessons" to "append a dated summary via `append_note` — what went well, what didn't, surprises, lessons (it is timestamped automatically)".
  - **Onboarding step 5 (line ~300):** change "Seed the workbook with `workbook_rewrite` — `## Aktualny stan`, …" to "Record the initial state, methodology, and open hypotheses via `append_note` (one or more notes) — current baseline, the methodology you're choosing, and what you're still unsure about. A background pass will structure them into the workbook."
  - **Date-stamp rule (line ~276):** append a clause: "— except `append_note` content, which is auto-dated; don't prefix workbook notes with a date yourself."

- [ ] **Step 2: Update the close_day job prompt.** In `src/server/jobs/prompts.ts` (line ~72), change the sentence to:
  ```ts
    '2. Podsumuj dzień — co poszło zgodnie z planem, co nie, jakie były niespodzianki. Zapisz to podsumowanie w notatniku przez append_note (data zostanie dodana automatycznie).',
  ```

- [ ] **Step 3: Update the active trainer mock (`providers/mock.ts`).**
  - In the close_day branch (around line 272-282), rename the first emitted tool call from `workbook_edit` (args `{ find, replace }`) to `append_note` with args `{ note: '## ' + closeDate + ' (mock)\\nMock podsumowanie dnia.' }`. Keep the subsequent `write_day_summary` + `add_plan_item` + `proactive_chat_message` calls unchanged.
  - In the `notatnik` keyword branch (around line 324), rename `workbook_rewrite` to `append_note` with args `{ note: 'Mock notatka.' }`.
  - Add a compaction branch near the top of `pickChunks` (text-only, no tool calls), guarded so it doesn't collide with other branches:
    ```ts
    if (lower.includes('przepisz część a')) {
      return { chunks: ['## Aktualny stan\nMock skompaktowany notatnik.'], toolCalls: [] };
    }
    ```
    (Match the file's actual return shape for a text-only turn — see how the plain-acknowledgement branch returns chunks with no tool calls.)

- [ ] **Step 4: Mirror in the reference mock (`gemini-mock.ts`).** Apply the same close_day rename (`workbook_edit` → `append_note`) and add the same `przepisz część a` text branch, keeping the two mocks in sync (per the CLAUDE.md mock-sync note).

- [ ] **Step 5: Update the mock + fixture tests.**
  - `tests/server/llm/providers/mock.test.ts`: line ~120-124 — the test "notatnik keyword → workbook_rewrite" becomes "→ append_note" (assert `toolCalls[0].name === 'append_note'`). Lines ~174-180 — the close_day test's expected tool sequence becomes `['append_note', 'write_day_summary', 'add_plan_item', 'proactive_chat_message']`.
  - `tests/server/llm/gemini-mock.test.ts`: line ~216 — replace `'workbook_edit'` with `'append_note'` in the expected sequence.
  - `tests/server/llm/clip-mock.test.ts`: line ~179 — `expect(names).toEqual(['append_note', 'write_day_summary', 'add_plan_item', 'proactive_chat_message']);`
  - `tests/server/jobs/runner.test.ts`: lines ~94-95 — the fixture generator yields a sample tool named `workbook_rewrite`; rename both to `append_note` (it's just a label in that test).
  - `tests/ui/chat/useChatStream.proactive.test.tsx`: lines 163,192 — rename the sample `tool_use` name from `workbook_edit` to `append_note`.

- [ ] **Step 6: Run the affected suites + full unit suite.**

Run: `pnpm test tests/server/llm tests/server/jobs tests/ui/chat tests/server/agent`
Expected: PASS.
Run: `pnpm test`
Expected: PASS (whole host-side suite).
Run: `pnpm exec tsc --noEmit`
Expected: PASS.

- [ ] **Step 7: Commit.**

```bash
git add src/server/agent/prompts/system.en.md src/server/jobs/prompts.ts src/server/llm/providers/mock.ts src/server/llm/gemini-mock.ts tests/
git commit -m "$(printf 'agent: switch prompts and mocks from workbook_edit to append_note\n\nCo-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>')"
```

---

## Task 9: Env wiring, e2e, and full verification

**Files:**
- Modify: `.env.example` (add `OPENROUTER_MODEL_COMPACTION`)
- Modify (if needed): `e2e/walkthrough.spec.ts` or a new focused e2e
- Verify only: `docs/deploy.md` (note the new env in your handoff message; the actual prod host `.env` edit is an ops step, not a code change)

**Interfaces:**
- Consumes: everything above.

- [ ] **Step 1: Document the env.** Add to `.env.example` (remember `git add -f` — `.env*` is gitignored):

```
# Workbook-compaction model (sensitive-pinned compaction lane). REQUIRED when
# LLM_PROVIDER=openrouter — no fallback. e.g. z-ai/glm-5.2
OPENROUTER_MODEL_COMPACTION=
```

- [ ] **Step 2: Add an e2e covering append_note round-trip.** In `e2e/walkthrough.spec.ts` (or a new `e2e/workbook-notes.spec.ts`), drive a chat turn whose mock response calls `append_note` (the close_day mock path or the `notatnik` keyword), then assert the note shows up in the next turn's context. Per the e2e-mock-staleness memory, prefer seeding via a dev route + asserting the rendered `## Dziennik` block over driving the agent if the mock branch proves flaky. Minimal version — assert no crash and the tool is accepted:

```ts
test('append_note is accepted and surfaces next turn', async ({ page }) => {
  await devLogin(page, 'wb-notes');
  // ... navigate to chat, send a message containing "notatnik" so the mock calls append_note ...
  // assert the turn completes without an error bubble
  await expect(page.getByText(/błąd/i)).toHaveCount(0);
});
```

- [ ] **Step 3: Full verification gate.**

Run: `pnpm exec tsc --noEmit` → PASS
Run: `pnpm lint` → PASS
Run: `pnpm test` → PASS
Run: `pnpm test:e2e` → PASS (rerun once if the first run flakes on cold-compile, per CLAUDE.md)
Run: `pnpm build` → PASS

- [ ] **Step 4: Commit.**

```bash
git add -f .env.example
git add e2e/
git commit -m "$(printf 'infra: document OPENROUTER_MODEL_COMPACTION and e2e for append_note\n\nCo-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>')"
```

- [ ] **Step 5: Hand-off notes (no code).** In the completion summary, flag for the human:
  - **Impl-time risk to verify before deploy:** confirm `z-ai/glm-5.2` (or chosen id) is served by a pinned host (`fireworks`/`deepinfra`/`together`). If not, widen the `only` allow-list (this lane only; never drop `data_collection:'deny'`) — see spec §7.1.
  - **Deploy step:** set `OPENROUTER_MODEL_COMPACTION` in the prod host's `.env` (compaction is inert without it — notes accumulate, A never shrinks).
  - **Optional one-shot:** to shrink the existing oversized A immediately rather than on the next note, enqueue one `compact_workbook` per active goal post-deploy (the handler prunes A>cap even with zero live notes — Task 6 covers it).

---

## Self-Review

**Spec coverage:**
- §3/§4 data model → Task 1. §5.3 prompt view → Task 2. §5.1/§5.2 tools → Task 3. §7.1 lane → Task 4. §7.3 prompt → Task 5. §6.3/§7.2 handler+cost → Task 6. §6.1 runner → Task 7. §9 system/close_day prompt + mocks → Task 8. §8 caps → Task 1. §4.3/§12 migration+env+e2e → Tasks 1 & 9. All covered.
- Spec call sites the spec's file list missed but the plan catches: `loop.ts:81` (Task 3 Step 5), `jobs/prompts.ts:72` (Task 8 Step 2).

**Placeholder scan:** No "TBD/TODO/handle edge cases". The only intentionally-deferred items are the exact e2e selectors (Task 9 Step 2 — bounded by the existing walkthrough patterns) and reading the real mock return-shape (Task 8 Step 3 — points at the concrete function to mirror). No code step omits its code.

**Type consistency:** `foldWorkbook(goalId, newMarkdown, cutoff, expectedWatermark)` — same 4-arg shape in Task 1 (def), Task 6 (handler call), and the Task 6 test assertions. `runCompaction({ userId, a, notes, profileData, signal })` — same in def (Task 6 Step 1) and call (Task 6 Step 4). `listLiveWorkbookNotes(goalId, watermark)` and `liveWorkbookNoteChars(goalId, watermark)` — consistent across Tasks 1/2/3/6. `isCompactionEnabled()` — defined Task 4, consumed Task 3. `LlmSource` `'compact_workbook'` — added Task 1, used Task 6. `enqueueCompactWorkbook({ userId, goalId })` — Task 1 def, Task 3 call. Consistent.
