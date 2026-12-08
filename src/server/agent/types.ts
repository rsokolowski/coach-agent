import type { ToolParameters } from '@/server/llm/provider';

export type InvocationContext = 'chat' | 'close_day';

export type Citation = {
  uri: string;
  title?: string;
};

// A technique video the fetch_exercise_videos tool resolved to a server-authoritative
// embed. The agent never carries the URL — the loop collects these off tool results and
// the chat surface renders an inline player. title/author are untrusted YouTube metadata
// rendered only as a secondary caption, never as instructions.
export type InlineVideoRef = {
  slug: string;
  namePl: string;
  videoId: string; // 11-char YouTube id from youtubeVideoId()
  startSec: number; // demo_start_sec
  title: string;
  author: string;
};

export type AgentEvent =
  | { type: 'tool_use'; toolUseId: string; name: string; input: unknown }
  // `transient` marks a tool failure the loop will let the model retry (it injected a
  // corrective re-prompt instead of treating it as terminal). The chat UI should render a
  // soft/non-terminal status for these and reserve the hard "Błąd" chip for non-transient
  // failures. Absent/false on successes and on the final give-up.
  | { type: 'tool_result'; toolUseId: string; name: string; result: unknown; transient?: boolean }
  // goalId carries the goal the loop holds active at the END of the turn — a mid-turn
  // create_goal updates it. Callers stamp the persisted assistant message with this so it
  // isn't stranded on a stale start-of-turn goal (see chat route + create_goal adoption).
  | {
      type: 'final';
      text: string;
      form?: StructuredForm;
      citations?: Citation[];
      videos?: InlineVideoRef[];
      frames?: InlineFrameRef[];
      goalId?: string | null;
      // A call-to-action the chat surface renders as an in-chat card. The agent never
      // sets this — a route may attach it to the terminal `final` it re-emits AFTER the
      // run (e.g. the chat route offers notifications once a comeback is fully reconciled).
      cta?: ChatMessageMetadata['cta'];
    }
  // Honest liveness pulse: provider tokens are flowing right now. Throttled by the loop
  // (ACTIVITY_THROTTLE_MS); never terminal, never persisted to the durable event log.
  | { type: 'activity'; phase: 'thinking' | 'writing' }
  | { type: 'error'; error: string };

// Reference to a stored photo; mime is needed to resolve the file extension.
export type PhotoRef = { id: string; mime: string };

// Reference to a stored clip; mime resolves the file extension.
export type ClipRef = { id: string; mime: string };

// An extracted highlight frame the analyze_clip tool produced. The agent carries only the
// frame's photos.id; the loop collects these off the tool result (collectClipFrames) and the
// chat surface renders an inline expand-in-place thumbnail. caption = the highlight description.
export type InlineFrameRef = { id: string; caption: string };

export type AgentInput = {
  userId: string;
  goalId?: string;
  activeGoalId?: string;
  userMessage: string;
  // Each historical message includes when it was sent. The context builder uses these
  // to inject [date weekday HH:MM] prefixes so the LLM can reason about elapsed time.
  // Messages with photos get their stored Polish description injected as text (no bytes).
  recentMessages: Array<{ role: 'user' | 'assistant'; content: string; createdAt: Date; photos?: PhotoRef[]; clip?: ClipRef }>;
  // Photos attached to the new user message.
  photos?: PhotoRef[];
  // A clip attached to the new user message.
  clip?: ClipRef;
  // Override "now" for tests / deterministic snapshots. Defaults to new Date() when omitted.
  now?: Date;
  // Defaults to 'chat'. Tools may check this to gate behaviour (e.g., proactive_chat_message
  // refuses to fire in chat context — the agent should respond directly).
  invocationContext?: InvocationContext;
  // Present when invocationContext !== 'chat'. The runner sets this so the loop can
  // pass it into tool context for audit attribution.
  jobId?: string;
  // The TURN_MAX_MS watchdog's AbortSignal (B2, §7). The runner aborts it when the turn
  // exceeds its wall-clock budget; the loop checks `signal?.aborted` at the top of each
  // iteration and stops, and passes it to the LLM call so a zombie request stops promptly.
  // Optional: some callers may omit it (the runner always supplies one).
  signal?: AbortSignal;
};

