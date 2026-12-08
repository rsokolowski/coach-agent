// One-off experiment for feedback item 10 part 3: can Gemini verify that a YouTube
// video actually DEMONSTRATES a given exercise by watching it (YouTube URL as video
// input), and what does it cost vs. a title-only baseline?
//
// Three variants per (exercise, URL) row:
//   A — title-only baseline: text-only call with oEmbed title+channel.
//   B — watch, cheap: YouTube URL as video input, first 60s, low media resolution.
//   C — watch, richer: first 180s, default media resolution (only 4 rows).
//
// Captures usageMetadata token counts + latency per call and emits a markdown report.
// SPENDS REAL GEMINI MONEY. One attempt per call, no retries.
//
// Run inside the dev container (GEMINI_API_KEY is set there); calls the SDK directly:
//   docker compose -f compose.dev.yml exec app pnpm exec tsx scripts/video-verify-experiment.ts
//   ... --canary    # variant B for the archer row only, then exit
import { GoogleGenAI, MediaResolution } from '@google/genai';
import { fetchYoutubeOembed } from '../src/server/video/validate';

// gemini-3.5-flash pricing (USD per million tokens), per CLAUDE.md.
const PRICE_IN_PER_MTOK = 1.5;
const PRICE_OUT_PER_MTOK = 9.0;

const MODEL = 'gemini-3.5-flash';

type Variant = 'A' | 'B' | 'C';

interface Row {
  exercise: string;
  url: string;
  videoId: string;
  /** ground-truth expectation for analysis: 'match' | 'loose' | 'mismatch' */
  truth: 'match' | 'loose' | 'mismatch';
  /** which variants to run for this row; C is restricted to a few */
  variants: Variant[];
}

const YT = (id: string) => `https://www.youtube.com/watch?v=${id}`;

// 10 real (exercise, URL) pairs from the prior video-links report + 3 mismatched controls.
const ROWS: Row[] = [
  { exercise: 'podciąganie', url: YT('nRMRrKAxQrQ'), videoId: 'nRMRrKAxQrQ', truth: 'match', variants: ['A', 'B'] },
  {
    exercise: 'Asymetryczne podciąganie na kółkach z asystą gumy (Archer Pull-ups - band assisted)',
    url: YT('_LGLKUiQH5k'), videoId: '_LGLKUiQH5k', truth: 'match', variants: ['A', 'B', 'C'],
  },
  {
    exercise: 'Wiosłowanie jednorącz na kółkach gimnastycznych (Single-Arm Ring Rows)',
    url: YT('z4RJcgEKRSQ'), videoId: 'z4RJcgEKRSQ', truth: 'loose', variants: ['A', 'B', 'C'],
  },
  {
    exercise: 'Podciąganie klasyczne z kontrolowanym tempem (Tempo Pull-ups)',
    url: YT('J0gdQ_pnptU'), videoId: 'J0gdQ_pnptU', truth: 'match', variants: ['A', 'B'],
  },
  {
    exercise: 'Uginanie przedramion z hantlami z supinacją nadgarstka (Dumbbell Bicep Curls)',
    url: YT('N9TdMNqSO_M'), videoId: 'N9TdMNqSO_M', truth: 'match', variants: ['A', 'B'],
  },
  {
    exercise: 'Hollow Body Hold (Spięcia brzucha w leżeniu)',
    url: YT('zw0E_FRIW3Q'), videoId: 'zw0E_FRIW3Q', truth: 'match', variants: ['A', 'B'],
  },
  {
    exercise: 'Jazda na rowerze (szosa/turystyka)',
    url: YT('r8Qv9to8-bA'), videoId: 'r8Qv9to8-bA', truth: 'mismatch', variants: ['A', 'B', 'C'],
  },
  {
    exercise: 'Aktywny zwis na drążku (Active Hang)',
    url: YT('kjCNzZUD1Tw'), videoId: 'kjCNzZUD1Tw', truth: 'match', variants: ['A', 'B'],
  },
  {
    exercise: 'Wznosy nóg do drążka lub kółek (Hanging Leg/Knee Raises)',
    url: YT('hdng3Nm1x_E'), videoId: 'hdng3Nm1x_E', truth: 'match', variants: ['A', 'B'],
  },
  {
    exercise: 'Wznosy ramion bokiem z hantlami (Dumbbell Lateral Raises)',
    url: YT('v_ZkxWzYnMc'), videoId: 'v_ZkxWzYnMc', truth: 'match', variants: ['A', 'B'],
  },
  // 3 deliberately mismatched controls (expect no_match):
  {
    exercise: 'Hollow Body Hold (Spięcia brzucha w leżeniu)',
    url: YT('N9TdMNqSO_M'), videoId: 'N9TdMNqSO_M', truth: 'mismatch', variants: ['A', 'B', 'C'],
  },
  {
    exercise: 'podciąganie',
    url: YT('v_ZkxWzYnMc'), videoId: 'v_ZkxWzYnMc', truth: 'mismatch', variants: ['A', 'B'],
  },
  {
    exercise: 'Uginanie przedramion z hantlami (Dumbbell Bicep Curls)',
    url: YT('kjCNzZUD1Tw'), videoId: 'kjCNzZUD1Tw', truth: 'mismatch', variants: ['A', 'B'],
  },
];

