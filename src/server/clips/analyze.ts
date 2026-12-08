import path from 'node:path';
import { MediaResolution, ThinkingLevel as SdkThinkingLevel, type Part } from '@google/genai';
import { z } from 'zod';
import { generateAgentStream, clipsModelId } from '@/server/llm/gemini';
import { recordLlmCall, estimateCostUsd } from '@/server/llm/cost';
import { insertClipAnalysis } from '@/server/clips/store';
import { insertSentPhotoRow } from '@/server/photos/store';
import { writePhotoFile } from '@/server/photos/fs';
import { clipAbsPath } from '@/server/clips/fs';
import { getDataRoot } from '@/server/kb/fs';
import { refineHighlightFrame } from '@/server/clips/refine';
import { log } from '@/server/log';

// Mock sentinel: appears in the prompt so LLM_MOCK (gemini-mock.ts) routes to the analyze branch.
export const ANALYZE_TASK = 'ZADANIE: ANALIZA TECHNIKI NAGRANIA';
export const MAX_HIGHLIGHTS = 6;

// Highlight as persisted to the clip_analysis jsonb column (camelCase photoId).
export type Highlight = { t: number; label: string; kind: 'good' | 'fault'; description: string; photoId: string | null; verified?: string };
// Highlight as returned/model-facing (snake_case photo_id, consumed by the tool + loop frame collector).
// `verified` is set ONLY when the deeper frame-check could NOT confirm the highlight's claim — it
// carries what the frames actually show so the trainer can reconcile its prose honestly.
export type HighlightOut = { t: number; label: string; kind: 'good' | 'fault'; description: string; photo_id: string | null; verified?: string };
export type ClipAnalysisResult =
  | { ok: true; exercise: string; reps: number; confidence: number; analysis: string; highlights: HighlightOut[] }
  | { ok: false; error: string };

const HighlightSchema = z.object({
  t: z.number().nonnegative(),
  label: z.string().min(1),
  kind: z.enum(['good', 'fault']),
  description: z.string().min(1),
});

// Core fields stay STRICT — if exercise/reps/confidence/analysis are bad we fail the whole
// result. Highlights are LENIENT: parse each element on its own and drop the invalid ones, so a
// single malformed highlight never discards the coaching prose (spec §8's primary value).
const AnalysisSchema = z.object({
  exercise: z.string().min(1),
  reps: z.number().int().nonnegative(),
  confidence: z.number().min(0).max(1),
  analysis: z.string().min(1),
  highlights: z
    .array(z.unknown())
    .default([])
    .transform((arr) => arr.flatMap((h) => {
      const parsed = HighlightSchema.safeParse(h);
      return parsed.success ? [parsed.data] : [];
    })),
});

// Models sometimes fence JSON or wrap it in prose; strip fences then grab the object.
function parseJsonObject(text: string): unknown {
  const cleaned = text.replace(/```json\s*/gi, '').replace(/```/g, '').trim();
  const m = cleaned.match(/\{[\s\S]*\}/);
  if (!m) return null;
  try {
    return JSON.parse(m[0]);
  } catch {
    return null;
  }
}

function buildClipAnalysisPrompt(args: { focus: string; recentContext?: string; overview?: string }): string {
  return [
    ANALYZE_TASK,
    'You are a movement-technique expert for a Polish fitness coaching app. Critique the exercise in this clip IN POLISH.',
    args.overview ? `Overview from the watch pass:\n${args.overview}` : '',
    `Coach focus (goal / training age / concern + what to look at): ${args.focus}`,
    args.recentContext ? `Recent chat:\n${args.recentContext}` : '',
    'Instructions: timestamps are ABSOLUTE seconds from the clip start (not relative to the window). For any clearly risky/acrobatic movement you MUST include a brief safety note in the analysis. The clip may be slow-motion.',
    'For each highlight, wyobraź sobie, że ta klatka zostanie wycięta z nagrania i pokazana użytkownikowi obok Twojego opisu, więc musi naprawdę przedstawiać to, co opisujesz. Timestamp = bezwzględny czas od startu nagrania.',
    'Return ONLY JSON: {"exercise":"<PL>","reps":<int>,"confidence":0..1,"analysis":"<PL prose>","highlights":[{"t":<sec>,"label":"<=6 PL words","kind":"good|fault","description":"<PL>"}]}.',
  ].filter(Boolean).join('\n\n');
}

