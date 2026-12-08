import { Type, type Schema } from '@google/genai';
import { z } from 'zod';
import type { ToolDef } from '@/server/agent/types';
import { appendWorkbookNote, liveWorkbookNoteChars } from '@/server/db/queries';
import { enqueueCompactWorkbook } from '@/server/jobs/enqueue';
import { isCompactionEnabled } from '@/server/llm/registry';
import { B_CAP_CHARS } from '@/server/workbook/caps';

export const AppendNoteInput = z.object({ note: z.string().min(1) }).strict();

const appendSchema: Schema = {
  type: Type.OBJECT,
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
    await appendWorkbookNote(ctx.activeGoalId, ctx.userId, note);
    // Lazy/eventual cap: when the live journal crosses the threshold, kick off a background
    // compaction (deduped). Skip when unconfigured — a queued job would just fail-fast.
    // liveWorkbookNoteChars reads the watermark server-side, so it counts the note just inserted.
    const liveChars = await liveWorkbookNoteChars(ctx.activeGoalId);
    if (liveChars > B_CAP_CHARS && isCompactionEnabled()) {
      await enqueueCompactWorkbook({ userId: ctx.userId, goalId: ctx.activeGoalId });
    }
    return { ok: true };
  },
};
