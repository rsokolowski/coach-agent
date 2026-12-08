import { Type, type Schema } from '@google/genai';
import { z } from 'zod';
import { analyzeClip } from '@/server/clips/analyze';
import { getOwnedClips, cacheClipGeminiHandle } from '@/server/clips/store';
import { uploadClipToFilesApi } from '@/server/clips/files-api';
import { clipAbsPath } from '@/server/clips/fs';
import { getDataRoot } from '@/server/kb/fs';
import { log } from '@/server/log';
import type { ToolDef } from '@/server/agent/types';

// Gemini rejects video_metadata.fps > 24 (400 INVALID_ARGUMENT: "threshold must be <= 24").
const GEMINI_MAX_FPS = 24;

export const AnalyzeClipInput = z
  .object({
    clip_id: z.string().uuid(),
    focus: z.string().min(1).max(2000),
    segment: z
      .object({ start: z.number().int().nonnegative(), end: z.number().int().nonnegative() })
      .optional(),
    fps: z.number().int().min(1).max(30).optional(),
  })
  .strict();

const analyzeClipSchema: Schema = {
  type: Type.OBJECT,
  properties: {
    clip_id: {
      type: Type.STRING,
      description: 'Clip id from the [Nagranie od użytkownika — id …] marker or [CLIPS_INDEX].',
    },
    focus: {
      type: Type.STRING,
      description:
        "Your context-rich directives in Polish: the goal, training age, the concern, and what to look at (e.g. tracking from the overview's observations).",
    },
    segment: {
      type: Type.OBJECT,
      description: 'Optional time window (whole seconds). Defaults to the overview segment.',
      properties: { start: { type: Type.NUMBER }, end: { type: Type.NUMBER } },
      required: ['start', 'end'],
    },
    fps: {
      type: Type.NUMBER,
      description:
        'Optional sampling rate (max 24, the Gemini cap). Defaults from motion (static→5, dynamic→10, explosive→24). Raise it (with a tight segment) for fast/explosive moments so the highlight frame lands on the true peak.',
    },
  },
  required: ['clip_id', 'focus'],
};

export const analyzeClipTool: ToolDef = {
  name: 'analyze_clip',
  description:
    "Run a deep technique analysis on a user-uploaded exercise clip you already have an overview for (the [Nagranie od użytkownika — id …] marker / [CLIPS_INDEX]). Reads the overview to scope the segment + fps, but you steer it: pass `focus` enriched with the goal, training age, the user's concern, and the overview's observations. Returns a Polish critique plus timestamped highlight frames (each with a photo_id you reference inline as [etykieta](#frame:<photo_id>) — use the exact ids returned, never invent). For an uncovered detail, call again with a narrower `focus`. Don't re-call if [CLIPS_INDEX] already answers it.",
  parameters: analyzeClipSchema,
  async execute(input, ctx) {
    const { clip_id, focus, segment, fps } = AnalyzeClipInput.parse(input);
    const [clip] = await getOwnedClips(ctx.userId, [clip_id]);
    if (!clip || clip.status !== 'sent') return { ok: false, error: 'no such clip' };

    // Resolve the segment (overview default → whole clip) and fps (from motion).
    // explosive (short ballistic moves: jumps, flips, kips) needs a high sampling rate so the
    // peak frame lands on the right instant — at 10fps a fast peak between frames is missed.
    // Clamp to GEMINI_MAX_FPS: explosive's 24 already sits at the cap, and an agent override
    // could otherwise pass an out-of-range fps that 400s the whole vision call.
    const seg = segment ?? {
      start: clip.segmentStart ?? 0,
      end: clip.segmentEnd ?? clip.durationSec ?? 90,
    };
    const resolvedFps = Math.min(
      fps ?? (clip.motion === 'static' ? 5 : clip.motion === 'explosive' ? 24 : 10),
      GEMINI_MAX_FPS,
    );

    const overview = clip.exercise
      ? `${clip.exercise}; ujęcie ${clip.angle ?? '?'}; ${(clip.observations ?? []).join(', ')}`
      : undefined;
    const runAnalyze = (fileUri: string, fileMime: string) =>
      analyzeClip({
        userId: ctx.userId,
        clipId: clip.id,
        mime: clip.mime,
        focus,
        segment: seg,
        fps: resolvedFps,
        goalId: clip.goalId,
        fileUri,
        fileMime,
        overview,
        clipDurationSec: clip.durationSec ?? undefined,
      });

    // Upload the clip to the Files API + cache name + uri + expiry on the row.
    const uploadAndCache = async () => {
      const h = await uploadClipToFilesApi(
        clipAbsPath(getDataRoot(), ctx.userId, clip.id, clip.mime),
        clip.mime,
      );
      await cacheClipGeminiHandle(ctx.userId, clip.id, {
        geminiFileName: h.fileName,
        geminiFileUri: h.fileUri,
        geminiFileExpiresAt: h.expiresAt,
      });
      return { fileUri: h.fileUri, fileMime: h.mimeType };
    };

    // A Files-API handle is gone if Gemini reports it not-found / expired / no permission.
    const isStaleHandleError = (e: unknown) =>
      /not.?found|expired|permission/i.test(e instanceof Error ? e.message : String(e));

    let result;
    const cachedUri = clip.geminiFileUri;
    const cachedValid =
      cachedUri != null &&
      clip.geminiFileExpiresAt != null &&
      clip.geminiFileExpiresAt.getTime() > Date.now() + 60_000;
    if (cachedValid) {
      // True one-upload reuse: pass the cached uri straight through, NO re-upload.
      try {
        result = await runAnalyze(cachedUri, clip.mime);
      } catch (e) {
        if (!isStaleHandleError(e)) {
          log.warn({ err: e, userId: ctx.userId, clipId: clip.id }, 'analyze_clip: analysis failed');
          return { ok: false, error: 'analysis failed' };
        }
        // Stale handle → re-upload + retry ONCE (spec §14).
        log.info(
          { userId: ctx.userId, clipId: clip.id },
          'analyze_clip: stale handle, re-uploading + retrying',
        );
        try {
          const fresh = await uploadAndCache();
          result = await runAnalyze(fresh.fileUri, fresh.fileMime);
        } catch (e2) {
          log.warn(
            { err: e2, userId: ctx.userId, clipId: clip.id },
            'analyze_clip: re-upload/retry failed',
          );
          return { ok: false, error: 'could not prepare clip for analysis' };
        }
      }
    } else {
      try {
        const fresh = await uploadAndCache();
        result = await runAnalyze(fresh.fileUri, fresh.fileMime);
      } catch (e) {
        log.warn(
          { err: e, userId: ctx.userId, clipId: clip.id },
          'analyze_clip: upload/analysis failed',
        );
        return { ok: false, error: 'could not prepare clip for analysis' };
      }
    }

    // analyzeClip already returns highlights with snake_case photo_id — pass through.
    return result;
  },
};