interface Verdict {
  verdict: 'match' | 'partial' | 'no_match' | 'ERROR';
  confidence: number;
  video_shows: string;
}

interface CallResult extends Verdict {
  promptTokens: number;
  candidatesTokens: number;
  totalTokens: number;
  costUsd: number;
  latencyMs: number;
  error?: string;
}

function costOf(promptTokens: number, candidatesTokens: number): number {
  return (
    (promptTokens / 1e6) * PRICE_IN_PER_MTOK +
    (candidatesTokens / 1e6) * PRICE_OUT_PER_MTOK
  );
}

const JSON_INSTRUCTION =
  `Reply with STRICT JSON ONLY (no markdown, no prose), exactly this shape:\n` +
  `{"verdict":"match"|"partial"|"no_match","confidence":0..1,"video_shows":"<=20 words"}\n` +
  `"verdict" rule: does this video demonstrate/teach the exercise such that a beginner ` +
  `could learn proper technique from it? "match" = yes clearly; "partial" = the movement ` +
  `appears but the video is not a focused tutorial for it; "no_match" = the video does not ` +
  `show this exercise. "video_shows" = <=20 words describing what the video actually depicts.`;

function parseVerdict(text: string): Verdict {
  // Strip ```json fences if the model added them despite instructions.
  const cleaned = text.replace(/```json\s*/gi, '').replace(/```/g, '').trim();
  const m = cleaned.match(/\{[\s\S]*\}/);
  if (!m) return { verdict: 'ERROR', confidence: 0, video_shows: `unparseable: ${text.slice(0, 80)}` };
  try {
    const o = JSON.parse(m[0]) as Partial<Verdict>;
    const v = o.verdict;
    return {
      verdict: v === 'match' || v === 'partial' || v === 'no_match' ? v : 'ERROR',
      confidence: typeof o.confidence === 'number' ? o.confidence : 0,
      video_shows: typeof o.video_shows === 'string' ? o.video_shows : '',
    };
  } catch {
    return { verdict: 'ERROR', confidence: 0, video_shows: `bad json: ${m[0].slice(0, 80)}` };
  }
}

async function runVariantA(
  ai: GoogleGenAI,
  row: Row,
  oembed: { title: string; authorName: string } | null,
): Promise<CallResult> {
  const title = oembed?.title ?? '(oEmbed unavailable)';
  const channel = oembed?.authorName ?? '(unknown)';
  const prompt =
    `You are judging whether a YouTube video is a good technique demo for an exercise, ` +
    `WITHOUT watching it — using only its title and channel.\n` +
    `Exercise: "${row.exercise}"\n` +
    `Video title: "${title}"\n` +
    `Channel: "${channel}"\n\n` +
    JSON_INSTRUCTION;
  return callAndTime(ai, { contents: prompt });
}

