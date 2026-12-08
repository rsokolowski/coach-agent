import { Type, type Schema } from '@google/genai';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '@/server/db/client';
import { goals } from '@/server/db/schema';
import { getGoalById } from '@/server/db/queries';
import type { ToolDef } from '@/server/agent/types';

export const CompleteGoalInput = z.object({ note: z.string().optional() }).strict();

const parameters: Schema = {
  type: Type.OBJECT,
  properties: { note: { type: Type.STRING, description: 'Optional short Polish note for the record.' } },
};

export const completeGoalTool: ToolDef = {
  name: 'complete_goal',
  description:
    'Mark the active goal achieved (sets a completion milestone, celebrates). Does NOT deactivate or ' +
    'switch the goal — the user keeps training it. Idempotent; call the moment logged activity shows the target was hit.',
  parameters,
  async execute(input, ctx) {
    CompleteGoalInput.parse(input);
    if (!ctx.activeGoalId) throw new Error('no active goal to complete');
    const existing = await getGoalById(ctx.userId, ctx.activeGoalId);
    if (existing?.completedAt) return { ok: true, already: true };
    await db.update(goals).set({ completedAt: new Date() }).where(eq(goals.id, ctx.activeGoalId));
    return { ok: true };
  },
};
