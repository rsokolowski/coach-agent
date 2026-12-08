import { Type, type Schema } from '@google/genai';
import { eq } from 'drizzle-orm';
import { db } from '@/server/db/client';
import { userProfile, goalProfile } from '@/server/db/schema';
import {
  UserProfilePatchSchema,
  GoalProfilePatchSchema,
  type UserProfile,
  type GoalProfile,
} from '@/server/agent/shapes';
import type { ToolDef } from '@/server/agent/types';

// Shallow-by-default merge: top-level keys are replaced unless explicitly handled.
// `basics` is treated as a deep merge (field-by-field) because it's typed.
// `notes` (markdown) replaces wholesale because the agent rewrites the whole block.
function mergeUserProfile(existing: UserProfile | null, patch: Record<string, unknown>): UserProfile {
  const base: UserProfile = existing ?? { notes: '' };
  const next: UserProfile = { ...base };
  if ('basics' in patch && patch.basics) {
    // F7: a `null` basics field means "unknown" — drop it from the patch so it never
    // overwrites an existing known value (and a fresh profile gets no null keys).
    const incoming = Object.fromEntries(
      Object.entries(patch.basics as Record<string, unknown>).filter(([, v]) => v != null),
    );
    next.basics = { ...(base.basics ?? {}), ...incoming };
  }
  if ('notes' in patch && typeof patch.notes === 'string') {
    next.notes = patch.notes;
  }
  return next;
}

export function mergeGoalProfile(existing: GoalProfile | null, patch: Record<string, unknown>): GoalProfile {
  const base: GoalProfile = existing ?? { statement: '' };
  const next: GoalProfile = { ...base };
  if ('statement' in patch && typeof patch.statement === 'string') next.statement = patch.statement;
  if ('target' in patch && patch.target) next.target = patch.target as GoalProfile['target'];
  if ('outcome' in patch && typeof patch.outcome === 'string') next.outcome = patch.outcome;
  return next;
}

const userProfilePatchSchema: Schema = {
  type: Type.OBJECT,
  description:
    "Merge-patch into user_profile.data. Top-level keys: basics (deep-merged field-by-field), notes (markdown — replaces).",
  properties: {
    basics: {
      type: Type.OBJECT,
      properties: {
        age: { type: Type.INTEGER, description: 'wiek (8–110)' },
        sex: { type: Type.STRING, description: "'male' | 'female'" },
        weight_kg: { type: Type.NUMBER, description: 'masa ciała w kg' },
        height_cm: { type: Type.NUMBER, description: 'wzrost w cm' },
      },
    },
    notes: {
      type: Type.STRING,
      description:
        "Markdown — wholesale replacement of the user's free-form notes. Use conventional sections: ## Kontekst treningowy, ## Sprzęt, ## Dieta, ## Ograniczenia i historia, ## Inne.",
    },
  },
};

export const updateUserProfileTool: ToolDef = {
  name: 'update_user_profile',
  description:
    "Merge-patch the user's typed profile. Use this whenever the user reveals basics (age/sex/weight/height) or anything you'd put in notes (equipment, diet, injuries, history, preferences). Notes is markdown.",
  parameters: userProfilePatchSchema,
  async execute(input, ctx) {
    const patch = UserProfilePatchSchema.parse(input);
    if (Object.keys(patch).length === 0) throw new Error('patch is empty');
    const rows = await db.select().from(userProfile).where(eq(userProfile.userId, ctx.userId)).limit(1);
    const existing = rows[0]?.data as UserProfile | null | undefined;
    const merged = mergeUserProfile(existing ?? null, patch as Record<string, unknown>);
    await db
      .insert(userProfile)
      .values({ userId: ctx.userId, data: merged, updatedAt: new Date() })
      .onConflictDoUpdate({
        target: userProfile.userId,
        set: { data: merged, updatedAt: new Date() },
      });
    return { ok: true, data: merged };
  },
};

const goalProfilePatchSchema: Schema = {
  type: Type.OBJECT,
  description: 'Merge-patch into goal_profile.data — only passed keys change.',
  properties: {
    statement: { type: Type.STRING, description: "Pełne sformułowanie celu (Polish prose)." },
    outcome: {
      type: Type.STRING,
      description:
        "Krótka linijka postępu (Polish) — gdzie użytkownik jest TERAZ w tym celu. Inna niż `statement` (definicja celu). Pojawia się w indeksie [OTHER_GOALS] po wstrzymaniu/ukończeniu celu; aktualizuj ją wraz z postępami.",
    },
    target: {
      type: Type.OBJECT,
      description: "Optional measurable target.",
      properties: {
        metric: { type: Type.STRING, description: "Identyfikator metryki (snake_case English)." },
        value: { type: Type.NUMBER },
        deadline: { type: Type.STRING, description: 'YYYY-MM-DD' },
      },
      // Mirror GoalTargetSchema: when `target` is present, metric+value are mandatory
      // (deadline is optional). `value` is number|string in Zod; modeled as NUMBER here.
      required: ['metric', 'value'],
    },
  },
};

export const updateGoalProfileTool: ToolDef = {
  name: 'update_goal_profile',
  description:
    "Merge-patch the typed profile for the active goal. Use whenever the goal statement or target is refined, or to refresh the short Polish `outcome` progress line shown in [OTHER_GOALS].",
  parameters: goalProfilePatchSchema,
  async execute(input, ctx) {
    if (!ctx.activeGoalId) throw new Error('no active goal — create one first with create_goal');
    const patch = GoalProfilePatchSchema.parse(input);
    if (Object.keys(patch).length === 0) throw new Error('patch is empty');
    const rows = await db.select().from(goalProfile).where(eq(goalProfile.goalId, ctx.activeGoalId)).limit(1);
    const existing = rows[0]?.data as GoalProfile | null | undefined;
    const merged = mergeGoalProfile(existing ?? null, patch as Record<string, unknown>);
    await db
      .insert(goalProfile)
      .values({ goalId: ctx.activeGoalId, data: merged, updatedAt: new Date() })
      .onConflictDoUpdate({
        target: goalProfile.goalId,
        set: { data: merged, updatedAt: new Date() },
      });
    return { ok: true, data: merged };
  },
};