async function runVariantWatch(ai: GoogleGenAI, row: Row, variant: 'B' | 'C'): Promise<CallResult> {
  const endOffset = variant === 'B' ? '60s' : '180s';
  const prompt =
    `Watch this video and judge whether it demonstrates/teaches the exercise ` +
    `"${row.exercise}" well enough for a beginner to learn proper technique.\n\n` +
    JSON_INSTRUCTION;
  const config: Record<string, unknown> = {};
  // Variant B: low media resolution (cheaper). Variant C: default (omit).
  if (variant === 'B') config.mediaResolution = MediaResolution.MEDIA_RESOLUTION_LOW;
  return callAndTime(ai, {
    contents: [
      {
        role: 'user',
        parts: [
          {
            fileData: { fileUri: row.url, mimeType: 'video/*' },
            videoMetadata: { startOffset: '0s', endOffset },
          },
          { text: prompt },
        ],
      },
    ],
    config,
  });
}

async function callAndTime(
  ai: GoogleGenAI,
  req: { contents: unknown; config?: Record<string, unknown> },
): Promise<CallResult> {
  const started = Date.now();
  try {
    const resp = await ai.models.generateContent({
      model: MODEL,
      contents: req.contents as never,
      config: (req.config ?? {}) as never,
    });
    const latencyMs = Date.now() - started;
    const usage = resp.usageMetadata;
    const promptTokens = usage?.promptTokenCount ?? 0;
    const candidatesTokens = usage?.candidatesTokenCount ?? 0;
    const totalTokens = usage?.totalTokenCount ?? promptTokens + candidatesTokens;
    const verdict = parseVerdict(resp.text ?? '');
    return {
      ...verdict,
      promptTokens,
      candidatesTokens,
      totalTokens,
      costUsd: costOf(promptTokens, candidatesTokens),
      latencyMs,
    };
  } catch (e) {
    const latencyMs = Date.now() - started;
    const error = e instanceof Error ? e.message : String(e);
    return {
      verdict: 'ERROR',
      confidence: 0,
      video_shows: '',
      promptTokens: 0,
      candidatesTokens: 0,
      totalTokens: 0,
      costUsd: 0,
      latencyMs,
      error,
    };
  }
}

interface Record_ {
  row: Row;
  variant: Variant;
  result: CallResult;
}

function fmtCost(n: number): string {
  return `$${n.toFixed(5)}`;
}

// ---------------------------------------------------------------------------
// `timestamps` mode: can Gemini return an accurate demo-start timestamp for a
// ?t= deep link, and do timestamps stay correct under clip offsets?
// ---------------------------------------------------------------------------

// The 9 on-topic real subjects from the prior report (8 truth=match rows + the
// loose ring-rows row that variant B upgraded to match). zw0E_FRIW3Q (hollow
// body) is the offset test: its demo starts after a >60s talking intro.
interface TsSubject {
  exercise: string;
  videoId: string;
}
const TS_SUBJECTS: TsSubject[] = [
  { exercise: 'podciąganie na drążku (pull-up)', videoId: 'nRMRrKAxQrQ' },
  { exercise: 'archer pull-up (asymetryczne podciąganie)', videoId: '_LGLKUiQH5k' },
  { exercise: 'single-arm ring row (wiosłowanie jednorącz na kółkach)', videoId: 'z4RJcgEKRSQ' },
  { exercise: 'tempo pull-up (podciąganie z kontrolowanym tempem)', videoId: 'J0gdQ_pnptU' },
  { exercise: 'dumbbell bicep curl (uginanie przedramion z hantlami)', videoId: 'N9TdMNqSO_M' },
  { exercise: 'hollow body hold (spięcia brzucha w leżeniu)', videoId: 'zw0E_FRIW3Q' },
  { exercise: 'active hang (aktywny zwis na drążku)', videoId: 'kjCNzZUD1Tw' },
  { exercise: 'hanging leg/knee raise (wznosy nóg do drążka)', videoId: 'hdng3Nm1x_E' },
  { exercise: 'dumbbell lateral raise (wznosy ramion bokiem z hantlami)', videoId: 'v_ZkxWzYnMc' },
];

interface Locate {
  demo_start_sec: number | null;
  demo_visible: boolean;
  what_happens_there: string;
}
interface Confirm {
  performing_now: boolean | null;
  seen: string;
}

