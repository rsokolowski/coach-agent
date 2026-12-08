import { describe, it, expect, vi } from 'vitest';
import { z } from 'zod';
import type { ToolParameters } from '@/server/llm/provider';

// This test only inspects static schemas — it never invokes a tool's execute().
// Mock the DB client so importing the tool catalog doesn't require a live DATABASE_URL.
vi.mock('@/server/db/client', () => ({ db: {} }));

import { allTools } from '@/server/agent/tools';

// Zod input schemas the tools actually `.parse()` in their execute(). The Gemini
// `parameters` schema MUST declare, at every object level, exactly the fields the
// Zod validator treats as required — otherwise a literal-schema reader (e.g. Grok)
// omits a field the schema didn't mark required, the validator rejects the call,
// and the agent gets stuck. This test fails if any tool drifts back out of sync.
import { CreateGoalInputSchema, ReviseGoalInputSchema } from '@/server/agent/tools/goal';
import { CompleteGoalInput } from '@/server/agent/tools/complete-goal';
import { ReadPastGoalInput } from '@/server/agent/tools/read-past-goal';
import { UserProfilePatchSchema, GoalProfilePatchSchema } from '@/server/agent/shapes';
import { AppendNoteInput } from '@/server/agent/tools/workbook';
import {
  SetPlanDayInputSchema,
  DeleteInputSchema,
  QueryPlanItemsInputSchema,
} from '@/server/agent/tools/plan';
import { UpdatePastSessionInput } from '@/server/agent/tools/update-past-session';
import { WriteDaySummaryInput } from '@/server/agent/tools/day-summary';
import { DefineInput, DeleteInput, GetDataInput } from '@/server/agent/tools/charts';
import { PathInput, WriteInput } from '@/server/agent/tools/kb';
import { FetchExerciseVideosInputSchema } from '@/server/agent/tools/exercises';
import { AskAboutPhotoInput } from '@/server/agent/tools/photos';
import { AnalyzeClipInput } from '@/server/agent/tools/clips';
import { WebSearchInput } from '@/server/agent/tools/web-search';
import { WebFetchInput } from '@/server/agent/tools/web-fetch';
import { ResearchInput } from '@/server/agent/tools/research';
import { ProactiveChatInput } from '@/server/agent/tools/proactive-chat';
import { SendUserMessageInput } from '@/server/agent/tools/send-message';
import { EchoInput } from '@/server/agent/tools/echo';

// tool name -> the Zod schema its execute() parses against.
const zodByTool: Record<string, z.ZodTypeAny> = {
  update_user_profile: UserProfilePatchSchema,
  update_goal_profile: GoalProfilePatchSchema,
  create_goal: CreateGoalInputSchema,
  revise_goal: ReviseGoalInputSchema,
  complete_goal: CompleteGoalInput,
  read_past_goal: ReadPastGoalInput,
  append_note: AppendNoteInput,
  set_plan_day: SetPlanDayInputSchema,
  query_plan_items: QueryPlanItemsInputSchema,
  delete_plan_item: DeleteInputSchema,
  update_past_session: UpdatePastSessionInput,
  write_day_summary: WriteDaySummaryInput,
  chart_define: DefineInput,
  chart_delete: DeleteInput,
  get_chart_data: GetDataInput,
  kb_read: PathInput,
  kb_write: WriteInput,
  kb_delete: PathInput,
  fetch_exercise_videos: FetchExerciseVideosInputSchema,
  ask_about_photo: AskAboutPhotoInput,
  analyze_clip: AnalyzeClipInput,
  web_search: WebSearchInput,
  web_fetch: WebFetchInput,
  research: ResearchInput,
  proactive_chat_message: ProactiveChatInput,
  send_user_message: SendUserMessageInput,
  echo: EchoInput,
};

// ---- Zod v4 introspection ----
// In Zod v4 the discriminator lives at `_def.type` ('object' | 'array' | 'optional'
// | 'default' | 'nullable' | 'union' | 'string' | ...). `.refine()` on an object
// returns a ZodObject (it stores the check in `_def.checks`), so `.shape` keeps
// working — no ZodEffects unwrap needed. Optional/default/nullable wrap via
// `_def.innerType`.

