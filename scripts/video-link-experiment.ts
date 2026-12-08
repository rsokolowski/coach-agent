// One-off experiment for feedback item 10 part 2: can Gemini reliably find good
// technique videos? For each exercise name (CLI args; or every distinct exercise_name
// in plan_items when no args), asks Gemini with Google Search grounding for ONE
// instructional YouTube link, then applies the part-3 anchors: domain allowlist +
// oEmbed existence check. Prints a markdown report to stdout.
//
// Run inside the dev container (GEMINI_API_KEY + DATABASE_URL are set there);
// requires LLM_MOCK to be irrelevant — this script calls the SDK directly:
//   docker compose -f compose.dev.yml exec app pnpm exec tsx scripts/video-link-experiment.ts
import { GoogleGenAI } from '@google/genai';
import {
  isAllowedVideoUrl,
  fetchYoutubeOembed,
  extractAllowedVideoUrls,
} from '../src/server/video/validate';

async function exerciseNamesFromDb(): Promise<string[]> {
  const { db } = await import('../src/server/db/client');
  const { planItems } = await import('../src/server/db/schema');
  const rows = await db.select({ planned: planItems.planned }).from(planItems);
  const names = new Set<string>();
  for (const r of rows) {
    const p = r.planned as { blocks?: { exercises?: { exercise_name?: string }[] }[] };
    for (const b of p.blocks ?? []) {
      for (const e of b.exercises ?? []) {
        if (e.exercise_name) names.add(e.exercise_name);
      }
    }
  }
  return [...names];
}

async function findVideo(ai: GoogleGenAI, exercise: string): Promise<string | null> {
  const resp = await ai.models.generateContent({
    model: 'gemini-3.5-flash',
    contents:
      `Find ONE high-quality instructional YouTube video showing correct technique for ` +
      `the exercise "${exercise}" (strength/fitness training context; Polish or English ` +
      `video). Reply with ONLY the canonical watch URL ` +
      `(https://www.youtube.com/watch?v=VIDEOID), nothing else.`,
    config: {
      tools: [{ googleSearch: {} } as never],
      toolConfig: { includeServerSideToolInvocations: true },
    },
  });
  const text = resp.text ?? '';
  const url = extractAllowedVideoUrls(text, 1)[0] ?? null;
  if (!url && /https:\/\/\S+/.test(text)) {
    // A URL-shaped string was present but failed validation (off-platform or
    // param-laden) — surface it so misses are explainable, not silent.
    console.error(`rejected URL-shaped reply for "${exercise}": ${text.trim()}`);
  }
  return url;
}

(async () => {
  const args = process.argv.slice(2);
  const names = args.length > 0 ? args : await exerciseNamesFromDb();
  if (names.length === 0) {
    console.error('No exercise names found. Pass names as CLI args.');
    process.exit(1);
  }
  // Match the API-key env var used by src/server/llm/gemini.ts (GEMINI_API_KEY).
  const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
  const lines: string[] = [
    `# Video-link experiment — ${names.length} exercises\n`,
    '| ćwiczenie | URL | allowlist | oEmbed (tytuł) | kanał |',
    '|---|---|---|---|---|',
  ];
  for (const name of names) {
    const url = await findVideo(ai, name).catch((e) => {
      console.error(`error for "${name}":`, e instanceof Error ? e.message : e);
      return null;
    });
    if (!url) {
      lines.push(`| ${name} | (brak) | – | – | – |`);
      continue;
    }
    // extractAllowedVideoUrls only ever returns validation-passing URLs, so the
    // allowlist column is always 'ok' here — kept for report-shape continuity.
    const allowed = isAllowedVideoUrl(url);
    const info = allowed ? await fetchYoutubeOembed(url) : null;
    lines.push(
      `| ${name} | ${url} | ${allowed ? 'ok' : 'REJECT'} | ${info?.title ?? '(404 / brak)'} | ${info?.authorName ?? ''} |`,
    );
  }
  // process.exit is required — the lazily imported pg pool holds the event loop
  // open — but run it inside the write callback so piped stdout isn't truncated.
  process.stdout.write(lines.join('\n') + '\n', () => process.exit(0));
})();
