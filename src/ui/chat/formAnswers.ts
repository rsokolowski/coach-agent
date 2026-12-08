import type { FormAnswerDisplay, StructuredForm } from '@/server/agent/types';

// An answer counts as "unanswered" when it's absent, an empty text (typed then cleared),
// or an empty multi_select ([]). Mirrors StructuredForm's own `hasNonPhotoAnswer` guard so
// the serialized text, the display card, and the submit affordance all agree.
function isUnanswered(value: unknown): boolean {
  return value === undefined || value === '' || (Array.isArray(value) && value.length === 0);
}

// Resolve submitted machine values to the Polish labels the user actually saw:
// question key → question text, select option value → option label. The
// serialized "Form answers:" text sent to the LLM keeps the machine values.
// Unanswered entries (undefined/''/[]) are dropped — a note-only "skip with a caveat"
// carries no display value (the server's formAnswers schema requires a value on every
// entry) and its note still reaches the LLM via serializeAnswersText — so the user's
// bubble shows only real answers, no "(no answer)" clutter.
export function buildFormAnswers(
  answers: Record<string, { value: unknown; note?: string }>,
  form: StructuredForm,
): FormAnswerDisplay[] {
  const byKey = new Map(form.questions.map((q) => [q.key, q]));
  return Object.entries(answers)
    .filter(([, a]) => !isUnanswered(a.value))
    .map(([key, a]) => {
      const q = byKey.get(key);
      const options =
        q && 'options' in q ? new Map(q.options.map((o) => [o.value, o.label])) : null;
      const resolve = (v: unknown) => options?.get(v as string) ?? v;
      const value = Array.isArray(a.value) ? a.value.map(resolve) : resolve(a.value);
      return {
        key,
        label: q?.question ?? key,
        value,
        ...(a.note ? { note: a.note } : {}),
      };
    });
}

// Prefix of every serializeAnswersText payload. Exported so the retry path can recognise a
// serialized form-answer blob (and avoid dumping it back into the composer as machine text)
// without re-implementing the format.
export const FORM_ANSWERS_PREFIX = 'Form answers:';

// The serialized text is what the LLM (and chat_messages.content) receives;
// buildFormAnswers above produces the friendly display copy.
//
// When `form` is supplied, EVERY non-photo question the form asked is enumerated in
// form order, with unanswered ones (undefined/''/[]) marked `(no answer)` — so the LLM can
// tell a deliberate skip apart from a question that was never asked (and won't re-ask or
// invent an answer). A skip that carries a typed note keeps it: `(no answer) (note: "...")`.
// Answered questions serialize exactly as before. Without a form (e.g. the eval harness) it
// falls back to serializing just the provided answers.
export function serializeAnswersText(
  answers: Record<string, { value: unknown; note?: string }>,
  form?: StructuredForm,
): string {
  const serializeEntry = (k: string, a: { value: unknown; note?: string }) => {
    const v = JSON.stringify(a.value);
    return a.note ? `- ${k}: ${v} (note: "${a.note}")` : `- ${k}: ${v}`;
  };
  const lines = form
    ? form.questions
        .filter((q) => q.type !== 'photo')
        .map((q) => {
          const a = answers[q.key];
          if (a && !isUnanswered(a.value)) return serializeEntry(q.key, a);
          const note = a?.note ? ` (note: "${a.note}")` : '';
          return `- ${q.key}: (no answer)${note}`;
        })
    : Object.entries(answers).map(([k, a]) => serializeEntry(k, a));
  return `${FORM_ANSWERS_PREFIX}\n${lines.join('\n')}`;
}