type ZodCheck = { _zod?: { def?: { check?: string; minimum?: number } } };
type AnyZod = z.ZodTypeAny & {
  _def: {
    type?: string;
    innerType?: z.ZodTypeAny;
    element?: z.ZodTypeAny;
    options?: z.ZodTypeAny[];
    checks?: ZodCheck[];
    // z.preprocess(fn, schema) produces a 'pipe' node: `.in` is the transform, `.out` is
    // the wrapped schema we want to align. (verified against zod@4.4.3)
    out?: z.ZodTypeAny;
  };
};

function zdef(s: z.ZodTypeAny) {
  return (s as AnyZod)._def;
}

// Zod v4 stores array length bounds as `_def.checks[]`, each with
// `_zod.def.check === 'min_length'` and `.minimum`. Returns the min-length if the
// array is required-non-empty (>= 1), else undefined. Verified against zod@4.4.3.
function arrayMinLength(arrayNode: z.ZodTypeAny): number | undefined {
  const checks = zdef(arrayNode).checks ?? [];
  for (const c of checks) {
    const cd = c._zod?.def;
    if (cd?.check === 'min_length' && typeof cd.minimum === 'number' && cd.minimum >= 1) {
      return cd.minimum;
    }
  }
  return undefined;
}

// A field is OPTIONAL for input purposes when it's `.optional()` or has a `.default()`.
// `.nullable()` alone keeps it required (must be present, may be null).
function isOptionalForInput(s: z.ZodTypeAny): boolean {
  const t = zdef(s).type;
  if (t === 'optional' || t === 'default') return true;
  if (t === 'nullable') {
    const inner = zdef(s).innerType;
    return inner ? isOptionalForInput(inner) : false;
  }
  return false;
}

// Peel optional/default/nullable wrappers AND a z.preprocess 'pipe' (via `.out`) to reach the
// underlying object/array/etc. The pipe peel matters: the profile-patch schemas are wrapped in
// z.preprocess(unwrapPatch, …); without it the alignment check below would silently early-return
// for update_user_profile/update_goal_profile (their `top` would read as 'pipe', not 'object').
function unwrap(s: z.ZodTypeAny): z.ZodTypeAny {
  let cur = s;
  for (;;) {
    const t = zdef(cur).type;
    if (t === 'optional' || t === 'default' || t === 'nullable') {
      const inner = zdef(cur).innerType;
      if (!inner) return cur;
      cur = inner;
      continue;
    }
    if (t === 'pipe') {
      const out = zdef(cur).out;
      if (!out) return cur;
      cur = out;
      continue;
    }
    return cur;
  }
}

function objectShape(s: z.ZodObject<z.ZodRawShape>): Record<string, z.ZodTypeAny> {
  return s.shape as Record<string, z.ZodTypeAny>;
}

// ---- Parallel walk ----
// Walk the (unwrapped) Zod schema and the Gemini schema together. At each OBJECT
// level, assert every Zod-required field appears in the Gemini `required` array.
// Descend into matching nested objects and into array element objects.
function walk(path: string, zRaw: z.ZodTypeAny, g: ToolParameters | undefined, failures: string[]): void {
  const zNode = unwrap(zRaw);
  const t = zdef(zNode).type;

  if (t === 'object') {
    const shape = objectShape(zNode as z.ZodObject<z.ZodRawShape>);
    const requiredFields = Object.entries(shape)
      .filter(([, v]) => !isOptionalForInput(v))
      .map(([k]) => k);

    if (g === undefined) {
      if (requiredFields.length > 0) {
        failures.push(`${path}: Gemini schema missing for object with required [${requiredFields.join(', ')}]`);
      }
      return;
    }

    const declared = new Set(g.required ?? []);
    for (const f of requiredFields) {
      if (!declared.has(f)) {
        failures.push(`${path}: Zod-required field "${f}" not in Gemini required [${[...declared].join(', ')}]`);
      }
    }
    // Over-declaration: Gemini marks a field required that Zod treats as optional.
    const optionalFields = new Set(
      Object.entries(shape)
        .filter(([, v]) => isOptionalForInput(v))
        .map(([k]) => k),
    );
    for (const d of declared) {
      if (optionalFields.has(d)) {
        failures.push(`${path}: Gemini over-declares "${d}" as required, but Zod treats it as optional`);
      }
    }

    // Descend into nested objects/arrays that the Gemini schema also models.
    const gProps = g.properties ?? {};
    for (const [k, v] of Object.entries(shape)) {
      walk(`${path}.${k}`, v, gProps[k], failures);
    }
    return;
  }

  if (t === 'array') {
    // A required-non-empty Zod array (.min(N>=1) / .nonempty()) MUST advertise
    // minItems on the Gemini schema, or a model can satisfy "present" with an empty
    // [] that the Zod validator then rejects (Too small: expected >=N items).
    const min = arrayMinLength(zNode);
    if (min !== undefined) {
      const declared = g?.minItems === undefined ? undefined : Number(g.minItems);
      if (declared === undefined || declared < min) {
        failures.push(
          `${path}: Zod requires a non-empty array (min ${min}) but Gemini minItems is ${
            g?.minItems === undefined ? 'absent' : String(g.minItems)
          }`,
        );
      }
    }
    const el = zdef(zNode).element;
    if (!el) return;
    // Only descend when the array element is (after unwrapping) an object — a leaf
    // array (e.g. string[] / soft `sets`) has nothing to align.
    if (zdef(unwrap(el)).type === 'object') {
      walk(`${path}[]`, el, g?.items, failures);
    }
    return;
  }

  // unions: a Zod union of object/non-object can't be mapped to a single Gemini
  // object level (these tools model such fields as a leaf, e.g. metric: STRING).
  // Skip — there's no single `required` set to assert.
}

