import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { GenerateContentParameters } from '@google/genai';
import { mockStream } from '@/server/llm/gemini-mock';
import { mockProvider } from '@/server/llm/providers/mock';
import type { LlmMessage, LlmStreamEvent } from '@/server/llm/provider';
import { __setConfigForTests } from '@/server/config';
import { testConfig } from '../../helpers/config';

// Inlined to avoid importing clips/watch.ts + clips/analyze.ts, which pull in the DB
// client (via cost.ts) — tests stay 100% host-side, no DB (CLAUDE.md rule 9). These
// MUST stay in sync with WATCH_TASK in clips/watch.ts and ANALYZE_TASK in clips/analyze.ts.
const WATCH_TASK = 'ZADANIE: OBEJRZENIE NAGRANIA';
const ANALYZE_TASK = 'ZADANIE: ANALIZA TECHNIKI NAGRANIA';

// --- gemini-mock (watch + analyze vision passes route through generateAgentStream) ---

async function collectGemini(params: GenerateContentParameters): Promise<string> {
  const stream = await mockStream(params);
  let text = '';
  for await (const c of stream) {
    for (const p of c.candidates?.[0]?.content?.parts ?? []) {
      if (p.text) text += p.text;
    }
  }
  return text;
}

function userContent(parts: unknown[]) {
  return { role: 'user', parts } as never;
}

describe('gemini-mock clip branches', () => {
  it('returns overview JSON for the watch sentinel', async () => {
    const text = await collectGemini({
      model: 'm',
      contents: [
        userContent([
          { fileData: { fileUri: 'files/mock', mimeType: 'video/mp4' } },
          { text: `${WATCH_TASK}\nWatch the whole clip.` },
        ]),
      ],
    } as never);
    const json = JSON.parse(text);
    expect(json).toMatchObject({ analyzable: true, motion: 'dynamic' });
    expect(typeof json.exercise).toBe('string');
    expect(json.segment).toMatchObject({ start: expect.any(Number), end: expect.any(Number) });
    expect(Array.isArray(json.observations)).toBe(true);
    // snake_case key per the real OverviewSchema
    expect(typeof json.reps_estimate).toBe('number');
  });

  it('returns analysis JSON for the analyze sentinel', async () => {
    const text = await collectGemini({
      model: 'm',
      contents: [
        userContent([
          { fileData: { fileUri: 'files/mock', mimeType: 'video/mp4' } },
          { text: `${ANALYZE_TASK}\nCritique the technique.` },
        ]),
      ],
    } as never);
    const json = JSON.parse(text);
    expect(json).toMatchObject({ exercise: expect.any(String), reps: expect.any(Number) });
    expect(json.confidence).toBeGreaterThanOrEqual(0);
    expect(json.confidence).toBeLessThanOrEqual(1);
    expect(typeof json.analysis).toBe('string');
    expect(json.highlights).toHaveLength(2);
    expect(json.highlights[0]).toHaveProperty('kind');
    expect(['good', 'fault']).toContain(json.highlights[0].kind);
    // The mock analysis returns NO photo_id (the real ids are created by analyze.ts's
    // ffmpeg+insert path; the mock only supplies the model JSON).
    expect(json.highlights[0].photo_id).toBeUndefined();
  });

  it('watch/analyze sentinels do not collide with the close_day branch', async () => {
    // Defensive: the close_day prompt mentions neither sentinel, but assert the watch
    // branch wins even if "zamykasz dzień" co-occurs (it never does in practice).
    const text = await collectGemini({
      model: 'm',
      contents: [userContent([{ text: `${WATCH_TASK}\nZamykasz dzień 2026-06-10.` }])],
    } as never);
    const json = JSON.parse(text);
    expect(json).toMatchObject({ analyzable: true });
  });
});

// --- providers/mock (the active trainer mock) ---

async function collect(it: AsyncIterable<LlmStreamEvent>): Promise<LlmStreamEvent[]> {
  const out: LlmStreamEvent[] = [];
  for await (const ev of it) out.push(ev);
  return out;
}

function userMsg(text: string): LlmMessage {
  return { role: 'user', parts: [{ type: 'text', text }] };
}

