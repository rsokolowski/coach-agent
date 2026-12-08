import { ThinkingLevel as SdkThinkingLevel, type Part } from '@google/genai';
import { z } from 'zod';
import { generateAgentStream, eyesModelId } from '@/server/llm/gemini';
import { recordLlmCall } from '@/server/llm/cost';
import { readPhotoFile } from '@/server/photos/fs';
import { getDataRoot } from '@/server/kb/fs';
import type { PhotoRef } from '@/server/agent/types';
import { log } from '@/server/log';

// These sentinels appear in the prompt text so LLM_MOCK can tell which describer task
// it is (the mock keys off request text). Keep them in sync with gemini-mock.ts.
const INGEST_TASK = 'ZADANIE: OPIS ZDJĘCIA';
const QUESTION_TASK = 'ZADANIE: ODPOWIEDŹ NA PYTANIE O ZDJĘCIU';

export type PhotoDescription = {
  kind: 'equipment' | 'progress' | 'form' | 'other';
  indexNote: string;
  description: string;
};

const PhotoDescriptionSchema = z.object({
  kind: z.enum(['equipment', 'progress', 'form', 'other']),
  indexNote: z.string().min(1).max(300),
  description: z.string().min(1),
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

// Single describer call through the (mockable) stream wrapper. Thinking minimal —
// describing one image is a perception task, not coaching. Records its own cost.
async function runVisionCall(userId: string, parts: Part[], json: boolean): Promise<string> {
  const stream = await generateAgentStream({
    model: eyesModelId(),
    contents: [{ role: 'user', parts }],
    config: {
      thinkingConfig: { thinkingLevel: SdkThinkingLevel.MINIMAL },
      ...(json ? { responseMimeType: 'application/json' } : {}),
    },
  });
  let text = '';
  let usage = { promptTokenCount: 0, candidatesTokenCount: 0, cachedContentTokenCount: 0 };
  for await (const chunk of stream as AsyncIterable<{
    candidates?: { content?: { parts?: { text?: string; thought?: boolean }[] } }[];
    usageMetadata?: {
      promptTokenCount?: number;
      candidatesTokenCount?: number;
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
        cachedContentTokenCount:
          chunk.usageMetadata.cachedContentTokenCount ?? usage.cachedContentTokenCount,
      };
    }
  }
  await recordLlmCall({
    userId,
    model: eyesModelId(),
    inTokens: usage.promptTokenCount,
    outTokens: usage.candidatesTokenCount,
    cachedInTokens: usage.cachedContentTokenCount,
    source: 'photo_describe',
  });
  return text;
}

async function imagePart(userId: string, ref: PhotoRef): Promise<Part | null> {
  const buf = await readPhotoFile(getDataRoot(), userId, ref.id, ref.mime);
  if (!buf) return null;
  return { inlineData: { mimeType: ref.mime, data: buf.toString('base64') } };
}

// Ingest: classify + describe a freshly-sent photo, foregrounding what the user asked.
// Returns null (caller degrades to a placeholder) if the file is gone or output is junk.
export async function describeNewPhoto(args: {
  userId: string;
  photo: PhotoRef;
  userMessage: string;
  recentContext?: string;
}): Promise<PhotoDescription | null> {
  const img = await imagePart(args.userId, args.photo);
  if (!img) {
    log.warn({ userId: args.userId, photoId: args.photo.id }, 'describeNewPhoto: file missing');
    return null;
  }
  const prompt = [
    INGEST_TASK,
    'You are the image-describer for a Polish fitness coaching app. The user sent this photo in chat.',
    'Classify it and describe it IN POLISH, foregrounding what is relevant to the conversation.',
    'kind is one of: equipment (training space/gear) | progress (physique/measurement) | form (a movement/position to critique) | other.',
    'For form: note body position, joint angles, and visible technique faults. For progress: posture/physique cues a coach tracks. For equipment: inventory the usable gear.',
    'Return ONLY JSON: {"kind":"...","indexNote":"<=200 char Polish summary for an index line","description":"a few Polish sentences"}.',
    '',
    `User message: ${args.userMessage || '(brak)'}`,
    args.recentContext ? `Recent chat:\n${args.recentContext}` : '',
  ].join('\n');
  const text = await runVisionCall(args.userId, [img, { text: prompt }], true);
  const parsed = PhotoDescriptionSchema.safeParse(parseJsonObject(text));
  if (!parsed.success) {
    log.warn({ userId: args.userId, photoId: args.photo.id }, 'describeNewPhoto: parse failed');
    return null;
  }
  return parsed.data;
}

// Aggregate inline-bytes cap for one vision request. Gemini rejects requests over
// ~20MB; base64 inflates by 4/3, so 12MB of raw bytes keeps headroom. ask_about_photo
// allows up to 6 photos, so without this an over-large recall would 400 the call.
const MAX_VISION_BYTES = 12 * 1024 * 1024;

// Escape hatch: answer a targeted question against the original pixels. Returns text.
export async function answerPhotoQuestion(args: {
  userId: string;
  photos: PhotoRef[];
  question: string;
  recentContext?: string;
}): Promise<string> {
  const parts: Part[] = [];
  let remaining = MAX_VISION_BYTES;
  let attached = 0;
  for (const ref of args.photos) {
    parts.push({ text: `[zdjęcie ${ref.id}]` });
    const buf = await readPhotoFile(getDataRoot(), args.userId, ref.id, ref.mime);
    if (!buf) {
      parts.push({ text: '[zdjęcie niedostępne]' });
      log.warn({ userId: args.userId, photoId: ref.id }, 'answerPhotoQuestion: file missing');
      continue;
    }
    if (buf.byteLength > remaining) {
      parts.push({ text: '[zdjęcie pominięte — limit rozmiaru]' });
      log.warn({ userId: args.userId, photoId: ref.id }, 'answerPhotoQuestion: size budget exhausted');
      continue;
    }
    remaining -= buf.byteLength;
    parts.push({ inlineData: { mimeType: ref.mime, data: buf.toString('base64') } });
    attached += 1;
  }
  // No pixels reached the model — don't let it invent an answer about photos it never saw.
  if (attached === 0) return 'Nie udało się odczytać żadnego z tych zdjęć.';
  parts.push({
    text: [
      QUESTION_TASK,
      "You are the image-describer for a Polish fitness coaching app. Answer the coach's question about the photo(s) above, IN POLISH, concretely and only from what is visible. If something is not visible, say so plainly.",
      '',
      `Question: ${args.question}`,
      args.recentContext ? `Recent chat:\n${args.recentContext}` : '',
    ].join('\n'),
  });
  return (await runVisionCall(args.userId, parts, false)).trim();
}