interface TsCall<T> {
  parsed: T;
  promptTokens: number;
  candidatesTokens: number;
  totalTokens: number;
  costUsd: number;
  latencyMs: number;
  raw: string;
  error?: string;
}

async function tsCall<T>(
  ai: GoogleGenAI,
  videoId: string,
  startOffset: string,
  endOffset: string,
  prompt: string,
  parse: (text: string) => T,
  fallback: T,
): Promise<TsCall<T>> {
  const started = Date.now();
  try {
    const resp = await ai.models.generateContent({
      model: MODEL,
      contents: [
        {
          role: 'user',
          parts: [
            {
              fileData: { fileUri: YT(videoId), mimeType: 'video/*' },
              videoMetadata: { startOffset, endOffset },
            },
            { text: prompt },
          ],
        },
      ] as never,
      config: { mediaResolution: MediaResolution.MEDIA_RESOLUTION_LOW } as never,
    });
    const latencyMs = Date.now() - started;
    const usage = resp.usageMetadata;
    const promptTokens = usage?.promptTokenCount ?? 0;
    const candidatesTokens = usage?.candidatesTokenCount ?? 0;
    const raw = resp.text ?? '';
    return {
      parsed: parse(raw),
      promptTokens,
      candidatesTokens,
      totalTokens: usage?.totalTokenCount ?? promptTokens + candidatesTokens,
      costUsd: costOf(promptTokens, candidatesTokens),
      latencyMs,
      raw,
    };
  } catch (e) {
    return {
      parsed: fallback,
      promptTokens: 0,
      candidatesTokens: 0,
      totalTokens: 0,
      costUsd: 0,
      latencyMs: Date.now() - started,
      raw: '',
      error: e instanceof Error ? e.message : String(e),
    };
  }
}