describe('tool schema required-field alignment (Zod <-> Gemini)', () => {
  it('every tool in allTools has a mapped Zod schema', () => {
    const missing = allTools.map((t) => t.name).filter((n) => !(n in zodByTool));
    expect(missing, `tools without a mapped Zod schema: ${missing.join(', ')}`).toEqual([]);
  });

  // The profile-patch schemas are wrapped in z.preprocess (a 'pipe' node). If unwrap() ever
  // stops peeling the pipe, the per-tool alignment `it` below would silently early-return
  // (top.type !== 'object') and run ZERO assertions for these two tools — exactly the kind of
  // dead-guard the alignment check exists to prevent. Assert the pipe IS peeled to an object.
  it('profile-patch schemas (z.preprocess pipes) unwrap to an object so the alignment check actually runs', () => {
    for (const s of [UserProfilePatchSchema, GoalProfilePatchSchema]) {
      expect(zdef(unwrap(s as z.ZodTypeAny)).type).toBe('object');
    }
  });

  for (const tool of allTools) {
    it(`${tool.name}: Gemini required + minItems cover all Zod constraints`, () => {
      const zodSchema = zodByTool[tool.name];
      expect(zodSchema, `no Zod schema mapped for ${tool.name}`).toBeDefined();

      const top = unwrap(zodSchema as z.ZodTypeAny);
      if (zdef(top).type !== 'object') {
        // Non-object top-level input — nothing to align at object granularity.
        return;
      }

      const failures: string[] = [];
      walk(tool.name, zodSchema as z.ZodTypeAny, tool.parameters as ToolParameters, failures);
      expect(failures, `\n  ${failures.join('\n  ')}`).toEqual([]);
    });
  }

  // Targeted, schema-shape-independent assertions for the highest-leverage offenders.
  // planned.blocks is NO LONGER universally non-empty: the >=1-block requirement is
  // type-conditional (training types only, enforced by AddInputSchema's refinement),
  // so a rest day legitimately sends blocks: []. The Gemini schema must therefore NOT
  // advertise minItems on planned.blocks (that would push the model to fabricate a
  // placeholder exercise on rest days). A present block still needs >=1 exercise.
  it('set_plan_day: planned.blocks has no minItems (conditional rule), blocks[].exercises keeps minItems >= 1', () => {
    const addTool = allTools.find((t) => t.name === 'set_plan_day');
    expect(addTool, 'set_plan_day tool is registered').toBeDefined();
    const planned = (addTool!.parameters as ToolParameters).properties?.planned;
    const blocks = planned?.properties?.blocks;
    expect(blocks?.type, 'planned.blocks is an array').toBe('ARRAY');
    expect(blocks?.minItems, 'planned.blocks must not advertise minItems (rest days have empty blocks)').toBeUndefined();
    const exercises = blocks?.items?.properties?.exercises;
    expect(exercises?.type, 'planned.blocks[].exercises is an array').toBe('ARRAY');
    expect(Number(exercises?.minItems), 'planned.blocks[].exercises minItems').toBeGreaterThanOrEqual(1);
  });
});