function run(messages: LlmMessage[]): Promise<LlmStreamEvent[]> {
  return collect(mockProvider().streamTurn({ system: 'sys', messages, tools: [], thinking: 'medium' }));
}

function turnOf(events: LlmStreamEvent[]) {
  const t = events.find((e) => e.type === 'turn');
  if (t && t.type === 'turn') return t.assistant;
  throw new Error('no turn event');
}

const CLIP_ID = 'abcdef01-2345-4678-89ab-cdef01234567';
const marker =
  `[Nagranie od użytkownika — id ${CLIP_ID} — 8s, ujęcie: profil (z boku); ` +
  'ćwiczenie: pompki w staniu; ruch: dynamiczny; segment 0–8s; warto przyjrzeć się: łokcie. ' +
  'Aby uzyskać szczegółową analizę z klatkami wywołaj analyze_clip (dodaj kontekst: cel, staż, na co zwrócić uwagę).]';

beforeEach(() => {
  __setConfigForTests(testConfig({ llm: { mock: { delayMs: 0 } } }));
});
afterEach(() => {
  __setConfigForTests(null);
});

describe('mockProvider clip branch', () => {
  it('clip overview marker → analyze_clip tool call with the marker clip id', async () => {
    const a = turnOf(await run([userMsg(`[Teraz: ...]\n\n${marker}\n\nzobacz moje pompki`)]));
    expect(a.toolCalls).toHaveLength(1);
    expect(a.toolCalls[0]?.name).toBe('analyze_clip');
    expect((a.toolCalls[0]?.args as { clip_id?: string }).clip_id).toBe(CLIP_ID);
    expect(typeof (a.toolCalls[0]?.args as { focus?: string }).focus).toBe('string');
  });

  it('after analyze_clip result → send_user_message embedding a #frame link to the real photo_id', async () => {
    const realPhotoId = '99999999-8888-4777-8666-555544443333';
    const a = turnOf(
      await run([
        userMsg(`[Teraz: ...]\n\n${marker}`),
        { role: 'assistant', text: '', toolCalls: [{ id: 'fc1', name: 'analyze_clip', args: { clip_id: CLIP_ID } }] },
        {
          role: 'tool',
          toolCallId: 'fc1',
          name: 'analyze_clip',
          result: {
            ok: true,
            exercise: 'pompki',
            reps: 5,
            highlights: [{ t: 4, label: 'łokcie', kind: 'fault', description: '...', photo_id: realPhotoId }],
          },
        },
      ]),
    );
    expect(a.toolCalls[0]?.name).toBe('send_user_message');
    const text = String(a.toolCalls[0]?.args.text);
    expect(text).toContain(`#frame:${realPhotoId}`);
    expect(text).toContain('[MOCK]');
  });

  it('analyze_clip tool result with no usable photo_id → falls back to the sentinel FRAME_ID', async () => {
    const a = turnOf(
      await run([
        userMsg(`[Teraz: ...]\n\n${marker}`),
        { role: 'assistant', text: '', toolCalls: [{ id: 'fc1', name: 'analyze_clip', args: { clip_id: CLIP_ID } }] },
        {
          role: 'tool',
          toolCallId: 'fc1',
          name: 'analyze_clip',
          result: { ok: true, highlights: [{ t: 4, label: 'x', kind: 'good', description: 'y', photo_id: null }] },
        },
      ]),
    );
    expect(a.toolCalls[0]?.name).toBe('send_user_message');
    expect(String(a.toolCalls[0]?.args.text)).toContain('#frame:FRAME_ID');
  });

  it('does NOT fire on the close_day prompt even if it mentions a clip marker', async () => {
    // The 'zamykasz dzień' guard must keep the close_day sequence intact.
    const a = turnOf(
      await run([userMsg(`Zamykasz dzień 2026-06-10.\n\n${marker}`)]),
    );
    const names = a.toolCalls.map((c) => c.name);
    expect(names).toEqual(['append_note', 'write_day_summary', 'set_plan_day', 'proactive_chat_message']);
    expect(names).not.toContain('analyze_clip');
  });
});