function jsonObj(text: string): Record<string, unknown> | null {
  const cleaned = text.replace(/```json\s*/gi, '').replace(/```/g, '').trim();
  const m = cleaned.match(/\{[\s\S]*\}/);
  if (!m) return null;
  try {
    return JSON.parse(m[0]) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function locatePrompt(exercise: string): string {
  return (
    `Watch this video clip. Find the FIRST moment the exercise "${exercise}" is ` +
    `physically PERFORMED on screen (a person actually doing the movement), NOT merely ` +
    `discussed, introduced, or shown in a thumbnail/title card.\n\n` +
    `CRITICAL: report timestamps in ABSOLUTE video time as seen on the YouTube progress ` +
    `bar (MM:SS from the very start of the full video), NOT relative to the clip you were ` +
    `given. demo_start_sec is that absolute time in whole seconds.\n\n` +
    `Reply with STRICT JSON ONLY (no markdown, no prose), exactly:\n` +
    `{"demo_start_sec": <int>, "demo_visible": true|false, "what_happens_there": "<=15 words"}\n` +
    `If the exercise is never physically performed in this clip, set demo_visible=false and ` +
    `demo_start_sec=0.`
  );
}

function parseLocate(text: string): Locate {
  const o = jsonObj(text);
  if (!o) return { demo_start_sec: null, demo_visible: false, what_happens_there: `unparseable: ${text.slice(0, 60)}` };
  const sec = o.demo_start_sec;
  return {
    demo_start_sec: typeof sec === 'number' ? Math.round(sec) : Number.isFinite(Number(sec)) ? Math.round(Number(sec)) : null,
    demo_visible: o.demo_visible === true,
    what_happens_there: typeof o.what_happens_there === 'string' ? o.what_happens_there : '',
  };
}

function confirmPrompt(exercise: string): string {
  return (
    `Is the exercise "${exercise}" being physically PERFORMED (a person actually doing the ` +
    `movement) at any point in THIS clip?\n\n` +
    `Reply with STRICT JSON ONLY (no markdown, no prose), exactly:\n` +
    `{"performing_now": true|false, "seen": "<=15 words"}`
  );
}

function parseConfirm(text: string): Confirm {
  const o = jsonObj(text);
  if (!o) return { performing_now: null, seen: `unparseable: ${text.slice(0, 60)}` };
  return {
    performing_now: o.performing_now === true ? true : o.performing_now === false ? false : null,
    seen: typeof o.seen === 'string' ? o.seen : '',
  };
}

interface TsResult {
  subject: TsSubject;
  locate: TsCall<Locate>;
  /** zw0E_FRIW3Q only: second locate at 60s..240s to test offset semantics */
  locateOffset?: TsCall<Locate>;
  confirm: TsCall<Confirm> | null;
  costUsd: number;
}

async function runTimestamps(ai: GoogleGenAI, onlyVideoId?: string): Promise<TsResult[]> {
  const subjects = onlyVideoId ? TS_SUBJECTS.filter((s) => s.videoId === onlyVideoId) : TS_SUBJECTS;
  const out: TsResult[] = [];
  for (const subject of subjects) {
    console.error(`\n== ${subject.videoId} | ${subject.exercise}`);

    // 1. Locate (0s..180s)
    const locate = await tsCall(
      ai, subject.videoId, '0s', '180s', locatePrompt(subject.exercise), parseLocate,
      { demo_start_sec: null, demo_visible: false, what_happens_there: '' },
    );
    console.error(
      `  LOCATE start=${locate.parsed.demo_start_sec}s visible=${locate.parsed.demo_visible} ` +
        `"${locate.parsed.what_happens_there}" tok=${locate.promptTokens}/${locate.candidatesTokens} ` +
        `${fmtCost(locate.costUsd)} ${locate.latencyMs}ms${locate.error ? ' ERR=' + locate.error.slice(0, 100) : ''}`,
    );

    let cost = locate.costUsd;

    // zw0E_FRIW3Q: second locate at 60s..240s (offset semantics).
    let locateOffset: TsCall<Locate> | undefined;
    if (subject.videoId === 'zw0E_FRIW3Q') {
      locateOffset = await tsCall(
        ai, subject.videoId, '60s', '240s', locatePrompt(subject.exercise), parseLocate,
        { demo_start_sec: null, demo_visible: false, what_happens_there: '' },
      );
      cost += locateOffset.costUsd;
      console.error(
        `  LOCATE@60s start=${locateOffset.parsed.demo_start_sec}s visible=${locateOffset.parsed.demo_visible} ` +
          `"${locateOffset.parsed.what_happens_there}" ${fmtCost(locateOffset.costUsd)} ${locateOffset.latencyMs}ms` +
          `${locateOffset.error ? ' ERR=' + locateOffset.error.slice(0, 100) : ''}`,
      );
    }

    // 2. Confirm — clip [demo_start_sec, demo_start_sec+15] from the primary locate.
    let confirm: TsCall<Confirm> | null = null;
    const start = locate.parsed.demo_start_sec;
    if (locate.parsed.demo_visible && typeof start === 'number' && start >= 0) {
      confirm = await tsCall(
        ai, subject.videoId, `${start}s`, `${start + 15}s`, confirmPrompt(subject.exercise), parseConfirm,
        { performing_now: null, seen: '' },
      );
      cost += confirm.costUsd;
      console.error(
        `  CONFIRM[${start}-${start + 15}s] performing=${confirm.parsed.performing_now} ` +
          `"${confirm.parsed.seen}" ${fmtCost(confirm.costUsd)} ${confirm.latencyMs}ms` +
          `${confirm.error ? ' ERR=' + confirm.error.slice(0, 100) : ''}`,
      );
    } else {
      console.error('  CONFIRM skipped (no visible demo / no start)');
    }

    out.push({ subject, locate, locateOffset, confirm, costUsd: cost });
  }
  return out;
}

function buildTimestampsReport(results: TsResult[]): string {
  const L: string[] = [];
  L.push('# Demo-timestamp accuracy experiment — Gemini deep-link timestamps\n');
  L.push(`Model: \`${MODEL}\`, low media resolution, no search tool. One attempt per call, no retries. Real Gemini spend.`);
  L.push(`Script: \`scripts/video-verify-experiment.ts timestamps\`. Run inside the dev container.\n`);
  L.push('## Results\n');
  L.push('| exercise | videoId | demo_start_sec | confirm | tokens (locate+confirm) | cost | latency (locate/confirm) |');
  L.push('|---|---|---|---|---|---|---|');
  let total = 0;
  for (const r of results) {
    total += r.costUsd;
    const start = r.locate.parsed.demo_start_sec;
    let verdict: string;
    if (r.confirm == null) verdict = r.locate.parsed.demo_visible ? 'n/a' : 'no demo found';
    else if (r.confirm.parsed.performing_now === true) verdict = `CONFIRMED — "${r.confirm.parsed.seen}"`;
    else if (r.confirm.parsed.performing_now === false) verdict = `NOT confirmed — "${r.confirm.parsed.seen}"`;
    else verdict = `parse error`;
    const ctok = r.confirm ? r.confirm.promptTokens + r.confirm.candidatesTokens : 0;
    const ltok = r.locate.promptTokens + r.locate.candidatesTokens;
    const lat = `${r.locate.latencyMs}ms / ${r.confirm ? r.confirm.latencyMs + 'ms' : '—'}`;
    L.push(
      `| ${r.subject.exercise} | ${r.subject.videoId} | ${start ?? 'null'} | ` +
        `${verdict.replace(/\|/g, '/')} | ${ltok}+${ctok} | ${fmtCost(r.costUsd)} | ${lat} |`,
    );
  }
  L.push(`\n**Total spend this run: ${fmtCost(total)}**\n`);

  // Offset semantics evidence (zw0E_FRIW3Q).
  const off = results.find((r) => r.subject.videoId === 'zw0E_FRIW3Q');
  if (off?.locateOffset) {
    L.push('## Offset semantics (zw0E_FRIW3Q)\n');
    L.push('The prompt told the model to report ABSOLUTE video time. We ran two locates on the same video:\n');
    L.push('| clip window | demo_start_sec | what_happens_there |');
    L.push('|---|---|---|');
    L.push(`| 0s..180s | ${off.locate.parsed.demo_start_sec ?? 'null'} | ${off.locate.parsed.what_happens_there.replace(/\|/g, '/')} |`);
    L.push(`| 60s..240s | ${off.locateOffset.parsed.demo_start_sec ?? 'null'} | ${off.locateOffset.parsed.what_happens_there.replace(/\|/g, '/')} |`);
    L.push('');
    L.push('Raw 0s locate JSON: `' + off.locate.raw.replace(/\n/g, ' ').slice(0, 200) + '`');
    L.push('Raw 60s locate JSON: `' + off.locateOffset.raw.replace(/\n/g, ' ').slice(0, 200) + '`\n');
    L.push('_Interpretation appended below: does the 60s-offset locate return the SAME absolute timestamp (absolute semantics obeyed) or one shifted by ~60s (clip-relative)?_\n');
  }

  const confirmed = results.filter((r) => r.confirm?.parsed.performing_now === true).length;
  L.push(`## Confirmation rate: ${confirmed} / ${results.length}\n`);
  L.push('_Analysis, offset-semantics verdict, and recommendation appended by hand below._\n');
  return L.join('\n');
}

(async () => {
  const canary = process.argv.includes('--canary');
  const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

  // `timestamps` mode (extension): demo-start timestamp accuracy + offset semantics.
  if (process.argv.includes('timestamps')) {
    const tsCanary = process.argv.includes('--canary');
    const onlyVideoId = tsCanary ? 'zw0E_FRIW3Q' : undefined;
    if (tsCanary) console.error('TS CANARY: zw0E_FRIW3Q only (locate x2 + confirm), then exit.');
    const results = await runTimestamps(ai, onlyVideoId);
    if (tsCanary) {
      const r = results[0]!;
      const bad = r.locate.error || (r.locate.parsed.demo_start_sec == null && !r.locate.parsed.demo_visible &&
        r.locate.parsed.what_happens_there.startsWith('unparseable'));
      if (bad) {
        console.error('TS CANARY FAILED — locate JSON/clip misbehaved. Adapt prompt before full run.');
        process.exit(2);
      }
      console.error('TS CANARY OK.');
      process.exit(0);
    }
    process.stdout.write(buildTimestampsReport(results) + '\n', () => process.exit(0));
    return;
  }

  if (canary) {
    const archer = ROWS.find((r) => r.videoId === '_LGLKUiQH5k')!;
    console.error(`CANARY: variant B on ${archer.url} (${archer.exercise})`);
    const res = await runVariantWatch(ai, archer, 'B');
    console.error(JSON.stringify(res, null, 2));
    if (res.error || res.verdict === 'ERROR') {
      console.error('CANARY FAILED — YouTube video input likely rejected. Stopping.');
      process.exit(2);
    }
    console.error('CANARY OK.');
    process.exit(0);
  }

  // Pre-fetch oEmbed for variant A (title-only). One per distinct URL.
  const oembedCache = new Map<string, { title: string; authorName: string } | null>();
  for (const row of ROWS) {
    if (!oembedCache.has(row.url)) {
      oembedCache.set(row.url, await fetchYoutubeOembed(row.url));
    }
  }

  const records: Record_[] = [];
  for (const row of ROWS) {
    for (const variant of row.variants) {
      console.error(`-> ${variant} | ${row.exercise.slice(0, 40)} | ${row.videoId}`);
      let result: CallResult;
      if (variant === 'A') {
        result = await runVariantA(ai, row, oembedCache.get(row.url) ?? null);
      } else {
        result = await runVariantWatch(ai, row, variant);
      }
      console.error(
        `   ${result.verdict} conf=${result.confidence} ` +
          `tok=${result.promptTokens}/${result.candidatesTokens} ${fmtCost(result.costUsd)} ` +
          `${result.latencyMs}ms${result.error ? ' ERR=' + result.error.slice(0, 120) : ''}`,
      );
      records.push({ row, variant, result });
    }
  }

  // ---- Build markdown report ----
  const lines: string[] = [];
  lines.push('# Video verification experiment — watch vs. title-only\n');
  lines.push(`Model: \`${MODEL}\`. One attempt per call, no retries. Real Gemini spend.\n`);
  lines.push('## Results\n');
  lines.push('| ćwiczenie | videoId | variant | truth | verdict | conf | video_shows | promptTok | candTok | cost | ms |');
  lines.push('|---|---|---|---|---|---|---|---|---|---|---|');
  for (const { row, variant, result } of records) {
    const shows = result.error ? `ERROR: ${result.error.slice(0, 60)}` : result.video_shows;
    lines.push(
      `| ${row.exercise.slice(0, 38)} | ${row.videoId} | ${variant} | ${row.truth} | ` +
        `${result.verdict} | ${result.confidence} | ${shows.replace(/\|/g, '/')} | ` +
        `${result.promptTokens} | ${result.candidatesTokens} | ${fmtCost(result.costUsd)} | ${result.latencyMs} |`,
    );
  }

  // ---- Per-variant aggregates ----
  lines.push('\n## Per-variant aggregates\n');
  lines.push('| variant | n | total cost | avg cost/video | avg promptTok | avg candTok | avg latency ms | errors |');
  lines.push('|---|---|---|---|---|---|---|---|');
  let grandTotal = 0;
  for (const variant of ['A', 'B', 'C'] as Variant[]) {
    const rs = records.filter((r) => r.variant === variant).map((r) => r.result);
    if (rs.length === 0) continue;
    const n = rs.length;
    const tot = rs.reduce((a, r) => a + r.costUsd, 0);
    grandTotal += tot;
    const avgCost = tot / n;
    const avgPrompt = rs.reduce((a, r) => a + r.promptTokens, 0) / n;
    const avgCand = rs.reduce((a, r) => a + r.candidatesTokens, 0) / n;
    const avgLat = rs.reduce((a, r) => a + r.latencyMs, 0) / n;
    const errs = rs.filter((r) => r.verdict === 'ERROR' || r.error).length;
    lines.push(
      `| ${variant} | ${n} | ${fmtCost(tot)} | ${fmtCost(avgCost)} | ` +
        `${avgPrompt.toFixed(0)} | ${avgCand.toFixed(0)} | ${avgLat.toFixed(0)} | ${errs} |`,
    );
  }
  lines.push(`\n**Total spend this run: ${fmtCost(grandTotal)}**\n`);

  lines.push('\n_Analysis (accuracy vs ground truth, cost extrapolation, latency, part-3 recommendation) appended by hand below._\n');

  process.stdout.write(lines.join('\n') + '\n', () => process.exit(0));
})();
