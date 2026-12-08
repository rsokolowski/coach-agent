import { describe, it, expect } from 'vitest';
import { getTableColumns } from 'drizzle-orm';
import { clips, clipAnalysis, photos } from '@/server/db/schema';

describe('clips schema', () => {
  it('clips has the spec column set', () => {
    const cols = Object.keys(getTableColumns(clips));
    for (const c of [
      'id', 'userId', 'goalId', 'status', 'caption', 'mime', 'bytes', 'durationSec',
      'width', 'height', 'exercise', 'segmentStart', 'segmentEnd', 'angle', 'angleNote',
      'motion', 'observations', 'watchedAt', 'watcherModel', 'geminiFileName',
      'geminiFileUri', 'geminiFileExpiresAt', 'createdAt',
    ]) {
      expect(cols, `clips.${c}`).toContain(c);
    }
  });

  it('clip_analysis has the spec column set', () => {
    const cols = Object.keys(getTableColumns(clipAnalysis));
    for (const c of [
      'id', 'clipId', 'question', 'analysis', 'highlights', 'fps', 'model', 'costUsd', 'createdAt',
    ]) {
      expect(cols, `clip_analysis.${c}`).toContain(c);
    }
  });

  it('photos gains source_clip_id', () => {
    expect(Object.keys(getTableColumns(photos))).toContain('sourceClipId');
  });
});
