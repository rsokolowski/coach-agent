import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { LlmMessage, LlmStreamEvent } from '@/server/llm/provider';
import { mockProvider } from '@/server/llm/providers/mock';
import { SendUserMessageInput } from '@/server/agent/tools/send-message';
import { __setConfigForTests } from '@/server/config';
import { testConfig } from '../../../helpers/config';

async function collect(it: AsyncIterable<LlmStreamEvent>): Promise<LlmStreamEvent[]> {
  const out: LlmStreamEvent[] = [];
  for await (const ev of it) out.push(ev);
  return out;
}

function userMsg(text: string): LlmMessage {
  return { role: 'user', parts: [{ type: 'text', text }] };
}

function run(messages: LlmMessage[]): Promise<LlmStreamEvent[]> {
  return collect(
    mockProvider().streamTurn({ system: 'sys', messages, tools: [], thinking: 'medium' }),
  );
}

// The assistant turn of a stream — chat replies now arrive as a send_user_message tool call.
function turnOf(events: LlmStreamEvent[]) {
  const t = events.find((e) => e.type === 'turn');
  if (t && t.type === 'turn') return t.assistant;
  throw new Error('no turn event');
}

beforeEach(() => {
  __setConfigForTests(testConfig({ llm: { mock: { delayMs: 0 } } }));
});
afterEach(() => {
  __setConfigForTests(null);
});

