import type { ClipRef, PhotoRef, StructuredForm } from '@/server/agent/types';

// Render the questions an assistant message asked via a `form` into compact text the
// model can read on its next turn. Without this the model sees only the user's later
// `Form answers:\n- key: value` bubble — bare machine keys with no record of what each
// asked — and re-asks fields the user already answered. Source of truth mirrors the UI
// (StructuredForm / buildFormAnswers): question text + key, and option labels for choice
// questions. Kept terse (one line per question, options inline) to avoid bloating context.
function renderAskedQuestions(form: StructuredForm): string {
  const lines = form.questions.map((q) => {
    const opts =
      'options' in q && q.options.length > 0
        ? ` [opcje: ${q.options.map((o) => o.label).join(', ')}]`
        : '';
    return `- ${q.question} (${q.key})${opts}`;
  });
  return `[Zadane pytania (form)]\n${lines.join('\n')}`;
}

export function toAgentRecentMessage(m: {
  role: string;
  content: string;
  createdAt: Date;
  metadata: unknown;
}): {
  role: 'user' | 'assistant';
  content: string;
  createdAt: Date;
  photos?: PhotoRef[];
  clip?: ClipRef;
} {
  const md = m.metadata as {
    photos?: PhotoRef[];
    clip?: { id: string; mime: string };
    form?: StructuredForm;
  } | null;
  const content =
    md?.form && md.form.questions.length > 0
      ? `${m.content}\n\n${renderAskedQuestions(md.form)}`
      : m.content;
  return {
    role: m.role as 'user' | 'assistant',
    content,
    createdAt: m.createdAt,
    ...(md?.photos && md.photos.length > 0
      ? { photos: md.photos.map((p) => ({ id: p.id, mime: p.mime })) }
      : {}),
    ...(md?.clip ? { clip: { id: md.clip.id, mime: md.clip.mime } } : {}),
  };
}
