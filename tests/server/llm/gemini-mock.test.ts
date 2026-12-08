import { describe, it, expect } from 'vitest';
import type { GenerateContentParameters } from '@google/genai';
import { mockStream } from '@/server/llm/gemini-mock';
import { PlannedPayloadSchema } from '@/server/agent/shapes';

async function collectText(params: GenerateContentParameters): Promise<string> {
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

describe('gemini-mock photo patterns', () => {
  it('describer ingest request returns canned JSON', async () => {
    const text = await collectText({
      model: 'm',
      contents: [
        userContent([
          { inlineData: { mimeType: 'image/jpeg', data: 'aGk=' } },
          { text: 'ZADANIE: OPIS ZDJĘCIA\nopisz to zdjęcie' },
        ]),
      ],
    } as never);
    const parsed = JSON.parse(text);
    expect(parsed).toMatchObject({ kind: 'form' });
    expect(typeof parsed.indexNote).toBe('string');
    expect(typeof parsed.description).toBe('string');
  });

  it('acknowledges a photo via its injected description (text, not pixels)', async () => {
    const text = await collectText({
      model: 'm',
      contents: [
        userContent([
          { text: '[Zdjęcie od użytkownika — opis na podstawie fotografii: zwis na drążku]\n\noto mój sprzęt' },
        ]),
      ],
    } as never);
    expect(text).toContain('Widzę zdjęcie');
  });

  it('image bytes in history do not shadow a later keyword turn', async () => {
    const stream = await mockStream({
      model: 'm',
      contents: [
        userContent([
          { text: '[Teraz: ...]\n\noto mój sprzęt' },
          { inlineData: { mimeType: 'image/jpeg', data: 'aGk=' } },
        ]),
        userContent([{ text: '[Teraz: ...]\n\nzapisz do kb prosze' }]),
      ],
    } as never);
    const calls: string[] = [];
    let text = '';
    for await (const c of stream) {
      for (const p of c.candidates?.[0]?.content?.parts ?? []) {
        if (p.functionCall?.name) calls.push(p.functionCall.name);
        if (p.text) text += p.text;
      }
    }
    expect(calls).toEqual(['kb_write']);
    expect(text).not.toContain('Widzę zdjęcie');
  });

  it('emits an ask_about_photo call on the recall keyword', async () => {
    const stream = await mockStream({
      model: 'm',
      contents: [userContent([{ text: 'porownaj zdjecia z marca' }])],
    } as never);
    const calls: string[] = [];
    for await (const c of stream) {
      for (const p of c.candidates?.[0]?.content?.parts ?? []) {
        if (p.functionCall?.name) calls.push(p.functionCall.name);
      }
    }
    expect(calls).toEqual(['ask_about_photo']);
  });

  it('a described photo in HISTORY does not shadow a later keyword turn', async () => {
    // context.ts injects '[... opis na podstawie fotografii: ...]' into history for every
    // prior photo message; the photo-ack branch must stay scoped to the current turn so it
    // doesn't hijack a later recall/echo/etc. (regression for the fullText-scoped branch).
    const stream = await mockStream({
      model: 'm',
      contents: [
        userContent([
          { text: '[2026-06-10 10:00]\noto mój sprzęt' },
          { text: '[Zdjęcie od użytkownika — opis na podstawie fotografii:\nZwis na drążku.]' },
        ]),
        userContent([{ text: '[Teraz: ...]\n\nporownaj zdjecia z marca' }]),
      ],
    } as never);
    const calls: string[] = [];
    let text = '';
    for await (const c of stream) {
      for (const p of c.candidates?.[0]?.content?.parts ?? []) {
        if (p.functionCall?.name) calls.push(p.functionCall.name);
        if (p.text) text += p.text;
      }
    }
    expect(calls).toEqual(['ask_about_photo']);
    expect(text).not.toContain('Widzę zdjęcie');
  });
});

describe('gemini-mock comeback opener + reconcile', () => {
  // Collect both streamed text and functionCalls (name + args) from a mock response.
  async function collectCalls(params: GenerateContentParameters) {
    const stream = await mockStream(params);
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    let text = '';
    for await (const c of stream) {
      for (const p of c.candidates?.[0]?.content?.parts ?? []) {
        if (p.functionCall?.name) {
          calls.push({ name: p.functionCall.name, args: p.functionCall.args ?? {} });
        }
        if (p.text) text += p.text;
      }
    }
    return { calls, text };
  }

  const UID = '11111111-2222-4333-8444-555566667777';
  const UNCLOSED_DAY = '2026-06-08';
  const unclosedBlock = [
    '[UNCLOSED_DAYS]',
    `[${UNCLOSED_DAY} Pon]`,
    `  - ${UID} work "Pull A" (status: planned, brak logu)`,
    '',
    '[PHOTOS_INDEX]',
    '  - 99999999-8888-4777-8666-555544443333 (2026-06-01)',
  ].join('\n');

  it('opener fires on "wrócił do aplikacji" with a form block', async () => {
    const { text } = await collectCalls({
      model: 'm',
      contents: [userContent([{ text: '[SYSTEM] Użytkownik wrócił do aplikacji po przerwie.' }])],
    } as never);
    expect(text).toContain('```form');
    expect(text).toContain('Co się działo');
  });

  it('reconcile fires from the serialized form answer (nie_trenowalem)', async () => {
    // serializeAnswersText emits the option VALUE, e.g. `- co_sie_dzialo: "nie_trenowalem"`.
    const formAnswer = 'Form answers:\n- co_sie_dzialo: "nie_trenowalem"';
    const { calls } = await collectCalls({
      model: 'm',
      contents: [
        userContent([{ text: `[Teraz: ...]\n\n${unclosedBlock}` }]),
        userContent([{ text: formAnswer }]),
      ],
    } as never);
    const names = calls.map((c) => c.name);
    expect(names).toEqual(['update_past_session', 'write_day_summary', 'set_plan_day']);

    const skip = calls.find((c) => c.name === 'update_past_session')!;
    expect(skip.args).toMatchObject({ id: UID, status: 'skipped' });

    const summary = calls.find((c) => c.name === 'write_day_summary')!;
    expect(summary.args).toMatchObject({ date: UNCLOSED_DAY });
  });

  it('reconcile fires on a free-typed "nie trenowałem" reply', async () => {
    const { calls } = await collectCalls({
      model: 'm',
      contents: [
        userContent([{ text: `[Teraz: ...]\n\n${unclosedBlock}` }]),
        userContent([{ text: 'Niestety nie trenowałem w te dni.' }]),
      ],
    } as never);
    expect(calls.map((c) => c.name)).toEqual([
      'update_past_session',
      'write_day_summary',
      'set_plan_day',
    ]);
  });

  it('reconcile set_plan_day payload satisfies PlannedPayloadSchema', async () => {
    const { calls } = await collectCalls({
      model: 'm',
      contents: [
        userContent([{ text: `[Teraz: ...]\n\n${unclosedBlock}` }]),
        userContent([{ text: 'Form answers:\n- co_sie_dzialo: "nie_trenowalem"' }]),
      ],
    } as never);
    const plan = calls.find((c) => c.name === 'set_plan_day')!;
    expect(() => PlannedPayloadSchema.parse(plan.args.planned)).not.toThrow();
  });

  it('close_day prompt is NOT hijacked by reconcile even when notes contain "nie trenowałem"', async () => {
    // The close_day synthetic prompt interpolates user notes verbatim. A natural note
    // like "nie trenowałem" must NOT route the turn to the reconcile branch — the
    // 'zamykasz dzień' guard keeps it in the close_day branch.
    const closeDate = '2026-06-10';
    const closePrompt = [
      `Zamykasz dzień ${closeDate}.`,
      'Notatki użytkownika: "Bolało kolano, nie trenowałem dziś nogami."',
      '',
      unclosedBlock,
    ].join('\n');
    const { calls } = await collectCalls({
      model: 'm',
      contents: [userContent([{ text: closePrompt }])],
    } as never);
    const names = calls.map((c) => c.name);
    // close_day sequence — NOT the reconcile sequence.
    expect(names).toEqual([
      'append_note',
      'write_day_summary',
      'set_plan_day',
      'proactive_chat_message',
    ]);
    // reconcile-only tool must be absent.
    expect(names).not.toContain('update_past_session');
    // The day summary is written for the close date.
    const summary = calls.find((c) => c.name === 'write_day_summary')!;
    expect(summary.args).toMatchObject({ date: closeDate });
  });

  it('does NOT fire opener/reconcile on a normal turn even with an [UNCLOSED_DAYS] block', async () => {
    const { calls, text } = await collectCalls({
      model: 'm',
      contents: [userContent([{ text: `[Teraz: ...]\n\n${unclosedBlock}\n\nco dziś robimy?` }])],
    } as never);
    expect(calls).toEqual([]);
    expect(text).not.toContain('```form');
    // Default text branch echoes the input.
    expect(text).toContain('[MOCK]');
  });
});
