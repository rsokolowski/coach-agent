// @vitest-environment node
import { describe, it, expect } from 'vitest';
import plMessages from '@/../messages/pl.json';
import { LLM_SOURCES, SOURCE_LABEL_KEY } from '@/lib/llm-sources';

// Guards the admin cost-attribution panel: every LLM activity source must have a
// Polish label, otherwise the row renders as "Starsze (bez etykiety)" (legacy) even
// though the DB row is correctly attributed. This bit the clip_* sources once.
describe('LLM source attribution labels', () => {
  const adminUsage = (plMessages as { AdminUsage: Record<string, string> }).AdminUsage;

  it('maps every source to an i18n key', () => {
    for (const s of LLM_SOURCES) {
      expect(SOURCE_LABEL_KEY[s], `missing label key for source "${s}"`).toBeTruthy();
    }
  });

  it('every mapped label key (plus the legacy fallback) exists in pl.json', () => {
    const keys = [...Object.values(SOURCE_LABEL_KEY), 'sourceLegacy'];
    for (const k of keys) {
      expect(adminUsage[k], `pl.json AdminUsage.${k} is missing`).toBeTruthy();
    }
  });

  it('covers the clip pipeline sources explicitly', () => {
    for (const s of ['clip_watch', 'clip_analyze', 'clip_refine'] as const) {
      expect(LLM_SOURCES).toContain(s);
      expect(adminUsage[SOURCE_LABEL_KEY[s]]).toBeTruthy();
    }
  });
});
