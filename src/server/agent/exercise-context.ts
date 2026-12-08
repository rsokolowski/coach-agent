import type { PlannedPayload } from '@/server/agent/shapes';

export type PlanItemForContext = {
  id: string;
  plannedDate: string;
  planned: PlannedPayload;
};

type PlannedExercise = PlannedPayload['blocks'][number]['exercises'][number];

// `[...]` is the metadata delimiter the LLM is told to trust; bracket characters
// inside DB- or client-origin strings would break the boundary and could be used
// for injection.
const stripBrackets = (s: string): string => s.replace(/[\[\]]/g, '');

// First match wins. Known v1 limitation: if the same exercise_name appears in two
// blocks, we return the first occurrence and ignore the rest.
export function findExerciseInPlanned(
  planned: PlannedPayload,
  exerciseName: string,
): PlannedExercise | null {
  for (const block of planned.blocks) {
    for (const ex of block.exercises) {
      if (ex.exercise_name === exerciseName) return ex;
    }
  }
  return null;
}

const currentExerciseNames = (planned: PlannedPayload): string =>
  planned.blocks
    .flatMap((b) => b.exercises.map((e) => stripBrackets(e.exercise_name)))
    .join(', ')
    .slice(0, 300);

// Bracketed context block prepended (server-side) to the LLM copy of the user's message
// when they ask about a specific exercise from /today. Built from DB truth — the client
// only names the exercise; the caller verifies the plan item belongs to the user, then
// always gets a block here. When the named exercise is still in the payload the block
// carries its target; when it is not (typically because the coach just renamed/replaced
// it via update_plan_item earlier in THIS conversation) a fallback block says so and
// lists the current exercise names, so the conversation survives the rename instead of
// erroring. The persisted chat message does NOT include this block; the client re-sends
// exerciseContext on every sheet turn.
//
// The two template strings below are quoted in prompts/system.en.md ("## In-session
// exercise questions") — update them together.
export function buildExerciseContextBlock(
  item: PlanItemForContext,
  exerciseName: string,
): string {
  const title = stripBrackets(item.planned.title);
  const id = stripBrackets(item.id);
  const ex = findExerciseInPlanned(item.planned, exerciseName);

  if (!ex) {
    // `exerciseName` is client-controlled (zod-capped at 300 chars upstream) — stripping
    // brackets here is mandatory so a crafted name can't escape the metadata delimiter.
    const requested = stripBrackets(exerciseName);
    return (
      `[Kontekst rozmowy: użytkownik pisze z widoku "Dziś" o ćwiczeniu ` +
      `"${requested}" z planu na ${item.plannedDate} ("${title}", ` +
      `plan_item_id: ${id}). Uwaga: ćwiczenia o tej nazwie nie ma już w tym ` +
      `plan_item — mogło zostać przed chwilą zmienione w tej rozmowie. ` +
      `Aktualne ćwiczenia: ${currentExerciseNames(item.planned)}. ` +
      `Jeśli uzgodnicie kolejną zmianę, użyj set_plan_day.]`
    );
  }

  const name = stripBrackets(ex.exercise_name);
  // Cap serialized target and replace (not delete) brackets: the target is a
  // `.passthrough()` object that may carry JSON arrays, so deleting `[`/`]` would
  // corrupt the JSON. Swapping for parens keeps the delimiter safe and readable.
  const targetStr = JSON.stringify(ex.target)
    .replace(/\[/g, '(')
    .replace(/\]/g, ')')
    .slice(0, 500);
  // Optional movement slug — gives the agent the key for fetch_exercise_videos without a
  // get_plan_item round-trip. Omitted entirely when absent so there's no empty label.
  const slugStr = ex.exercise_slug
    ? ` Slug ćwiczenia: ${stripBrackets(ex.exercise_slug)}.`
    : '';
  return (
    `[Kontekst rozmowy: użytkownik pisze z widoku "Dziś" i pyta o ćwiczenie ` +
    `"${name}" z planu na ${item.plannedDate} ("${title}", ` +
    `plan_item_id: ${id}). Parametry ćwiczenia: ${targetStr}.${slugStr} ` +
    `Jeśli uzgodnicie zmianę tego ćwiczenia, zaktualizuj ten plan_item narzędziem set_plan_day.]`
  );
}
