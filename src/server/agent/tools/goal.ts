import { Type, type Schema } from '@google/genai';
import { eq } from 'drizzle-orm';
import { db } from '@/server/db/client';
import { goals, goalProfile, goalWorkbook, planItems, userState } from '@/server/db/schema';
import { getActiveGoal, getDraftGoal, goalHasLoggedTraining } from '@/server/db/queries';
import { GoalTargetSchema, type GoalProfile } from '@/server/agent/shapes';
import { mergeGoalProfile } from '@/server/agent/tools/profile';
import { z } from 'zod';
import type { ToolDef } from '@/server/agent/types';

export const CreateGoalInputSchema = z
  .object({
    name: z.string().min(1, 'name is required'),
    statement: z.string().optional(),
    target: GoalTargetSchema.optional(),
    target_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'target_date must be YYYY-MM-DD').optional(),
  })
  .strict();

const parameters: Schema = {
  type: Type.OBJECT,
  properties: {
    name: { type: Type.STRING, description: 'Krótka nazwa celu (Polish), e.g. "Podciągnięcie na jednej ręce w 9 miesięcy".' },
    statement: { type: Type.STRING, description: 'Pełne sformułowanie celu w prozie (Polish).' },
    target_date: { type: Type.STRING, description: 'Docelowa data YYYY-MM-DD (opcjonalna).' },
    target: {
      type: Type.OBJECT,
      description: 'Mierzalny cel.',
      properties: {
        metric: { type: Type.STRING },
        value: { type: Type.NUMBER },
        deadline: { type: Type.STRING, description: 'YYYY-MM-DD' },
      },
      // Mirror GoalTargetSchema: when `target` is present, metric+value are mandatory
      // (deadline is optional). `value` is number|string in Zod; modeled as NUMBER here.
      required: ['metric', 'value'],
    },
  },
  required: ['name'],
};

export const createGoalTool: ToolDef = {
  name: 'create_goal',
  description:
    "Establish the user's next goal from the current draft conversation (activates it, pauses any " +
    'prior active goal). Call ONCE the goal is actually agreed. Requires an open draft (the user ' +
    'pressed "Nowy cel" or is in first onboarding); NEVER call it to re-state or re-confirm an ' +
    'already-active goal.',
  parameters,
  async execute(input, ctx) {
    const parsed = CreateGoalInputSchema.parse(input);

    // A goal is always established from an in-progress draft (the user pressed "Nowy cel" or is
    // onboarding — startNewGoalDraft already created the goals row and re-homed the chat onto it).
    // No draft = nothing to promote; refuse with guidance instead of conjuring a goal. Returns an
    // error (not a throw) so the loop surfaces it to the model rather than aborting the turn.
    const draft = await getDraftGoal(ctx.userId);
    if (!draft) {
      return {
        error:
          'No draft goal to establish. A goal is created from an in-progress draft (the user pressed ' +
          '"Nowy cel" or is onboarding). Do NOT call create_goal otherwise — and never to re-state or ' +
          're-confirm an already-active goal. Just keep talking.',
      };
    }

    const prior = await getActiveGoal(ctx.userId);

    return await db.transaction(async (tx) => {
      // Pause any prior active goal first so at most one goal is active at a time.
      if (prior) {
        await tx.update(goals).set({ status: 'paused' }).where(eq(goals.id, prior.id));
      }

      // Promote the draft in place. Chat already lives on the draft id (startNewGoalDraft
      // re-homed it), so there is no NULL-goal chat-adoption step here.
      await tx
        .update(goals)
        .set({
          status: 'active',
          name: parsed.name,
          targetDate: parsed.target_date ?? null,
          lastActivityAt: new Date(),
        })
        .where(eq(goals.id, draft.id));

      await tx.insert(goalProfile).values({
        goalId: draft.id,
        data: { statement: parsed.statement ?? parsed.name, target: parsed.target },
      });
      await tx.insert(goalWorkbook).values({ goalId: draft.id, markdown: '' });

      // Point the user at the now-active goal (in-transaction, mirroring switchToGoal).
      await tx
        .insert(userState)
        .values({ userId: ctx.userId, selectedGoalId: draft.id, updatedAt: new Date() })
        .onConflictDoUpdate({
          target: userState.userId,
          set: { selectedGoalId: draft.id, updatedAt: new Date() },
        });

      return { ok: true, goal_id: draft.id };
    });
  },
};

