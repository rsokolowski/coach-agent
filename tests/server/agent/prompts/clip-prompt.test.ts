import { describe, it, expect } from 'vitest';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

describe('system prompt clip section', () => {
  it('documents analyze_clip, #frame links, [CLIPS_INDEX], and the re-film fallback', async () => {
    const md = await readFile(path.join(process.cwd(), 'src/server/agent/prompts/system.en.md'), 'utf8');
    expect(md).toMatch(/analyze_clip/);
    expect(md).toMatch(/#frame:/);
    expect(md).toMatch(/\[CLIPS_INDEX\]/);
    expect(md.toLowerCase()).toMatch(/re-film|ponown|inne ujęcie/); // ask for a re-film on a bad angle
  });

  it('directs the coach to proactively persist durable observations from a clip to the workbook', async () => {
    const md = await readFile(path.join(process.cwd(), 'src/server/agent/prompts/system.en.md'), 'utf8');
    const lower = md.toLowerCase();
    // Was a weak trailing aside the trainer skipped (0 workbook writes across clip rounds).
    // The directive must be imperative + proactive, and name durable facts a video reveals.
    expect(lower).toMatch(/proactiv/);
    expect(lower).toMatch(/asymmetr/);
    expect(md).toMatch(/workbook/);
  });

  it('tells the coach how to reconcile an UNCONFIRMED highlight (verified, no frame)', async () => {
    const md = await readFile(path.join(process.cwd(), 'src/server/agent/prompts/system.en.md'), 'utf8');
    const lower = md.toLowerCase();
    expect(lower).toMatch(/unconfirmed/);
    expect(lower).toMatch(/verified/);
    expect(lower).toMatch(/do not repeat|don't repeat|not.*as fact/);
  });
});
