// Single source of truth for LLM activity-attribution sources and their admin-UI
// labels. Kept dependency-free (no db, no React) so both the server cost recorder
// and the client UsageTable can import it, and so a node test can assert coverage.
//
// Adding a source here forces a label in SOURCE_LABEL_KEY (Record<LlmSource, …> is a
// compile error otherwise) and a matching `AdminUsage.<key>` string in pl.json
// (enforced by tests/lib/llm-sources.test.ts). Skipping either is how the clip_*
// sources once rendered as "legacy" despite being correctly attributed in the DB.
export const LLM_SOURCES = [
  'chat', 'close_day', 'photo_describe', 'exercise_research',
  'web_search', 'web_fetch', 'research', 'proactive',
  'clip_watch', 'clip_analyze', 'clip_refine',
  'compact_workbook',
] as const;

export type LlmSource = (typeof LLM_SOURCES)[number];

// source → AdminUsage i18n key (UsageTable renders t(SOURCE_LABEL_KEY[source])).
export const SOURCE_LABEL_KEY: Record<LlmSource, string> = {
  chat: 'sourceChat',
  close_day: 'sourceCloseDay',
  photo_describe: 'sourcePhotoDescribe',
  exercise_research: 'sourceExerciseResearch',
  web_search: 'sourceWebSearch',
  web_fetch: 'sourceWebFetch',
  research: 'sourceResearch',
  proactive: 'sourceProactive',
  clip_watch: 'sourceClipWatch',
  clip_analyze: 'sourceClipAnalyze',
  clip_refine: 'sourceClipRefine',
  compact_workbook: 'sourceCompactWorkbook',
};