// Single-shot windowed vision call. Records cost with out = candidates + thoughts (the visible
// answer excludes thinking tokens, so adding thoughtsTokenCount avoids undercounting).
async function runAnalyzeCall(
  userId: string,
  parts: Part[],
): Promise<{ text: string; inTokens: number; outTokens: number; cachedInTokens: number }> {
  const stream = await generateAgentStream({
    model: clipsModelId(),
    contents: [{ role: 'user', parts }],
    config: {
      mediaResolution: MediaResolution.MEDIA_RESOLUTION_LOW,
      thinkingConfig: { thinkingLevel: SdkThinkingLevel.MEDIUM },
      responseMimeType: 'application/json',
    },
  });
  let text = '';
  let usage = {
    promptTokenCount: 0,
    candidatesTokenCount: 0,
    thoughtsTokenCount: 0,
    cachedContentTokenCount: 0,
  };
  for await (const chunk of stream as AsyncIterable<{
    candidates?: { content?: { parts?: { text?: string; thought?: boolean }[] } }[];
    usageMetadata?: {
      promptTokenCount?: number;
      candidatesTokenCount?: number;
      thoughtsTokenCount?: number;
      cachedContentTokenCount?: number;
    };
  }>) {
    for (const p of chunk.candidates?.[0]?.content?.parts ?? []) {
      if (!p.thought && p.text) text += p.text;
    }
    if (chunk.usageMetadata) {
      usage = {
        promptTokenCount: chunk.usageMetadata.promptTokenCount ?? usage.promptTokenCount,
        candidatesTokenCount: chunk.usageMetadata.candidatesTokenCount ?? usage.candidatesTokenCount,
        thoughtsTokenCount: chunk.usageMetadata.thoughtsTokenCount ?? usage.thoughtsTokenCount,
        cachedContentTokenCount:
          chunk.usageMetadata.cachedContentTokenCount ?? usage.cachedContentTokenCount,
      };
    }
  }
  const outTokens = usage.candidatesTokenCount + usage.thoughtsTokenCount;
  await recordLlmCall({
    userId,
    model: clipsModelId(),
    inTokens: usage.promptTokenCount,
    outTokens,
    cachedInTokens: usage.cachedContentTokenCount,
    source: 'clip_analyze',
  });
  return { text, inTokens: usage.promptTokenCount, outTokens, cachedInTokens: usage.cachedContentTokenCount };
}