export const ReviseGoalInputSchema = z
  .object({
    name: z.string().min(1).optional(),
    statement: z.string().min(1).optional(),
    target: GoalTargetSchema.optional(),
    target_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'target_date must be YYYY-MM-DD').optional(),
    rebuild_plan: z.boolean().optional(),
  })
  .strict()
  .refine(
    (v) =>
      v.name !== undefined ||
      v.statement !== undefined ||
      v.target !== undefined ||
      v.target_date !== undefined ||
      v.rebuild_plan === true,
    { message: 'provide at least one of name, statement, target, target_date, or rebuild_plan' },
  );

const reviseParameters: Schema = {
  type: Type.OBJECT,
  description: 'All fields optional; pass at least one. Only the fields you pass change.',
  properties: {
    name: { type: Type.STRING, description: 'Nowa krótka nazwa celu (Polish).' },
    statement: { type: Type.STRING, description: 'Nowe pełne sformułowanie celu (Polish prose).' },
    target_date: { type: Type.STRING, description: 'Nowa docelowa data YYYY-MM-DD.' },
    target: {
      type: Type.OBJECT,
      description: 'Nowy mierzalny cel.',
      properties: {
        metric: { type: Type.STRING },
        value: { type: Type.NUMBER },
        deadline: { type: Type.STRING, description: 'YYYY-MM-DD' },
      },
      required: ['metric', 'value'],
    },
    rebuild_plan: {
      type: Type.BOOLEAN,
      description:
        'When true, delete the goal\'s existing plan_items so you can re-add the new plan with set_plan_day this same turn. Use when the retargeted goal needs a different program.',
    },
  },
};

export const reviseGoalTool: ToolDef = {
  name: 'revise_goal',
  description:
    'Rewrite the ACTIVE goal in place (rename / reset statement+target+target_date / rebuild plan). ' +
    'For correcting a freshly-created goal the user has NOT trained yet. Refused for a goal with logged ' +
    'training — route those to "Nowy cel".',
  parameters: reviseParameters,
  async execute(input, ctx) {
    if (!ctx.activeGoalId) {
      return { error: 'no active goal — nothing to revise' };
    }
    const goalId = ctx.activeGoalId;
    const parsed = ReviseGoalInputSchema.parse(input);

    // Freshness gate (the safety guard). A goal with logged training is "established"
    // and rewriting it in place would clobber a real journey — refuse and route to the
    // multi-goal "Nowy cel" / pause-and-resume path instead. Enforced server-side so an
    // established goal can never be clobbered regardless of model judgment.
    // (The agent loop audits every tool call centrally — see loop.ts — so neither the
    // refusal nor the success path writes its own agent_audit row here.)
    if (await goalHasLoggedTraining(goalId)) {
      return {
        error:
          'This goal already has logged training, so it is established and cannot be rewritten in ' +
          'place. Do NOT overwrite it. If the user wants a different objective, guide them to "Nowy ' +
          'cel" in the header (it pauses this goal, resumable anytime); if they want to keep this ' +
          'goal, refine it lightly with update_goal_profile instead.',
      };
    }

    await db.transaction(async (tx) => {
      const goalPatch: { name?: string; targetDate?: string } = {};
      if (parsed.name !== undefined) goalPatch.name = parsed.name;
      if (parsed.target_date !== undefined) goalPatch.targetDate = parsed.target_date;
      if (Object.keys(goalPatch).length > 0) {
        await tx.update(goals).set({ ...goalPatch, lastActivityAt: new Date() }).where(eq(goals.id, goalId));
      }

      // Merge statement/target into goal_profile (reusing the same merge as update_goal_profile).
      if (parsed.statement !== undefined || parsed.target !== undefined) {
        const profilePatch: Record<string, unknown> = {};
        if (parsed.statement !== undefined) profilePatch.statement = parsed.statement;
        if (parsed.target !== undefined) profilePatch.target = parsed.target;
        const rows = await tx.select().from(goalProfile).where(eq(goalProfile.goalId, goalId)).limit(1);
        const existing = rows[0]?.data as GoalProfile | null | undefined;
        const merged = mergeGoalProfile(existing ?? null, profilePatch);
        await tx
          .insert(goalProfile)
          .values({ goalId, data: merged, updatedAt: new Date() })
          .onConflictDoUpdate({ target: goalProfile.goalId, set: { data: merged, updatedAt: new Date() } });
      }

      // rebuild_plan wipes the goal's plan_items so the agent re-adds the new program via
      // add_plan_item in the same turn. Safe here: a fresh goal has no logged sessions
      // (freshness gate above), so no finalized session is destroyed.
      if (parsed.rebuild_plan) {
        await tx.delete(planItems).where(eq(planItems.goalId, goalId));
      }
    });

    return { ok: true, goal_id: goalId };
  },
};
