import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { MediaResolution, type Part } from '@google/genai';
import { generateAgentStream, clipsModelId } from '@/server/llm/gemini';
import { recordLlmCall } from '@/server/llm/cost';
import { withRetry } from '@/server/llm/retry';
import { log } from '@/server/log';

const execFileAsync = promisify(execFile);

// Bracket sampled around the analyze timestamp (index of offset 0 = the raw pick). The analyze
// pass quantizes timestamps to its sampling grid + estimates approximately, so the true peak can
// sit a frame or two off; ±250ms covers that (experiments showed the real peak occasionally lands
// at the ±250 edge). 80ms steps ≈ ~2 frames at 24fps.
export const REFINE_OFFSETS_MS = [-250, -160, -80, 0, 80, 160, 250];
// Only DROP a highlight's frame (treat the claim as unconfirmed) when the gate is at least this
// sure — a low-confidence "no" keeps the raw frame rather than risk a false reject.
const DROP_CONFIDENCE = 0.8;

// What to do with a highlight after the still-frame verification pass:
//  - snap: the moment IS shown — use the gate-picked frame (refined timestamp).
//  - keep: couldn't confirm but not confidently wrong — use the raw (t) frame, as before.
//  - flag: confidently NOT shown (hallucinated ROM / key part out of frame) — no frame; surface
//          the contradiction so the trainer can reconcile its prose honestly.
export type RefineDecision =
  | { action: 'snap'; data: Buffer; offsetMs: number; confidence: number }
  | { action: 'keep'; data: Buffer; confidence: number }
  | { action: 'flag'; verified: string; confidence: number };

const clamp = (x: number, lo: number, hi: number) => Math.min(Math.max(x, lo), hi);

type GateVerdict = { confirmed: boolean; best: number; confidence: number; verified: string };

async function runGate(userId: string, frames: { offsetMs: number; data: Buffer }[], label: string, description: string): Promise<GateVerdict> {
  const parts: Part[] = [
    { text: `Oto ${frames.length} kolejnych klatek (odstępy ~80 ms) z nagrania ćwiczenia. Cel: wskazać klatkę najlepiej ilustrującą moment — etykieta "${label}", opis "${description}". NAJPIERW zweryfikuj WYŁĄCZNIE na podstawie tego, co widać, czy opisany moment FAKTYCZNIE występuje na którejś klatce (jeśli opis mówi, że jakaś część ciała dotyka podłoża lub osiąga skrajny punkt — sprawdź, czy to realnie widać; nie zakładaj). Jeśli moment nie jest spełniony na żadnej klatce, albo kluczowa część ciała jest poza kadrem / obcięta — ustaw confirmed=false, best=0.` },
  ];
  frames.forEach((f, i) => {
    parts.push({ text: `Klatka ${i + 1} (offset ${f.offsetMs} ms):` });
    parts.push({ inlineData: { mimeType: 'image/jpeg', data: f.data.toString('base64') } });
  });
  parts.push({ text: `Zwróć TYLKO JSON: {"confirmed":<bool>,"best":<0-${frames.length}>,"confidence":0..1,"verified":"<krótko PL: co realnie widać>"}.` });

  const stream = await generateAgentStream({
    model: clipsModelId(),
    contents: [{ role: 'user', parts }],
    // HIGH res + temperature 0: the gate discriminates adjacent frames and must be deterministic
    // (default temperature made the pick flap run-to-run in the prototype).
    config: { responseMimeType: 'application/json', mediaResolution: MediaResolution.MEDIA_RESOLUTION_HIGH, temperature: 0 },
  });
  let text = '';
  let usage = { promptTokenCount: 0, candidatesTokenCount: 0, thoughtsTokenCount: 0, cachedContentTokenCount: 0 };
  for await (const chunk of stream as AsyncIterable<{
    candidates?: { content?: { parts?: { text?: string; thought?: boolean }[] } }[];
    usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; thoughtsTokenCount?: number; cachedContentTokenCount?: number };
  }>) {
    for (const p of chunk.candidates?.[0]?.content?.parts ?? []) if (!p.thought && p.text) text += p.text;
    if (chunk.usageMetadata) {
      usage = {
        promptTokenCount: chunk.usageMetadata.promptTokenCount ?? usage.promptTokenCount,
        candidatesTokenCount: chunk.usageMetadata.candidatesTokenCount ?? usage.candidatesTokenCount,
        thoughtsTokenCount: chunk.usageMetadata.thoughtsTokenCount ?? usage.thoughtsTokenCount,
        cachedContentTokenCount: chunk.usageMetadata.cachedContentTokenCount ?? usage.cachedContentTokenCount,
      };
    }
  }
  await recordLlmCall({
    userId,
    model: clipsModelId(),
    inTokens: usage.promptTokenCount,
    outTokens: usage.candidatesTokenCount + usage.thoughtsTokenCount,
    cachedInTokens: usage.cachedContentTokenCount,
    source: 'clip_refine',
  });
  const j = JSON.parse(text.replace(/```json\s*|```/g, '').trim());
  return { confirmed: !!j.confirmed, best: Number(j.best) || 0, confidence: Number(j.confidence) || 0, verified: typeof j.verified === 'string' ? j.verified : '' };
}