// Pass 2: a single-shot windowed deep critique over the exercise segment. The caller (the
// analyze_clip tool, Task 8) owns Files-API handle resolution and passes the resolved
// fileUri/fileMime in — this module never uploads. It runs the vision call, cuts one still
// frame per highlight with ffmpeg (each stored as a 'sent' photos row), persists one
// clip_analysis row, and returns the structured critique with snake_case photo_id per highlight.
export async function analyzeClip(args: {
  userId: string;
  clipId: string;
  mime: string;
  focus: string;
  segment: { start: number; end: number };
  fps: number;
  recentContext?: string;
  overview?: string;
  goalId?: string | null;
  fileUri: string;
  fileMime: string;
  clipDurationSec?: number;
}): Promise<ClipAnalysisResult> {
  let usage: { inTokens: number; outTokens: number; cachedInTokens: number };
  let parsed: ReturnType<typeof AnalysisSchema.safeParse>;
  try {
    const r = await runAnalyzeCall(args.userId, [
      {
        fileData: { fileUri: args.fileUri, mimeType: args.fileMime },
        // Gemini returns ABSOLUTE timestamps even on a windowed call. Offsets are strings ("<n>s"); fps is numeric.
        videoMetadata: { startOffset: `${args.segment.start}s`, endOffset: `${args.segment.end}s`, fps: args.fps },
      },
      { text: buildClipAnalysisPrompt(args) },
    ]);
    usage = { inTokens: r.inTokens, outTokens: r.outTokens, cachedInTokens: r.cachedInTokens };
    parsed = AnalysisSchema.safeParse(parseJsonObject(r.text));
  } catch (e) {
    log.warn({ err: e, userId: args.userId, clipId: args.clipId }, 'analyzeClip: vision call failed');
    return { ok: false, error: 'analysis failed' };
  }
  if (!parsed.success) {
    log.warn({ userId: args.userId, clipId: args.clipId }, 'analyzeClip: parse failed');
    return { ok: false, error: 'analysis parse failed' };
  }
  const d = parsed.data;

  // Cap highlights, clamp each t into the segment, then VERIFY + REFINE each frame: a small
  // bracket of stills around t goes to the gate, which either snaps to the best frame, keeps the
  // raw one, or flags the highlight (no frame + what it actually saw) when it can't confirm the
  // claim. Run the gate calls in parallel (each self-retries on 429); persist the kept/snapped
  // frames afterwards. A refine failure degrades to no frame, never blocking the analysis.
  const clamp = (t: number) => Math.min(Math.max(t, args.segment.start), args.segment.end);
  const absClip = clipAbsPath(getDataRoot(), args.userId, args.clipId, args.mime);
  const maxT = args.clipDurationSec ?? args.segment.end;
  const slice = d.highlights.slice(0, MAX_HIGHLIGHTS);
  const decisions = await Promise.all(
    slice.map((h, i) =>
      refineHighlightFrame({
        userId: args.userId,
        absClipPath: absClip,
        tmpDir: path.dirname(absClip),
        key: `${args.clipId}-frame-${i}`,
        t: clamp(h.t),
        maxT,
        label: h.label,
        description: h.description,
      }).catch((e) => {
        log.warn({ err: e, userId: args.userId, clipId: args.clipId, t: h.t }, 'analyzeClip: frame refine failed');
        return null;
      }),
    ),
  );

  const dbHighlights: Highlight[] = [];
  for (let i = 0; i < slice.length; i++) {
    const h = slice[i]!;
    const dec = decisions[i];
    const t = clamp(h.t);
    let photoId: string | null = null;
    let verified: string | undefined;
    let finalT = t;
    if (dec && dec.action !== 'flag') {
      // snap or keep → persist the chosen frame under its own id (where /api/photos/<id> serves
      // it). Per-highlight try: a DB/disk failure drops just this frame (photoId stays null,
      // text-only), never failing the whole analysis.
      try {
        const id = await insertSentPhotoRow({
          userId: args.userId,
          goalId: args.goalId ?? null,
          mime: 'image/jpeg',
          bytes: dec.data.byteLength,
          width: 0,
          height: 0,
          kind: 'form',
          agentNote: h.label,
          description: h.description,
          sourceClipId: args.clipId,
        });
        await writePhotoFile(getDataRoot(), args.userId, id, 'image/jpeg', dec.data);
        photoId = id;
        // Clamp to clip bounds: near a boundary the snapped frame's offset may push past 0/maxT
        // (refine already clamped the extracted frame's time), so mirror that here.
        if (dec.action === 'snap') finalT = +Math.min(Math.max(t + dec.offsetMs / 1000, 0), maxT).toFixed(3);
      } catch (e) {
        log.warn({ err: e, userId: args.userId, clipId: args.clipId }, 'analyzeClip: frame persist failed');
      }
    } else if (dec && dec.action === 'flag') {
      // Confidently unconfirmed: no frame; surface what the frame-check saw so the trainer
      // reconciles its prose instead of repeating the unconfirmed claim.
      verified = dec.verified;
    }
    dbHighlights.push({ t: finalT, label: h.label, kind: h.kind, description: h.description, photoId, ...(verified ? { verified } : {}) });
  }

  // Persist one clip_analysis row (jsonb highlights use camelCase photoId). Best-effort: a
  // failed insert must not block the trainer — log and still return the result.
  try {
    await insertClipAnalysis({
      clipId: args.clipId,
      question: args.focus,
      analysis: d.analysis,
      highlights: dbHighlights,
      fps: args.fps,
      model: clipsModelId(),
      costUsd: estimateCostUsd(clipsModelId(), usage.inTokens, usage.outTokens, usage.cachedInTokens).toFixed(4),
    });
  } catch (e) {
    log.warn({ err: e, userId: args.userId, clipId: args.clipId }, 'analyzeClip: persist clip_analysis failed');
  }

  return {
    ok: true,
    exercise: d.exercise,
    reps: d.reps,
    confidence: d.confidence,
    analysis: d.analysis,
    highlights: dbHighlights.map((h) => ({
      t: h.t,
      label: h.label,
      kind: h.kind,
      description: h.description,
      photo_id: h.photoId,
      ...(h.verified ? { verified: h.verified } : {}),
    })),
  };
}