describe('mockProvider', () => {
  it('exposes name and modelId', () => {
    const p = mockProvider();
    expect(p.name).toBe('mock');
    expect(p.modelId).toBe('mock');
    expect(mockProvider('mock-flash').modelId).toBe('mock-flash');
  });

  it('echo keyword → terminal turn calling the echo tool', async () => {
    const events = await run([userMsg('please echo this')]);
    const turn = events.at(-1);
    expect(turn?.type).toBe('turn');
    if (turn?.type === 'turn') {
      expect(turn.assistant.text).toBe('');
      expect(turn.assistant.toolCalls).toHaveLength(1);
      expect(turn.assistant.toolCalls[0]?.name).toBe('echo');
      expect(turn.assistant.toolCalls[0]?.args).toEqual({ message: 'mock-echo' });
      expect(turn.assistant.providerState).toBeUndefined();
    }
  });

  it('thinking keyword → thinking event, then a send_user_message terminal turn', async () => {
    const events = await run([userMsg('do some thinking')]);
    expect(events[0]?.type).toBe('thinking');
    const a = turnOf(events);
    expect(a.toolCalls).toHaveLength(1);
    expect(a.toolCalls[0]?.name).toBe('send_user_message');
    expect(String(a.toolCalls[0]?.args.text)).toContain('[MOCK]');
    // The args must satisfy the loop's contract: has_form is required.
    expect(a.toolCalls[0]?.args.has_form).toBe(false);
    expect(SendUserMessageInput.safeParse(a.toolCalls[0]?.args).success).toBe(true);
  });

  it('default → a send_user_message terminal turn whose text echoes the input', async () => {
    const events = await run([userMsg('zwykła wiadomość')]);
    const a = turnOf(events);
    expect(a.toolCalls).toHaveLength(1);
    expect(a.toolCalls[0]?.name).toBe('send_user_message');
    expect(String(a.toolCalls[0]?.args.text)).toContain('zwykła wiadomość');
    // chat replies travel as the tool arg, not as streamed assistant text
    expect(a.text).toBe('');
  });

  it('once a tool result is present, the terminal reply is a send_user_message', async () => {
    const events = await run([
      userMsg('please echo this'),
      { role: 'assistant', text: '', toolCalls: [{ id: 'fc1', name: 'echo', args: { message: 'mock-echo' } }] },
      { role: 'tool', toolCallId: 'fc1', name: 'echo', result: { echoed: 'mock-echo' } },
    ]);
    const a = turnOf(events);
    expect(a.toolCalls[0]?.name).toBe('send_user_message');
    expect(String(a.toolCalls[0]?.args.text)).toContain('[MOCK]');
  });

  it('form REQUEST → a send_user_message carrying a form param; form ANSWERS does not', async () => {
    const a = turnOf(await run([userMsg('pokaż mi form')]));
    expect(a.toolCalls[0]?.name).toBe('send_user_message');
    const form = a.toolCalls[0]?.args.form as { questions: unknown[] };
    expect(Array.isArray(form.questions)).toBe(true);

    const ans = turnOf(await run([userMsg('Form answers:\n- mood: good')]));
    // a form ANSWER is the default echo path → a send with no form param
    expect(ans.toolCalls[0]?.name).toBe('send_user_message');
    expect(ans.toolCalls[0]?.args.form).toBeUndefined();
  });

  it('profil keyword → update_user_profile tool call', async () => {
    const events = await run([userMsg('zbuduj profil')]);
    const turn = events.at(-1);
    if (turn?.type === 'turn') {
      expect(turn.assistant.toolCalls[0]?.name).toBe('update_user_profile');
    }
  });

  it('cel keyword → create_goal tool call', async () => {
    const events = await run([userMsg('mój cel')]);
    const turn = events.at(-1);
    if (turn?.type === 'turn') {
      expect(turn.assistant.toolCalls[0]?.name).toBe('create_goal');
    }
  });

  it('notatnik keyword → append_note tool call', async () => {
    const events = await run([userMsg('zapisz w notatnik')]);
    const turn = events.at(-1);
    if (turn?.type === 'turn') {
      expect(turn.assistant.toolCalls[0]?.name).toBe('append_note');
    }
  });

  it('kb keyword → kb_write tool call', async () => {
    const events = await run([userMsg('zapisz kb')]);
    const turn = events.at(-1);
    if (turn?.type === 'turn') {
      expect(turn.assistant.toolCalls[0]?.name).toBe('kb_write');
    }
  });

  it('zbadaj keyword → research tool call', async () => {
    const events = await run([userMsg('zbadaj progresję')]);
    const turn = events.at(-1);
    if (turn?.type === 'turn') {
      expect(turn.assistant.toolCalls[0]?.name).toBe('research');
    }
  });

  it('pobierz strone keyword → web_fetch tool call', async () => {
    const events = await run([userMsg('pobierz strone https://x')]);
    const turn = events.at(-1);
    if (turn?.type === 'turn') {
      expect(turn.assistant.toolCalls[0]?.name).toBe('web_fetch');
    }
  });

  it('web_search keyword → web_search tool call', async () => {
    const events = await run([userMsg('szukaj w sieci najnowszych badań')]);
    const turn = events.at(-1);
    if (turn?.type === 'turn') {
      expect(turn.assistant.toolCalls[0]?.name).toBe('web_search');
      expect(turn.assistant.toolCalls[0]?.args).toEqual({ query: 'mock query' });
    }
  });

  it('emits a usage event immediately before the terminal turn', async () => {
    const events = await run([userMsg('zwykła wiadomość')]);
    const turnIdx = events.findIndex((e) => e.type === 'turn');
    expect(turnIdx).toBeGreaterThan(0);
    const before = events[turnIdx - 1];
    expect(before?.type).toBe('usage');
    if (before?.type === 'usage') {
      expect(before).toEqual({ type: 'usage', inTokens: 30, outTokens: 20, cachedInTokens: 0 });
    }
    // turn is still the final event
    expect(events.at(-1)?.type).toBe('turn');
  });

  it('close_day prompt → append_note + write_day_summary(date) + set_plan_day + proactive_chat_message (no send)', async () => {
    const events = await run([userMsg('Dziś zamykasz dzień 2026-06-10. Podsumuj.')]);
    const turn = events.at(-1);
    if (turn?.type === 'turn') {
      const names = turn.assistant.toolCalls.map((c) => c.name);
      expect(names).toEqual([
        'append_note',
        'write_day_summary',
        'set_plan_day',
        'proactive_chat_message',
      ]);
      expect(names).not.toContain('send_user_message');
      const summary = turn.assistant.toolCalls.find((c) => c.name === 'write_day_summary');
      expect((summary?.args as { date?: string }).date).toBe('2026-06-10');
    }
  });

  it('comeback opener (wrócił do aplikacji) → send_user_message carrying a form', async () => {
    const a = turnOf(await run([userMsg('Użytkownik wrócił do aplikacji po przerwie.')]));
    expect(a.toolCalls[0]?.name).toBe('send_user_message');
    const form = a.toolCalls[0]?.args.form as { questions: unknown[] };
    expect(Array.isArray(form.questions)).toBe(true);
    // the greeting is now the tool arg, not streamed assistant text
    expect(a.text).toBe('');
  });

  it('reconcile (nie trenowałem) reads [UNCLOSED_DAYS] block → 3 tool calls', async () => {
    const block =
      '[UNCLOSED_DAYS]\n' +
      '[2026-06-08 Pon] id=11111111-1111-4111-8111-111111111111\n';
    const events = await run([userMsg(`${block}\nUser: nie trenowałem przez te dni`)]);
    const turn = events.at(-1);
    if (turn?.type === 'turn') {
      const names = turn.assistant.toolCalls.map((c) => c.name);
      expect(names).toEqual(['update_past_session', 'write_day_summary', 'set_plan_day']);
      const skip = turn.assistant.toolCalls.find((c) => c.name === 'update_past_session');
      expect((skip?.args as { id?: string }).id).toBe('11111111-1111-4111-8111-111111111111');
    }
  });

  it('photo describer ingest sentinel → canned JSON text turn (raw text, not a send)', async () => {
    const events = await run([userMsg('ZADANIE: OPIS ZDJĘCIA — opisz formę')]);
    const turn = events.at(-1);
    if (turn?.type === 'turn') {
      expect(turn.assistant.toolCalls).toEqual([]);
      const parsed = JSON.parse(turn.assistant.text);
      expect(parsed.kind).toBe('form');
    }
  });

  it('photo describer question sentinel → raw Polish answer text turn (not a send)', async () => {
    const events = await run([userMsg('ZADANIE: ODPOWIEDŹ NA PYTANIE O ZDJĘCIU — co widać?')]);
    const turn = events.at(-1);
    if (turn?.type === 'turn') {
      expect(turn.assistant.toolCalls).toEqual([]);
      expect(turn.assistant.text).toContain('[MOCK]');
    }
  });

  it('trainer photo description ack → send_user_message with "Widzę zdjęcie"', async () => {
    const a = turnOf(await run([userMsg('opis na podstawie fotografii: zwis na drążku')]));
    expect(a.toolCalls[0]?.name).toBe('send_user_message');
    expect(String(a.toolCalls[0]?.args.text)).toContain('Widzę zdjęcie');
  });

  it('porownaj zdjecia → ask_about_photo tool call', async () => {
    const events = await run([userMsg('porownaj zdjecia')]);
    const turn = events.at(-1);
    if (turn?.type === 'turn') {
      expect(turn.assistant.toolCalls[0]?.name).toBe('ask_about_photo');
    }
  });

  it('grunt keyword → send_user_message reply with a citation event', async () => {
    const events = await run([userMsg('grunt: pokaż źródła')]);
    const citation = events.find((e) => e.type === 'citation');
    expect(citation).toBeDefined();
    const a = turnOf(events);
    expect(a.toolCalls[0]?.name).toBe('send_user_message');
    expect(String(a.toolCalls[0]?.args.text)).toContain('[MOCK]');
    // The args must satisfy the loop's contract: has_form is required.
    expect(a.toolCalls[0]?.args.has_form).toBe(false);
    expect(SendUserMessageInput.safeParse(a.toolCalls[0]?.args).success).toBe(true);
  });

  it('emits tool_delta for planned tool calls', async () => {
    // default branch: user text 'hej' → a send_user_message tool call
    const events = await run([userMsg('hej')]);
    expect(events.some((e) => e.type === 'tool_delta' && e.name === 'send_user_message')).toBe(true);
  });

  it('honors the configured mock delayMs before the thinking delta', async () => {
    __setConfigForTests(testConfig({ llm: { mock: { delayMs: 15 } } }));
    const start = Date.now();
    await run([userMsg('do some thinking')]);
    // the thinking branch delays before emitting its thinking delta
    expect(Date.now() - start).toBeGreaterThanOrEqual(15);
  });
});