// Verify + refine a single highlight: cut a small bracket of stills around the analyze timestamp,
// ask the gate which (if any) truly shows the described moment, and decide snap / keep / flag.
// Never throws on a gate failure — it degrades to keeping the raw frame so analyze is unaffected.
export async function refineHighlightFrame(args: {
  userId: string; absClipPath: string; tmpDir: string; key: string; t: number; maxT: number; label: string; description: string;
}): Promise<RefineDecision> {
  const tmp: string[] = [];
  try {
    const frames: { offsetMs: number; data: Buffer }[] = [];
    const seenT = new Set<number>();
    for (const off of REFINE_OFFSETS_MS) {
      const t = +clamp(args.t + off / 1000, 0, args.maxT).toFixed(3);
      if (seenT.has(t)) continue; // near a clip bound several offsets clamp to the same instant
      seenT.add(t);
      const file = path.join(args.tmpDir, `${args.key}-${off}.jpg`);
      tmp.push(file);
      // -ss AFTER -i = accurate decode-from-start seek; needed for sub-100ms bracket precision.
      await execFileAsync('ffmpeg', ['-y', '-loglevel', 'error', '-i', args.absClipPath, '-ss', t.toFixed(3), '-frames:v', '1', '-q:v', '2', file]);
      frames.push({ offsetMs: off, data: await readFile(file) });
    }
    const raw = frames.find((f) => f.offsetMs === 0) ?? frames[Math.floor(frames.length / 2)] ?? frames[0]!;

    let gate: GateVerdict;
    try {
      gate = await withRetry(() => runGate(args.userId, frames, args.label, args.description), { onRetry: (e, n) => log.warn({ err: e, key: args.key, attempt: n }, 'refine: retrying gate') });
    } catch (e) {
      log.warn({ err: e, userId: args.userId, key: args.key }, 'refine: gate failed, keeping raw frame');
      return { action: 'keep', data: raw.data, confidence: 0 };
    }

    if (gate.confirmed && gate.best >= 1 && gate.best <= frames.length) {
      const picked = frames[gate.best - 1]!;
      return { action: 'snap', data: picked.data, offsetMs: picked.offsetMs, confidence: gate.confidence };
    }
    if (!gate.confirmed && gate.confidence >= DROP_CONFIDENCE) {
      return { action: 'flag', verified: gate.verified || 'nie potwierdzono na klatkach', confidence: gate.confidence };
    }
    return { action: 'keep', data: raw.data, confidence: gate.confidence };
  } finally {
    for (const f of tmp) { try { await rm(f, { force: true }); } catch { /* best-effort */ } }
  }
}
