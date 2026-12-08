import { MediaResolution, ThinkingLevel as SdkThinkingLevel, type Part } from '@google/genai';
import { z } from 'zod';
import { generateAgentStream, clipsModelId } from '@/server/llm/gemini';
import { recordLlmCall } from '@/server/llm/cost';
import { uploadClipToFilesApi } from '@/server/clips/files-api';
import { cacheClipGeminiHandle, saveClipOverview } from '@/server/clips/store';
import { clipAbsPath } from '@/server/clips/fs';
import { getDataRoot } from '@/server/kb/fs';
import { log } from '@/server/log';

// Mock sentinel: appears in the prompt so LLM_MOCK (gemini-mock.ts) routes to the watch branch.
export const WATCH_TASK = 'ZADANIE: OBEJRZENIE NAGRANIA';

export type ClipOverview = {
  exercise: string;
  analyzable: boolean;
  segment: { start: number; end: number };
  angle: string;
  angleNote: string;
  motion: 'dynamic' | 'static' | 'explosive';
  repsEstimate: number;
  observations: string[];
};

const OverviewSchema = z.object({
  exercise: z.string().min(1),
  analyzable: z.boolean(),
  segment: z.object({ start: z.number().nonnegative(), end: z.number().nonnegative() }),
  angle: z.string().min(1),
  angle_note: z.string(),
  motion: z.enum(['dynamic', 'static', 'explosive']),
  reps_estimate: z.number().int().nonnegative(),
  observations: z.array(z.string()),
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

// Whole-clip overview at low fps. Records cost with out = candidates + thoughts (the
// visible answer excludes thinking tokens, so adding thoughtsTokenCount avoids undercounting).
async function runWatchCall(userId: string, parts: Part[]): Promise<string> {
  const stream = await generateAgentStream({
    model: clipsModelId(),
    contents: [{ role: 'user', parts }],
    config: {
      mediaResolution: MediaResolution.MEDIA_RESOLUTION_LOW,
      thinkingConfig: { thinkingLevel: SdkThinkingLevel.LOW },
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
  await recordLlmCall({
    userId,
    model: clipsModelId(),
    inTokens: usage.promptTokenCount,
    outTokens: usage.candidatesTokenCount + usage.thoughtsTokenCount,
    cachedInTokens: usage.cachedContentTokenCount,
    source: 'clip_watch',
  });
  return text;
}

// Pass 1: a cheap whole-clip "watch" that uploads the clip to the Files API, caches the
// handle (name + uri + expiry so analyze_clip reuses one upload), runs a single-shot
// overview call at low fps, persists the overview onto the clip row, and records cost.
// Returns null on a Files-API or parse failure so the chat route can degrade gracefully.
export async function watchClip(args: {
  userId: string;
  clipId: string;
  mime: string;
  userMessage: string;
  recentContext?: string;
}): Promise<ClipOverview | null> {
  let handle;
  try {
    const abs = clipAbsPath(getDataRoot(), args.userId, args.clipId, args.mime);
    handle = await uploadClipToFilesApi(abs, args.mime);
    await cacheClipGeminiHandle(args.userId, args.clipId, {
      geminiFileName: handle.fileName,
      geminiFileUri: handle.fileUri,
      geminiFileExpiresAt: handle.expiresAt,
    });
  } catch (e) {
    log.warn({ err: e, userId: args.userId, clipId: args.clipId }, 'watchClip: Files API upload failed');
    return null;
  }

  const prompt = [
    WATCH_TASK,
    'You are the clip-watcher for a Polish fitness coaching app. The user sent this short exercise clip in chat.',
    'Watch the WHOLE clip and produce a lightweight overview IN POLISH (values), to let a text-only coach steer a deeper analysis.',
    'Identify the exercise; whether there is a clear exercise to analyze (analyzable); the time window where the exercise is actually performed (segment, in whole seconds); the camera angle and a short note on what it shows / cannot show; classify the motion; a rough rep estimate; and a few candidate areas worth a close look.',
    'motion = "static" (held / slow-tempo positions, e.g. a hold or a slow stretch), "dynamic" (normal-tempo reps), or "explosive" (a SHORT ballistic movement — jump, flip, plyometric, Olympic lift, sprint, kip — where the decisive instant is very brief). The deeper pass samples explosive clips at a higher fps so the peak frame is precise, so reserve "explosive" for genuinely fast, brief moments.',
    'Return ONLY JSON: {"exercise":"<PL>","analyzable":true|false,"segment":{"start":<int>,"end":<int>},"angle":"front|side|45|back|overhead|other","angle_note":"<PL>","motion":"dynamic|static|explosive","reps_estimate":<int>,"observations":["<PL>"]}.',
    '',
    `User message: ${args.userMessage || '(brak)'}`,
    args.recentContext ? `Recent chat:\n${args.recentContext}` : '',
  ].join('\n');

  const text = await runWatchCall(args.userId, [
    { fileData: { fileUri: handle.fileUri, mimeType: handle.mimeType }, videoMetadata: { fps: 2 } },
    { text: prompt },
  ]);
  const parsed = OverviewSchema.safeParse(parseJsonObject(text));
  if (!parsed.success) {
    log.warn({ userId: args.userId, clipId: args.clipId }, 'watchClip: parse failed');
    return null;
  }
  const d = parsed.data;
  await saveClipOverview(args.userId, args.clipId, {
    exercise: d.exercise,
    segmentStart: d.segment.start,
    segmentEnd: d.segment.end,
    angle: d.angle,
    angleNote: d.angle_note,
    motion: d.motion,
    observations: d.observations,
    watcherModel: clipsModelId(),
  });
  return {
    exercise: d.exercise,
    analyzable: d.analyzable,
    segment: d.segment,
    angle: d.angle,
    angleNote: d.angle_note,
    motion: d.motion,
    repsEstimate: d.reps_estimate,
    observations: d.observations,
  };
}
