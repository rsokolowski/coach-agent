import type { ChatItem } from './chatClient';
import type { StructuredForm, Citation, FormAnswerDisplay, InlineVideoRef, InlineFrameRef } from '@/server/agent/types';

export type ChatHistoryRow = {
  role: string;
  content: string;
  metadata: unknown;
  source: string | null;
  // Date from the server page loader; string when the client re-syncs via GET /api/chat/history
  // (JSON carries ISO strings). Normalized through `new Date(...)` below so both map identically.
  createdAt: Date | string;
  // The durable turn that authored this row, or null. Carried onto
  // the assistant ChatItem so a history-merge into a live session can reconcile by turn_id.
  turnId?: string | null;
};

type HistoryMetadata = {
  form?: StructuredForm;
  citations?: Citation[];
  videos?: InlineVideoRef[];
  frames?: InlineFrameRef[];
  clip?: { id: string; mime: string };
  formAnswers?: FormAnswerDisplay[];
  exerciseContext?: { exerciseName: string };
  photos?: { id: string }[];
  cta?: 'install_pwa' | 'enable_notifications' | 'plan_ready';
} | null;

// Rebuild the chat thread from persisted rows in ascending order (most recent last).
// A persisted `form` is only re-rendered while it is still unanswered. The answer is
// persisted as a user message right after the form, so "answered" == "a user message
// follows it" — reattaching an answered form would show a stale form after reload.
// (Positional last-message checks miss the case where a proactive note lands after an
// unanswered form.)
export function chatItemsFromRows(rows: ChatHistoryRow[]): ChatItem[] {
  let lastUserIdx = -1;
  for (let i = 0; i < rows.length; i++) {
    if (rows[i]!.role === 'user') lastUserIdx = i;
  }
  return rows.map((m, i) => {
    const unanswered = i > lastUserIdx;
    const md = m.metadata as HistoryMetadata;
    if (m.role === 'user') {
      return {
        kind: 'user' as const,
        text: m.content,
        createdAt: new Date(m.createdAt).toISOString(),
        ...(md?.formAnswers ? { formAnswers: md.formAnswers } : {}),
        ...(md?.exerciseContext ? { exerciseName: md.exerciseContext.exerciseName } : {}),
        ...(Array.isArray(md?.photos) ? { photos: md.photos.map((p) => ({ id: p.id })) } : {}),
        // A clip has no answered/unanswered lifecycle — rehydrate unconditionally.
        ...(md?.clip ? { clip: md.clip } : {}),
      };
    }
    return {
      kind: 'assistant' as const,
      text: m.content,
      toolChips: [],
      source: (m.source as 'chat' | 'proactive') ?? 'chat',
      createdAt: new Date(m.createdAt).toISOString(),
      ...(md?.form && unanswered ? { form: md.form } : {}),
      ...(md?.citations ? { citations: md.citations } : {}),
      // Videos have no answered/unanswered lifecycle — rehydrate unconditionally.
      ...(md?.videos ? { videos: md.videos } : {}),
      // Frames likewise have no lifecycle — rehydrate unconditionally.
      ...(md?.frames ? { frames: md.frames } : {}),
      // A CTA marker likewise rehydrates unconditionally (CtaCard gates on capability).
      ...(md?.cta ? { cta: md.cta } : {}),
      // The authoring turn_id, when present — lets a live session reconcile this persisted
      // row against an in-flight turn so the reply isn't rendered twice (D2).
      ...(m.turnId ? { turnId: m.turnId } : {}),
    };
  });
}