export type ToolDef = {
  name: string;
  description: string;
  parameters: ToolParameters;
  execute: (input: unknown, ctx: ToolContext) => Promise<unknown>;
};

export type ToolContext = {
  userId: string;
  goalId?: string;
  // The active goal at the time the agent run started. May be undefined during onboarding
  // (before the user has created their first goal). Tools that require a goal must check.
  activeGoalId?: string;
  invocationContext: InvocationContext;
  jobId?: string;
  // The turn's "now" (the same clock the preamble's [TEN TYDZIEŃ]/[Teraz] were built from).
  // The loop passes input.now ?? new Date(); date-resolving tools (add_plan_item) MUST read
  // this — not new Date() — so a weekday/relative date they resolve matches the dates the
  // model saw in the prompt. Optional so existing ToolContext literals (tests) still type-check;
  // a tool that needs it falls back to new Date() when absent.
  now?: Date;
};

// ---- Structured form types ----

export type StructuredForm = {
  prompt?: string;
  questions: Question[];
};

// Display-layer copy of a submitted answer. The LLM still receives the
// serialized "Form answers:" text; this rides in chat_messages.metadata so the
// UI can render a friendly card instead.
export type FormAnswerDisplay = {
  key: string;
  label: string;
  value: unknown;
  note?: string;
};

// Shape of the `chat_messages.metadata` jsonb. All fields optional and additive: a row
// may carry only the keys a given write site set (form answers, an inline form, the
// comeback-opener marker, etc.). `cta` stamps a call-to-action the chat surface renders as
// an in-chat card; the proactive poller surfaces it so it reaches the client live, and the
// history read path already does so on reload. Keep the `cta` literals spelled exactly —
// consumers (PWA install / notifications prompts) match on them.
export type ChatMessageMetadata = {
  kind?: 'comeback_opener';
  form?: StructuredForm;
  citations?: Citation[];
  videos?: InlineVideoRef[];
  frames?: InlineFrameRef[];
  clip?: { id: string; mime: string; durationSec?: number };
  formAnswers?: FormAnswerDisplay[];
  exerciseContext?: { exerciseName: string };
  photos?: { id: string }[];
  cta?: 'install_pwa' | 'enable_notifications' | 'plan_ready';
};

export type Question =
  | SingleSelectQuestion
  | MultiSelectQuestion
  | NumberQuestion
  | TextQuestion
  | DateQuestion
  | BooleanQuestion
  | PhotoQuestion;

export type SingleSelectQuestion = {
  type: 'single_select';
  key: string;
  question: string;
  options: { value: string; label: string; description?: string }[];
};

export type MultiSelectQuestion = {
  type: 'multi_select';
  key: string;
  question: string;
  options: { value: string; label: string }[];
  min?: number;
  max?: number;
};

export type NumberQuestion = {
  type: 'number';
  key: string;
  question: string;
  unit?: string;
  min?: number;
  max?: number;
  step?: number;
  default?: number;
};

export type TextQuestion = {
  type: 'text';
  key: string;
  question: string;
  placeholder?: string;
  multiline?: boolean;
};

export type DateQuestion = {
  type: 'date';
  key: string;
  question: string;
};

export type BooleanQuestion = {
  type: 'boolean';
  key: string;
  question: string;
};

// The user attaches photos via the form's shared attachment pool; the resolved
// photo ids ride alongside the message as `photoIds`, NOT as an answer value, so
// no raw ids leak into the serialized "Form answers:" text. Always optional: an
// un-attached photo question simply contributes no ids.
export type PhotoQuestion = {
  type: 'photo';
  key: string;
  question: string;
};
