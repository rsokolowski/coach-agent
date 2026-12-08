import { Type } from '@google/genai';
import { z } from 'zod';
import { getDaySummary, upsertDaySummary } from '@/server/db/queries';
import { todayLocalIso } from '@/lib/format';
import type { ToolDef } from '@/server/agent/types';

export const WriteDaySummaryInput = z
  .object({
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'date must be YYYY-MM-DD'),
    content: z.string().min(1),
  })
  .strict();

export const writeDaySummaryTool: ToolDef = {
  name: 'write_day_summary',
  description:
    "Write (or replace) the coach's end-of-day commentary for a given date. Shown to the user on the closed-day view (/today) and in the plan calendar. Call from close_day jobs (any date), or from chat ONLY to reconcile a PAST day during a comeback. Polish markdown, short and concrete: how the day went, what it means for the plan.",
  parameters: {
    type: Type.OBJECT,
    properties: {
      date: { type: Type.STRING, description: 'YYYY-MM-DD (the day being closed).' },
      content: { type: Type.STRING, description: 'Polish markdown commentary for the day.' },
    },
    required: ['date', 'content'],
  },
  async execute(input, ctx) {
    if (!ctx.activeGoalId) throw new Error('no active goal');
    const parsed = WriteDaySummaryInput.parse(input);
    // close_day may summarize any date (incl. today). chat may summarize only PAST
    // days — reconciling a comeback — never today, whose session may still be open.
    if (ctx.invocationContext === 'chat') {
      if (parsed.date >= todayLocalIso()) {
        throw new Error('from chat, write_day_summary is only allowed for past days');
      }
      // A comeback reconcile only ever writes summaries for UNCLOSED days (no existing
      // summary). Refuse to overwrite an already-closed day: a date off-by-one would
      // otherwise destroy real coach commentary written by a close_day job.
      const existing = await getDaySummary(ctx.activeGoalId, parsed.date);
      if (existing) {
        throw new Error(
          'from chat, write_day_summary cannot overwrite an existing day summary (day already closed)',
        );
      }
    } else if (ctx.invocationContext !== 'close_day') {
      throw new Error('write_day_summary can only be called from close_day jobs or a chat reconcile');
    }
    await upsertDaySummary({
      userId: ctx.userId,
      goalId: ctx.activeGoalId,
      date: parsed.date,
      content: parsed.content,
    });
    return { ok: true };
  },
};
