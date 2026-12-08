import { Type, type Schema } from '@google/genai';
import { z } from 'zod';
import { getGoalByIdOrName, readGoalWorkbook, listRecentSessions } from '@/server/db/queries';
import type { ToolDef } from '@/server/agent/types';

export const ReadPastGoalInput = z.object({ goal_id: z.string().min(1) }).strict();

const parameters: Schema = {
  type: Type.OBJECT,
  properties: {
    goal_id: {
      type: Type.STRING,
      description: 'The goal id (in brackets) OR the goal name from [OTHER_GOALS].',
    },
  },
  required: ['goal_id'],
};

export const readPastGoalTool: ToolDef = {
  name: 'read_past_goal',
  description:
    "Read a past goal's workbook + recent sessions on demand (when the user references it). Read-only.",
  parameters,
  async execute(input, ctx) {
    const { goal_id } = ReadPastGoalInput.parse(input);
    const resolved = await getGoalByIdOrName(ctx.userId, goal_id);
    if (resolved.kind === 'not_found') {
      throw new Error(`no goal matches "${goal_id}" — check the id/name against [OTHER_GOALS]`);
    }
    if (resolved.kind === 'ambiguous') {
      throw new Error(
        `"${goal_id}" matches multiple goals — pass the goal id from [OTHER_GOALS] to disambiguate`,
      );
    }
    const goal = resolved.goal;
    const [wb, sessions] = await Promise.all([
      readGoalWorkbook(goal.id),
      listRecentSessions(goal.id, 5),
    ]);
    return {
      name: goal.name,
      workbook_markdown: wb?.markdown ?? '',
      recent_sessions: sessions.map((s) => ({
        date: s.plannedDate,
        title: (s.planned as { title?: string } | null)?.title ?? '',
      })),
    };
  },
};
