import { Type, type Schema } from '@google/genai';
import { z } from 'zod';
import { getOwnedPhotos, insertPhotoAnalysis } from '@/server/photos/store';
import { answerPhotoQuestion } from '@/server/photos/describe';
import { MAX_VIEW_PHOTOS } from '@/server/photos/validate';
import { eyesModelId } from '@/server/llm/gemini';
import { log } from '@/server/log';
import type { ToolDef } from '@/server/agent/types';

export const AskAboutPhotoInput = z
  .object({
    photo_ids: z.array(z.string().uuid()).min(1).max(MAX_VIEW_PHOTOS),
    question: z.string().min(1).max(1000),
  })
  .strict();

const askAboutPhotoSchema: Schema = {
  type: Type.OBJECT,
  properties: {
    photo_ids: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      // Mirror AskAboutPhotoInput.photo_ids.min(1).max(MAX_VIEW_PHOTOS): an empty
      // array is Zod-rejected, and > MAX_VIEW_PHOTOS overflows the per-call cap.
      minItems: '1',
      maxItems: String(MAX_VIEW_PHOTOS),
      description: 'Photo ids from [PHOTOS_INDEX] (1-6 per call).',
    },
    question: {
      type: Type.STRING,
      description: 'What you want to know about the photo(s), phrased in Polish.',
    },
  },
  required: ['photo_ids', 'question'],
};

export const askAboutPhotoTool: ToolDef = {
  name: 'ask_about_photo',
  description:
    "Ask a vision model a specific question about stored user photos when [PHOTOS_INDEX] / the chat description doesn't cover what you need — a joint angle, a number on a plate, comparing two progress photos. The auto-description is conversation-shallow (it never saw the goal, profile, or training history), so enrich your question with that context (e.g. 'user trained 3mo, struggling with weight — how deep is the squat, any faults?'). Answers are saved and reappear under the photo in [PHOTOS_INDEX]; don't re-ask what's already there. Returns a Polish text answer. Max 6 photos per call.",
  parameters: askAboutPhotoSchema,
  async execute(input, ctx) {
    const { photo_ids, question } = AskAboutPhotoInput.parse(input);
    const owned = await getOwnedPhotos(ctx.userId, photo_ids);
    const sent = owned.filter((p) => p.status === 'sent');
    const foundIds = new Set(sent.map((p) => p.id));
    const missing = photo_ids.filter((id) => !foundIds.has(id));
    if (sent.length === 0) return { ok: false, error: 'no such photos', missing };
    const answer = await answerPhotoQuestion({
      userId: ctx.userId,
      photos: sent.map((p) => ({ id: p.id, mime: p.mime })),
      question,
    });
    // Persist the analysis so it survives context compaction and reappears in
    // [PHOTOS_INDEX] / background jobs. Best-effort: a failed write must never
    // break the answer the trainer just got (mirrors the describer's discipline).
    try {
      await insertPhotoAnalysis({
        photoIds: sent.map((p) => p.id),
        question,
        answer,
        model: eyesModelId(),
      });
    } catch (e) {
      log.warn({ err: e, userId: ctx.userId }, 'ask_about_photo: persist analysis failed');
    }
    return { ok: true, answer, ...(missing.length > 0 ? { missing } : {}) };
  },
};
